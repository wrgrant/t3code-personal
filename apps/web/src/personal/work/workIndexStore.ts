import type { EnvironmentId } from "@t3tools/contracts";
import { useEffect } from "react";
import { create } from "zustand";

import { useConnectedEnvironmentIds } from "~/state/environments";
import { WORK_INDEX_ROUTE as ROUTE } from "@t3tools/shared/personal/workSearch";

import { requestEnvironmentRoute } from "../environmentRequest";
import type { WorkIndex } from "./workSearch";

const POLL_MS = 15_000;

interface WorkIndexState {
  readonly indexes: ReadonlyArray<WorkIndex>;
  /** False until every connected server has answered or failed once. */
  readonly loaded: boolean;
}

/** Every server's work items, shared by the Work page and Cmd+K. */
export const useWorkIndexStore = create<WorkIndexState>()(() => ({ indexes: [], loaded: false }));

/** Asks every connected server; one without the fork's route, or offline, is skipped. */
export async function refreshWorkIndex(environmentIds: ReadonlyArray<EnvironmentId>) {
  const answers = await Promise.all(
    environmentIds.map((environmentId) =>
      requestEnvironmentRoute(environmentId, ROUTE).then(
        (body): WorkIndex | null => {
          const answer = body as Partial<Omit<WorkIndex, "environmentId">> | null;
          if (!Array.isArray(answer?.items)) return null;
          return { environmentId, items: answer.items, threads: answer.threads ?? {} };
        },
        () => null,
      ),
    ),
  );
  useWorkIndexStore.setState({
    indexes: answers.filter((answer) => answer !== null),
    loaded: true,
  });
}

/**
 * Keeps the index current while the caller is mounted: the Work page, or the open palette.
 * Items change mid-turn and there is no push channel, so it polls while the window is visible.
 */
export function useWorkIndexPoll(): void {
  const connected = useConnectedEnvironmentIds();
  const key = [...connected].join("\n");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a poll of the fork-only work items route, which has no push channel, held while the page or palette is open
  useEffect(() => {
    const ids = key === "" ? [] : (key.split("\n") as EnvironmentId[]);
    if (ids.length === 0) return;
    void refreshWorkIndex(ids);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refreshWorkIndex(ids);
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [key]);
}
