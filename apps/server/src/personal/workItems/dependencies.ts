// oxlint-disable effecttsgo/global-date -- plain functions shared with the bare-node CLI.
/**
 * What a blocked item waits on (`blockedOn`), and the server following it: when every dependency it
 * tracks resolves, the owner wakes once to pick the item up. Plain functions over the store, like
 * `rules.ts`, so the CLI shares them.
 */
import { EVENT_SOURCE } from "./schemas.ts";
import {
  DEPENDENCY_KINDS,
  type Dependency,
  type DependencyKind,
  isOpenStatus,
  TRACKED_KINDS,
  type WorkItem,
  type WorkItemStore,
} from "./WorkItemStore.ts";

/** What a writer passes: a kind and what it names. */
export interface DependencyInput {
  readonly kind: string;
  readonly ref: string;
  readonly expect?: string | undefined;
}

export type DependencyCheck =
  | { readonly ok: true; readonly value: ReadonlyArray<Dependency> }
  | { readonly ok: false; readonly message: string };

const KINDS_HELP =
  "`item` (an item id, or a ref like W12 in this thread), `card` (the item whose decision card must be answered), `pr` (a pull request URL that must merge), `date` (an ISO time), `event` (what must happen, in a few words), or `person` (who, with `expect`: what they should send or do)";

/**
 * Checks and normalizes a `blockedOn` list: refs become item ids, dates ISO times. `ownerThreadId`
 * resolves refs like W12. An item or card dependency that is already settled is refused, since the
 * item would not be blocked on it.
 */
export const parseDependencies = (
  store: WorkItemStore,
  ownerThreadId: string,
  selfId: string | undefined,
  input: ReadonlyArray<DependencyInput>,
): DependencyCheck => {
  const deps: Dependency[] = [];
  for (const dep of input) {
    const kind = dep.kind.trim();
    const ref = dep.ref.trim();
    if (!(DEPENDENCY_KINDS as ReadonlyArray<string>).includes(kind) || ref === "") {
      return {
        ok: false,
        message: `Each blockedOn entry needs a kind and a ref: ${KINDS_HELP}. Got ${JSON.stringify(dep)}.`,
      };
    }
    switch (kind as DependencyKind) {
      case "item":
      case "card": {
        const item = store.find(ref, ownerThreadId);
        if (item === undefined) {
          return {
            ok: false,
            message: `blockedOn names ${ref}, which is no work item${/^w\d+$/iu.test(ref) ? " in this thread (use the item id for another thread's item)" : ""}.`,
          };
        }
        if (item.id === selfId)
          return { ok: false, message: "An item can't be blocked on itself." };
        if (kind === "item" && !isOpenStatus(item.status)) {
          return {
            ok: false,
            message: `${ref} is already ${item.status}, so it can't block this item. Name what it still waits on.`,
          };
        }
        if (kind === "card" && store.openCards({ itemId: item.id }).length === 0) {
          return {
            ok: false,
            message: `${ref} has no open decision card to wait on. Block on the item itself (kind "item") or raise the card first.`,
          };
        }
        deps.push({ kind: kind as DependencyKind, ref: item.id });
        break;
      }
      case "date": {
        const ms = Date.parse(ref);
        if (Number.isNaN(ms)) {
          return {
            ok: false,
            message: `A date dependency needs an ISO time, not ${JSON.stringify(ref)}.`,
          };
        }
        deps.push({ kind: "date", ref: new Date(ms).toISOString() });
        break;
      }
      default: {
        const expect = dep.expect?.trim();
        deps.push({ kind: kind as DependencyKind, ref, ...(expect ? { expect } : {}) });
      }
    }
  }
  return { ok: true, value: deps };
};

/** The earliest date dependency, which stands in for `wakeAt` when none is given. */
export const earliestDate = (deps: ReadonlyArray<Dependency>): number | undefined => {
  const dates = deps.filter((dep) => dep.kind === "date").map((dep) => Date.parse(dep.ref));
  return dates.length === 0 ? undefined : Math.min(...dates);
};

/** Every dependency the server follows itself, so no check date is needed to notice it. */
export const allTracked = (deps: ReadonlyArray<Dependency>) =>
  deps.length > 0 && deps.every((dep) => TRACKED_KINDS.has(dep.kind));

/**
 * The rule for entering or staying `blocked` with a new reason: it names what it waits on, and a
 * future `wakeAt` to recheck unless the server follows every dependency itself. Undefined when the
 * write is fine, else the sentence to send back.
 */
export const blockedProblem = (
  deps: ReadonlyArray<Dependency>,
  wakeAt: number | null,
  now: number,
  /** No honest date to check an external wait: the owner's review shows it instead. */
  noCheckDate = false,
): string | undefined => {
  if (deps.length === 0) {
    return `A blocked item needs \`blockedOn\`: what it waits on, as ${KINDS_HELP}. Add it in the same call, or use another status.`;
  }
  if (wakeAt !== null && wakeAt <= now) {
    return "A blocked item's `wakeAt` must be in the future: when to recheck it.";
  }
  if (wakeAt === null && !allTracked(deps) && !noCheckDate) {
    return "A blocked item that waits on a person or an event needs `wakeAt`: when to follow up (the next check, not the deadline). With no real date to give, pass `noCheckDate: true` and it shows in your review instead. The server follows item, card, pr and date dependencies itself.";
  }
  return undefined;
};

