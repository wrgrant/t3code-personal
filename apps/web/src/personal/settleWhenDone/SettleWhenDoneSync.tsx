import { useEffect } from "react";

import { usePrimaryEnvironmentId } from "~/state/environments";
import { refreshSettleWhenDone, useSettleWhenDoneStore } from "./settleWhenDoneStore";

/** How often an open window re-reads the server's list while something is armed. */
const POLL_MS = 5_000;

/**
 * Mounted once at the app root. The server watches armed threads and settles them; this keeps the
 * window's mirror current so the row mark clears once the server acts.
 */
export function SettleWhenDoneSync() {
  const environmentId = usePrimaryEnvironmentId();
  const anyArmed = useSettleWhenDoneStore((state) => Object.keys(state.armed).length > 0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the server's armed list, which changes without any client event
  useEffect(() => {
    if (environmentId === null) return;
    const refresh = () => void refreshSettleWhenDone(environmentId).catch(() => {});
    refresh();
    window.addEventListener("focus", refresh);
    const timer = anyArmed ? window.setInterval(refresh, POLL_MS) : undefined;
    return () => {
      window.removeEventListener("focus", refresh);
      window.clearInterval(timer);
    };
  }, [environmentId, anyArmed]);

  return null;
}
