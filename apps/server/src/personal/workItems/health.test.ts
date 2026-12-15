import { assert, describe, it } from "@effect/vitest";

import * as Rules from "./rules.ts";
import { WorkItemStore } from "./WorkItemStore.ts";

const HOUR = 3_600_000;
const NOW = Date.parse("2026-12-15T07:00:00Z");

const add = (store: WorkItemStore, owner: string, title: string, extra = {}) => {
  const result = Rules.addItem(
    store,
    { ownerThreadId: owner, requester: "william", title, wakeOwner: false, ...extra },
    NOW - HOUR,
  );
  assert.isTrue(result.ok, result.ok ? "" : result.message);
  return result.ok ? result.value : (undefined as never);
};

// Outside jobs (the CLI) write what agents can't any more, so a legacy item looks like this.
const loose = (store: WorkItemStore, owner: string, ref: string, patch: Rules.PatchRequest) =>
  assert.isTrue(Rules.updateItem(store, owner, ref, patch, NOW - HOUR).ok);

const flagsBy = (store: WorkItemStore, owner: string | undefined, now = NOW) =>
  Object.fromEntries(
    Rules.itemHealth(store, owner, now).map((item) => [
      `${item.ownerThreadId} ${item.title}`,
      item.flags,
    ]),
  );

describe("W84 item health", () => {
  it("reports each repair once, per owner or for every owner", () => {
    const store = new WorkItemStore(":memory:");
    const dep = add(store, "b", "Outbox", { nextAction: "title" });
    add(store, "a", "Legacy block", { nextAction: "title" });
    loose(store, "a", "W1", { status: "blocked" });
    add(store, "a", "Stale block", { nextAction: "title" });
    loose(store, "a", "W2", { status: "blocked", blockedOn: [{ kind: "item", ref: dep.id }] });
    add(store, "a", "Waiting on Plaid", { nextAction: "title" });
    loose(store, "a", "W3", { status: "blocked", blockedOn: [{ kind: "person", ref: "Plaid" }] });
    add(store, "a", "Missed wake", { nextAction: "title", wakeAt: NOW - HOUR + 1 });
    add(store, "a", "Nothing next");
    add(store, "a", "Fine", { nextAction: "Push the branch" });
    const asked = Rules.addItem(
      store,
      {
        ownerThreadId: "a",
        requester: "b",
        title: "Asked by b",
        nextAction: "title",
        wakeOwner: true,
      },
      NOW - HOUR,
    );
    assert.isTrue(asked.ok);
    // b's dependency finishes, so a's W2 is left blocked on nothing.
    Rules.updateItem(
      store,
      "b",
      "W1",
      { status: "done", result: { text: "built", proven: "built", evidence: "tests" } },
      NOW - HOUR,
      { strict: true, actor: "b" },
    );

    const queued = store.queuedWakes().length;
    const before = JSON.stringify(store.listAll({ includeClosed: true }));
    const expected = {
      "a Legacy block": ["blocked without blockedOn"],
      "a Stale block": ["dependencies done, still blocked"],
      "a Waiting on Plaid": ["waiting on a person or event with no date to check"],
      "a Missed wake": ["wakeAt passed unfired"],
      "a Nothing next": ["no next step"],
      "a Asked by b": ["request not taken up"],
    };
    assert.deepStrictEqual(flagsBy(store, "a"), expected);
    assert.deepStrictEqual(flagsBy(store, undefined), expected);
    assert.deepStrictEqual(flagsBy(store, "b"), {});

    // Read-only: a rerun reports the same, writes nothing and wakes no one.
    assert.deepStrictEqual(flagsBy(store, "a"), expected);
    assert.strictEqual(JSON.stringify(store.listAll({ includeClosed: true })), before);
    assert.strictEqual(store.queuedWakes().length, queued);

    // The owner acting on the request takes it up, and its flag goes.
    assert.isTrue(
      Rules.updateItem(store, "a", "W7", { nextAction: "Reply to b" }, NOW, {
        strict: true,
        actor: "a",
      }).ok,
    );
    assert.notProperty(flagsBy(store, "a"), "a Asked by b");
  });
});
