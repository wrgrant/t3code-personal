import { useEffect } from "react";

import { usePrimaryEnvironmentId } from "~/state/environments";
import { refreshWatch, useWatchStore } from "./watchStore";

/** How often an open window re-reads the server's list while something is watched. */
const POLL_MS = 5_000;

/**
 * Mounted once at the app root. Keeps the window's mirror of watched threads current, so a watch
 * set in another window appears and one the server cleared on settle goes away.
 */
export function WatchSync() {
  const environmentId = usePrimaryEnvironmentId();
  const anyWatched = useWatchStore((state) => Object.keys(state.watched).length > 0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the server's watched list, which changes without any client event
  useEffect(() => {
    if (environmentId === null) return;
    const refresh = () => void refreshWatch(environmentId).catch(() => {});
    refresh();
    window.addEventListener("focus", refresh);
    const timer = anyWatched ? window.setInterval(refresh, POLL_MS) : undefined;
    return () => {
      window.removeEventListener("focus", refresh);
      window.clearInterval(timer);
    };
  }, [environmentId, anyWatched]);

  return null;
}
