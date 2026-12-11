// oxlint-disable effecttsgo/node-builtin-import -- runs the CLI the way ea-jobs does, as a node process.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { assert, describe, it } from "@effect/vitest";

import { WorkItemStore } from "./WorkItemStore.ts";

const CLI = NodePath.join(import.meta.dirname, "cli.ts");

const cli = (db: string, ...args: string[]) => {
  const result = NodeChildProcess.spawnSync(process.execPath, [CLI, ...args, "--db", db], {
    encoding: "utf8",
  });
  return {
    status: result.status,
    json: result.stdout ? JSON.parse(result.stdout) : undefined,
    error: result.stderr ? JSON.parse(result.stderr).error : undefined,
  };
};

describe("work items CLI", () => {
  it("adds, updates, gets and lists through the server's store, queueing the owner's wake", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "work-items-cli-"));
    const db = NodePath.join(dir, "items.sqlite");
    const added = cli(
      db,
      "add",
      "--thread",
      "david",
      "--title",
      "Call Sam",
      "--link",
      "https://a.test",
      "--wake",
      "2030-01-01T09:00:00Z",
    );
    assert.strictEqual(added.status, 0);
    assert.deepInclude(added.json, {
      ref: "W1",
      ownerThreadId: "david",
      requester: "william",
      wakeAt: "2030-01-01T09:00:00.000Z",
    });

    // Waiting on William is set only by a card that asks him.
    assert.notStrictEqual(
      cli(db, "update", "W1", "--thread", "david", "--status", "waiting on William").status,
      0,
    );
    const updated = cli(db, "update", "W1", "--thread", "david", "--status", "blocked");
    assert.strictEqual(updated.json.status, "blocked");
    assert.strictEqual(cli(db, "get", added.json.id).json.status, "blocked");
    assert.deepStrictEqual(
      cli(db, "list", "--wakes").json.items.map((item: { ref: string }) => item.ref),
      ["W1"],
    );

    assert.strictEqual(cli(db, "add", "--owner", "david").status, 2);
    const badStatus = cli(db, "update", "W1", "--owner", "david", "--status", "finished");
    assert.strictEqual(badStatus.status, 2);
    const badWake = cli(db, "add", "--owner", "david", "--title", "x", "--wake-at", "soon");
    assert.strictEqual(badWake.status, 1);
    assert.strictEqual(badWake.error.code, "invalid_request");
    assert.strictEqual(cli(db, "get", "W7", "--owner", "david").error.code, "not_found");

    const store = new WorkItemStore(db);
    try {
      assert.deepStrictEqual(
        store.queuedWakes().map((wake) => wake.threadId),
        ["david"],
      );
    } finally {
      store.close();
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accepts a thread's bare uuid, hash or prefixed id and stores the thread's own id", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "work-items-cli-ids-"));
    const db = NodePath.join(dir, "personal-work-items.sqlite");
    const uuid = "f9af6eff-00ff-4b83-b1ab-b79f50b4aa5e";
    const foreman = `thread:project:5d398b5d-28fd-4a66-9c85-0ce4e060692d:${uuid}`;
    const hash = "84d55c9a15f5d980fe70a0839aecd0c48bfe20e30a8257b7d8c7968daa918060";
    const state = new NodeSqlite.DatabaseSync(NodePath.join(dir, "statev2.sqlite"));
    state.exec(
      "CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT)",
    );
    const insert = state.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?)");
    insert.run(foreman, null);
    insert.run(`mcp:launch:${hash}`, null);
    insert.run("mcp:6f04bb6d-e349-4ec3-a3da-1fe45cc1db0f", null);
    insert.run("deleted-thread", "2026-12-01T00:00:00Z");
    state.close();
    try {
      const added = cli(db, "add", "--thread", uuid, "--title", "Run W3", "--worker", hash);
      assert.strictEqual(added.status, 0, JSON.stringify(added.error));
      assert.strictEqual(added.json.ownerThreadId, foreman);
      assert.strictEqual(added.json.links.workerThreadId, `mcp:launch:${hash}`);
      const byHash = cli(
        db,
        "add",
        "--thread",
        hash,
        "--title",
        "x",
        "--requester",
        "6f04bb6d-e349-4ec3-a3da-1fe45cc1db0f",
      );
      assert.strictEqual(byHash.json.ownerThreadId, `mcp:launch:${hash}`);
      assert.strictEqual(byHash.json.requester, "mcp:6f04bb6d-e349-4ec3-a3da-1fe45cc1db0f");
      assert.strictEqual(
        cli(db, "add", "--thread", hash, "--title", "y", "--requester", "ea-jobs").json.requester,
        "ea-jobs",
      );
      assert.strictEqual(
        cli(db, "update", "W1", "--thread", foreman, "--status", "done").json.status,
        "done",
      );
      assert.strictEqual(cli(db, "get", "W1", "--thread", uuid).json.ownerThreadId, foreman);
      assert.strictEqual(cli(db, "list", "--thread", uuid, "--all").json.items.length, 1);
      const reported = cli(
        db,
        "next-wake",
        "--thread",
        uuid,
        "--source",
        "ea-jobs",
        "--at",
        "2026-12-08T10:12:00-08:00",
      );
      assert.strictEqual(reported.status, 0, JSON.stringify(reported.error));
      assert.strictEqual(reported.json.threadId, foreman);
      assert.strictEqual(
        cli(
          db,
          "next-wake",
          "--thread",
          "deleted-thread",
          "--source",
          "x",
          "--at",
          "2030-01-01T00:00:00Z",
        ).error.code,
        "thread_not_found",
      );
      const unknown = cli(db, "add", "--thread", "deleted-thread", "--title", "x");
      assert.strictEqual(unknown.status, 1);
      assert.strictEqual(unknown.error.code, "thread_not_found");
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("withdraws an item's open card and lists open cards, for the server to take down", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "work-items-cli-cards-"));
    const db = NodePath.join(dir, "items.sqlite");
    try {
      const item = cli(db, "add", "--thread", "david", "--title", "Venue", "--no-wake").json;
      const none = cli(db, "withdraw", "W1", "--thread", "david");
      assert.strictEqual(none.status, 0);
      assert.deepStrictEqual(none.json, { withdrawn: false, message: "No open card for W1." });

      const store = new WorkItemStore(db);
      const requestId = `decision:${item.id}:0`;
      store.raiseCard(
        { requestId, itemId: item.id, threadId: "david", revision: 0, question: "Which venue?" },
        1,
      );
      const listed = cli(db, "decisions").json.cards;
      assert.lengthOf(listed, 1);
      assert.deepInclude(listed[0], {
        item: "W1",
        title: "Venue",
        threadId: "david",
        question: "Which venue?",
        raisedAt: "1970-01-01T00:00:00.001Z",
      });
      assert.match(listed[0].age, /^\d+d$/u);
      assert.lengthOf(cli(db, "decisions", "--thread", "someone-else").json.cards, 0);

      const withdrawn = cli(db, "withdraw", "W1", "--thread", "david", "--reason", "booked");
      assert.deepStrictEqual(withdrawn.json, {
        withdrawn: true,
        message: "Withdrawn: booked (W1).",
      });
      assert.lengthOf(cli(db, "decisions").json.cards, 0);
      assert.deepInclude(store.card(requestId), {
        state: "withdrawn",
        reason: "booked",
        pendingClose: true,
      });
      store.close();
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("answer follows a card answer's rules: Later and unfinished keep it waiting, Done settles", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "work-items-cli-"));
    const db = NodePath.join(dir, "items.sqlite");
    cli(
      db,
      "add",
      "--thread",
      "david",
      "--title",
      "Send drafts",
      "--requester",
      "kart",
      "--no-wake",
    );
    // A scratch store puts the item in waiting through a card, as ea-jobs' fixture needs.
    const ask = () =>
      cli(db, "ask", "W1", "--thread", "david", "--needs", "do", "--question", "Send the drafts");
    const asked = ask();
    assert.deepInclude(asked.json, { status: "waiting on William", needs: "do" });
    assert.lengthOf(cli(db, "decisions").json.cards, 1);

    const later = cli(db, "answer", "W1", "--thread", "david", "--answer", "Later, in 2 hours");
    assert.deepInclude(later.json, { status: "waiting on William", outcome: "later" });
    assert.equal(later.json.answer.text, "Later, in 2 hours");
    assert.equal(Date.parse(later.json.wakeAt) - Date.parse(later.json.answer.at), 7_200_000);
    // The card closed as answered, for the server to take down with his words as its row.
    const store = new WorkItemStore(db);
    const card = store.latestCard(asked.json.id)!;
    assert.deepInclude(card, {
      state: "answered",
      reason: 'Answered: "Later, in 2 hours"',
      pendingClose: true,
    });
    store.close();

    ask();
    const pause = cli(db, "answer", "W1", "--thread", "david", "--answer", "pause");
    assert.deepInclude(pause.json, { status: "waiting on William", outcome: "unfinished" });
    ask();
    assert.equal(
      cli(db, "answer", "W1", "--thread", "david", "--answer", "What drafts?").json.outcome,
      "clarify",
    );
    ask();
    const done = cli(db, "answer", "W1", "--thread", "david", "--answer", "Done");
    assert.deepInclude(done.json, { status: "done", outcome: "settled" });
    const reopened = new WorkItemStore(db);
    assert.deepEqual(
      reopened.queuedWakes().map((wake) => wake.threadId),
      ["kart"],
    );
    reopened.close();
    assert.notStrictEqual(
      cli(db, "answer", "W1", "--thread", "david", "--answer", "Done").status,
      0,
    );
  });

  it("ask refuses a store beside T3's state, where no thread would show the card", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "work-items-cli-"));
    const db = NodePath.join(dir, "items.sqlite");
    new NodeSqlite.DatabaseSync(NodePath.join(dir, "statev2.sqlite")).close();
    const result = cli(db, "ask", "W1", "--thread", "david", "--question", "Ship it?");
    assert.notStrictEqual(result.status, 0);
    assert.include(result.error.message, "scratch store");
  });

  it("next-wake records one wake per thread and source, replaces it, and clears it", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "work-items-cli-next-"));
    const db = NodePath.join(dir, "items.sqlite");
    try {
      const first = cli(
        db,
        "next-wake",
        "--thread",
        "david",
        "--source",
        "ea-jobs",
        "--at",
        "2026-12-08T10:12:00-08:00",
        "--label",
        "heartbeat",
      );
      assert.strictEqual(first.status, 0, JSON.stringify(first.error));
      assert.deepInclude(first.json, {
        threadId: "david",
        source: "ea-jobs",
        at: "2026-12-08T18:12:00.000Z",
        label: "heartbeat",
      });
      cli(
        db,
        "next-wake",
        "--thread",
        "david",
        "--source",
        "ea-jobs",
        "--at",
        "2026-12-08T18:24:00Z",
      );
      cli(
        db,
        "next-wake",
        "--thread",
        "david",
        "--source",
        "calendar",
        "--at",
        "2026-12-08T20:00:00Z",
      );
      const store = new WorkItemStore(db);
      try {
        assert.deepStrictEqual(
          store.reportedWakes("david").map((wake) => [wake.source, wake.at, wake.label]),
          [
            ["ea-jobs", Date.parse("2026-12-08T18:24:00Z"), null],
            ["calendar", Date.parse("2026-12-08T20:00:00Z"), null],
          ],
        );
      } finally {
        store.close();
      }
      const cleared = cli(db, "next-wake", "--thread", "david", "--source", "ea-jobs", "--clear");
      assert.deepStrictEqual(cleared.json, { threadId: "david", source: "ea-jobs", cleared: true });
      assert.strictEqual(
        cli(db, "next-wake", "--thread", "david", "--source", "ea-jobs", "--clear").json.cleared,
        false,
      );

      assert.strictEqual(
        cli(db, "next-wake", "--source", "ea-jobs", "--at", "2030-01-01T00:00:00Z").status,
        2,
      );
      assert.strictEqual(
        cli(db, "next-wake", "--thread", "david", "--at", "2030-01-01T00:00:00Z").status,
        2,
      );
      assert.strictEqual(
        cli(db, "next-wake", "--thread", "david", "--source", "ea-jobs").status,
        2,
      );
      const badAt = cli(
        db,
        "next-wake",
        "--thread",
        "david",
        "--source",
        "ea-jobs",
        "--at",
        "soon",
      );
      assert.strictEqual(badAt.status, 1);
      assert.strictEqual(badAt.error.code, "invalid_request");
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});
