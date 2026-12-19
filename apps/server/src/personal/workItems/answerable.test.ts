import { assert, describe, it } from "@effect/vitest";

import { answerableCards, answerableView } from "./answerable.ts";
import { formatTurnBlock, formatWakeLine } from "./format.ts";
import * as Rules from "./rules.ts";
import { WAITING, type WorkItem, WorkItemStore } from "./WorkItemStore.ts";
import * as WorkIndex from "./workIndex.ts";

const HOUR = 3_600_000;
// Dec 15, 01:19 Central.
const NOW = Date.parse("2026-12-15T07:19:00Z");

const waiting = (store: WorkItemStore, thread: string, title: string, extra = {}) => {
  const added = Rules.addItem(
    store,
    { ownerThreadId: thread, requester: "william", title, wakeOwner: false, ...extra },
    NOW - 10 * HOUR,
  );
  assert.isTrue(added.ok);
  const item = added.ok ? added.value : (undefined as never);
  return store.update(item.id, { status: WAITING }, NOW - 9 * HOUR)!;
};

const raise = (store: WorkItemStore, item: WorkItem, at: number) =>
  store.raiseCard(
    {
      requestId: `decision:${item.id}:${item.revision}`,
      itemId: item.id,
      threadId: item.ownerThreadId,
      revision: item.revision,
      question: item.title,
    },
    at,
  );

/** The shape of the waiting list at 01:19 CT on Dec 15. */
const replay = () => {
  const store = new WorkItemStore(":memory:");
  // Three waits with a future wake and no card, W133 and W134 among them.
  const w133 = waiting(store, "factory", "W133 recheck the slot swap", { wakeAt: NOW + 5 * HOUR });
  waiting(store, "factory", "W134 recheck Plaid", { wakeAt: NOW + 6 * HOUR });
  waiting(store, "epsa", "Coach emails after the meeting", { wakeAt: NOW + 30 * HOUR });
  // Eleven open cards before revision checks.
  const current = [
    waiting(store, "epsa", "Coach rankings: wider rollout", { deadline: "2026-12-16" }),
    waiting(store, "personal", "Ship the GTD batch"),
    waiting(store, "personal", "Pick the dashboard layout"),
    waiting(store, "david", "Approve the newsletter"),
    waiting(store, "david", "Venue for the offsite"),
    waiting(store, "garage", "Shelf depth"),
    waiting(store, "garage", "Which bins"),
  ];
  current.forEach((item, index) => raise(store, item, NOW - 8 * HOUR + index * 60_000));
  const stale = [
    waiting(store, "personal", "Old ask on the sidebar"),
    waiting(store, "factory", "Old ask on the outbox"),
    waiting(store, "epsa", "Old ask on rosters"),
  ];
  for (const item of stale) {
    raise(store, item, NOW - 8 * HOUR);
    // The item moved on after its card went up.
    store.update(item.id, { note: "replanned" }, NOW - 7 * HOUR);
  }
  // An ask its owner snoozed after raising it, its deadline already past: the snooze holds.
  const snoozed = waiting(store, "david", "Renew the domain", { deadline: "2026-12-14" });
  raise(store, snoozed, NOW - 8 * HOUR);
  store.update(snoozed.id, { wakeAt: NOW + 2 * HOUR }, NOW - HOUR);
  // Two items wait on the venue answer, so it comes before older asks without a deadline.
  const venue = current[4]!;
  for (const title of ["Book flights", "Send invites"]) {
    const blocked = Rules.addItem(
      store,
      { ownerThreadId: "david", requester: "william", title, wakeOwner: false },
      NOW - 6 * HOUR,
    );
    assert.isTrue(blocked.ok);
    Rules.updateItem(
      store,
      "david",
      blocked.ok ? blocked.value.ref : "",
      { status: "blocked", blockedOn: [{ kind: "card", ref: venue.id }] },
      NOW - 6 * HOUR,
    );
  }
  return { store, w133, snoozed };
};

