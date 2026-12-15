import { assert, describe, it } from "@effect/vitest";

import * as Rules from "./rules.ts";
import { WorkItemStore } from "./WorkItemStore.ts";

const HOUR = 3_600_000;
const NOW = Date.parse("2026-12-15T07:00:00Z");

const open = () => new WorkItemStore(":memory:");

const add = (store: WorkItemStore, owner: string, title: string, extra = {}) => {
  const result = Rules.addItem(
    store,
    { ownerThreadId: owner, requester: "william", title, wakeOwner: false, ...extra },
    NOW,
  );
  assert.isTrue(result.ok, result.ok ? "" : result.message);
  return result.ok ? result.value : (undefined as never);
};

const wakesFor = (store: WorkItemStore, threadId: string) =>
  store
    .queuedWakes()
    .filter((wake) => wake.threadId === threadId)
    .map((wake) => ({ itemId: wake.itemId, from: JSON.parse(wake.reason).from as string }));

describe("W40 blockedOn", () => {
  it("refuses an agent blocking an item without saying what it waits on", () => {
    const store = open();
    const item = add(store, "a", "Ship W67");
    const bare = Rules.updateItem(store, "a", "W1", { status: "blocked" }, NOW, { strict: true });
    assert.isFalse(bare.ok);
    assert.include(bare.ok ? "" : bare.message, "needs `blockedOn`");
    assert.strictEqual(store.get(item.id)?.status, "worker on it");

    // An event the server can't see needs a future check time.
    const event = Rules.updateItem(
      store,
      "a",
      "W1",
      { status: "blocked", blockedOn: [{ kind: "event", ref: "slot b swap" }] },
      NOW,
      { strict: true },
    );
    assert.include(event.ok ? "" : event.message, "needs `wakeAt`");
    const past = Rules.updateItem(
      store,
      "a",
      "W1",
      { status: "blocked", blockedOn: [{ kind: "event", ref: "slot b swap" }], wakeAt: NOW - 1 },
      NOW,
      { strict: true },
    );
    assert.include(past.ok ? "" : past.message, "must be in the future");
    const ok = Rules.updateItem(
      store,
      "a",
      "W1",
      { status: "blocked", blockedOn: [{ kind: "event", ref: "slot b swap" }], wakeAt: NOW + HOUR },
      NOW,
      { strict: true },
    );
    assert.isTrue(ok.ok);
    assert.deepStrictEqual(store.get(item.id)?.blockedOn, [{ kind: "event", ref: "slot b swap" }]);
  });

  it("needs no wakeAt when the server follows every dependency, and resolves refs to ids", () => {
    const store = open();
    const dep = add(store, "b", "W67 delivery");
    add(store, "a", "W40 statuses");
    const blocked = Rules.updateItem(
      store,
      "a",
      "W1",
      { status: "blocked", blockedOn: [{ kind: "item", ref: dep.id }] },
      NOW,
      { strict: true },
    );
    assert.isTrue(blocked.ok);
    assert.deepStrictEqual(blocked.ok ? blocked.value.blockedOn : [], [
      { kind: "item", ref: dep.id },
    ]);
    // A date dependency becomes the wake when none is given.
    add(store, "a", "Check Friday");
    const dated = Rules.updateItem(
      store,
      "a",
      "W2",
      { status: "blocked", blockedOn: [{ kind: "date", ref: "2026-12-18T15:00:00Z" }] },
      NOW,
      { strict: true },
    );
    assert.strictEqual(dated.ok ? dated.value.wakeAt : 0, Date.parse("2026-12-18T15:00:00Z"));
  });

  it("refuses a dependency that is already done, or names no item", () => {
    const store = open();
    const dep = add(store, "b", "Merged already");
    Rules.updateItem(store, "b", "W1", { status: "done" }, NOW);
    add(store, "a", "Waiting");
    const done = Rules.updateItem(
      store,
      "a",
      "W1",
      { status: "blocked", blockedOn: [{ kind: "item", ref: dep.id }] },
      NOW,
      { strict: true },
    );
    assert.include(done.ok ? "" : done.message, "already done");
    const missing = Rules.updateItem(
      store,
      "a",
      "W1",
      { status: "blocked", blockedOn: [{ kind: "item", ref: "W9" }] },
      NOW,
      { strict: true },
    );
    assert.include(missing.ok ? "" : missing.message, "no work item in this thread");
  });

  it("wakes the owner once when every dependency is done (the W40 / W54 / W142 case)", () => {
    const store = open();
    const swap = add(store, "personal", "Slot b swap");
    const sync = add(store, "personal", "Sync 1214");
    const w40 = add(store, "personal", "W40 statuses");
    const w54 = add(store, "other", "W54 waits on the swap too");
    assert.isTrue(
      Rules.updateItem(
        store,
        "personal",
        w40.id,
        {
          status: "blocked",
          blockedOn: [
            { kind: "item", ref: swap.id },
            { kind: "item", ref: sync.id },
          ],
        },
        NOW,
        { strict: true },
      ).ok,
    );
    assert.isTrue(
      Rules.updateItem(
        store,
        "other",
        w54.id,
        { status: "blocked", blockedOn: [{ kind: "item", ref: swap.id }] },
        NOW,
        { strict: true },
      ).ok,
    );
    Rules.updateItem(store, "personal", swap.id, { status: "done" }, NOW + 1);
    // W54 waited only on the swap: it wakes. W40 still waits on the sync.
    assert.deepStrictEqual(wakesFor(store, "other"), [{ itemId: w54.id, from: "event:unblocked" }]);
    assert.deepStrictEqual(wakesFor(store, "personal"), []);
    assert.isDefined(store.get(w40.id)?.blockedOn[0]?.resolvedAt);
    assert.deepStrictEqual(Rules.itemFlags(store.get(w40.id)!), []);

    Rules.updateItem(store, "personal", sync.id, { status: "done" }, NOW + 2);
    assert.deepStrictEqual(wakesFor(store, "personal"), [
      { itemId: w40.id, from: "event:unblocked" },
    ]);
    // Still blocked after the wake: flagged until the owner moves it.
    assert.deepStrictEqual(Rules.itemFlags(store.get(w40.id)!), [
      "dependencies done, still blocked",
    ]);
    // A second close of the same dependency (reopened, closed again) wakes nobody again.
    Rules.updateItem(store, "personal", sync.id, { status: "worker on it" }, NOW + 3);
    Rules.updateItem(store, "personal", sync.id, { status: "done" }, NOW + 4);
    assert.lengthOf(wakesFor(store, "personal"), 1);
    // Leaving blocked clears the list.
    const resumed = Rules.updateItem(
      store,
      "personal",
      w40.id,
      { status: "worker on it" },
      NOW + 5,
    );
    assert.deepStrictEqual(resumed.ok ? resumed.value.blockedOn : ["x"], []);
  });

  it("resolves a card dependency when its card is answered", () => {
    const store = open();
    const asked = add(store, "david", "Pick a venue");
    store.raiseCard(
      {
        requestId: `decision:${asked.id}:0`,
        itemId: asked.id,
        threadId: "david",
        revision: 0,
        question: "Which?",
      },
      NOW,
    );
    add(store, "a", "Book it");
    assert.isTrue(
      Rules.updateItem(
        store,
        "a",
        "W1",
        { status: "blocked", blockedOn: [{ kind: "card", ref: asked.id }] },
        NOW,
        { strict: true },
      ).ok,
    );
    Rules.respondToCard(store, `decision:${asked.id}:0`, "dismissed", NOW + 1, null);
    assert.deepStrictEqual(wakesFor(store, "a"), []);
    store.raiseCard(
      {
        requestId: `decision:${asked.id}:0`,
        itemId: asked.id,
        threadId: "david",
        revision: 0,
        question: "Which?",
      },
      NOW + 2,
    );
    Rules.respondToCard(store, `decision:${asked.id}:0`, "answered", NOW + 3, null);
    assert.deepStrictEqual(
      wakesFor(store, "a").map((wake) => wake.from),
      ["event:unblocked"],
    );
  });

  it("flags blocked items from before the rule instead of refusing them, and lets the CLI write them", () => {
    const store = open();
    const legacy = add(store, "a", "Old blocked", { status: "blocked" });
    assert.deepStrictEqual(Rules.itemFlags(legacy), ["blocked without blockedOn"]);
    assert.deepInclude(Rules.presentItem(legacy), { flags: ["blocked without blockedOn"] });
    // An agent can still edit its note without being forced to fix it in the same call.
    assert.isTrue(
      Rules.updateItem(store, "a", "W1", { note: "still waiting" }, NOW, { strict: true }).ok,
    );
  });

  it("refuses leaving an item waiting on William with no card and no wake", () => {
    const store = open();
    const item = add(store, "a", "Ask");
    Rules.askFromCli(store, "a", "W1", { needs: "input", question: "Q?" }, NOW);
    // The card is open: editing the note is fine.
    assert.isTrue(Rules.updateItem(store, "a", "W1", { note: "ctx" }, NOW, { strict: true }).ok);
    Rules.withdrawCard(store, "a", "W1", "settled", NOW + 1);
    const stuck = Rules.updateItem(store, "a", "W1", { note: "more" }, NOW + 2, { strict: true });
    assert.include(stuck.ok ? "" : stuck.message, "no open card and no wakeAt");
    const revisit = Rules.updateItem(store, "a", "W1", { wakeAt: NOW + HOUR }, NOW + 2, {
      strict: true,
    });
    assert.isTrue(revisit.ok);
    assert.strictEqual(store.get(item.id)?.status, "waiting on William");
  });

  it("keeps a store from before blockedOn, reading its blocked items as unexplained", () => {
    const store = open();
    const item = add(store, "a", "x", { status: "blocked" });
    assert.deepStrictEqual(store.get(item.id)?.blockedOn, []);
  });
});
