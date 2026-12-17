import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import type { RunId } from "@t3tools/contracts";
import { useEffect } from "react";

import type { TimelineEntry } from "~/session-logic";
import { useAgentRolesStore } from "../agents/agentRolesStore";
import { loadThreadNotes, threadNotesKey, useAgentNotesStore } from "./agentNotesStore";
import { BACKGROUND_FOLD_SOULS, backgroundRunIds } from "./backgroundFold";

const NONE: ReadonlySet<RunId> = new Set();

/**
 * The runs `MessagesTimeline` folds whole, answer included, in an agent thread that folds its
 * background turns; none elsewhere. Failures, cards and William's own messages never fold, nor
 * does a run started by a wake carrying his card answer (the notes route names those).
 */
export function useBackgroundRunIds(
  threadKey: string,
  entries: ReadonlyArray<TimelineEntry>,
): ReadonlySet<RunId> {
  const folds = useAgentRolesStore((state) => {
    const slug = state.souls[threadKey]?.slug;
    return slug !== undefined && BACKGROUND_FOLD_SOULS.has(slug);
  });
  const threadRef = parseScopedThreadKey(threadKey);
  const environmentId = threadRef?.environmentId ?? null;
  const threadId = threadRef?.threadId ?? null;
  const notesKey =
    environmentId === null || threadId === null ? null : threadNotesKey(environmentId, threadId);
  const answerWakeIds = useAgentNotesStore((state) =>
    notesKey === null ? undefined : state.threads[notesKey]?.answerWakeIds,
  );
  const williamMessageIds = useAgentNotesStore((state) =>
    notesKey === null ? undefined : state.threads[notesKey]?.williamMessageIds,
  );
  const loaded = useAgentNotesStore(
    (state) => notesKey !== null && state.threads[notesKey]?.fetchedAt != null,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- which wakes carried William's answer comes from the server's notes route
  useEffect(() => {
    if (!folds || loaded || environmentId === null || threadId === null) return;
    void loadThreadNotes(environmentId, threadId);
  }, [folds, loaded, environmentId, threadId]);
  return folds ? backgroundRunIds(entries, answerWakeIds, williamMessageIds) : NONE;
}
