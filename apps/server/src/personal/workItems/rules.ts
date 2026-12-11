// oxlint-disable effecttsgo/global-date -- plain functions shared with the bare-node CLI.
import type { WorkItemDecisionRef, WorkItemWakeReason } from "./schemas.ts";
import {
  type DecisionCard,
  isOpenStatus,
  WAITING,
  WORK_ITEM_NEEDS,
  WORK_ITEM_STATUSES,
  type WorkItem,
  type WorkItemLinks,
  type WorkItemNeeds,
  type WorkItemPatch,
  type WorkItemStatus,
  type WorkItemStore,
} from "./WorkItemStore.ts";

/**
 * The rules every writer follows, the agent tools, the strip and the CLI alike. Plain functions
 * over the store, with no Effect, so `cli.ts` runs under bare node.
 */

export type RuleFailure = {
  readonly code: "invalid_request" | "thread_not_found";
  readonly message: string;
};

export type RuleResult<A> =
  | { readonly ok: true; readonly value: A }
  | (RuleFailure & {
      readonly ok: false;
    });

const fail = (code: RuleFailure["code"], message: string): RuleResult<never> => ({
  ok: false,
  code,
  message,
});

const MAX_TITLE_LENGTH = 200;

export const isStatus = (value: unknown): value is WorkItemStatus =>
  typeof value === "string" && (WORK_ITEM_STATUSES as ReadonlyArray<string>).includes(value);

/** Epoch ms for an ISO time, `null` for "" (clear), `undefined` when not given. */
export const parseWakeAt = (value: string | undefined): RuleResult<number | null | undefined> => {
  if (value === undefined) return { ok: true, value: undefined };
  if (value.trim() === "") return { ok: true, value: null };
  const ms = Date.parse(value);
  return Number.isNaN(ms)
    ? fail("invalid_request", `wakeAt must be an ISO 8601 time, not ${JSON.stringify(value)}.`)
    : { ok: true, value: ms };
};

const checkTitle = (title: string): RuleResult<string> => {
  const trimmed = title.trim();
  if (trimmed === "") return fail("invalid_request", "Give the item a title.");
  if (trimmed.length > MAX_TITLE_LENGTH)
    return fail("invalid_request", `Keep the title under ${MAX_TITLE_LENGTH} characters.`);
  return { ok: true, value: trimmed };
};

export const isNeeds = (value: unknown): value is WorkItemNeeds =>
  typeof value === "string" && (WORK_ITEM_NEEDS as ReadonlyArray<string>).includes(value);

/** An item waits on William only through a card that asks him (`askOnItem`). */
const ASK_BY_CARD =
  'An item becomes "waiting on William" only by asking him: request a decision card on it (t3_request_decision) with `needs`.';

const checkStatus = (status: WorkItemStatus | undefined, current?: WorkItemStatus) =>
  status === WAITING && current !== WAITING ? fail("invalid_request", ASK_BY_CARD) : undefined;

/** `due` as given when it is an ISO date or time; "" clears it. */
export const parseDue = (value: string | undefined): RuleResult<string | null | undefined> => {
  if (value === undefined) return { ok: true, value: undefined };
  const trimmed = value.trim();
  if (trimmed === "") return { ok: true, value: null };
  return /^\d{4}-\d{2}-\d{2}/u.test(trimmed) && !Number.isNaN(Date.parse(trimmed))
    ? { ok: true, value: trimmed }
    : fail(
        "invalid_request",
        `due must be an ISO 8601 date, such as 2026-12-11, not ${JSON.stringify(value)}.`,
      );
};

interface AskAttachment {
  readonly page?: string | undefined;
  readonly image?: string | undefined;
  readonly text?: string | undefined;
  readonly open?: ReadonlyArray<unknown> | undefined;
}

/**
 * A `review` card shows what William looks at, and a `do` card what he needs to do it, so both
 * carry an attachment. `input` and `go` may be text alone. The first thing wrong, or undefined.
 */
export const checkAsk = (
  needs: WorkItemNeeds | undefined,
  attachment: AskAttachment | undefined,
): string | undefined => {
  if (needs !== "review" && needs !== "do") return undefined;
  const attached =
    attachment !== undefined &&
    (attachment.page !== undefined ||
      attachment.image !== undefined ||
      attachment.text !== undefined ||
      (attachment.open?.length ?? 0) > 0);
  return attached
    ? undefined
    : needs === "review"
      ? "A review card needs `attachment`: the draft, screenshots or page William looks at, or an open link to it."
      : "A do card needs `attachment`: the steps, the page or the file (such as an index.md or a video) William works from, or an open link to where he does it.";
};

