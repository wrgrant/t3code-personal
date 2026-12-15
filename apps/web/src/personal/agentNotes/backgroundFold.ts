import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import type { RunId } from "@t3tools/contracts";
import { msg } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";

import type { TimelineEntry } from "~/session-logic";

/** Agent threads whose background turns fold whole (the design's David pilot). */
export const BACKGROUND_FOLD_SOULS: ReadonlySet<string> = new Set(["david"]);

/**
 * The runs background work started: every user message in the run came from an agent, T3 itself
 * (a work-item wake, a restart notice) or an automation. A run William or a guest spoke into,
 * even as a steer, is his and stays as it is. Read from trusted authorship, never message text.
 */
export function backgroundRunIds(entries: ReadonlyArray<TimelineEntry>): ReadonlySet<RunId> {
  const background = new Set<RunId>();
  const human = new Set<RunId>();
  for (const entry of entries) {
    if (entry.kind !== "message" || entry.message.role !== "user") continue;
    const runId = entry.message.runId;
    if (runId === null) continue;
    const { attribution } = resolveUserMessagePresentation(entry.message);
    if (attribution === null || attribution === "guest") human.add(runId);
    else background.add(runId);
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
