import type { WorkItemWakeReason } from "./schemas.ts";

import { EVENT_HINT, EVENT_LABEL, itemEventOf } from "./eventRules.ts";
import { describeNextAction } from "./rules.ts";
import type { AskState } from "./answerable.ts";
import type { AgentNote, WorkItem } from "./WorkItemStore.ts";

/** A wake about an item; routine notes render apart (`formatNoteDigest`). */
export type ItemWakeReason = Exclude<WorkItemWakeReason, { readonly kind: "note" }>;

const linkParts = (item: WorkItem): string[] => [
  ...(item.links.prUrl ? [`PR ${item.links.prUrl}`] : []),
  ...(item.links.workerThreadId ? [`worker thread ${item.links.workerThreadId}`] : []),
  ...(item.links.urls ?? []),
];

const nextPart = (item: WorkItem, open: ReadonlyArray<WorkItem>): string[] => {
  const next = item.nextAction;
  if (next === null) return [];
  const linked = "item" in next ? open.find((other) => other.id === next.item) : undefined;
  return [
    `next: ${linked === undefined ? describeNextAction(item) : `${linked.ref} ${linked.title}`}`,
  ];
};

const vaultPart = (item: WorkItem): string[] =>
  item.vaultRefs.length === 0
    ? []
    : [`vault: ${item.vaultRefs.map((ref) => `${ref.kind} ${ref.ref}`).join(", ")}`];

const deadlinePart = (item: WorkItem): string[] =>
  item.deadline === null ? [] : [`deadline ${item.deadline}`];

const blockedPart = (item: WorkItem): string[] => {
  if (item.status !== "blocked") return [];
  if (item.blockedOn.length === 0) return ["blocked on: not given (add blockedOn)"];
  return [
    `blocked on: ${item.blockedOn
      .map(
        (dep) =>
          `${dep.kind} ${dep.ref}${dep.expect === undefined ? "" : ` for ${dep.expect}`}${dep.resolvedAt === undefined ? "" : " (done)"}`,
      )
      .join(", ")}`,
  ];
};

/** `W2 [blocked] Ship the login fix · blocked on: item wi_… · PR https://…` */
const formatItemLine = (item: WorkItem, open: ReadonlyArray<WorkItem> = []): string =>
  [
    `${item.ref} [${item.status}] ${item.title}`,
    ...nextPart(item, open),
    ...blockedPart(item),
    ...deadlinePart(item),
    ...vaultPart(item),
    ...linkParts(item),
  ].join(" · ");

const MAX_EXTRA_CHARS = 2_000;

/**
 * The state of play added to every turn: open items, what waits on William, and what closed since
 * the last turn. `undefined` when there is nothing to say.
 */
export const formatTurnBlock = (input: {
  readonly open: ReadonlyArray<WorkItem>;
  readonly closed: ReadonlyArray<WorkItem>;
  readonly extra?: string | undefined;
  /** Each waiting item's place in the answerable view (`answerable.ts`), when known. */
  readonly asks?: ReadonlyMap<string, AskState> | undefined;
}): string | undefined => {
  const extra = input.extra?.trim().slice(0, MAX_EXTRA_CHARS) ?? "";
  if (input.open.length === 0 && input.closed.length === 0 && extra === "") return undefined;
  const lines: string[] = [];
  if (input.open.length > 0 || input.closed.length > 0) {
    lines.push("Work items (yours to keep current with item_add / item_update):");
    for (const item of input.open) lines.push(`- ${formatItemLine(item, input.open)}`);
    const waiting = input.open.filter((item) => item.status === "waiting on William");
    if (waiting.length > 0) lines.push(waitingLine(waiting, input.asks));
    if (input.closed.length > 0) {
      lines.push(
        `Closed since last turn: ${input.closed.map((item) => `${item.ref} ${item.status}`).join(", ")}`,
      );
    }
  }
  if (extra !== "") lines.push(extra);
  return `<state-of-play>\n${lines.join("\n")}\n</state-of-play>`;
};

type Wake = {
  readonly item: WorkItem;
  readonly reason: ItemWakeReason;
  /** On a handback: the receiving thread's items still blocked on it. */
  readonly dependents?: ReadonlyArray<string>;
  /** On a late answer: the replaced card's revision and question, and William's answer to it. */
  readonly late?: { readonly revision: number; readonly question: string; readonly answer: string };
};

/** `Assigned W2 Ship the login fix`, `Worker finished W3 …`: the event, the item, its title. */
export const formatWakeLine = ({ item, reason, dependents, late }: Wake): string => {
  const title = item.title.replace(/\s+/gu, " ");
  const shortTitle = title.length > 60 ? `${title.slice(0, 59)}…` : title;
  const event = itemEventOf(reason);
  const label =
    event !== undefined
      ? EVENT_LABEL[event]
      : reason.kind === "dropped"
        ? "Dropped"
        : reason.kind === "late_answer"
          ? "Late answer"
          : reason.kind === "done"
            ? "Done"
            : reason.kind === "due"
              ? "Due"
              : "Assigned";
  const ref = reason.kind === "done" || reason.kind === "dropped" ? item.id : item.ref;
  return `${label} ${ref} ${shortTitle}${answerSuffix(item, reason)}${handbackSuffix(item, reason, dependents)}${checkSuffix(item, reason)}${nextSuffix(item, reason)}${lateSuffix(late)}`;
};

