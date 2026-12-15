// oxlint-disable effecttsgo/global-date -- plain functions shared with the bare-node CLI.
import type { WorkItemDecisionRef, WorkItemWakeReason } from "./schemas.ts";
import { answerableView, snoozedPastDeadline } from "./answerable.ts";
import type { OptionIntent } from "./needs.ts";
import {
  type CardOption,
  type DecisionCard,
  isOpenStatus,
  WAITING,
  WORK_ITEM_NEEDS,
  WORK_ITEM_STATUSES,
  type WorkItem,
  type WorkItemLinks,
  type WorkItemNeeds,
  type WorkItemPatch,
  type NextAction,
  type VaultRef,
  type VaultRefKind,
  VAULT_REF_KINDS,
  type WorkItemResult,
  type WorkItemStatus,
  type WorkItemStore,
} from "./WorkItemStore.ts";
import {
  blockedProblem,
  type DependencyInput,
  earliestDate,
  isStaleBlocked,
  isUndatedExternalWait,
  isUnexplainedBlock,
  parseDependencies,
  resolveDependents,
} from "./dependencies.ts";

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
 * carry an attachment. `input` and `go` may be text alone. Every option on a `review` or `go` card
 * says what clicking it means (`intent`), since a label alone never approves. The first thing
 * wrong, or undefined.
 */
export const checkAsk = (
  needs: WorkItemNeeds | undefined,
  attachment: AskAttachment | undefined,
  options: ReadonlyArray<{ readonly label: string; readonly intent?: unknown }> = [],
): string | undefined => {
  const missing = options.filter((option) => option.intent === undefined);
  if ((needs === "review" || needs === "go") && missing.length > 0) {
    return `On a ${needs} card every option needs \`intent\` (approve, decline, changes or later), because a label alone never approves. Missing on: ${missing.map((option) => `"${option.label}"`).join(", ")}.`;
  }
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
  /** What a `blocked` item waits on. */
  readonly blockedOn?: ReadonlyArray<DependencyInput> | undefined;
  /** Wake the owner with the new item. Set when someone other than the owner adds it. */
  readonly wakeOwner: boolean;
  /**
   * An agent's tool call: held to the rules outside jobs are only flagged for (`blocked` names what
   * it waits on, a waiting item keeps a card or a wake), so the CLI's callers keep working.
   */
  readonly strict?: boolean | undefined;
  /** See `blockedProblem`. */
  readonly noCheckDate?: boolean | undefined;
  /** The item's own deadline, an ISO date. */
  readonly deadline?: string | undefined;
  /** The requester's id for this request: a retry with it returns the item it made, unchanged. */
  readonly eventId?: string | undefined;
  readonly vaultRefs?: ReadonlyArray<VaultRefInput> | undefined;
  /** See `parseNextAction`. */
  readonly nextAction?: string | undefined;
}

/**
 * `nextAction` as writers give it: the step in words, an item ref or id (another item is that
 * step), or "title" (the item's own title already says it). "" clears it.
 */
export const parseNextAction = (
  store: WorkItemStore,
  ownerThreadId: string,
  selfId: string | undefined,
  input: string | undefined,
): RuleResult<NextAction | null | undefined> => {
  if (input === undefined) return { ok: true, value: undefined };
  const text = input.trim();
  if (text === "") return { ok: true, value: null };
  if (text.toLowerCase() === "title") return { ok: true, value: { title: true } };
  if (/^(?:w\d+|wi_[0-9a-f]{12})$/iu.test(text)) {
    const linked = store.find(text, ownerThreadId);
    if (linked === undefined || linked.id === selfId) {
      return fail("invalid_request", `nextAction names ${text}, which is no other work item.`);
    }
    return { ok: true, value: { item: linked.id } };
  }
  return { ok: true, value: { text } };
};

export interface VaultRefInput {
  readonly kind: string;
  readonly ref: string;
}

/** A vault ref as compared: no `[[ ]]`, no `.md`, no folders, case folded. */
const vaultKey = (ref: string) =>
  ref
    .trim()
    .replace(/^\[\[(.*)\]\]$/u, "$1")
    .replace(/\.md$/iu, "")
    .split("/")
    .at(-1)!
    .toLowerCase();

/** Items linked to `ref`, by path, note name or gtd-id. */
export const withVaultRef = (items: ReadonlyArray<WorkItem>, ref: string) =>
  items.filter((item) => item.vaultRefs.some((linked) => vaultKey(linked.ref) === vaultKey(ref)));

/** Checks vault references: a known kind and a non-empty path or gtd-id, each once. */
export const parseVaultRefs = (
  input: ReadonlyArray<VaultRefInput> | undefined,
): RuleResult<ReadonlyArray<VaultRef> | undefined> => {
  if (input === undefined) return { ok: true, value: undefined };
  const refs: VaultRef[] = [];
  for (const entry of input) {
    const kind = entry.kind.trim();
    const ref = entry.ref.trim().replace(/^\[\[(.*)\]\]$/u, "$1");
    if (!(VAULT_REF_KINDS as ReadonlyArray<string>).includes(kind) || ref === "") {
      return fail(
        "invalid_request",
        `Each vaultRefs entry needs a kind (project, area or goal) and a ref (a vault path or gtd-id such as p-jrcdnk). Got ${JSON.stringify(entry)}.`,
      );
    }
    if (!refs.some((seen) => seen.kind === kind && seen.ref === ref)) {
      refs.push({ kind: kind as VaultRefKind, ref });
    }
  }
  return { ok: true, value: refs };
};

