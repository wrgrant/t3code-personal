import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { hasUnseenCompletion } from "@t3tools/client-runtime/state/thread-status";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate, useParams } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useShallow } from "zustand/react/shallow";

import { resolveThreadLastVisitedAt } from "~/components/Sidebar.logic";
import { Button } from "~/components/ui/button";
import { Kbd } from "~/components/ui/kbd";
import { useNowMinute } from "~/hooks/useNowMinute";
import { getDocumentActivity, subscribeDocumentActivity } from "~/lib/documentActivity";
import { cn } from "~/lib/utils";
import { useAllEnvironmentShellsBootstrapped } from "~/state/entities";
import { useAllThreadShells } from "~/personal/state/useAllThreadShells";
import { useUiStateStore } from "~/uiStateStore";
import {
  advancePressure,
  type FinishedWatch,
  snoozePressure,
  viewPressure,
} from "./pressureMachine";
import { pressureTimes, usePressureSettings } from "./pressureSettings";
import { clearPressureView, usePressureStore } from "./pressureStore";
import { toggleWatch, useWatchStore } from "./watchStore";

const TICK_MS = 1_000;
const ESC_HOLD_MS = 1_000;
const LOCK_ATTR = "data-watch-pressure-lock";

/** A dialog, menu or popover the user is in the middle of; the lock waits for it to close. */
function otherDialogOpen(): boolean {
  return (
    document.querySelector(
      `[role="dialog"]:not([${LOCK_ATTR}]), [role="alertdialog"]:not([${LOCK_ATTR}])`,
    ) !== null
  );
}

const shellKey = (shell: EnvironmentThreadShell) =>
  scopedThreadKey({ environmentId: shell.environmentId, threadId: shell.id } as ScopedThreadRef);

/**
 * Mounted by `WatchSync`. Ticks the watch pressure machine once a second (and at every focus,
 * blur or visibility change) and draws the lock. Rows draw their own wash (`WatchPressureWash`).
 */
export function WatchPressure() {
  const enabled = usePressureSettings((settings) => settings.enabled);
  // Until the threads and the watch list have loaded, every finish looks gone, and a tick would
  // drop the clocks a reload kept.
  const shellsReady = useAllEnvironmentShellsBootstrapped();
  const watchesReady = useWatchStore((state) => Object.keys(state.byEnvironment).length > 0);
  return enabled && shellsReady && watchesReady ? <WatchPressureClock /> : null;
}