describe("W79 answerable view", () => {
  it("replays Dec 15 01:19 CT: only current cards with no future wake are answerable", () => {
    const { store, snoozed } = replay();
    assert.lengthOf(
      store.listAll().filter((item) => item.status === WAITING),
      14,
    );
    assert.lengthOf(store.openCards(), 11);

    const view = answerableView(store, NOW);
    assert.deepStrictEqual(
      view.answerable.map((entry) => entry.item.title),
      [
        "Coach rankings: wider rollout",
        "Venue for the offsite",
        "Ship the GTD batch",
        "Pick the dashboard layout",
        "Approve the newsletter",
        "Shelf depth",
        "Which bins",
      ],
    );
    assert.deepStrictEqual(view.deferred.map((entry) => entry.item.title).toSorted(), [
      "Coach emails after the meeting",
      "Renew the domain",
      "W133 recheck the slot swap",
      "W134 recheck Plaid",
    ]);
    assert.deepStrictEqual(view.repair.map((entry) => entry.item.title).toSorted(), [
      "Old ask on rosters",
      "Old ask on the outbox",
      "Old ask on the sidebar",
    ]);

    // Every surface reads the same view: the sidebar's threads, David's list, the Work page.
    assert.deepStrictEqual(WorkIndex.cardThreadIds(answerableCards(store, NOW)).toSorted(), [
      "david",
      "epsa",
      "garage",
      "personal",
    ]);
    const listed = Rules.listOpenCards(store, undefined, NOW);
    assert.deepStrictEqual(
      listed.cards.filter((card) => card.state === "answerable").map((card) => card.title),
      view.answerable.map((entry) => entry.item.title),
    );
    assert.deepStrictEqual(
      listed.cards.filter((card) => card.state !== "answerable").map((card) => card.state),
      ["stale", "stale", "stale", "stale"],
    );
    assert.lengthOf(listed.waiting, 3);
    const index = WorkIndex.presentWorkIndex(store.listAll(), new Map(), view).items;
    assert.lengthOf(
      index.filter((item) => item.card !== undefined),
      7,
    );
    assert.strictEqual(index.find((item) => item.title === "Venue for the offsite")?.unblocks, 2);

    // The snooze is kept past its due date; its owner alone hears of the clash.
    assert.include(
      Rules.healthFlags(store, store.get(snoozed.id)!, NOW),
      "snoozed past its deadline",
    );
    const block =
      formatTurnBlock({
        open: store.list("factory"),
        closed: [],
        asks: new Map(
          [...view.answerable, ...view.deferred, ...view.repair].map((entry) => [
            entry.item.id,
            entry.state,
          ]),
        ),
      }) ?? "";
    assert.include(block, "deferred until their wake: W1, W2");
    assert.include(block, "re-ask with t3_request_decision or move them on): W3");
  });

  it("at the wake, tells the owner once to recheck and never brings back a settled card", () => {
    const { store, w133 } = replay();
    // William answered W133's earlier card "Later": settled, with the item on a new revision.
    const asked = store.get(w133.id)!;
    raise(store, asked, NOW - 3 * HOUR);
    Rules.respondToCard(
      store,
      `decision:${asked.id}:${asked.revision}`,
      "answered",
      NOW - HOUR,
      null,
    );
    Rules.holdAsk(
      store,
      "factory",
      asked.id,
      "Later",
      Rules.answerOutcome("Later", "input", NOW - HOUR),
      NOW - HOUR,
    );
    const later = store.get(w133.id)!;
    assert.isAbove(later.wakeAt ?? 0, NOW);

    const at = later.wakeAt! + 1;
    const due = store.dueWakes(at).filter((item) => item.id === w133.id);
    assert.lengthOf(due, 1);
    const line = formatWakeLine({ item: due[0]!, reason: { kind: "due" } });
    assert.include(line, "recheck: verify against live state");
    assert.include(line, "never re-ask from an old item note alone");
    assert.include(line, "if already done, update the item and move on without raising a card");
    store.clearWake(w133.id, later.wakeAt!);
    assert.lengthOf(
      store.dueWakes(at + 10_000).filter((item) => item.id === w133.id),
      0,
    );

    const view = answerableView(store, at);
    const entry = view.repair.find((candidate) => candidate.item.id === w133.id);
    assert.isDefined(entry);
    assert.isUndefined(entry!.card);
    assert.strictEqual(store.card(`decision:${asked.id}:${asked.revision}`)?.state, "answered");
    assert.notInclude(
      answerableCards(store, at).map((card) => card.itemId),
      w133.id,
    );
  });
});
