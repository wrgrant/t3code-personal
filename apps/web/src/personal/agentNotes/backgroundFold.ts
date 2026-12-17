import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import type { RunId } from "@t3tools/contracts";
import { msg } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";

import type { TimelineEntry } from "~/session-logic";
import { notificationMessageId, serverNoticeKind } from "./agentNotes";

/** Agent threads whose background turns fold whole (the design's David pilot). */
export const BACKGROUND_FOLD_SOULS: ReadonlySet<string> = new Set(["david"]);

/**
 * Runs only agents, automations, a work-item wake or a restart notice spoke into. A run William or
 * a guest spoke into (even a steer) stays his, as does one a wake carrying his card answer started
 * (`answerWakeIds`; while unknown, no wake run folds), and one he sent himself from the CLI
 * (`williamMessageIds`, `t3 thread send --author william`). Trusted authorship and ids, never text.
 */
export function backgroundRunIds(
  entries: ReadonlyArray<TimelineEntry>,
  answerWakeIds?: ReadonlySet<string>,
  williamMessageIds?: ReadonlySet<string>,
): ReadonlySet<RunId> {
  const background = new Set<RunId>();
  const human = new Set<RunId>();
  for (const entry of entries) {
    if (entry.kind === "work" && entry.entry.itemType === "notification") {
      const runId = entry.entry.runId;
      if (runId == null) continue;
      const messageId = notificationMessageId(entry.entry.id);
      const notice = serverNoticeKind(messageId);
      const source = entry.entry.projectedItem?.item;
      if (notice === null || source?.type !== "notification" || source.source.kind !== "system") {
        continue;
      }
      if (notice === "restart" || (answerWakeIds !== undefined && !answerWakeIds.has(messageId!))) {
        background.add(runId);
      } else {
        human.add(runId);
      }
      continue;
    }
    if (entry.kind !== "message" || entry.message.role !== "user") continue;
    const runId = entry.message.runId;
    if (runId === null) continue;
    const { attribution } = resolveUserMessagePresentation(entry.message);
    if (
      attribution === null ||
      attribution === "guest" ||
      williamMessageIds?.has(entry.message.id) === true
    ) {
      human.add(runId);
    } else {
      background.add(runId);
    }
  }
  for (const runId of human) background.delete(runId);
  return background;
}

/**
 * The fold row's label: upstream's for any turn, "Background · worked for 2m" for one background
 * work started. `MessagesTimeline.logic.ts` passes every turn fold's label through here.
 */
export function personalBackgroundFoldLabel(
  label: string,
  background: boolean | undefined,
  resolve: MessageResolver,
): string {
  if (background !== true) return label;
  return `${resolve(msg("Background"))} · ${label.charAt(0).toLowerCase()}${label.slice(1)}`;
}