const queueWake = (
  store: WorkItemStore,
  threadId: string,
  item: WorkItem,
  reason: WorkItemWakeReason,
  key: string,
  now: number,
) => store.enqueueWake({ key, threadId, itemId: item.id, reason: JSON.stringify(reason) }, now);

export interface AddRequest {
  readonly ownerThreadId: string;
  /** A thread id, or `william`. */
  readonly requester: string;
  readonly title: string;
  readonly status?: WorkItemStatus | undefined;
  readonly links?: WorkItemLinks | undefined;
  readonly note?: string | undefined;
  readonly wakeAt?: number | undefined;
  /** Wake the owner with the new item. Set when someone other than the owner adds it. */
  readonly wakeOwner: boolean;
}

export const addItem = (
  store: WorkItemStore,
  request: AddRequest,
  now: number,
): RuleResult<WorkItem> =>
  store.transaction(() => {
    const title = checkTitle(request.title);
    if (!title.ok) return title;
    if (request.ownerThreadId.trim() === "")
      return fail("invalid_request", "Name an owner thread.");
    const status = checkStatus(request.status);
    if (status !== undefined) return status;
    const item = store.add(
      {
        ownerThreadId: request.ownerThreadId.trim(),
        requester: request.requester.trim() || "william",
        title: title.value,
        status: request.status,
        links: request.links,
        note: request.note,
        wakeAt: request.wakeAt,
      },
      now,
    );
    if (request.wakeOwner) {
      queueWake(
        store,
        item.ownerThreadId,
        item,
        { kind: "assigned", from: item.requester },
        `${item.id}:assigned`,
        now,
      );
    }
    return { ok: true, value: item };
  });

/**
 * Updates an item by id, or by ref within `ownerThreadId`. When an item another thread asked for
 * becomes done, that thread is queued to wake with it.
 */
export const updateItem = (
  store: WorkItemStore,
  ownerThreadId: string | undefined,
  idOrRef: string,
  patch: WorkItemPatch,
  now: number,
): RuleResult<WorkItem> =>
  store.transaction(() => {
    const before = store.find(idOrRef, ownerThreadId);
    if (before === undefined) {
      return fail(
        "invalid_request",
        `No work item ${idOrRef}${ownerThreadId === undefined ? "" : " in this thread"}.`,
      );
    }
    if (patch.title !== undefined) {
      const title = checkTitle(patch.title);
      if (!title.ok) return title;
    }
    const status = checkStatus(patch.status, before.status);
    if (status !== undefined) return status;
    return { ok: true, value: applyPatch(store, before, patch, now) };
  });

const applyPatch = (store: WorkItemStore, before: WorkItem, patch: WorkItemPatch, now: number) => {
  const after = store.update(before.id, patch, now) ?? before;
  if (
    before.status !== "done" &&
    after.status === "done" &&
    after.requester !== "william" &&
    after.requester !== after.ownerThreadId
  ) {
    queueWake(
      store,
      after.requester,
      after,
      { kind: "done", ownerThreadId: after.ownerThreadId },
      `${after.id}:done:${after.revision}`,
      now,
    );
  }
  return after;
};

export const decisionItem = (store: WorkItemStore, threadId: string, idOrRef: string) => {
  const item = store.find(idOrRef, threadId);
  return item?.ownerThreadId === threadId && isOpenStatus(item.status) ? item : undefined;
};

export interface Ask {
  /** Undefined only for a card raised before cards said what they need. */
  readonly needs?: WorkItemNeeds | undefined;
  readonly due?: string | undefined;
}

/**
 * A card asks William, so raising one on an item files the item as waiting on him, with what it
 * needs and by when: one call does both. An item that already says so is left as it is, keeping
 * its revision, so a repeated ask amends the open card in place.
 */
export const askOnItem = (
  store: WorkItemStore,
  threadId: string,
  idOrRef: string,
  ask: Ask,
  now: number,
): RuleResult<WorkItem> =>
  store.transaction(() => {
    const item = decisionItem(store, threadId, idOrRef);
    if (item === undefined) {
      return fail("invalid_request", `No open work item ${idOrRef} in this thread.`);
    }
    const needs = ask.needs ?? item.needs ?? undefined;
    const due = ask.due?.trim() || null;
    if (item.status === WAITING && item.needs === (needs ?? null) && item.due === due) {
      return { ok: true, value: item };
    }
    return { ok: true, value: applyPatch(store, item, { status: WAITING, needs, due }, now) };
  });

