// oxlint-disable effecttsgo/node-builtin-import -- a real file proves a restart keeps the next step.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import { formatTurnBlock, formatWakeLine } from "./format.ts";
import * as Rules from "./rules.ts";
import { WorkItemStore } from "./WorkItemStore.ts";

const HOUR = 3_600_000;
const NOW = Date.parse("2026-12-15T07:00:00Z");
const PROJECT = [{ kind: "project", ref: "p-t3pers" }];

const add = (store: WorkItemStore, owner: string, title: string, extra = {}) => {
  const result = Rules.addItem(
    store,
    { ownerThreadId: owner, requester: "william", title, wakeOwner: false, ...extra },
    NOW,
  );
  assert.isTrue(result.ok, result.ok ? "" : result.message);
  return result.ok ? result.value : (undefined as never);
};

const update = (store: WorkItemStore, owner: string, ref: string, patch: Rules.PatchRequest) => {
  const result = Rules.updateItem(store, owner, ref, patch, NOW, { strict: true, actor: owner });
  assert.isTrue(result.ok, result.ok ? "" : result.message);
  return result.ok ? result.value : (undefined as never);
};

const flagged = (store: WorkItemStore) =>
  store.listAll().filter((item) => Rules.lacksNextStep(store, item, NOW));

describe("W86 next step", () => {
  it("keeps W67's next step through its dependency clearing and a restart", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "work-items-next-"));
    const file = NodePath.join(dir, "items.sqlite");
    try {
      const store = new WorkItemStore(file);
      const dep = add(store, "factory", "Agent delivery outbox");
      add(store, "personal", "W67 notes reach agents", {
        nextAction: "Stage slot b and replay the Dec 15 wake",
        vaultRefs: PROJECT,
      });
      update(store, "personal", "W1", {
        status: "blocked",
        blockedOn: [{ kind: "item", ref: dep.id }],
      });
      Rules.updateItem(
        store,
        "factory",
        "W1",
        { status: "done", result: { text: "outbox built", proven: "built", evidence: "tests" } },
        NOW,
        { strict: true, actor: "factory" },
      );
      const wake = store.queuedWakes().find((queued) => queued.threadId === "personal");
      assert.isDefined(wake);
      const item = store.find("W1", "personal")!;
      const line = formatWakeLine({ item, reason: JSON.parse(wake!.reason), dependents: [] });
      assert.include(line, "next: Stage slot b and replay the Dec 15 wake");
      store.close();

      // A restart (or a compacted thread reading its turn block) still has it.
      const reopened = new WorkItemStore(file);
      const again = reopened.find("W1", "personal")!;
      assert.deepStrictEqual(again.nextAction, { text: "Stage slot b and replay the Dec 15 wake" });
      assert.include(
        formatTurnBlock({ open: [again], closed: [] }) ?? "",
        "next: Stage slot b and replay the Dec 15 wake",
      );
      assert.strictEqual(
        Rules.presentItem(again).nextAction,
        "Stage slot b and replay the Dec 15 wake",
      );
      reopened.close();
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  const cases = [
    { label: "without", vaultRefs: undefined },
    { label: "with", vaultRefs: PROJECT },
  ];

  it.each(cases)(
    "flags a parent left with no next step once its child finishes, $label vaultRefs",
    ({ vaultRefs }) => {
      const store = new WorkItemStore(":memory:");
      const child = add(store, "child", "Build the health query", { nextAction: "title" });
      add(store, "parent", "W84 health", vaultRefs ? { vaultRefs } : {});
      update(store, "parent", "W1", { nextAction: child.id });
      assert.include(
        formatTurnBlock({ open: store.list("parent"), closed: [] }) ?? "",
        `next: item ${child.id}`,
      );
      assert.deepStrictEqual(flagged(store), []);

      Rules.updateItem(
        store,
        "child",
        "W1",
        { status: "done", result: { text: "query built", proven: "built", evidence: "tests" } },
        NOW,
        { strict: true, actor: "child" },
      );
      assert.deepStrictEqual(
        flagged(store).map((item) => item.title),
        ["W84 health"],
      );
    },
  );

  it.each(cases)(
    "flags nothing with a live step, a wait, a wake, a card or a closed item, $label vaultRefs",
    ({ vaultRefs }) => {
      const store = new WorkItemStore(":memory:");
      const extra = vaultRefs ? { vaultRefs } : {};
      const other = add(store, "other", "Plaid upload route", { nextAction: "title" });
      add(store, "a", "Run the sync", { ...extra, nextAction: "title" });
      add(store, "a", "Stage the batch", { ...extra, nextAction: "Push and swap slot b" });
      add(store, "a", "Wait on Plaid", extra);
      update(store, "a", "W3", { status: "blocked", blockedOn: [{ kind: "item", ref: other.id }] });
      add(store, "a", "Recheck tomorrow", { ...extra, wakeAt: NOW + HOUR });
      const asked = add(store, "a", "Ask William", extra);
      store.raiseCard(
        {
          requestId: `decision:${asked.id}:0`,
          itemId: asked.id,
          threadId: "a",
          revision: 0,
          question: "Ship it?",
        },
        NOW,
      );
      add(store, "a", "Done thing", extra);
      update(store, "a", "W6", {
        status: "done",
        result: { text: "sent", proven: "acknowledged", evidence: "reply" },
      });
      add(store, "a", "Dropped thing", extra);
      update(store, "a", "W7", { status: "dropped", result: { text: "Someday list" } });

      assert.deepStrictEqual(
        flagged(store).map((item) => item.title),
        [],
      );
      // The bare open item, no step at all, is the one that would show.
      add(store, "a", "Nothing next", extra);
      assert.deepStrictEqual(
        flagged(store).map((item) => item.title),
        ["Nothing next"],
      );
    },
  );

  it("refuses a next step naming no other item", () => {
    const store = new WorkItemStore(":memory:");
    add(store, "a", "Solo");
    const self = Rules.updateItem(store, "a", "W1", { nextAction: "W1" }, NOW, { strict: true });
    assert.isFalse(self.ok);
    const missing = Rules.updateItem(store, "a", "W1", { nextAction: "W9" }, NOW, { strict: true });
    assert.isFalse(missing.ok);
    assert.isNull(update(store, "a", "W1", { nextAction: "" }).nextAction);
  });
});