/** William's answer to a replaced card: for what that card asked, never the current one. */
const lateSuffix = (late: Wake["late"]) =>
  late === undefined
    ? ""
    : ` · William answered the card it replaced (revision ${late.revision}, "${clip(late.question)}"): "${clip(late.answer)}" · that answer covers that earlier ask only and approves nothing on the current card, which still needs his answer`;

/** A drop is a handback, not a result: why, what of yours still waits on it, and what to do. */
const handbackSuffix = (
  item: WorkItem,
  reason: WorkItemWakeReason,
  dependents: ReadonlyArray<string> | undefined,
) => {
  if (reason.kind === "done") return provenSuffix(item);
  if (reason.kind !== "dropped") return "";
  const why = item.result === null ? "no reason given" : clip(item.result.text);
  const waiting =
    dependents === undefined || dependents.length === 0
      ? ""
      : ` · your ${dependents.join(", ")} stays blocked on it`;
  return ` · reason: ${why}${waiting} · handed back to replan, not done`;
};

/** What the close proved, as the owner recorded it: only that scope, never more. */
const provenSuffix = (item: WorkItem) => {
  const result = item.result;
  if (result === null || item.answer !== null) return "";
  const scope = result.proven === undefined ? "" : `${result.proven}: `;
  const evidence = result.evidence === undefined ? "" : ` (evidence: ${clip(result.evidence)})`;
  return ` · ${scope}${clip(result.text)}${evidence}`;
};

/**
 * What William can answer now, and privately for the owner, what he can't: deferred by a wake, or
 * awaiting the owner's repair (no current card).
 */
const waitingLine = (
  waiting: ReadonlyArray<WorkItem>,
  asks: ReadonlyMap<string, AskState> | undefined,
) => {
  const refs = (state: AskState) =>
    waiting
      .filter((item) => (asks?.get(item.id) ?? "answerable") === state)
      .map((item) => item.ref);
  const parts = [
    `Waiting on William: ${refs("answerable").join(", ") || "none he can answer now"}`,
  ];
  const deferred = refs("deferred");
  if (deferred.length > 0) parts.push(`deferred until their wake: ${deferred.join(", ")}`);
  const repair = refs("repair");
  if (repair.length > 0) {
    parts.push(
      `no current card, so William can't see them (re-ask with t3_request_decision or move them on): ${repair.join(", ")}`,
    );
  }
  return parts.join(" · ");
};

/** The owner's next step rides on each wake about its open item, so a handoff carries it. */
const nextSuffix = (item: WorkItem, reason: WorkItemWakeReason) => {
  if (reason.kind === "done" || reason.kind === "dropped") return "";
  const next = describeNextAction(item);
  return next === undefined || next === item.title ? "" : ` · next: ${clip(next)}`;
};

/** A blocked item's check: what it waits on, so the owner knows what to look at. */
const checkSuffix = (item: WorkItem, reason: WorkItemWakeReason) => {
  if (reason.kind === "due" && item.status === "waiting on William") {
    return " · recheck: verify against live state (the actual system/service, recent thread/worker activity, or current files) first; never re-ask from an old item note alone; if already done, update the item and move on without raising a card, otherwise re-ask on a current card (t3_request_decision)";
  }
  if (reason.kind !== "due" || item.status !== "blocked" || item.blockedOn.length === 0) return "";
  const waits = item.blockedOn
    .filter((dep) => dep.resolvedAt === undefined)
    .map((dep) => `${dep.ref}${dep.expect === undefined ? "" : ` for ${dep.expect}`}`);
  const deadline = item.deadline === null ? "" : ` · deadline ${item.deadline}`;
  return waits.length === 0 ? deadline : ` · check: ${waits.join("; ")}${deadline}`;
};

const clip = (text: string) => {
  const words = Array.from(text.replace(/\s+/gu, " ").trim());
  return words.length > ANSWER_LENGTH
    ? `${words
        .slice(0, ANSWER_LENGTH - 1)
        .join("")
        .trimEnd()}…`
    : words.join("");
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

/** Notes a digest shows in full; the rest get one short line each. */
export const NOTE_DIGEST_SHOWN = 20;
const NOTE_CHARS = 600;
const OVERFLOW_CHARS = 80;

const cut = (text: string, chars: number) =>
  text.length > chars ? { text: `${text.slice(0, chars - 1)}…`, cut: true } : { text, cut: false };

const noteLine = (note: AgentNote, chars: number): string => {
  const shown = cut(note.text.replace(/\s+/gu, " ").trim(), chars);
  const sender = note.senderThreadId ?? note.senderLabel ?? null;
  const from = sender === null ? "" : ` from ${sender}`;
  return `- ${shown.text} [${note.eventId}${from}${shown.cut ? ", cut" : ""}]`;
};

/**
 * Routine agent notes in one message: the first few in full, the rest one short line each. Every
 * line names its note's event id, so `item_list` (`notes`, `threadId`) finds the full text.
 */
export const formatNoteDigest = (notes: ReadonlyArray<AgentNote>): string => {
  const shown = notes.slice(0, NOTE_DIGEST_SHOWN);
  const more = notes.slice(NOTE_DIGEST_SHOWN);
  return [
    `Agent notes, batched (${notes.length}). Full text: item_list with \`notes: true\`.`,
    ...shown.map((note) => noteLine(note, NOTE_CHARS)),
    ...(more.length > 0
      ? [`+${more.length} more:`, ...more.map((note) => noteLine(note, OVERFLOW_CHARS))]
      : []),
  ].join("\n");
};
