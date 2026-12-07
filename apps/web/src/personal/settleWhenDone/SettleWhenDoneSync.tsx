import type { EnvironmentId } from "@t3tools/contracts";
import { useEffect } from "react";

import { useConnectedEnvironmentIds } from "~/state/environments";
import { refreshSettleWhenDone, useSettleWhenDoneStore } from "./settleWhenDoneStore";

/** How often an open window re-reads the server's list while something is armed. */
const POLL_MS = 5_000;

/**
 * Mounted once at the app root. The server watches armed threads and settles them; this keeps the
 * window's mirror current so the row mark clears once the server acts.
 */
export function SettleWhenDoneSync() {
  // Each connected environment's own server watches its threads; the window may have no local one.
  const environmentIdsKey = useConnectedEnvironmentIds().join("\n");
  const anyArmed = useSettleWhenDoneStore((state) => Object.keys(state.armed).length > 0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the server's armed list, which changes without any client event
  useEffect(() => {
    if (environmentIdsKey === "") return;
    const environmentIds = environmentIdsKey.split("\n") as EnvironmentId[];
    const refresh = () => {
      for (const environmentId of environmentIds) {
        void refreshSettleWhenDone(environmentId).catch(() => {});
      }
    };
    refresh();
    window.addEventListener("focus", refresh);
    const timer = anyArmed ? window.setInterval(refresh, POLL_MS) : undefined;
    return () => {
      window.removeEventListener("focus", refresh);
      window.clearInterval(timer);
    };
  }, [environmentIdsKey, anyArmed]);

  return null;
}