/** An answer that puts the ask off ("Later", "Not now", "Snooze"…): it never closes the item. */
export const isLaterAnswer = (text: string) =>
  /^(?:later|snooze|not now|not yet|remind me later|ask (?:me )?(?:again )?later)\b/iu.test(
    text.trim(),
  );

/** When a put-off ask comes back: 9:00 the next morning, the server's local time. */
export const laterRevisitAt = (now: number) => {
  const next = new Date(now);
  next.setDate(next.getDate() + 1);
  next.setHours(9, 0, 0, 0);
  return next.getTime();
};

/**
 * William put the ask off: the item stays open and waiting, and its owner wakes at the revisit time
 * to ask again. Returns that time.
 */
export const deferAsk = (store: WorkItemStore, threadId: string, itemId: string, now: number) =>
  store.transaction(() => {
    const item = decisionItem(store, threadId, itemId);
    const at = laterRevisitAt(now);
    if (item !== undefined) applyPatch(store, item, { wakeAt: at }, now);
    return at;
  });

export const closeDecision = (
  store: WorkItemStore,
  threadId: string,
  decision: WorkItemDecisionRef,
  now: number,
) =>
  store.transaction(() => {
    const item = decisionItem(store, threadId, decision.itemId);
    if (item?.revision === decision.revision) applyPatch(store, item, { status: "done" }, now);
  });

/** The quiet row a thread shows when its card is taken down unanswered. */
export const withdrawnRow = (card: Pick<DecisionCard, "state" | "reason">) =>
  card.state === "superseded"
    ? "Replaced by a newer card"
    : card.reason
      ? `Withdrawn: ${card.reason}`
      : "Card withdrawn";

/** What a late answer to a card taken down unanswered gets back. */
export const withdrawnAnswer = (card: Pick<DecisionCard, "state" | "reason">) =>
  `This card was withdrawn${card.reason ? `: ${card.reason}` : "."}`;

export type WithdrawResult =
  | { readonly withdrawn: true; readonly card: DecisionCard; readonly message: string }
  | { readonly withdrawn: false; readonly message: string };

/**
 * Withdraws the open card of an item in `threadId` (by ref or id). The thread still shows it
 * until the server takes it down; with no open card it says so, which is not a failure.
 */
export const withdrawCard = (
  store: WorkItemStore,
  threadId: string | undefined,
  idOrRef: string,
  reason: string | undefined,
  now: number,
): RuleResult<WithdrawResult> =>
  store.transaction(() => {
    const item = store.find(idOrRef, threadId);
    if (item === undefined || (threadId !== undefined && item.ownerThreadId !== threadId)) {
      return fail(
        "invalid_request",
        `No work item ${idOrRef}${threadId === undefined ? "" : " in this thread"}.`,
      );
    }
    const card = store.openCards({ itemId: item.id })[0];
    const label = /^w\d+$/iu.test(idOrRef.trim()) ? item.ref : item.id;
    if (card === undefined) {
      return { ok: true, value: { withdrawn: false, message: `No open card for ${label}.` } };
    }
    const why = reason?.trim() || null;
    store.closeCard(card.requestId, "withdrawn", why, now, { pendingClose: true });
    const closed = store.card(card.requestId)!;
    return {
      ok: true,
      value: { withdrawn: true, card: closed, message: `${withdrawnRow(closed)} (${label}).` },
    };
  });

/** The open card a chat answer records on: the item by id, or by ref in `threadId`. */
export const chatAnswerCard = (
  store: WorkItemStore,
  threadId: string,
  idOrRef: string,
): RuleResult<{ readonly item: WorkItem; readonly card: DecisionCard }> => {
  const item = store.find(idOrRef, threadId);
  if (item === undefined) return fail("invalid_request", `No work item ${idOrRef}.`);
  const card = store.openCards({ itemId: item.id })[0];
  if (card !== undefined) return { ok: true, value: { item, card } };
  const last = store.latestCard(item.id);
  return fail(
    "invalid_request",
    last === undefined
      ? `${item.id} has no open card to answer.`
      : `${item.id}'s card is already ${last.state}, so there is nothing to record.`,
  );
};

/** The parts of a chat message `chatAnswerProblem` reads. */
export interface ChatAnswerMessage {
  readonly id: string;
  readonly role: string;
  readonly createdBy: string;
  readonly creationSource: string;
  readonly createdAt: number;
  readonly senderThreadId?: unknown;
  readonly scheduledTaskId?: unknown;
  readonly linkedSender?: unknown;
}