/** A patch as writers send it: `blockedOn` and `vaultRefs` as given, checked here. */
export type PatchRequest = Omit<WorkItemPatch, "blockedOn" | "vaultRefs" | "nextAction"> & {
  readonly blockedOn?: ReadonlyArray<DependencyInput> | undefined;
  readonly vaultRefs?: ReadonlyArray<VaultRefInput> | undefined;
  /** See `parseNextAction`. */
  readonly nextAction?: string | undefined;
};

export interface WriteOptions {
  /** See `AddRequest.strict`. */
  readonly strict?: boolean | undefined;
  /** See `blockedProblem`. */
  readonly noCheckDate?: boolean | undefined;
  /** The thread writing, when known: the owner acting on an assignment takes it up. */
  readonly actor?: string | undefined;
}

/** A wait the server can see: an open card, or a wake to come back. */
const DROP_NEEDS_REASON =
  "This item was assigned by another thread, so dropping it hands it back for replanning: say why in `result` (a sentence the requester can act on, such as where the idea now lives or what it needs instead).";

const PROOF_NEEDED =
  "Closing this deliverable as done needs its proof in the same call: `result` (what came of it, in a sentence), `proven` (verified, built, staged, live, or acknowledged when there is nothing to prove) and `evidence` (the test run, receipt, path, URL or observation that shows it, existing ones welcome). Claim only what you checked: a staged build is `staged`, not `live`. If more is owed, such as a release, keep the item open for it.";

