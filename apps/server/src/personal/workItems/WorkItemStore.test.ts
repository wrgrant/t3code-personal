// oxlint-disable effecttsgo/node-builtin-import -- a real file proves restarts keep items.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { assert, describe, it } from "@effect/vitest";

import * as Rules from "./rules.ts";
import { WorkItemStore } from "./WorkItemStore.ts";

const open = () => new WorkItemStore(":memory:");

describe("WorkItemStore", () => {
  it("numbers refs per owner thread", () => {
    const store = open();
    const a1 = store.add({ ownerThreadId: "a", requester: "william", title: "PR one" }, 1);
    const a2 = store.add({ ownerThreadId: "a", requester: "william", title: "PR two" }, 2);
    const b1 = store.add({ ownerThreadId: "b", requester: "a", title: "Research" }, 3);
    assert.deepStrictEqual([a1.ref, a2.ref, b1.ref], ["W1", "W2", "W1"]);
    assert.strictEqual(a1.status, "worker on it");
    assert.strictEqual(store.find("w2", "a")?.id, a2.id);
    assert.strictEqual(store.find("W1", "b")?.id, b1.id);
    assert.strictEqual(store.find(b1.id, undefined)?.title, "Research");
    assert.strictEqual(store.find("W1", undefined), undefined);
  });

  it("merges links, clears notes and hides closed items from the open list", () => {
    const store = open();
    const item = store.add(
      {
        ownerThreadId: "a",
        requester: "william",
        title: "Ship it",
        links: { prUrl: "https://github.com/o/r/pull/1", urls: ["https://x.test"] },
        note: "draft",
      },
      1,
    );
    const updated = store.update(
      item.id,
      { links: { workerThreadId: "w", urls: ["https://y.test"] }, note: null, status: "blocked" },
      5,
    )!;
    assert.deepStrictEqual(updated.links, {
      prUrl: "https://github.com/o/r/pull/1",
      workerThreadId: "w",
      urls: ["https://x.test", "https://y.test"],
    });
    assert.strictEqual(updated.note, null);
    assert.strictEqual(updated.status, "blocked");
    assert.strictEqual(updated.updatedAt, 5);
    store.update(item.id, { status: "done" }, 6);
    assert.deepStrictEqual(store.list("a"), []);
    assert.strictEqual(store.list("a", { includeClosed: true }).length, 1);
  });

  it("returns due wakes and clears only the wake that fired", () => {
    const store = open();
    const due = store.add({ ownerThreadId: "a", requester: "william", title: "x", wakeAt: 100 }, 1);
    store.add({ ownerThreadId: "a", requester: "william", title: "y", wakeAt: 500 }, 1);
    assert.deepStrictEqual(
      store.dueWakes(200).map((item) => item.id),
      [due.id],
    );
    // Rescheduled after it was read: the old wake must not clear the new one.
    store.update(due.id, { wakeAt: 300 }, 2);
    store.clearWake(due.id, 100);
    assert.strictEqual(store.get(due.id)?.wakeAt, 300);
    store.clearWake(due.id, 300);
    assert.strictEqual(store.get(due.id)?.wakeAt, null);
  });

  it("reports items closed since the last turn block once", () => {
    const store = open();
    const item = store.add({ ownerThreadId: "a", requester: "william", title: "x" }, 1);
    assert.deepStrictEqual(store.takeClosedSinceLastBlock("a", 10), []);
    store.update(item.id, { status: "done" }, 20);
    assert.deepStrictEqual(
      store.takeClosedSinceLastBlock("a", 30).map((closed) => closed.ref),
      ["W1"],
    );
    assert.deepStrictEqual(store.takeClosedSinceLastBlock("a", 40), []);
  });

  it("keeps items across reopening the file", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "work-items-store-"));
    const path = NodePath.join(dir, "items.sqlite");
    const first = new WorkItemStore(path);
    first.add({ ownerThreadId: "a", requester: "william", title: "x", wakeAt: 9 }, 1);
    first.close();
    const second = new WorkItemStore(path);
    assert.strictEqual(second.dueWakes(10).length, 1);
    second.close();
    NodeFS.rmSync(dir, { recursive: true, force: true });
  });

  it("keeps one record per card through its lifecycle", () => {
    const store = open();
    const item = store.add({ ownerThreadId: "a", requester: "william", title: "Venue" }, 1);
    const card = { requestId: "decision:x:0", itemId: item.id, threadId: "a", revision: 0 };
    assert.strictEqual(store.raiseCard({ ...card, question: "Q?", expiresAt: 50 }, 2), "raised");
    assert.strictEqual(store.raiseCard({ ...card, question: "Q2?" }, 3), "amended");
    assert.deepInclude(store.card(card.requestId), { question: "Q2?", expiresAt: 50 });
    assert.deepStrictEqual(store.expireCards(49), []);
    assert.strictEqual(store.expireCards(50)[0]?.state, "expired");
    // A late answer to an expired card is refused with the card; reopening clears that.
    assert.strictEqual(store.respondToCard(card.requestId, "answered", 51)?.state, "expired");
    assert.strictEqual(store.raiseCard({ ...card, question: "Q3?" }, 52), "reopened");
    assert.strictEqual(store.respondToCard(card.requestId, "answered", 53), undefined);
    assert.strictEqual(store.card(card.requestId)?.state, "answered");
    assert.isFalse(
      store.closeCard(card.requestId, "withdrawn", "late", 54, { pendingClose: true }),
    );
    assert.deepStrictEqual(
      store.card(card.requestId)?.history.map((event) => event.event),
      ["raised", "amended", "expired", "reopened", "answered"],
    );
  });

  it("withdraws an item's open card when the item closes, whoever closes it", () => {
    const store = open();
    const item = store.add({ ownerThreadId: "a", requester: "william", title: "Venue" }, 1);
    const card = { requestId: "decision:y:0", itemId: item.id, threadId: "a", revision: 0 };
    store.raiseCard({ ...card, question: "Q?" }, 2);
    store.update(item.id, { status: "blocked" }, 3);
    assert.strictEqual(store.card(card.requestId)?.state, "open");
    store.update(item.id, { status: "dropped" }, 4);
    assert.deepInclude(store.card(card.requestId), {
      state: "withdrawn",
      reason: "item closed (dropped)",
      pendingClose: true,
    });
    store.settleCard(card.requestId, 4);
    assert.lengthOf(store.cardsPendingClose(), 0);
  });

  it("adds the card attachment column to a store from before it, keeping its cards", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "work-items-attachment-"));
    try {
      const path = NodePath.join(dir, "items.sqlite");
      const before = new NodeSqlite.DatabaseSync(path);
      before.exec(`CREATE TABLE decision_cards (
        request_id TEXT PRIMARY KEY, item_id TEXT NOT NULL, thread_id TEXT NOT NULL,
        revision INTEGER NOT NULL, question TEXT NOT NULL, state TEXT NOT NULL, reason TEXT,
        raised_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, expires_at INTEGER,
        closed_at INTEGER, pending_close INTEGER NOT NULL DEFAULT 0,
        history TEXT NOT NULL DEFAULT '[]');
        INSERT INTO decision_cards (request_id, item_id, thread_id, revision, question, state,
          raised_at, updated_at) VALUES ('decision:old:0', 'old', 'a', 0, 'Q?', 'open', 1, 1);`);
      before.close();
      const store = new WorkItemStore(path);
      assert.strictEqual(store.card("decision:old:0")?.attachment, undefined);
      assert.deepStrictEqual(store.card("decision:old:0")?.options, []);
      const card = { requestId: "decision:old:0", itemId: "old", threadId: "a", revision: 0 };
      const options = [{ label: "Ship both", intent: "approve" as const }, { label: "Legacy" }];
      store.raiseCard({ ...card, question: "Q?", attachment: { text: "Exact" }, options }, 2);
      assert.deepStrictEqual(store.card(card.requestId)?.attachment, { text: "Exact" });
      assert.deepStrictEqual(store.card(card.requestId)?.options, options);
      store.close();
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("opens a store from before the GTD batch: items keep their status, new fields read empty", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "work-items-gtd-"));
    try {
      const path = NodePath.join(dir, "items.sqlite");
      const before = new NodeSqlite.DatabaseSync(path);
      // The live schema at 56818d20e3, before the GTD batch's columns.
      before.exec(`CREATE TABLE work_items (
        id TEXT PRIMARY KEY, owner_thread_id TEXT NOT NULL, seq INTEGER NOT NULL,
        requester TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL, needs TEXT, due TEXT,
        links TEXT NOT NULL DEFAULT '{}', note TEXT, wake_at INTEGER,
        wake_version INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, answer TEXT, answered_at INTEGER,
        UNIQUE (owner_thread_id, seq));
        INSERT INTO work_items (id, owner_thread_id, seq, requester, title, status, created_at, updated_at)
          VALUES ('wi_blocked', 'a', 1, 'b', 'Old blocked', 'blocked', 1, 1),
                 ('wi_working', 'a', 2, 'william', 'Old working', 'worker on it', 1, 1),
                 ('wi_waiting', 'a', 3, 'william', 'Old waiting', 'waiting on William', 1, 1);`);
      before.close();
      const store = new WorkItemStore(path);
      assert.deepStrictEqual(
        store.list("a").map((item) => [item.id, item.status, item.blockedOn]),
        [
          ["wi_blocked", "blocked", []],
          ["wi_working", "worker on it", []],
          ["wi_waiting", "waiting on William", []],
        ],
      );
      // Items from before the proof rule close as they always did, even from an agent (W88).
      assert.isFalse(store.get("wi_working")?.proofRequired);
      const closed = Rules.updateItem(store, "a", "W2", { status: "done" }, 2, { strict: true });
      assert.isTrue(closed.ok);
      assert.isTrue(
        store.add({ ownerThreadId: "a", requester: "william", title: "New" }, 3).proofRequired,
      );
      store.close();
      // Opening again is a no-op.
      new WorkItemStore(path).close();
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});
