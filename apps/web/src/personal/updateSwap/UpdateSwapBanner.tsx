import { useGT } from "gt-react";
import { ArrowUpCircleIcon, HourglassIcon, XIcon } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";

import { Button } from "~/components/ui/button";
import { usePrimaryEnvironmentId } from "~/state/environments";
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
  const environmentId = usePrimaryEnvironmentId();
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [sawSwap, setSawSwap] = useState(false);
  const [updatedTo, setUpdatedTo] = useState(() => readSession(UPDATED_KEY));
  const [dismissedSha, setDismissedSha] = useState(() => readSession(DISMISSED_KEY));
  const [busy, setBusy] = useState(false);
  const view = bannerView({ status, sawSwap, updatedTo, dismissedSha });
  const delay = pollDelayMs(view);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the server's build slots, which change outside the app
  useEffect(() => {
    if (environmentId === null) return;
    let cancelled = false;
    let timer: number | undefined;
    const poll = () => {
      fetchUpdateStatus().then(
        (next) => {
          if (cancelled) return;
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
  }, [environmentId, delay]);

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
    setBusy(true);
    if (action === "swap") setSawSwap(true);
    postUpdateAction(action)
      .then(() => fetchUpdateStatus())
      .then(setStatus, () => undefined)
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
  const close = (onClick: () => void) => (
    <Button size="icon-xs" variant="ghost" aria-label={gt`Hide`} onClick={onClick}>
      <XIcon />
    </Button>
  );

  let label: string;
  let actions: ReactNode = null;
  switch (view.kind) {
    case "ready":
      label =
        view.runningTurns === 0
          ? gt`Update ready`
          : view.runningTurns === 1
            ? gt`Update ready · 1 agent running`
            : gt`Update ready · ${{ count: view.runningTurns }} agents running`;
      actions = (
        <>
          <Button size="xs" variant="outline" disabled={busy} onClick={() => act("swap")}>
            {view.runningTurns > 0 ? gt`Swap when they finish` : gt`Swap now`}
          </Button>
          {close(() => dismiss(view.sha))}
        </>
      );
      break;
    case "waiting":
      label =
        view.runningTurns === 1
          ? gt`Waiting for 1 agent…`
          : gt`Waiting for ${{ count: view.runningTurns }} agents…`;
      actions = (
        <Button size="xs" variant="ghost" onClick={() => act("cancel")}>
          {gt`Cancel`}
        </Button>
      );
      break;
    case "swapping":
      label = gt`Swapping…`;
      break;
    case "updated":
      label = gt`Updated to ${{ sha: shortSha(view.sha) }}`;
      break;
    case "failed":
      label = view.rolledBack ? gt`Swap failed, rolled back` : gt`Swap failed`;
      if (view.message !== null) label = `${label}: ${view.message}`;
      actions = close(() => act("cancel"));
      break;
  }

  return (
    <div
      role="status"
      data-testid="update-swap-banner"
      className={`pointer-events-auto fixed top-2 left-1/2 z-40 flex min-h-8 max-w-[min(28rem,calc(100vw-2rem))] -translate-x-1/2 items-center gap-2 rounded-lg border border-border bg-popover py-1 ps-3 ${actions === null ? "pe-3" : "pe-1"} text-xs text-popover-foreground shadow-md`}
    >
      {view.kind === "swapping" || view.kind === "waiting" ? (
        <HourglassIcon className="size-3.5 shrink-0 text-muted-foreground" />
      ) : (
        <ArrowUpCircleIcon className="size-3.5 shrink-0 text-muted-foreground" />
      )}
      <span className={view.kind === "failed" ? "line-clamp-2" : "whitespace-nowrap"}>{label}</span>
      {actions}
    </div>
  );
}