const WAITING_UNSEEN =
  'This item is "waiting on William" with no open card and no wakeAt, so nothing would bring it back. Re-ask with t3_request_decision, set a wakeAt to revisit it, or change its status.';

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
    const ownerThreadId = request.ownerThreadId.trim();
    const requester = request.requester.trim() || "william";
    const eventId = request.eventId?.trim() || undefined;
    if (eventId !== undefined) {
      // A retried handoff: one item and one owner wake, however often it is sent.
      const existing = store.findByEvent(requester, eventId);
      if (existing !== undefined) return { ok: true, value: existing };
    }
    const deps = parseDependencies(store, ownerThreadId, undefined, request.blockedOn ?? []);
    if (!deps.ok) return fail("invalid_request", deps.message);
    const wakeAt =
      request.wakeAt ?? (request.status === "blocked" ? earliestDate(deps.value) : undefined);
    if (request.strict === true && request.status === "blocked") {
      const problem = blockedProblem(deps.value, wakeAt ?? null, now, request.noCheckDate);
      if (problem !== undefined) return fail("invalid_request", problem);
    }
    const deadline = parseDue(request.deadline);
    if (!deadline.ok) return fail("invalid_request", deadline.message.replace(/^due/u, "deadline"));
    const vaultRefs = parseVaultRefs(request.vaultRefs);
    if (!vaultRefs.ok) return vaultRefs;
    const nextAction = parseNextAction(store, ownerThreadId, undefined, request.nextAction);
    if (!nextAction.ok) return nextAction;
    const resumes = request.links?.resumes?.trim();
    if (resumes !== undefined && resumes !== "") {
      const paused = store.find(resumes, ownerThreadId);
      if (paused === undefined || paused.status !== "dropped") {
        return fail(
          "invalid_request",
          `links.resumes names ${resumes}, which is no dropped item${paused === undefined ? "" : ` (it is ${paused.status})`}. To pick up an open item, update it instead.`,
        );
      }
    }
    const item = store.add(
      {
        ownerThreadId,
        requester,
        title: title.value,
        status: request.status,
        links:
          resumes === undefined || resumes === ""
            ? request.links
            : { ...request.links, resumes: store.find(resumes, ownerThreadId)!.id },
        note: request.note,
        blockedOn: deps.value,
        deadline: deadline.value ?? undefined,
        wakeAt,
        eventId,
        vaultRefs: vaultRefs.value,
        nextAction: nextAction.value ?? undefined,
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
  request: PatchRequest,
  now: number,
  options: WriteOptions = {},
): RuleResult<WorkItem> =>
  store.transaction(() => {
    const before = store.find(idOrRef, ownerThreadId);
    if (before === undefined) {
      return fail(
        "invalid_request",
        `No work item ${idOrRef}${ownerThreadId === undefined ? "" : " in this thread"}.`,
      );
    }
    if (request.title !== undefined) {
      const title = checkTitle(request.title);
      if (!title.ok) return title;
    }
    const status = checkStatus(request.status, before.status);
    if (status !== undefined) return status;
    const { blockedOn: depInput, vaultRefs: refInput, nextAction: nextInput, ...rest } = request;
    const vaultRefs = parseVaultRefs(refInput);
    if (!vaultRefs.ok) return vaultRefs;
    const nextAction = parseNextAction(store, before.ownerThreadId, before.id, nextInput);
    if (!nextAction.ok) return nextAction;
    const deps =
      depInput === undefined
        ? undefined
        : parseDependencies(store, before.ownerThreadId, before.id, depInput);
    if (deps !== undefined && !deps.ok) return fail("invalid_request", deps.message);
    const after = request.status ?? before.status;
    const deadline = typeof request.deadline === "string" ? parseDue(request.deadline) : undefined;
    if (deadline !== undefined && !deadline.ok) {
      return fail("invalid_request", deadline.message.replace(/^due/u, "deadline"));
    }
    const dateWake =
      deps?.ok === true && request.wakeAt === undefined ? earliestDate(deps.value) : undefined;
    // A wait's check belongs to the wait: leaving blocked (an early reply) cancels it.
    const endsWait =
      before.status === "blocked" && after !== "blocked" && request.wakeAt === undefined;
    const patch: WorkItemPatch = {
      ...rest,
      ...(deps?.ok === true ? { blockedOn: deps.value } : {}),
      ...(dateWake === undefined ? {} : { wakeAt: dateWake }),
      ...(endsWait && before.wakeAt !== null ? { wakeAt: null } : {}),
      ...(deadline?.ok === true ? { deadline: deadline.value ?? null } : {}),
      ...(vaultRefs.value === undefined ? {} : { vaultRefs: vaultRefs.value }),
      ...(nextAction.value === undefined ? {} : { nextAction: nextAction.value }),
    };
    if (options.strict === true) {
      const resultAfter = patch.result === undefined ? before.result : patch.result;
      if (
        after === "dropped" &&
        before.status !== "dropped" &&
        isAssignment(before) &&
        (resultAfter === null || resultAfter.text.trim() === "")
      ) {
        return fail("invalid_request", DROP_NEEDS_REASON);
      }
      if (
        after === "done" &&
        before.status !== "done" &&
        before.proofRequired &&
        before.answer === null &&
        !isProven(resultAfter)
      ) {
        return fail("invalid_request", PROOF_NEEDED);
      }
      const wakeAfter = patch.wakeAt === undefined ? before.wakeAt : patch.wakeAt;
      const reblocks =
        after === "blocked" &&
        (before.status !== "blocked" || deps !== undefined || patch.wakeAt !== undefined);
      if (reblocks) {
        const problem = blockedProblem(
          patch.blockedOn ?? before.blockedOn,
          wakeAfter,
          now,
          options.noCheckDate,
        );
        if (problem !== undefined) return fail("invalid_request", problem);
      }
      if (
        after === WAITING &&
        wakeAfter === null &&
        store.openCards({ itemId: before.id }).length === 0
      ) {
        return fail("invalid_request", WAITING_UNSEEN);
      }
    }
    if (options.actor === before.ownerThreadId && isAssignment(before) && takesUp(before, patch)) {
      store.markTakenUp(before.id, now);
    }
    return { ok: true, value: applyPatch(store, before, patch, now) };
  });

/** A close's result says what it proved, with evidence unless there was nothing to prove. */
const isProven = (result: WorkItemResult | null) =>
  result !== null &&
  result.text.trim() !== "" &&
  result.proven !== undefined &&
  (result.proven === "acknowledged" || (result.evidence?.trim() ?? "") !== "");

/**
 * What shows an owner took an assignment up: a worker on it, a wait it names, a close with its
 * result. Receiving it, or editing its note, does not.
 */
const takesUp = (before: WorkItem, patch: WorkItemPatch) =>
  patch.links?.workerThreadId !== undefined ||
  (patch.blockedOn !== undefined && patch.blockedOn.length > 0) ||
  patch.result != null ||
  (patch.nextAction !== undefined && patch.nextAction !== null) ||
  (patch.status !== undefined && patch.status !== before.status && patch.status !== "worker on it");

/** An item another thread asked for: closing it answers to that thread. */
export const isAssignment = (item: Pick<WorkItem, "requester" | "ownerThreadId">) =>
  item.requester !== "william" && item.requester !== item.ownerThreadId;

const applyPatch = (store: WorkItemStore, before: WorkItem, patch: WorkItemPatch, now: number) => {
  const after = store.update(before.id, patch, now) ?? before;
  const handedBack =
    before.status !== "dropped" && after.status === "dropped" && isAssignment(after);
  if (handedBack) {
    // One handback per drop; it also stands in for the requester's own dependency wake.
    queueWake(
      store,
      after.requester,
      after,
      { kind: "dropped", ownerThreadId: after.ownerThreadId },
      `${after.id}:dropped:${after.revision}`,
      now,
    );
  }
  if (before.status !== after.status && !isOpenStatus(after.status)) {
    resolveDependents(store, { kind: "item", item: after }, now, {
      skipOwner: handedBack ? after.requester : undefined,
    });
  }
  if (before.status !== "done" && after.status === "done" && isAssignment(after)) {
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

/** Labels and intents in order: what a click on the card can approve. */
const optionsKey = (options: ReadonlyArray<{ label: string; intent?: string | undefined }>) =>
  JSON.stringify(options.map((option) => [option.label, option.intent ?? null]));

export type RefreshPlan = "raise" | "amend" | "revise";

/**
 * How an ask on an item with an open card lands. The same options and kind of ask amend the card in
 * place, quietly. A change to what a click approves needs `changed`, and moves the item to a new
 * revision: the old card is superseded and the new one needs a new answer. `expectedRevision`
 * refuses a refresh of an item something changed since the asker read it.
 */
export const refreshPlan = (
  store: WorkItemStore,
  threadId: string,
  ask: {
    readonly item: string;
    readonly needs?: WorkItemNeeds | undefined;
    readonly options?: ReadonlyArray<{ label: string; intent?: string | undefined }> | undefined;
    readonly expectedRevision?: number | undefined;
    readonly changed?: string | undefined;
  },
): RuleResult<RefreshPlan> => {
  const item = decisionItem(store, threadId, ask.item);
  if (item === undefined) return { ok: true, value: "raise" };
  if (ask.expectedRevision !== undefined && ask.expectedRevision !== item.revision) {
    return fail(
      "invalid_request",
      `${item.ref} is at revision ${item.revision}, not ${ask.expectedRevision}: it changed since you read it. Read it again (item_list), then refresh with its current revision.`,
    );
  }
  const card = store.openCards({ itemId: item.id }).find((open) => open.revision === item.revision);
  if (card === undefined)
    return { ok: true, value: ask.changed === undefined ? "raise" : "revise" };
  if (ask.changed !== undefined) return { ok: true, value: "revise" };
  const material =
    (ask.needs !== undefined && item.needs !== null && ask.needs !== item.needs) ||
    (card.options.length > 0 && optionsKey(card.options) !== optionsKey(ask.options ?? []));
  return material
    ? fail(
        "invalid_request",
        `This changes what William would approve on ${item.ref}'s open card (its options or kind of ask). Pass \`changed\` saying what changed: the card moves to a new revision that shows it and needs a new answer, and his answer to the old card approves nothing on it.`,
      )
    : { ok: true, value: "amend" };
};

/** A material change to the ask: a new revision, so no answer to an older card carries over. */
export const reviseAsk = (store: WorkItemStore, threadId: string, idOrRef: string, now: number) =>
  store.transaction(() => {
    const item = decisionItem(store, threadId, idOrRef);
    return item === undefined ? undefined : store.update(item.id, {}, now);
  });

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
    // Asking William about an assignment is acting on it.
    if (isAssignment(item)) store.markTakenUp(item.id, now);
    const needs = ask.needs ?? item.needs ?? undefined;
    const due = ask.due?.trim() || null;
    if (item.status === WAITING && item.needs === (needs ?? null) && item.due === due) {
      return { ok: true, value: item };
    }
    return { ok: true, value: applyPatch(store, item, { status: WAITING, needs, due }, now) };
  });

/*
 * One rule for every answer path (chat card, Work page, phone, `t3_record_answer`, the CLI); the
 * answer goes on the item (`WorkItem.answer`) either way. See `answerOutcome`.
 */

/** An answer that puts the ask off ("Later", "Not now", "Remind me tomorrow"…). */
export const isLaterAnswer = (text: string) =>
  /^(?:later|snooze|not now|not yet|remind me|ask (?:me )?(?:again|later)|check back|revisit|defer|postpone)\b/iu.test(
    text.trim(),
  );

/** A question back rather than an answer: it ends in "?" or says it wants more first. */
export const isClarification = (text: string) => {
  const trimmed = text.trim();
  return (
    trimmed.endsWith("?") ||
    /^(?:question|clarify|clarification|more (?:context|info|detail)|need more)\b/iu.test(trimmed)
  );
};

/** A step reported done: "Done", "Did it", "Finished", or an option such as "Mark done". */
export const isDoneAnswer = (text: string) =>
  /\b(?:done|did it|finished|completed)\b/iu.test(text) &&
  !/(?:\bnot\b|n't\b|\b(?:almost|nearly|half|never|once|when|after|until|before|if)\b)[^.!;]*\b(?:done|finished|completed)\b/iu.test(
    text,
  );

/** A deliberate cancellation: "Cancel", "Drop it", "Never mind", "Won't do", "Skip it". */
export const isCancelAnswer = (text: string) =>
  /^(?:cancel|drop(?: it| this)?|never ?mind|won'?t do|not doing (?:it|this)|skip (?:it|this)|abandon|forget (?:it|this))\b/iu.test(
    text.trim(),
  );

/** An answer with its case folded, spaces collapsed, and trailing punctuation and emoji cut. */
const bareAnswer = (text: string) =>
  text
    .trim()
    .replace(/[\s\p{P}\p{S}\p{Extended_Pictographic}\p{Emoji_Modifier}\u200d\ufe0f]+$/u, "")
    .replace(/\s+/gu, " ")
    .toLowerCase();

/** A verb's object in an approval: "Ship it", "Ship both", "Approve all", "Merge them". */
const WHAT = "(?: it| this| both| all| them| both of them| all of them)?";

const AFFIRMATIVE = `(?:yes|yep|yeah|yup|approve${WHAT}|approved|ship${WHAT}|go(?: ahead| for it)?|done|lgtm|merge${WHAT}|send${WHAT}|publish${WHAT}|post${WHAT}|accept(?:ed)?|confirmed?)`;

/**
 * A clear, standalone yes on a `review` or `go` card: Yes, Approve(d), Ship (it, both, all), Go
 * (ahead), Done, LGTM, Merge, Send, Publish, or a few of them together ("Yes, ship it", "Approve
 * and send"). Any other word with them ("yes but fix X", "LGTM once Y") makes it feedback.
 */
export const isApprovalAnswer = (text: string) =>
  new RegExp(`^${AFFIRMATIVE}(?:[\\s,.!;:-]+(?:and )?${AFFIRMATIVE})*$`, "u").test(
    bareAnswer(text),
  );

/**
 * A standalone no: "No", "Nope", "Reject(ed)", "Decline(d)", "Don't ship", "No go", or keeping
 * what is there ("Keep current", "Keep it as is").
 */
export const isDeclineAnswer = (text: string) =>
  /^(?:no|nope|nah|reject(?:ed)?|decline(?:d)?|denied|deny|no go|do not ship|don'?t ship|don'?t|do not|kill it|keep (?:it |the )?(?:current|as is)(?: one| version)?|leave it as is)$/u.test(
    bareAnswer(text),
  );

/** A cancellation said on its own, or followed by a reason after a comma ("Cancel, they replied"). */
const isStandaloneCancel = (text: string) =>
  isCancelAnswer(text) &&
  /^(?:cancel|drop(?: it| this)?|never ?mind|won'?t do|not doing (?:it|this)|skip (?:it|this)|abandon|forget (?:it|this))(?:$|\s*[,.;:!\u2013\u2014-])/iu.test(
    text.trim(),
  );

/**
 * The intent of the option William clicked, or undefined for typed words. `choice` is the index a
 * card sends beside the answer on a click (`DECISION_CHOICE_KEY`, a string); it counts only when the stored
 * option there has the answer's label, so a click from a card amended since resolves to nothing.
 * A typed answer carries no index, so typing a label never borrows that option's intent.
 */
export const clickedIntent = (
  answer: string,
  choice: unknown,
  options: ReadonlyArray<CardOption>,
): OptionIntent | undefined => {
  if (typeof choice !== "string" || !/^\d+$/u.test(choice)) return undefined;
  const option = options[Number(choice)];
  return option !== undefined && option.label.trim() === answer.trim() ? option.intent : undefined;
};

/** The default revisit for a put-off ask: 9:00 the next morning, the server's local time. */
export const laterRevisitAt = (now: number) => {
  const next = new Date(now);
  next.setDate(next.getDate() + 1);
  next.setHours(9, 0, 0, 0);
  return next.getTime();
};

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const PART_HOURS: Record<string, number> = {
  morning: 9,
  afternoon: 13,
  evening: 19,
  tonight: 19,
  night: 19,
};
const UNIT_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 };

