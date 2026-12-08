import type { EnvironmentId } from "@t3tools/contracts";
import { useEffect } from "react";

import { useConnectedEnvironmentIds } from "~/state/environments";
import { refreshAgentRoles } from "./agentRolesStore";

/** Roles rarely change; another window's change shows on focus or within this interval. */
const POLL_MS = 60_000;

/** Mounted once at the app root. Keeps the window's mirror of agent roles current. */
export function AgentRolesSync() {
  const environmentIdsKey = useConnectedEnvironmentIds().join("\n");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the server's agent roles, which change without any client event
  useEffect(() => {
    if (environmentIdsKey === "") return;
    const environmentIds = environmentIdsKey.split("\n") as EnvironmentId[];
    const refresh = () => {
      for (const environmentId of environmentIds) {
        void refreshAgentRoles(environmentId).catch(() => {});
      }
    };
    refresh();
    window.addEventListener("focus", refresh);
    const timer = window.setInterval(refresh, POLL_MS);
    return () => {
      window.removeEventListener("focus", refresh);
      window.clearInterval(timer);
    };
  }, [environmentIdsKey]);

  return null;
}