/** `Blocked on W12, PR …/pull/3, "Plaid replies"`, for state of play and wake lines. */
export const describeDependencies = (store: WorkItemStore, deps: ReadonlyArray<Dependency>) =>
  deps
    .map((dep) => {
      const mark = dep.resolvedAt === undefined ? "" : " (done)";
      switch (dep.kind) {
        case "item":
        case "card": {
          const item = store.get(dep.ref);
          const name = item === undefined ? dep.ref : `${item.ref} ${item.id}`;
          return `${dep.kind === "card" ? "card on " : ""}${name}${mark}`;
        }
        case "pr":
          return `PR ${dep.ref}${mark}`;
        case "date":
          return `${dep.ref}${mark}`;
        case "person":
          return `${dep.ref}${dep.expect === undefined ? "" : ` for ${dep.expect}`}${mark}`;
        default:
          return `"${dep.ref}"${dep.expect === undefined ? "" : ` for ${dep.expect}`}${mark}`;
      }
    })
    .join(", ");

export type DependencyTrigger =
  | { readonly kind: "item"; readonly item: WorkItem }
  | { readonly kind: "card"; readonly itemId: string }
  | { readonly kind: "pr"; readonly matches: (url: string) => boolean };

const matchesTrigger = (dep: Dependency, trigger: DependencyTrigger) => {
  if (dep.resolvedAt !== undefined) return false;
  switch (trigger.kind) {
    case "item":
      return dep.kind === "item" && dep.ref === trigger.item.id;
    case "card":
      return dep.kind === "card" && dep.ref === trigger.itemId;
    case "pr":
      return dep.kind === "pr" && trigger.matches(dep.ref);
  }
};

export const UNBLOCKED_EVENT = "unblocked";
export const DEPENDENCY_DROPPED_EVENT = "dependency_dropped";

const wake = (store: WorkItemStore, item: WorkItem, event: string, key: string, now: number) =>
  store.enqueueWake(
    {
      key: `${item.id}:event:${event}:${key}`,
      threadId: item.ownerThreadId,
      itemId: item.id,
      reason: JSON.stringify({ kind: "assigned", from: `${EVENT_SOURCE}${event}` }),
    },
    now,
  );

/**
 * An item closed, a card was answered or a PR merged: blocked items waiting on it mark it resolved,
 * and an owner wakes once all its tracked dependencies have. A drop resolves nothing and wakes the
 * owner to replan, unless the drop already wakes that owner (`skipOwner`). Returns the woken items.
 */
export const resolveDependents = (
  store: WorkItemStore,
  trigger: DependencyTrigger,
  now: number,
  options?: { readonly skipOwner?: string | undefined },
): WorkItem[] =>
  store.transaction(() => {
    const woken: WorkItem[] = [];
    const dropped = trigger.kind === "item" && trigger.item.status === "dropped";
    if (trigger.kind === "item" && trigger.item.status !== "done" && !dropped) return woken;
    for (const item of store.listAll()) {
      if (item.status !== "blocked") continue;
      if (!item.blockedOn.some((dep) => matchesTrigger(dep, trigger))) continue;
      if (dropped) {
        if (item.ownerThreadId === options?.skipOwner) continue;
        wake(
          store,
          item,
          DEPENDENCY_DROPPED_EVENT,
          `${trigger.item.id}:${trigger.item.revision}`,
          now,
        );
        woken.push(item);
        continue;
      }
      const deps = item.blockedOn.map((dep) =>
        matchesTrigger(dep, trigger) ? { ...dep, resolvedAt: now } : dep,
      );
      store.setBlockedOn(item.id, deps);
      const open = deps.filter((dep) => TRACKED_KINDS.has(dep.kind) && dep.kind !== "date");
      if (open.every((dep) => dep.resolvedAt !== undefined)) {
        wake(store, item, UNBLOCKED_EVENT, String(item.revision), now);
        woken.push(store.get(item.id) ?? item);
      }
    }
    return woken;
  });

/** Item refs this item's tracked dependencies still wait on, for the health query and flags. */
export const unresolved = (deps: ReadonlyArray<Dependency>) =>
  deps.filter((dep) => dep.resolvedAt === undefined);

/** Blocked items whose tracked dependencies have all resolved, yet still sit blocked. */
export const isStaleBlocked = (item: WorkItem) => {
  if (item.status !== "blocked") return false;
  const tracked = item.blockedOn.filter(
    (dep) => dep.kind === "item" || dep.kind === "card" || dep.kind === "pr",
  );
  return tracked.length > 0 && tracked.every((dep) => dep.resolvedAt !== undefined);
};

/** A wait on a person or event with no date to check it: the owner's review shows it. */
export const isUndatedExternalWait = (item: WorkItem) =>
  item.status === "blocked" &&
  item.wakeAt === null &&
  item.blockedOn.some((dep) => !TRACKED_KINDS.has(dep.kind) && dep.resolvedAt === undefined);

/** A blocked item with no `blockedOn`: allowed for items from before it, and flagged. */
export const isUnexplainedBlock = (item: WorkItem) =>
  item.status === "blocked" && item.blockedOn.length === 0;