function WatchPressureClock() {
  const shells = useAllThreadShells();
  const watched = useWatchStore((state) => state.watched);
  const localVisits = useUiStateStore((state) => state.threadLastVisitedAtById);
  const settings = usePressureSettings();
  const params = useParams({ strict: false }) as { environmentId?: string; threadId?: string };
  const openKey =
    params.environmentId && params.threadId
      ? scopedThreadKey({
          environmentId: params.environmentId,
          threadId: params.threadId,
        } as ScopedThreadRef)
      : null;

  const finished: FinishedWatch[] = [];
  let openAsks = false;
  for (const shell of shells) {
    const key = shellKey(shell);
    if (key === openKey) {
      openAsks =
        shell.hasPendingUserInput ||
        shell.hasPendingApprovals ||
        shell.pendingSubagentRequest != null;
    }
    if (!(key in watched)) continue;
    const lastVisitedAt = resolveThreadLastVisitedAt(shell.lastVisitedAt, localVisits[key]);
    const finishedAt = shell.latestRun?.completedAt;
    if (finishedAt && hasUnseenCompletion({ latestRun: shell.latestRun, lastVisitedAt })) {
      finished.push({ key, finishedAt });
    }
  }
  const finishedSignature = finished.map((watch) => `${watch.key} ${watch.finishedAt}`).join("\n");
  const openWatched = openKey !== null && openKey in watched;
  const { tintMinutes, pulseMinutes, lockMinutes, snoozeMinutes } = settings;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a wall-clock timer: the machine advances with time and window focus, which no render reflects
  useEffect(() => {
    const times = pressureTimes({
      enabled: true,
      tintMinutes,
      pulseMinutes,
      lockMinutes,
      snoozeMinutes,
    });
    const current: FinishedWatch[] =
      finishedSignature === ""
        ? []
        : finishedSignature.split("\n").map((line) => {
            const [key = "", finishedAt = ""] = line.split(" ");
            return { key, finishedAt };
          });
    const tick = () => {
      const activity = getDocumentActivity();
      usePressureStore.setState((state) => {
        const machine = advancePressure(state.machine, {
          now: Date.now(),
          active: activity.visible && activity.focused,
          finished: current,
          openKey,
        });
        const lockBlocked = openAsks || openWatched || otherDialogOpen();
        return { machine, view: viewPressure(machine, times, { lockBlocked }) };
      });
    };
    tick();
    const timer = window.setInterval(tick, TICK_MS);
    const unsubscribe = subscribeDocumentActivity(tick);
    return () => {
      window.clearInterval(timer);
      unsubscribe();
    };
  }, [
    finishedSignature,
    openKey,
    openAsks,
    openWatched,
    tintMinutes,
    pulseMinutes,
    lockMinutes,
    snoozeMinutes,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- turning pressure off takes every row's wash down with the clock
  useEffect(() => () => clearPressureView(), []);

  const lockList = usePressureStore(useShallow((state) => state.view.lockList));
  if (lockList.length === 0) return null;
  const byKey = new Map(shells.map((shell) => [shellKey(shell), shell]));
  const locked = lockList.flatMap((key) => {
    const shell = byKey.get(key);
    const finishedAt = shell?.latestRun?.completedAt;
    return shell && finishedAt ? [{ key, shell, finishedAt }] : [];
  });
  if (locked.length === 0) return null;
  return createPortal(<PressureLock locked={locked} />, document.body);
}

/** Holds the lock for the snooze time; the rows keep pulsing. */
function snoozeLocks() {
  const times = pressureTimes(usePressureSettings.getState());
  usePressureStore.setState((state) => ({
    machine: snoozePressure(state.machine, times),
    view: { ...state.view, lockList: [] },
  }));
}

interface LockedThread {
  key: string;
  shell: EnvironmentThreadShell;
  finishedAt: string;
}

/** The uncovered rows: the watched rows stay visible and clickable through the lock. */
function useRowHoles(keys: ReadonlyArray<string>): string {
  const [clip, setClip] = useState("");
  const keysSignature = keys.join("\n");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the rows' on-screen boxes, which move with scroll and resize outside React
  useEffect(() => {
    const wanted = new Set(keysSignature.split("\n"));
    let frame = 0;
    const measure = () => {
      const width = window.innerWidth;
      const height = window.innerHeight;
      let path = `M0 0H${width}V${height}H0Z`;
      for (const element of document.querySelectorAll<HTMLElement>("[data-watch-pressure-row]")) {
        if (!wanted.has(element.dataset.watchPressureRow ?? "")) continue;
        const box = element.getBoundingClientRect();
        if (box.width === 0 || box.height === 0) continue;
        const x = Math.round(box.left) - 2;
        const y = Math.round(box.top) - 2;
        path += ` M${x} ${y}h${Math.round(box.width) + 4}v${Math.round(box.height) + 4}h${-(Math.round(box.width) + 4)}Z`;
      }
      const next = `path(evenodd, "${path}")`;
      setClip((previous) => (previous === next ? previous : next));
      frame = window.requestAnimationFrame(measure);
    };
    measure();
    return () => window.cancelAnimationFrame(frame);
  }, [keysSignature]);
  return clip;
}

function finishedAgo(finishedAt: string, nowMinute: string, gt: ReturnType<typeof useGT>) {
  const minutes = Math.max(
    1,
    Math.round((Date.parse(`${nowMinute}:00.000Z`) - Date.parse(finishedAt)) / 60_000),
  );
  if (minutes < 60) return gt`finished ${{ minutes }} min ago`;
  const hours = Math.round(minutes / 60);
  return gt`finished ${{ hours }} h ago`;
}

/**
 * The 8-minute lock: the app dims, blurs and takes no clicks, except the watched rows and one card
 * whose only job is to send William back to the finished thread.
 */
function PressureLock(props: { locked: ReadonlyArray<LockedThread> }) {
  const gt = useGT();
  const navigate = useNavigate();
  const nowMinute = useNowMinute();
  const cardRef = useRef<HTMLDivElement>(null);
  const primaryRef = useRef<HTMLButtonElement>(null);
  const [holding, setHolding] = useState(false);
  const clip = useRowHoles(props.locked.map((thread) => thread.key));
  const snoozeMinutes = usePressureSettings((settings) => settings.snoozeMinutes);

  const open = (shell: EnvironmentThreadShell) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: shell.environmentId, threadId: shell.id },
    });
  const stopWatching = () => {
    for (const thread of props.locked) {
      toggleWatch({
        environmentId: thread.shell.environmentId,
        threadId: thread.shell.id,
      } as ScopedThreadRef);
    }
    usePressureStore.setState((state) => ({ view: { ...state.view, lockList: [] } }));
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the lock owns the keyboard while it is up: holding Esc snoozes, and keys meant for the app behind it go nowhere
  useEffect(() => {
    primaryRef.current?.focus();
    let holdTimer: number | undefined;
    const release = () => {
      window.clearTimeout(holdTimer);
      holdTimer = undefined;
      setHolding(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (holdTimer !== undefined || event.repeat) return;
        setHolding(true);
        holdTimer = window.setTimeout(() => {
          release();
          snoozeLocks();
        }, ESC_HOLD_MS);
        return;
      }
      const target = event.target;
      if (target instanceof Node && cardRef.current?.contains(target)) return;
      if (target instanceof Element && target.closest("[data-sidebar-row], [data-agent-row]")) {
        const row = target.closest<HTMLElement>("[data-sidebar-row], [data-agent-row]");
        if (row?.querySelector("[data-watch-pressure-row]")) return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      primaryRef.current?.focus();
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === "Escape") release();
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", release);
    return () => {
      release();
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", release);
    };
  }, []);
  const several = props.locked.length > 1;
  return (
    // Only the veil and the card take pointer events; the veil's clip leaves the watched rows open.
    <div className="pointer-events-none fixed inset-0 z-[70]">
      <div
        aria-hidden
        data-watch-pressure-veil
        className="pointer-events-auto absolute inset-0 bg-background/70 backdrop-blur-md backdrop-saturate-50"
        style={clip ? { clipPath: clip } : undefined}
      />
      <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-4">
        <div
          ref={cardRef}
          role="alertdialog"
          aria-modal="true"
          aria-label={gt`Watched thread finished`}
          {...{ [LOCK_ATTR]: "" }}
          className="pointer-events-auto w-full max-w-md rounded-2xl border bg-popover p-5 text-popover-foreground shadow-2xl"
        >
          <ul role="list" className={cn("flex flex-col", several ? "gap-3" : "gap-4")}>
            {props.locked.map((thread, index) => (
              <li
                key={thread.key}
                className={cn(
                  "flex min-w-0 gap-3",
                  several ? "items-center" : "flex-col items-stretch",
                )}
              >
                <p className={cn("min-w-0 flex-1", several ? "text-sm" : "text-base")}>
                  <span className="font-semibold break-words">{thread.shell.title}</span>{" "}
                  <span className="text-muted-foreground">
                    {finishedAgo(thread.finishedAt, nowMinute, gt)}
                  </span>
                </p>
                <Button
                  ref={index === 0 ? primaryRef : undefined}
                  size={several ? "default" : "xl"}
                  variant={index === 0 ? "default" : "outline"}
                  className={several ? undefined : "w-full"}
                  onClick={() => open(thread.shell)}
                >
                  {gt`Back to it`}
                </Button>
              </li>
            ))}
          </ul>
          <div className="mt-4 flex items-center justify-between gap-2">
            <Button
              size="sm"
              variant="ghost-muted"
              className="overflow-hidden"
              aria-keyshortcuts="Escape"
              onClick={snoozeLocks}
            >
              <span
                aria-hidden
                className={cn(
                  "absolute inset-y-0 start-0 bg-accent",
                  holding ? "w-full transition-[width] duration-1000 ease-linear" : "w-0",
                )}
              />
              <span className="relative">{gt`Snooze ${{ minutes: snoozeMinutes }} min`}</span>
              <Kbd className="relative">{gt`hold Esc`}</Kbd>
            </Button>
            <Button size="sm" variant="ghost-muted" onClick={stopWatching}>
              {gt`Stop watching`}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
