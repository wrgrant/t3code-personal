import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ArrowUpCircleIcon, HourglassIcon, XIcon } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "~/state/environments";
import { personalServerCandidates } from "../environmentRequest";
import { useVoiceCallStore } from "../voice/voiceCallStore";
import { RunningAgentsMenu } from "./RunningAgentsMenu";
import {
  type BannerView,
  bannerView,
  fetchUpdateStatus,
  isSwapInFlight,
  pollDelayMs,
  postUpdateAction,
  shortSha,
  type UpdateStatus,
} from "./updateSwapState";

const UPDATED_KEY = "t3.personal.updateSwap.updatedTo";
const DISMISSED_KEY = "t3.personal.updateSwap.dismissed";
const UPDATED_SHOWN_MS = 6_000;

const readSession = (key: string): string | null => {
  try {
    return window.sessionStorage.getItem(key);
  } catch {
    return null;
  }
};
const writeSession = (key: string, value: string | null) => {
  try {
    if (value === null) window.sessionStorage.removeItem(key);
    else window.sessionStorage.setItem(key, value);
  } catch {
    // Private windows may refuse storage; the banner still works for this page.
  }
};

/**
 * Mounted once in `PersonalHost`. When the fork server has a newer build staged, offers one button
 * that swaps it in once agents are done, then reloads this window onto the new build.
 */
export function UpdateSwapBanner() {
  const primary = usePrimaryEnvironmentId();
  const connected = useConnectedEnvironmentIds();
  const candidatesKey = personalServerCandidates(primary, connected).join("\n");
  /** The environment whose fork server answered last; polled first, and the one a swap goes to. */
  const serverRef = useRef<EnvironmentId | null>(null);
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [sawSwap, setSawSwap] = useState(false);
  const [updatedTo, setUpdatedTo] = useState(() => readSession(UPDATED_KEY));
  const [dismissedSha, setDismissedSha] = useState(() => readSession(DISMISSED_KEY));
  const [busy, setBusy] = useState(false);
  const view = bannerView({ status, sawSwap, updatedTo, dismissedSha });
  const delay = pollDelayMs(view);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the server's build slots, which change outside the app
  useEffect(() => {
    const candidates = candidatesKey === "" ? [] : (candidatesKey.split("\n") as EnvironmentId[]);
    if (candidates.length === 0) return;
    let cancelled = false;
    let timer: number | undefined;
    const poll = () => {
      const last = serverRef.current;
      const ordered =
        last !== null && candidates.includes(last)
          ? [last, ...candidates.filter((id) => id !== last)]
          : candidates;
      fetchUpdateStatus(ordered).then(
        (answer) => {
          if (cancelled) return;
          // None answers while the fork server restarts; the banner says so if it saw the swap.
          if (answer === null) return setStatus(null);
          serverRef.current = answer.environmentId;
          const next = answer.body;
          setStatus(next);
          if (next.swap.state === "waiting" || next.swap.state === "swapping") setSawSwap(true);
        },
        // Unreachable while the server restarts, or a server without the fork's route.
        () => !cancelled && setStatus(null),
      );
      timer = window.setTimeout(poll, delay);
    };
    poll();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [candidatesKey, delay, serverRef]);

  const reloadTo = view.kind === "reload" ? view.sha : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reloads the window onto the build the server now runs
  useEffect(() => {
    if (reloadTo === null) return;
    writeSession(UPDATED_KEY, reloadTo);
    window.location.reload();
  }, [reloadTo]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the "Updated" note clears itself after a moment
  useEffect(() => {
    if (updatedTo === null) return;
    const timer = window.setTimeout(() => {
      writeSession(UPDATED_KEY, null);
      setUpdatedTo(null);
    }, UPDATED_SHOWN_MS);
    return () => window.clearTimeout(timer);
  }, [updatedTo]);

  const act = (action: "swap" | "cancel") => {
    const server = serverRef.current;
    if (server === null) return;
    setBusy(true);
    if (action === "swap") setSawSwap(true);
    postUpdateAction(server, action)
      .then(() => fetchUpdateStatus([server]))
      .then(
        (answer) => answer !== null && setStatus(answer.body),
        () => undefined,
      )
      .finally(() => setBusy(false));
  };
  const dismiss = (sha: string) => {
    writeSession(DISMISSED_KEY, sha);
    setDismissedSha(sha);
  };

  if (view.kind === "hidden" || view.kind === "reload") return null;
  return <BannerBody view={view} busy={busy || isSwapInFlight(view)} act={act} dismiss={dismiss} />;
}

function BannerBody({
  view,
  busy,
  act,
  dismiss,
}: {
  view: Exclude<BannerView, { kind: "hidden" } | { kind: "reload" }>;
  busy: boolean;
  act: (action: "swap" | "cancel") => void;
  dismiss: (sha: string) => void;
}) {
  const gt = useGT();
  // A call's pill holds the same spot under the thread header, so the banner sits below it.
  const belowCallPill = useVoiceCallStore((state) => state.inlineBars > 0);
  const close = (onClick: () => void) => (
    <Button size="icon-xs" variant="ghost" aria-label={gt`Hide`} onClick={onClick}>
      <XIcon />
    </Button>
  );

  let label: ReactNode;
  let actions: ReactNode = null;
  switch (view.kind) {
    case "ready":
      label =
        view.runningTurns === 0 ? (
          gt`Update ready`
        ) : (
          <>
            {gt`Update ready`} ·{" "}
            <RunningAgentsMenu
              label={
                view.runningTurns === 1
                  ? gt`1 agent running`
                  : gt`${{ count: view.runningTurns }} agents running`
              }
            />{" "}
            · {view.runningTurns === 1 ? gt`it'll resume` : gt`they'll resume`}
          </>
        );
      actions = (
        <>
          <Button size="xs" variant="outline" disabled={busy} onClick={() => act("swap")}>
            {gt`Swap now`}
          </Button>
          {close(() => dismiss(view.sha))}
        </>
      );
      break;
    case "swapping":
      label = gt`Swapping…`;
      break;
    case "updated":
      label = gt`Updated to ${{ sha: shortSha(view.sha) }}`;
      break;
    case "failed": {
      const failed = view.rolledBack ? gt`Swap failed, rolled back` : gt`Swap failed`;
      label = view.message === null ? failed : `${failed}: ${view.message}`;
      actions = close(() => act("cancel"));
      break;
    }
  }

  return (
    <div
      role="status"
      data-testid="update-swap-banner"
      className={`pointer-events-auto fixed ${belowCallPill ? "top-[calc(var(--workspace-topbar-height,3rem)+3.75rem)]" : "top-[calc(var(--workspace-topbar-height,3rem)+0.5rem)]"} [-webkit-app-region:no-drag] left-1/2 z-40 flex min-h-8 max-w-[min(28rem,calc(100vw-2rem))] -translate-x-1/2 items-center gap-2 rounded-lg border border-border bg-popover py-1 ps-3 ${actions === null ? "pe-3" : "pe-1"} text-xs text-popover-foreground shadow-md`}
    >
      {view.kind === "swapping" ? (
        <HourglassIcon className="size-3.5 shrink-0 text-muted-foreground" />
      ) : (
        <ArrowUpCircleIcon className="size-3.5 shrink-0 text-muted-foreground" />
      )}
      <span className={view.kind === "failed" ? "line-clamp-2" : "whitespace-nowrap"}>{label}</span>
      {actions}
    </div>
  );
}
