/**
 * The soul reaches every provider through T3's own runtime instructions: Claude's system prompt,
 * Codex's developer context, and the runtime block Cursor (Grok Build) and ACP (Antigravity,
 * Gemini) re-send after a compaction or when its text changes.
 */
import { ProviderInstanceId } from "@t3tools/contracts";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as ClaudeAdapterV2 from "../../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import * as CodexAdapterV2 from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import { splitUtf8 } from "./codexContext.ts";
import { withThreadInstructions } from "./AgentSoul.ts";

const SOUL = '<agent_soul path="agents/ada/SOUL.md">\nYou are Ada.\n</agent_soul>';

const claudeAppend = (threadInstructions?: string) =>
  (
    ClaudeAdapterV2.makeClaudeQueryOptions({
      modelSelection: {
        instanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
        model: "claude-sonnet-4-6",
      },
      nativeThreadId: "native-soul",
      resume: false,
      cwd: "/workspace",
      ...(threadInstructions === undefined ? {} : { threadInstructions }),
    }).systemPrompt as { readonly append: string }
  ).append;

const codexContext = (threadInstructions?: string) =>
  CodexAdapterV2.buildCodexTurnStartParams({
    nativeThreadId: "native-soul",
    codexInput: [{ type: "text", text: "hello" }],
    runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    hasT3Mcp: true,
    ...(threadInstructions === undefined ? {} : { threadInstructions }),
  }).pipe(Effect.map((params) => params.additionalContext ?? {}));

describe("soul delivery", () => {
  it("appends the soul to Claude's system prompt and changes nothing without one", () => {
    const bare = claudeAppend();
    const withSoul = claudeAppend(SOUL);
    assert.notInclude(bare, "agent_soul");
    assert.strictEqual(withSoul, `${bare}\n\n${SOUL}`);
  });

  it.effect("splits the soul into Codex developer entries under its 4,000-byte cap", () =>
    Effect.gen(function* () {
      const bare = yield* codexContext();
      assert.notInclude(Object.keys(bare).join(), "t3_thread_instructions");

      // Multi-byte text proves the split counts bytes, not characters.
      const long = `${SOUL}\n${"Ünïcode line for the soul.\n".repeat(400)}`;
      const context = yield* codexContext(long);
      const entries = Object.entries(context).filter(([key]) =>
        key.startsWith("t3_thread_instructions_"),
      );
      assert.isAbove(entries.length, 2);
      assert.deepStrictEqual(
        entries.map(([key]) => key),
        entries.map((_, index) => `t3_thread_instructions_${String(index + 1).padStart(2, "0")}`),
      );
      for (const [, entry] of entries) {
        assert.strictEqual(entry.kind, "application");
        assert.isAtMost(new TextEncoder().encode(entry.value).length, 3_600);
      }
      assert.strictEqual(entries.map(([, entry]) => entry.value).join(""), long);
      // The other entries are what they were without a soul.
      for (const [key, entry] of Object.entries(bare)) assert.deepStrictEqual(context[key], entry);
    }),
  );

  it("splits at line breaks and never inside a character", () => {
    assert.deepStrictEqual(splitUtf8("aaaa\nbbbb\ncc", 10), ["aaaa\nbbbb\n", "cc"]);
    assert.deepStrictEqual(splitUtf8("ééééé", 4), ["éé", "éé", "é"]);
  });

  it("ends the runtime block that Cursor and ACP send with the soul, and leaves it alone without one", () => {
    const base = { harness: "Cursor", model: "grok-4.7", agentFeedback: "off" as const };
    const bare = buildRuntimeInstructions(base);
    assert.strictEqual(buildRuntimeInstructions({ ...base, threadInstructions: undefined }), bare);
    assert.strictEqual(
      buildRuntimeInstructions({ ...base, threadInstructions: SOUL }),
      `${bare}\n\n${SOUL}`,
    );
  });

  it.effect("passes a turn through untouched while no soul store is running", () =>
    Effect.gen(function* () {
      const input = { threadId: "t1", providerThread: { id: "p1", nativeThreadRef: null } };
      assert.strictEqual(yield* withThreadInstructions(input), input);
    }),
  );
});