/** Where a person types a message. Agents, tasks and the server write as `mcp`, `provider`, `server`. */
const TYPED_SOURCES: ReadonlySet<string> = new Set(["web", "mobile"]);

/** A message William typed himself, not one an agent, task or another thread sent. */
export const isTypedByUser = (message: ChatAnswerMessage) =>
  message.role === "user" &&
  message.createdBy === "user" &&
  TYPED_SOURCES.has(message.creationSource) &&
  message.senderThreadId === undefined &&
  message.scheduledTaskId === undefined &&
  message.linkedSender === undefined;

/** When the card last asked its question: raised, or amended in place since. */
const askedAt = (card: Pick<DecisionCard, "raisedAt" | "history">) =>
  card.history.reduce(
    (latest, event) =>
      event.event === "raised" || event.event === "amended" ? Math.max(latest, event.at) : latest,
    card.raisedAt,
  );

/**
 * Why `message` can't stand as William's answer to `card`, or undefined when it can: he typed it
 * himself, after the card last asked its question.
 */
export const chatAnswerProblem = (
  message: ChatAnswerMessage,
  card: Pick<DecisionCard, "raisedAt" | "history">,
) => {
  if (!isTypedByUser(message)) {
    return `Message ${message.id} wasn't typed by William, so it can't record his answer.`;
  }
  if (message.createdAt <= askedAt(card)) {
    return `Message ${message.id} is older than the card's question, so it can't answer it.`;
  }
  return undefined;
};

const QUOTE_LENGTH = 200;

/**
 * The line that marks an answer as given in chat: on the card's history and under the owner's
 * follow-up. `threadLink` is a markdown link to the thread, labelled with its title.
 */
export const chatAnswerSource = (input: {
  readonly threadLink: string;
  readonly messageId: string;
  readonly words: string;
}) => {
  const words = input.words.replace(/\s+/gu, " ").trim();
  const quote =
    Array.from(words).length > QUOTE_LENGTH
      ? `${Array.from(words)
          .slice(0, QUOTE_LENGTH - 1)
          .join("")
          .trimEnd()}…`
      : words;
  return `From William in chat, via ${input.threadLink} (message ${input.messageId}): "${quote}"`;
};

/** What a tool or the CLI returns for an open card. */
export const presentCard = (card: DecisionCard, item: WorkItem | undefined, now: number) => {
  const minutes = Math.max(0, Math.round((now - card.raisedAt) / 60_000));
  return {
    item: item?.ref ?? card.itemId,
    itemId: card.itemId,
    ...(item === undefined ? {} : { title: item.title }),
    threadId: card.threadId,
    question: card.question,
    raisedAt: new Date(card.raisedAt).toISOString(),
    ...(card.expiresAt === null ? {} : { expiresAt: new Date(card.expiresAt).toISOString() }),
    age:
      minutes < 60
        ? `${minutes}m`
        : minutes < 48 * 60
          ? `${Math.floor(minutes / 60)}h ${minutes % 60}m`
          : `${Math.floor(minutes / 1440)}d`,
  };
};

/** Open cards, for one thread or all, as tools and the CLI list them. */
export const listOpenCards = (store: WorkItemStore, threadId: string | undefined, now: number) =>
  store
    .openCards(threadId === undefined ? undefined : { threadId })
    .map((card) => presentCard(card, store.get(card.itemId), now));

/** What a tool, the strip or the CLI returns for an item: ISO times, no empty fields. */
export const presentItem = (item: WorkItem) => ({
  id: item.id,
  ref: item.ref,
  ownerThreadId: item.ownerThreadId,
  requester: item.requester,
  title: item.title,
  status: item.status,
  ...(item.needs === null ? {} : { needs: item.needs }),
  ...(item.due === null ? {} : { due: item.due }),
  links: {
    ...(item.links.prUrl ? { prUrl: item.links.prUrl } : {}),
    ...(item.links.workerThreadId ? { workerThreadId: item.links.workerThreadId } : {}),
    ...(item.links.urls ? { urls: [...item.links.urls] } : {}),
  },
  ...(item.note ? { note: item.note } : {}),
  ...(item.wakeAt === null ? {} : { wakeAt: new Date(item.wakeAt).toISOString() }),
  updatedAt: new Date(item.updatedAt).toISOString(),
});
