// @effect-diagnostics globalDate:off -- plain functions shared with the bare-node CLI.
import type { WorkItemDecisionRef, WorkItemWakeReason } from "./schemas.ts";
import {
  type DecisionCard,
  isOpenStatus,
  WORK_ITEM_STATUSES,
  type WorkItem,
  type WorkItemLinks,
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
  links: {
    ...(item.links.prUrl ? { prUrl: item.links.prUrl } : {}),
    ...(item.links.workerThreadId ? { workerThreadId: item.links.workerThreadId } : {}),
    ...(item.links.urls ? { urls: [...item.links.urls] } : {}),
  },
  ...(item.note ? { note: item.note } : {}),
  ...(item.wakeAt === null ? {} : { wakeAt: new Date(item.wakeAt).toISOString() }),
  updatedAt: new Date(item.updatedAt).toISOString(),
});
