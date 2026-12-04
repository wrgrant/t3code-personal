import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEffect } from "react";

import { resolveSidebarRowStatus } from "~/components/Sidebar.logic";
import { toastManager } from "~/components/ui/toast";
import { useThreadActions } from "~/hooks/useThreadActions";
import { useThreadShell } from "~/state/entities";
import {
  disarmSettleWhenDone,
  isSettleWhenDoneArmed,
  isRunning,
  markSettleWhenDoneRunSeen,
  settleDecision,
  useSettleWhenDoneStore,
} from "./settleWhenDoneStore";

/** Mounted once at the app root: watches each armed thread until its run ends. */
export function SettleWhenDoneHost() {
  const armed = useSettleWhenDoneStore((state) => state.armed);
  return Object.keys(armed).map((key) => {
    const threadRef = parseScopedThreadKey(key);
    return threadRef ? (
      <ArmedThreadWatcher key={key} threadKey={key} threadRef={threadRef} />
    ) : null;
  });
}

function ArmedThreadWatcher(props: { threadKey: string; threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const shell = useThreadShell(props.threadRef);
  const sawRun = useSettleWhenDoneStore((state) => state.armed[props.threadKey]?.sawRun ?? false);
  const { settleThread } = useThreadActions();
  const status = shell ? resolveSidebarRowStatus(shell) : null;
  const decision =
    shell === null || status === null
      ? "wait"
      : shell.settledOverride === "settled"
        ? "release"
        : settleDecision({ status, sawRun, latestRunStatus: shell.latestRun?.status ?? null });
  const running = status !== null && isRunning(status);
  const title = shell?.title ?? "";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records, in the persisted store, that the server reported this thread running
  useEffect(() => {
    if (running) markSettleWhenDoneRunSeen(props.threadKey);
  }, [running, props.threadKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sends the settle command or a toast once the server reports the run ended
  useEffect(() => {
    // Acts once: the first run disarms, so a re-run before unmount finds nothing armed.
    if (decision === "wait" || !isSettleWhenDoneArmed(props.threadKey)) return;
    disarmSettleWhenDone(props.threadKey);
    if (decision === "settle") {
      void settleThread(props.threadRef);
      return;
    }
    if (shell?.settledOverride !== "settled") {
      toastManager.add({
        type: "info",
        title: gt`Left in your inbox: it needs you`,
        description: title,
      });
    }
  }, [decision, gt, props.threadKey, props.threadRef, settleThread, shell?.settledOverride, title]);

  return null;
}
