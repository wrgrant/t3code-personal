// oxlint-disable effecttsgo/node-builtin-import -- a real git vault and state folder, like the live server's.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { OrchestrationV2DomainEvent } from "@t3tools/contracts";
import { afterEach, assert, beforeEach, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import type { ProviderAdapterV2SessionRuntime } from "@t3tools/provider-core/server/ProviderAdapter";

import { describeSoul, register, withSoulTurns, withThreadInstructions } from "./AgentSoul.ts";

let vault: string;
let state: string;
let previousVault: string | undefined;
let unregister: () => void = () => {};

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

const commitSoul = (text: string) => {
  NodeFS.mkdirSync(NodePath.join(vault, "agents/ada"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(vault, "agents/ada/SOUL.md"), text);
  git("add", "-f", "agents/ada/SOUL.md");
  git("commit", "-q", "-m", text.slice(0, 20));
};

const turn = (
  native = "native-1",
): {
  threadId: string;
  providerThread: { id: string; nativeThreadRef: { nativeId: string } };
  threadInstructions?: string;
} => ({
  threadId: "t1",
  providerThread: { id: "provider-thread-1", nativeThreadRef: { nativeId: native } },
});

const compaction = {
  type: "turn-item.updated",
  threadId: "t1",
  payload: { type: "compaction", status: "completed" },
} as unknown as OrchestrationV2DomainEvent;

beforeEach(() => {
  vault = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-soul-vault-"));
  state = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-soul-state-"));
  git("init", "-q");
  previousVault = process.env.T3_PERSONAL_VAULT_DIR;
  process.env.T3_PERSONAL_VAULT_DIR = vault;
});

afterEach(() => {
  unregister();
  if (previousVault === undefined) delete process.env.T3_PERSONAL_VAULT_DIR;
  else process.env.T3_PERSONAL_VAULT_DIR = previousVault;
  NodeFS.rmSync(vault, { recursive: true, force: true });
  NodeFS.rmSync(state, { recursive: true, force: true });
});

describe("AgentSoul", () => {
  it.effect("hands a mapped thread its committed soul, pinned until the context ends", () =>
    Effect.gen(function* () {
      commitSoul("You are Ada.\n");
      const soul = register({ stateDir: state, souls: () => ({ t1: "ada" }) });
      unregister = soul.unregister;

      const first = yield* withThreadInstructions(turn());
      assert.include(first.threadInstructions, "You are Ada.");
      const other = { ...turn(), threadId: "t2" };
      assert.strictEqual(yield* withThreadInstructions(other), other);

      commitSoul("You are Ada, edited.\n");
      NodeFS.writeFileSync(NodePath.join(vault, "agents/ada/SOUL.md"), "Draft in progress.\n");
      const sameContext = yield* withThreadInstructions(turn());
      assert.strictEqual(sameContext.threadInstructions, first.threadInstructions);

      const described = yield* Effect.promise(() => describeSoul("t1"));
      assert.strictEqual(described.slug, "ada");
      assert.strictEqual("applied" in described ? described.applied : undefined, "pending");
      assert.strictEqual(
        "pendingChars" in described ? described.pendingChars : undefined,
        "Draft in progress.\n".length,
      );

      yield* soul.observe(compaction);
      const afterCompaction = yield* withThreadInstructions(turn());
      assert.include(afterCompaction.threadInstructions, "You are Ada, edited.");
      const applied = yield* Effect.promise(() => describeSoul("t1"));
      assert.strictEqual("applied" in applied ? applied.applied : undefined, "applied");

      // A fresh start opens a new native session: a new context.
      commitSoul("Third.\n");
      assert.include(
        (yield* withThreadInstructions(turn("native-2"))).threadInstructions,
        "Third.",
      );
    }),
  );

  it.effect("keeps the pin across a restart and reports an unknown version before any turn", () =>
    Effect.gen(function* () {
      commitSoul("Old.\n");
      const before = register({ stateDir: state, souls: () => ({ t1: "ada" }) });
      const unseen = yield* Effect.promise(() => describeSoul("t1"));
      assert.strictEqual("applied" in unseen ? unseen.applied : undefined, "unknown");
      yield* withThreadInstructions(turn());
      before.unregister();

      commitSoul("New.\n");
      const after = register({ stateDir: state, souls: () => ({ t1: "ada" }) });
      unregister = after.unregister;
      assert.include((yield* withThreadInstructions(turn())).threadInstructions, "Old.");
    }),
  );

  it.effect("wraps a runtime's start, resume and compact, leaving every other member live", () =>
    Effect.gen(function* () {
      commitSoul("You are Ada.\n");
      unregister = register({ stateDir: state, souls: () => ({ t1: "ada" }) }).unregister;
      const seen: Array<string | undefined> = [];
      const record = (input: { threadInstructions?: string }) =>
        Effect.sync(() => void seen.push(input.threadInstructions));
      let session = "first";
      const raw = {
        startTurn: record,
        compactThread: record,
        steerTurn: record,
        get providerSession() {
          return session;
        },
      };
      const runtime = withSoulTurns(raw as unknown as ProviderAdapterV2SessionRuntime);
      yield* runtime.startTurn(turn() as never);
      yield* runtime.compactThread!(turn() as never);
      yield* runtime.steerTurn(turn() as never);
      assert.strictEqual(runtime.resumeTurn, undefined);
      assert.include(seen[0], "You are Ada.");
      assert.include(seen[1], "You are Ada.");
      assert.strictEqual(seen[2], undefined);
      session = "second";
      assert.strictEqual(runtime.providerSession as unknown, "second");
    }),
  );
});