const atHour = (day: Date, hours: number, minutes = 0) => {
  const at = new Date(day);
  at.setHours(hours, minutes, 0, 0);
  return at;
};

/**
 * The time an answer names for coming back, in the server's local time, or undefined when it names
 * none: an ISO date or time; "in 2 hours", "30m"; "tonight", "this afternoon"; "tomorrow",
 * "Monday", "next week", "this weekend" (9:00, or the part of day or clock time given with them);
 * a clock time alone ("3pm", "15:30") is today, or tomorrow once it has passed.
 */
export const revisitAtFrom = (text: string, now: number): number | undefined => {
  const words = text.toLowerCase();
  const iso =
    /\b\d{4}-\d{2}-\d{2}(?:[t ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:z|[+-]\d{2}:?\d{2})?)?\b/iu.exec(
      text,
    );
  if (iso !== null) {
    const dateOnly = iso[0].length === 10;
    const ms = dateOnly ? atHour(new Date(`${iso[0]}T00:00:00`), 9).getTime() : Date.parse(iso[0]);
    if (!Number.isNaN(ms) && ms > now) return ms;
  }
  const span = /\b(?:in\s+)?(\d+(?:\.\d+)?)\s*(m|min|mins|minutes?|h|hrs?|hours?|d|days?)\b/u.exec(
    words,
  );
  if (
    span !== null &&
    !/\b(?:am|pm)\b/u.test(words.slice(span.index, span.index + span[0].length + 3))
  ) {
    return now + Number(span[1]) * UNIT_MS[span[2]![0]!]!;
  }
  const clock =
    /\b(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b|\b(?:at\s+)?(\d{1,2}):(\d{2})\b/u.exec(words);
  const clockTime =
    clock === null
      ? undefined
      : clock[3] !== undefined
        ? { h: (Number(clock[1]) % 12) + (clock[3] === "pm" ? 12 : 0), m: Number(clock[2] ?? 0) }
        : { h: Number(clock[4]), m: Number(clock[5]) };
  const part = /\b(morning|afternoon|evening|tonight|night)\b/u.exec(words)?.[1];
  const today = new Date(now);
  let day: Date | undefined;
  if (/\btomorrow\b/u.test(words)) {
    day = new Date(today);
    day.setDate(day.getDate() + 1);
  } else if (/\bnext week\b/u.test(words)) {
    day = new Date(today);
    day.setDate(day.getDate() + ((8 - day.getDay()) % 7 || 7));
  } else if (/\b(?:this )?weekend\b/u.test(words)) {
    day = new Date(today);
    day.setDate(day.getDate() + ((6 - day.getDay()) % 7 || 7));
  } else {
    const weekday = WEEKDAYS.findIndex((name) => new RegExp(`\\b${name}\\b`, "u").test(words));
    if (weekday >= 0) {
      day = new Date(today);
      day.setDate(day.getDate() + ((weekday - day.getDay() + 7) % 7 || 7));
    }
  }
  if (day !== undefined) {
    return atHour(day, clockTime?.h ?? PART_HOURS[part ?? "morning"]!, clockTime?.m ?? 0).getTime();
  }
  if (clockTime !== undefined || part !== undefined) {
    const at = atHour(today, clockTime?.h ?? PART_HOURS[part!]!, clockTime?.m ?? 0);
    if (at.getTime() > now) return at.getTime();
    // A part of the day already under way comes back in an hour; a clock time passed, tomorrow.
    if (clockTime === undefined) return now + UNIT_MS.h!;
    at.setDate(at.getDate() + 1);
    return at.getTime();
  }
  return undefined;
};

export type AnswerOutcome =
  /** Put off: the owner wakes at `revisitAt` to ask again. */
  | { readonly kind: "later"; readonly revisitAt: number }
  /** A question back: the owner answers it and asks again. */
  | { readonly kind: "clarify" }
  /** A `do` step not done yet; it wakes the owner at `revisitAt` when the answer names a time. */
  | { readonly kind: "unfinished"; readonly revisitAt: number | undefined }
  /** Anything but a clear yes, no or cancellation on a `review` or `go` card: feedback to act on. */
  | { readonly kind: "feedback" }
  /** Decided, done, or cancelled: the item closes as done. */
  | { readonly kind: "settled" };

/**
 * What an answer to a card on an item that needs `needs` does to the item. `intent` is the clicked
 * option's declared intent (`clickedIntent`), read on `review` and `go` cards only. Without one (a
 * typed answer, a card raised before intents, an option with none) the answer is read as words, so
 * a label alone never approves: only a clear standalone yes (`isApprovalAnswer`) does.
 */
export const answerOutcome = (
  answer: string,
  needs: WorkItemNeeds | null | undefined,
  now: number,
  intent?: OptionIntent | undefined,
): AnswerOutcome => {
  if (intent !== undefined && (needs === "review" || needs === "go")) {
    switch (intent) {
      case "approve":
      case "decline":
        return { kind: "settled" };
      case "changes":
        return { kind: "feedback" };
      case "later":
        return { kind: "later", revisitAt: revisitAtFrom(answer, now) ?? laterRevisitAt(now) };
    }
  }
  if (isLaterAnswer(answer)) {
    return { kind: "later", revisitAt: revisitAtFrom(answer, now) ?? laterRevisitAt(now) };
  }
  if (isClarification(answer)) return { kind: "clarify" };
  if (needs === "do" && !isDoneAnswer(answer) && !isCancelAnswer(answer)) {
    return { kind: "unfinished", revisitAt: revisitAtFrom(answer, now) };
  }
  if (
    (needs === "review" || needs === "go") &&
    !isApprovalAnswer(answer) &&
    !isDeclineAnswer(answer) &&
    !isStandaloneCancel(answer)
  ) {
    return { kind: "feedback" };
  }
  return { kind: "settled" };
};

/** The sentence the owner reads under an answer that keeps the item waiting. */
export const heldAnswerNote = (ref: string, outcome: AnswerOutcome) => {
  const when = (at: number) => new Date(at).toISOString();
  switch (outcome.kind) {
    case "later":
      return `${ref} stays open and waiting on William; it wakes you at ${when(outcome.revisitAt)} to ask again.`;
    case "clarify":
      return `${ref} stays open and waiting on William: this is a question back, not an answer. Answer it, then ask again with t3_request_decision.`;
    case "unfinished":
      return `${ref} stays open and waiting on William: on a do card only Done (or a cancellation) settles it${
        outcome.revisitAt === undefined
          ? ". Ask again when it's worth checking."
          : `; it wakes you at ${when(outcome.revisitAt)} to check.`
      }`;
    case "feedback":
      return `${ref} stays open and waiting on William: this is feedback, not approval. Act on it, then ask again with t3_request_decision.`;
    case "settled":
      return undefined;
  }
};

/**
 * An answer that keeps the item waiting (`answerOutcome` other than settled): the answer goes on
 * the item, and a revisit time becomes its wake. The patch moves the item to a new revision, so
 * asking again raises a new card. Returns the item, or undefined when it is not open here.
 */
export const holdAsk = (
  store: WorkItemStore,
  threadId: string,
  itemId: string,
  answer: string,
  outcome: AnswerOutcome,
  now: number,
) =>
  store.transaction(() => {
    const item = decisionItem(store, threadId, itemId);
    if (item === undefined) return undefined;
    const revisitAt =
      outcome.kind === "later" || outcome.kind === "unfinished" ? outcome.revisitAt : undefined;
    return applyPatch(
      store,
      item,
      {
        answer: { text: answer, at: now },
        ...(revisitAt === undefined ? {} : { wakeAt: revisitAt }),
      },
      now,
    );
  });

/**
 * Settles the decided revision as done with William's answer on it, so the requester's done wake
 * and the owner's item list both carry his words.
 */
export const closeDecision = (
  store: WorkItemStore,
  threadId: string,
  decision: WorkItemDecisionRef,
  answer: string | undefined,
  now: number,
) =>
  store.transaction(() => {
    const item = decisionItem(store, threadId, decision.itemId);
    if (item?.revision === decision.revision) {
      applyPatch(
        store,
        item,
        { status: "done", ...(answer === undefined ? {} : { answer: { text: answer, at: now } }) },
        now,
      );
    }
  });

/**
 * William answered or dismissed a card (`WorkItemStore.respondToCard`); an answer resolves the
 * items blocked on that card. Returns the refusing card for a withdrawn one, as the store does.
 */
export const respondToCard = (
  store: WorkItemStore,
  requestId: string,
  state: "answered" | "dismissed",
  now: number,
  reason: string | null,
) =>
  store.transaction(() => {
    const refused = store.respondToCard(requestId, state, now, reason);
    const card = store.card(requestId);
    if (refused === undefined && state === "answered" && card?.state === "answered") {
      resolveDependents(store, { kind: "card", itemId: card.itemId }, now);
    }
    return refused;
  });

/** A card's runtime request id (`schemas.ts` `decisionRequestId`; this file stays bare-node). */
const cardRequestId = (item: Pick<WorkItem, "id" | "revision">) =>
  `decision:${item.id}:${item.revision}`;

/**
 * Raises a card on an item from the CLI, which cannot show it in a thread: for scratch stores and
 * fixtures only (the CLI refuses it beside T3's state). Files the item as waiting, as
 * `t3_request_decision` does.
 */
export const askFromCli = (
  store: WorkItemStore,
  threadId: string,
  idOrRef: string,
  ask: Ask & { readonly question: string },
  now: number,
): RuleResult<WorkItem> =>
  store.transaction(() => {
    const asked = askOnItem(store, threadId, idOrRef, ask, now);
    if (!asked.ok) return asked;
    store.raiseCard(
      {
        requestId: cardRequestId(asked.value),
        itemId: asked.value.id,
        threadId,
        revision: asked.value.revision,
        question: ask.question,
      },
      now,
    );
    return asked;
  });

/**
 * Records William's answer from outside a thread (the legacy decision queue, through the CLI) by
 * the rules a card answer follows: the open card closes as answered, for the server to take down
 * with the answer as its row, and the item settles or keeps waiting by `answerOutcome`.
 */
export const answerFromCli = (
  store: WorkItemStore,
  ownerThreadId: string | undefined,
  idOrRef: string,
  answer: string,
  now: number,
): RuleResult<{ readonly item: WorkItem; readonly outcome: AnswerOutcome }> =>
  store.transaction(() => {
    const words = answer.trim();
    if (words === "") return fail("invalid_request", "Give William's answer.");
    const item = store.find(idOrRef, ownerThreadId);
    if (item === undefined || !isOpenStatus(item.status)) {
      return fail("invalid_request", `No open work item ${idOrRef}.`);
    }
    const card = store.openCards({ itemId: item.id })[0];
    if (card !== undefined) {
      store.respondToCard(card.requestId, "answered", now, `Answered: ${quoteAnswer(words)}`, {
        pendingClose: true,
      });
      resolveDependents(store, { kind: "card", itemId: item.id }, now);
    }
    const outcome = answerOutcome(words, item.needs, now);
    const after =
      outcome.kind === "settled"
        ? applyPatch(store, item, { status: "done", answer: { text: words, at: now } }, now)
        : holdAsk(store, item.ownerThreadId, item.id, words, outcome, now)!;
    return { ok: true, value: { item: after, outcome } };
  });

const quoteAnswer = (words: string) => {
  const flat = words.replace(/\s+/gu, " ").trim();
  return `"${Array.from(flat).length > 200 ? `${Array.from(flat).slice(0, 199).join("").trimEnd()}…` : flat}"`;
};

/** The quiet row a thread shows when its card is taken down unanswered, or answered outside it. */
export const withdrawnRow = (card: Pick<DecisionCard, "state" | "reason">) =>
  card.state === "answered"
    ? (card.reason ?? "Answered")
    : card.state === "superseded"
      ? "Replaced by a newer card"
      : card.reason
        ? `Withdrawn: ${card.reason}`
        : "Card withdrawn";

/** What a late answer to a card taken down unanswered gets back. */
/**
 * William answered a card a material change had replaced. His answer goes to the owner once, for
 * what that card asked, and approves nothing on the new card; he is told so. Returns the refusal.
 */
export const lateAnswer = (store: WorkItemStore, card: DecisionCard, answer: string, now: number) =>
  store.transaction(() => {
    const first = store.noteLateAnswer(card.requestId, answer, now);
    if (first) {
      store.enqueueWake(
        {
          key: `${card.requestId}:late`,
          threadId: card.threadId,
          itemId: card.itemId,
          reason: JSON.stringify({ kind: "late_answer", requestId: card.requestId }),
        },
        now,
      );
    }
    const changed = card.reason?.startsWith("replaced: ") ? ` (${card.reason.slice(10)})` : "";
    return first
      ? `This card was withdrawn: a newer card replaced it${changed}. Your answer went to the agent for this earlier ask only and approves nothing on the new card, so answer the new card.`
      : `This card was withdrawn: a newer card replaced it${changed}, and your answer to it was already sent. Answer the new card.`;
  });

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

/**
 * Open cards, for one thread or all, as tools and the CLI list them, in the answerable view's
 * order: `answerable` (William can answer now), `deferred` (a future wake holds it), then `stale`
 * (raised at an older revision; the owner re-asks or withdraws it). `waiting` lists the waiting
 * items with no card up, deferred or awaiting their owner's repair.
 */
export const listOpenCards = (store: WorkItemStore, threadId: string | undefined, now: number) => {
  const view = answerableView(store, now, threadId);
  const ordered = [...view.answerable, ...view.deferred, ...view.repair];
  const cards = store.openCards(threadId === undefined ? undefined : { threadId });
  const rank = new Map(ordered.map((entry, index) => [entry.item.id, index]));
  const stateOf = (card: DecisionCard) => {
    const entry = ordered.find((candidate) => candidate.item.id === card.itemId);
    if (entry === undefined || entry.item.revision !== card.revision) return "stale" as const;
    return entry.state === "deferred" ? ("deferred" as const) : ("answerable" as const);
  };
  const order = { answerable: 0, deferred: 1, stale: 2 };
  return {
    cards: cards
      .map((card) => ({ card, state: stateOf(card) }))
      .toSorted(
        (a, b) =>
          order[a.state] - order[b.state] ||
          (rank.get(a.card.itemId) ?? ordered.length) - (rank.get(b.card.itemId) ?? ordered.length),
      )
      .map(({ card, state }) => ({ ...presentCard(card, store.get(card.itemId), now), state })),
    waiting: [...view.deferred, ...view.repair]
      .filter((entry) => entry.card === undefined)
      .map((entry) => ({
        item: entry.item.ref,
        itemId: entry.item.id,
        title: entry.item.title,
        threadId: entry.item.ownerThreadId,
        state: entry.state === "deferred" ? ("deferred" as const) : ("awaiting owner" as const),
        ...(entry.item.wakeAt === null
          ? {}
          : { wakeAt: new Date(entry.item.wakeAt).toISOString() }),
      })),
  };
};

/** The next step as one line: its words, the linked item's ref, or the title it reuses. */
export const describeNextAction = (
  item: Pick<WorkItem, "nextAction" | "title">,
  store?: WorkItemStore,
): string | undefined => {
  const next = item.nextAction;
  if (next === null) return undefined;
  if ("text" in next) return next.text;
  if ("title" in next) return item.title;
  const linked = store?.get(next.item);
  return linked === undefined ? `item ${next.item}` : `${linked.ref} ${linked.title}`;
};

/**
 * An open item with nothing to carry it on: no live next step (its words, its title, or an open
 * linked item), no wait the server follows, no future wake and no open card. The owner's review
 * reports it; nothing else does. Vault links play no part.
 */
export const lacksNextStep = (store: WorkItemStore, item: WorkItem, now: number) => {
  if (!isOpenStatus(item.status)) return false;
  const next = item.nextAction;
  if (next !== null) {
    if (!("item" in next)) return false;
    const linked = store.get(next.item);
    if (linked !== undefined && isOpenStatus(linked.status)) return false;
  }
  if (item.wakeAt !== null && item.wakeAt > now) return false;
  if (store.openCards({ itemId: item.id }).length > 0) return false;
  const waits = item.blockedOn.some((dep) => dep.kind !== "date" && dep.resolvedAt === undefined);
  return !(item.status === "blocked" && waits);
};

/**
 * What is wrong with an item that the store still accepts from before a rule: a `blocked` item that
 * doesn't say what it waits on, or one whose dependencies are all done.
 */
export const itemFlags = (item: WorkItem): string[] => [
  ...(isUnexplainedBlock(item) ? ["blocked without blockedOn"] : []),
  ...(isStaleBlocked(item) ? ["dependencies done, still blocked"] : []),
];

/** A wake this long past its time didn't fire: the server was down or its loop is stuck. */
const MISSED_WAKE_MS = 60_000;

/**
 * The owner's health review of one open item: each rule it breaks, or failing those, that nothing
 * carries it on. Read-only, so a rerun reports the same and wakes no one.
 */
export const healthFlags = (store: WorkItemStore, item: WorkItem, now: number): string[] => {
  if (!isOpenStatus(item.status)) return [];
  const flags = [
    ...itemFlags(item),
    ...(isUndatedExternalWait(item) ? ["waiting on a person or event with no date to check"] : []),
    ...(isAssignment(item) && item.takenUpAt === null ? ["request not taken up"] : []),
    ...(item.wakeAt !== null && item.wakeAt < now - MISSED_WAKE_MS
      ? ["wakeAt passed unfired"]
      : []),
    ...(snoozedPastDeadline(item, now) ? ["snoozed past its deadline"] : []),
  ];
  if (flags.length > 0) return flags;
  return lacksNextStep(store, item, now) ? ["no next step"] : [];
};

/** Open items with health flags, one owner's or every owner's, grouped by owner. */
export const itemHealth = (store: WorkItemStore, ownerThreadId: string | undefined, now: number) =>
  (ownerThreadId === undefined ? store.listAll() : store.list(ownerThreadId)).flatMap((item) => {
    const flags = healthFlags(store, item, now);
    return flags.length === 0 ? [] : [{ ...presentItem(item), flags }];
  });

/** What a tool, the strip or the CLI returns for an item: ISO times, no empty fields. */
export const presentItem = (item: WorkItem) => ({
  id: item.id,
  ref: item.ref,
  revision: item.revision,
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
    ...(item.links.resumes ? { resumes: item.links.resumes } : {}),
  },
  ...(item.note ? { note: item.note } : {}),
  ...(item.blockedOn.length === 0
    ? {}
    : {
        blockedOn: item.blockedOn.map((dep) => ({
          kind: dep.kind,
          ref: dep.ref,
          ...(dep.expect === undefined ? {} : { expect: dep.expect }),
          ...(dep.resolvedAt === undefined
            ? {}
            : { resolvedAt: new Date(dep.resolvedAt).toISOString() }),
        })),
      }),
  ...(itemFlags(item).length === 0 ? {} : { flags: itemFlags(item) }),
  ...(item.wakeAt === null ? {} : { wakeAt: new Date(item.wakeAt).toISOString() }),
  ...(item.deadline === null ? {} : { deadline: item.deadline }),
  ...(item.answer === null
    ? {}
    : { answer: { text: item.answer.text, at: new Date(item.answer.at).toISOString() } }),
  ...(item.result === null
    ? {}
    : {
        result: {
          text: item.result.text,
          ...(item.result.proven === undefined ? {} : { proven: item.result.proven }),
          ...(item.result.evidence === undefined ? {} : { evidence: item.result.evidence }),
        },
      }),
  ...(item.eventId === null ? {} : { eventId: item.eventId }),
  ...(item.nextAction === null ? {} : { nextAction: describeNextAction(item) ?? item.title }),
  ...(item.vaultRefs.length === 0
    ? {}
    : { vaultRefs: item.vaultRefs.map((ref) => ({ kind: ref.kind, ref: ref.ref })) }),
  ...(isAssignment(item)
    ? {
        uptake:
          item.takenUpAt === null
            ? "not taken up"
            : `taken up ${new Date(item.takenUpAt).toISOString()}`,
      }
    : {}),
  updatedAt: new Date(item.updatedAt).toISOString(),
});
