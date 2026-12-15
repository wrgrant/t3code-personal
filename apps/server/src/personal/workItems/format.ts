import type { WorkItemWakeReason } from "./schemas.ts";

import { EVENT_HINT, EVENT_LABEL, itemEventOf } from "./eventRules.ts";
import type { AgentNote, WorkItem } from "./WorkItemStore.ts";

/** A wake about an item; routine notes render apart (`formatNoteDigest`). */
export type ItemWakeReason = Exclude<WorkItemWakeReason, { readonly kind: "note" }>;

const linkParts = (item: WorkItem): string[] => [
  ...(item.links.prUrl ? [`PR ${item.links.prUrl}`] : []),
  ...(item.links.workerThreadId ? [`worker thread ${item.links.workerThreadId}`] : []),
  ...(item.links.urls ?? []),
];

/** `W2 [blocked] Ship the login fix · PR https://…` */
const formatItemLine = (item: WorkItem): string =>
  [`${item.ref} [${item.status}] ${item.title}`, ...linkParts(item)].join(" · ");

const MAX_EXTRA_CHARS = 2_000;

/**
 * The state of play added to every turn: open items, what waits on William, and what closed since
 * the last turn. `undefined` when there is nothing to say.
 */
export const formatTurnBlock = (input: {
  readonly open: ReadonlyArray<WorkItem>;
  readonly closed: ReadonlyArray<WorkItem>;
  readonly extra?: string | undefined;
}): string | undefined => {
  const extra = input.extra?.trim().slice(0, MAX_EXTRA_CHARS) ?? "";
  if (input.open.length === 0 && input.closed.length === 0 && extra === "") return undefined;
  const lines: string[] = [];
  if (input.open.length > 0 || input.closed.length > 0) {
    lines.push("Work items (yours to keep current with item_add / item_update):");
    for (const item of input.open) lines.push(`- ${formatItemLine(item)}`);
    const waiting = input.open.filter((item) => item.status === "waiting on William");
    if (waiting.length > 0) {
      lines.push(`Waiting on William: ${waiting.map((item) => item.ref).join(", ")}`);
    }
    if (input.closed.length > 0) {
      lines.push(
        `Closed since last turn: ${input.closed.map((item) => `${item.ref} ${item.status}`).join(", ")}`,
      );
    }
  }
  if (extra !== "") lines.push(extra);
  return `<state-of-play>\n${lines.join("\n")}\n</state-of-play>`;
};

type Wake = { readonly item: WorkItem; readonly reason: ItemWakeReason };

/** `Assigned W2 Ship the login fix`, `Worker finished W3 …`: the event, the item, its title. */
export const formatWakeLine = ({ item, reason }: Wake): string => {
  const title = item.title.replace(/\s+/gu, " ");
  const shortTitle = title.length > 60 ? `${title.slice(0, 59)}…` : title;
  const event = itemEventOf(reason);
  const label =
    event !== undefined
      ? EVENT_LABEL[event]
      : reason.kind === "done"
        ? "Done"
        : reason.kind === "due"
          ? "Due"
          : "Assigned";
  const ref = reason.kind === "done" ? item.id : item.ref;
  return `${label} ${ref} ${shortTitle}${answerSuffix(item, reason)}`;
};

const ANSWER_LENGTH = 200;

/**
 * William's answer on a done or due wake, so the first wake after a card answer carries his words:
 * the requester's done wake, and the owner's revisit of an ask still waiting (after Later).
 */
const answerSuffix = (item: WorkItem, reason: ItemWakeReason) => {
  const current =
    reason.kind === "done" || (reason.kind === "due" && item.status === "waiting on William");
  if (item.answer === null || !current) return "";
  const words = Array.from(item.answer.text.replace(/\s+/gu, " ").trim());
  const quote =
    words.length > ANSWER_LENGTH
      ? `${words
          .slice(0, ANSWER_LENGTH - 1)
          .join("")
          .trimEnd()}…`
      : words.join("");
  return ` · William answered "${quote}"`;
};

/** One event wakes with one line; anything more gets a short digest. */
export const formatWakeDigest = (wakes: ReadonlyArray<Wake>): string => {
  const event = wakes.length === 1 ? itemEventOf(wakes[0]!.reason) : undefined;
  if (event !== undefined) return `${formatWakeLine(wakes[0]!)}. ${EVENT_HINT[event]}`;
  return [
    "Work item updates. Use item_list for details.",
    ...wakes.map((wake) => `- ${formatWakeLine(wake)}`),
  ].join("\n");
};

/** Notes a digest shows in full; the rest are counted and stay searchable. */
export const NOTE_DIGEST_SHOWN = 20;
const NOTE_CHARS = 600;

const noteLine = (note: AgentNote): string => {
  const text = note.text.replace(/\s+/gu, " ").trim();
  const cut = text.length > NOTE_CHARS ? `${text.slice(0, NOTE_CHARS - 1)}…` : text;
  const from = note.senderThreadId === null ? "" : `[from thread ${note.senderThreadId}] `;
  return `- ${from}${cut}`;
};

/** Routine agent notes batched into one message: the first few in full, then a count. */
export const formatNoteDigest = (notes: ReadonlyArray<AgentNote>): string => {
  const shown = notes.slice(0, NOTE_DIGEST_SHOWN);
  const more = notes.length - shown.length;
  return [
    `Agent notes, batched (${notes.length}). item_list with \`query\` searches every note in full.`,
    ...shown.map(noteLine),
    ...(more > 0 ? [`+${more} more`] : []),
  ].join("\n");
};
