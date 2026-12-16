import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { splitAgentThreads } from "@t3tools/shared/personal/agentRows";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useEffect, useMemo } from "react";
import { AppState } from "react-native";

import { scopedThreadKey } from "../../lib/scopedEntities";
import { connectedEnvironmentIdsAtom } from "../../state/presentation";
import { SEARCHING_AGENTS } from "./AgentsSection";
import { refreshAgentRoles, refreshAgentWakes, useAgentRoles } from "./agentRolesStore";

/** Roles rarely change, and wakes are minutes apart: a slow poll, and a refresh on foreground. */
const POLL_MS = 60_000;

function usePoll(key: string, refresh: (keys: ReadonlyArray<string>) => void) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls fork-only routes, which have no push channel
  useEffect(() => {
    if (key === "") return;
    const keys = key.split("\n");
    const run = () => refresh(keys);
    run();
    const timer = setInterval(() => {
      if (AppState.currentState === "active") run();
    }, POLL_MS);
    const subscription = AppState.addEventListener("change", (next) => {
      if (next === "active") run();
    });
    return () => {
      clearInterval(timer);
      subscription.remove();
    };
  }, [key, refresh]);
}

const refreshRoles = (environmentIds: ReadonlyArray<string>) => {
  for (const environmentId of environmentIds) {
    void refreshAgentRoles(environmentId as EnvironmentId);
  }
};

const refreshWakes = (refs: ReadonlyArray<string>) => {
  for (const ref of refs) {
    const [environmentId, threadId] = ref.split("\t") as [EnvironmentId, ThreadId];
    void refreshAgentWakes(environmentId, threadId).catch(() => undefined);
  }
};

/**
 * The phone's thread list, split like the desktop sidebar: threads with an agent role (from the
 * server's `/api/personal/agent-roles`) leave the list for the Agents section. While a search runs
 * they stay in the list, so search still finds them.
 */
export function useAgentSplit<T extends EnvironmentThreadShell>(
  threads: ReadonlyArray<T>,
  searchQuery: string,
) {
  const environmentIds = useAtomValue(connectedEnvironmentIdsAtom);
  usePoll(environmentIds.join("\n"), refreshRoles);
  const roles = useAgentRoles();
  const searching = searchQuery.trim().length > 0;
  const split = useMemo(
    () =>
      splitAgentThreads({
        threads,
        roleOf: (thread) => roles[scopedThreadKey(thread.environmentId, thread.id)],
        searching,
      }),
    [threads, roles, searching],
  );
  usePoll(
    split.agents.map(({ thread }) => `${thread.environmentId}\t${thread.id}`).join("\n"),
    refreshWakes,
  );
  // The shelf reads every agent itself (`AgentsSection`); this only says whether a search hides it.
  return { threads: split.threads, agents: searching ? SEARCHING_AGENTS : split.agents };
}
