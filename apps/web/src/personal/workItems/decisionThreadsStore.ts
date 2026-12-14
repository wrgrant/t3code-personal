import type { EnvironmentId } from "@t3tools/contracts";
import { useEffect } from "react";
import { create } from "zustand";

import { useConnectedEnvironmentIds } from "~/state/environments";
import { requestEnvironmentRoute } from "../environmentRequest";

const ROUTE = "/api/personal/work-items/open-cards";
const POLL_MS = 15_000;

interface DecisionThreadsState {
  /** Each environment's threads with an open decision card. */
  readonly byEnvironment: Readonly<Record<string, ReadonlyArray<string>>>;
}

/**
 * Threads with an open work-item card, for the sidebar's needs-you icon. The server keeps cards out
 * of the thread shell (so notifications and the phone stay quiet), so this is read apart.
 */
export const useDecisionThreadsStore = create<DecisionThreadsState>()(() => ({
  byEnvironment: {},
}));

export function setDecisionCardThreads(environmentId: string, threadIds: ReadonlyArray<string>) {
  useDecisionThreadsStore.setState((state) => {
    const previous = state.byEnvironment[environmentId] ?? [];
    const same =
      previous.length === threadIds.length && previous.every((id, i) => id === threadIds[i]);
    return same ? state : { byEnvironment: { ...state.byEnvironment, [environmentId]: threadIds } };
  });
}

/** Every card thread as a scoped thread key (`<environment>:<thread>`). */
export function decisionCardThreadKeys(
  byEnvironment: DecisionThreadsState["byEnvironment"],
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const [environmentId, threadIds] of Object.entries(byEnvironment)) {
    for (const threadId of threadIds) keys.add(`${environmentId}:${threadId}`);
  }
  return keys;
}

/** Whether the thread has an open decision card. */
export const useHasDecisionCard = (environmentId: string, threadId: string) =>
  useDecisionThreadsStore(
    (state) => state.byEnvironment[environmentId]?.includes(threadId) === true,
  );

/** The card threads of every environment, for a collapsed group's most urgent status. */
export const useDecisionCardThreadKeys = () =>
  decisionCardThreadKeys(useDecisionThreadsStore((state) => state.byEnvironment));

async function refresh(environmentIds: ReadonlyArray<EnvironmentId>) {
  await Promise.all(
    environmentIds.map((environmentId) =>
      requestEnvironmentRoute(environmentId, ROUTE).then(
        (body) => {
          const threadIds = (body as { threadIds?: unknown } | null)?.threadIds;
          if (Array.isArray(threadIds)) {
            setDecisionCardThreads(
              environmentId,
              threadIds.filter((id): id is string => typeof id === "string"),
            );
          }
        },
        // A server without the fork's route, or offline: keep what was shown.
        () => undefined,
      ),
    ),
  );
}

/** Polls every connected server's card threads while the window is visible; mounted by `PersonalHost`. */
export function DecisionThreadsSync() {
  const connected = useConnectedEnvironmentIds();
  const key = [...connected].join("\n");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a poll of the fork-only open-cards route, which has no push channel
  useEffect(() => {
    const ids = key === "" ? [] : (key.split("\n") as EnvironmentId[]);
    if (ids.length === 0) return;
    void refresh(ids);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh(ids);
    }, POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh(ids);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [key]);
  return null;
}
