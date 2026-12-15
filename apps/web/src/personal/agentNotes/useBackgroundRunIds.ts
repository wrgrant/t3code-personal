import type { RunId } from "@t3tools/contracts";

import type { TimelineEntry } from "~/session-logic";
import { useAgentRolesStore } from "../agents/agentRolesStore";
import { BACKGROUND_FOLD_SOULS, backgroundRunIds } from "./backgroundFold";

const NONE: ReadonlySet<RunId> = new Set();

/**
 * The runs `MessagesTimeline` folds whole, answer included, in an agent thread that folds its
 * background turns; none elsewhere. Failures, cards and William's own messages never fold.
 */
export function useBackgroundRunIds(
  threadKey: string,
  entries: ReadonlyArray<TimelineEntry>,
): ReadonlySet<RunId> {
  const folds = useAgentRolesStore((state) => {
    const slug = state.souls[threadKey]?.slug;
    return slug !== undefined && BACKGROUND_FOLD_SOULS.has(slug);
  });
  return folds ? backgroundRunIds(entries) : NONE;
}
