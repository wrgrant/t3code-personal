// @effect-diagnostics nodeBuiltinImport:off -- runs the CLI the way ea-jobs does, as a node process.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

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

    const updated = cli(db, "update", "W1", "--thread", "david", "--status", "waiting on William");
    assert.strictEqual(updated.json.status, "waiting on William");
    assert.strictEqual(cli(db, "get", added.json.id).json.status, "waiting on William");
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
});
