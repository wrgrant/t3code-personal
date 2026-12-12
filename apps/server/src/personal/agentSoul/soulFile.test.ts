// oxlint-disable effecttsgo/node-builtin-import -- a real git repository with real symlinks, like the vault.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, assert, beforeEach, describe, it } from "@effect/vitest";

import { SOUL_CHAR_CAP, committedSoulSlugs, readSoul, soulBlock, soulHistory } from "./soulFile.ts";

let vault: string;
let outside: string;

const git = (...args: string[]) =>
  NodeChildProcess.execFileSync("git", ["-C", vault, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Writer",
      GIT_AUTHOR_EMAIL: "writer@example.com",
      GIT_COMMITTER_NAME: "Test Writer",
      GIT_COMMITTER_EMAIL: "writer@example.com",
    },
  });

const write = (path: string, text: string) => {
  NodeFS.mkdirSync(NodePath.dirname(NodePath.join(vault, path)), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(vault, path), text);
};

const commit = (message: string, ...paths: string[]) => {
  // The vault ignores everything, so souls are force-added the way William's are.
  git("add", "-f", ...paths);
  git("commit", "-q", "-m", message);
};

beforeEach(() => {
  vault = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-soul-vault-"));
  outside = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-soul-outside-"));
  git("init", "-q");
  write(".gitignore", "*\n");
  commit("ignore everything", ".gitignore");
});

afterEach(() => {
  NodeFS.rmSync(vault, { recursive: true, force: true });
  NodeFS.rmSync(outside, { recursive: true, force: true });
});

describe("readSoul", () => {
  it("runs the agent on the committed version and reports an uncommitted edit as pending", async () => {
    write("agents/ada/SOUL.md", "You are Ada.\n");
    commit("Ada's soul", "agents/ada/SOUL.md");
    const clean = await readSoul("ada", vault);
    assert.strictEqual(clean.status, "ok");
    assert.strictEqual(clean.committed?.text, "You are Ada.\n");
    assert.strictEqual(clean.pendingChars, undefined);

    write("agents/ada/SOUL.md", "You are Ada, the lighthouse keeper.\n");
    const edited = await readSoul("ada", vault);
    assert.strictEqual(edited.status, "ok");
    assert.strictEqual(edited.committed?.text, "You are Ada.\n");
    assert.strictEqual(edited.pendingChars, "You are Ada, the lighthouse keeper.\n".length);
  });

  it("tells a missing soul from one that was never committed", async () => {
    assert.strictEqual((await readSoul("nobody", vault)).status, "missing");
    write("agents/new/SOUL.md", "Draft.\n");
    const draft = await readSoul("new", vault);
    assert.strictEqual(draft.status, "uncommitted");
    assert.strictEqual(draft.committed, undefined);
  });

  it("does not load a committed soul over the cap", async () => {
    write("agents/big/SOUL.md", "x".repeat(SOUL_CHAR_CAP + 1));
    commit("big soul", "agents/big/SOUL.md");
    const big = await readSoul("big", vault);
    assert.strictEqual(big.status, "over-cap");
    assert.match(soulBlock(big), /status="over-cap"/);
    assert.notInclude(soulBlock(big), "xxxx");

    write("agents/edge/SOUL.md", "y".repeat(SOUL_CHAR_CAP));
    commit("edge soul", "agents/edge/SOUL.md");
    assert.strictEqual((await readSoul("edge", vault)).status, "ok");
  });

  it("refuses symlinks, committed or on disk, and slugs that are not folder names", async () => {
    NodeFS.writeFileSync(NodePath.join(outside, "secret.md"), "outside the vault\n");
    NodeFS.mkdirSync(NodePath.join(vault, "agents/link"), { recursive: true });
    NodeFS.symlinkSync(
      NodePath.join(outside, "secret.md"),
      NodePath.join(vault, "agents/link/SOUL.md"),
    );
    assert.strictEqual((await readSoul("link", vault)).status, "symlink");
    commit("a symlinked soul", "agents/link/SOUL.md");
    const linked = await readSoul("link", vault);
    assert.strictEqual(linked.status, "symlink");
    assert.notInclude(soulBlock(linked), "outside the vault");

    // A symlinked agent folder has no entry in git's tree and resolves outside the vault on disk.
    NodeFS.mkdirSync(NodePath.join(outside, "dir"));
    NodeFS.writeFileSync(NodePath.join(outside, "dir", "SOUL.md"), "outside again\n");
    NodeFS.symlinkSync(NodePath.join(outside, "dir"), NodePath.join(vault, "agents/folder"));
    assert.strictEqual((await readSoul("folder", vault)).status, "symlink");

    for (const slug of ["../etc", "Ada", "a/b", ""]) {
      assert.strictEqual((await readSoul(slug, vault)).status, "invalid-slug");
    }
  });

  it("reports an unreadable vault instead of throwing", async () => {
    const read = await readSoul("ada", NodePath.join(outside, "not-a-repo"));
    assert.strictEqual(read.status, "unreadable");
    assert.match(soulBlock(read), /was not loaded/);
  });
});

describe("committedSoulSlugs", () => {
  it("lists only committed agents/<slug>/SOUL.md files", async () => {
    write("agents/zoe/SOUL.md", "You are Zoe.\n");
    write("agents/ada/SOUL.md", "You are Ada.\n");
    write("agents/notes.md", "not a soul\n");
    write("agents/ada/extra/SOUL.md", "too deep\n");
    commit(
      "souls",
      "agents/zoe/SOUL.md",
      "agents/ada/SOUL.md",
      "agents/notes.md",
      "agents/ada/extra/SOUL.md",
    );
    write("agents/draft/SOUL.md", "never committed\n");
    assert.deepStrictEqual(await committedSoulSlugs(vault), ["ada", "zoe"]);
    assert.deepStrictEqual(await committedSoulSlugs(outside), []);
  });
});

describe("soulHistory", () => {
  it("lists the file's commits with diffs, newest first, and the uncommitted diff", async () => {
    write("agents/ada/SOUL.md", "one\n");
    commit("first", "agents/ada/SOUL.md");
    write("agents/ada/SOUL.md", "one\ntwo\n");
    commit("second", "agents/ada/SOUL.md");
    write("agents/ada/SOUL.md", "one\ntwo\nthree\n");
    const history = await soulHistory("ada", vault);
    assert.deepStrictEqual(
      history.commits.map((entry) => entry.subject),
      ["second", "first"],
    );
    assert.include(history.commits[0]!.diff, "+two");
    assert.strictEqual(history.commits[0]!.author, "Test Writer");
    assert.include(history.uncommitted, "+three");
  });
});
