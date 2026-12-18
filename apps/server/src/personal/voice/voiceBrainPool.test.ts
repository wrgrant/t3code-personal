// oxlint-disable effecttsgo/node-builtin-import -- writes stand-in CLI scripts for Codex and Antigravity process tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as TestClock from "effect/testing/TestClock";

import { prepareReplySpeech } from "./replySpeech.ts";
import {
  makeVoiceBrainBreaker,
  RATE_LIMIT_COOLDOWN,
  reactTo,
  type VoiceBrain,
} from "./voiceBrain.ts";
import {
  makeVoiceBrainPool,
  startAnthropicApiVoiceBrain,
  startAntigravityVoiceBrain,
  startCodexVoiceBrain,
} from "./voiceBrainPool.ts";

const makeStubBrain = (
  provider: string,
  handlers: {
    readonly react: VoiceBrain["react"];
    readonly summarize?: VoiceBrain["summarize"];
  },
): VoiceBrain & { closed: () => boolean } => {
  let closed = false;
  return {
    provider,
    react: handlers.react,
    summarize: handlers.summarize ?? handlers.react,
    close: () => {
      closed = true;
    },
    closed: () => closed,
  };
};

const LONG_PROSE = [
  "I checked the sidebar layout across three files and found that the row height is set in two",
  "different places, one in the thread list item component and another in the virtualizer row",
  "estimator that measures visible items during scrolling. Updating only the CSS rule leaves the",
  "virtualizer clipping the bottom border when the list has more than twenty threads open.",
  "I also checked the compact density mode and the pinned section header, and both rely on the",
  "same constant exported from the layout module. Should I tighten both modes together or only",
  "the default density mode before I run the visual regression checks?",
].join(" ");

describe("VoiceBrainPool", () => {
  it.effect("returns primary reply cleanly without invoking secondary when primary is fast", () =>
    Effect.gen(function* () {
      let primaryCalls = 0;
      let secondaryCalls = 0;
      const pool = makeVoiceBrainPool({
        eagerWarm: false,
        entries: [
          {
            provider: "claude",
            start: () =>
              makeStubBrain("claude", {
                react: (turn) => {
                  primaryCalls++;
                  return Effect.succeed(`Got it, asking about ${turn}.`);
                },
              }),
          },
          {
            provider: "codex",
            start: () =>
              makeStubBrain("codex", {
                react: () => {
                  secondaryCalls++;
                  return Effect.succeed("Secondary should not be called.");
                },
              }),
          },
        ],
      });

      const reply = yield* reactTo(pool, "the build failure");
      assert.strictEqual(reply, "Got it, asking about the build failure.");
      assert.strictEqual(primaryCalls, 1);
      assert.strictEqual(secondaryCalls, 0);
      pool.close();
    }),
  );

  it.effect(
    "trips primary on Claude 5-hour limit text, fails over immediately to secondary, and skips primary on subsequent turns",
    () =>
      Effect.gen(function* () {
        const warnings: Array<unknown> = [];
        const testLogger = Logger.make((options) => {
          if (options.logLevel === "Warn") warnings.push(options.message);
        });
        const breaker = makeVoiceBrainBreaker();
        let claudeCalls = 0;
        let codexCalls = 0;
        let claudeLimited = true;

        const pool = makeVoiceBrainPool({
          breaker,
          eagerWarm: false,
          entries: [
            {
              provider: "claude",
              start: () =>
                makeStubBrain("claude", {
                  react: () => {
                    claudeCalls++;
                    if (claudeLimited) {
                      return Effect.succeed("You've hit your 5-hour limit · resets in 15m");
                    }
                    return Effect.succeed("Got it, asking Claude about the build.");
                  },
                }),
            },
            {
              provider: "codex",
              start: () =>
                makeStubBrain("codex", {
                  react: () => {
                    codexCalls++;
                    return Effect.succeed("Got it, passing that to the agent.");
                  },
                }),
            },
          ],
        });

        const run = (turn: string) =>
          reactTo(pool, turn, breaker).pipe(Effect.provide(Logger.layer([testLogger])));

        // Turn 1: Claude returns 5-hour limit text -> trips Claude's breaker, immediately fails over to Codex.
        assert.strictEqual(
          yield* run("check the build status"),
          "Got it, passing that to the agent.",
        );
        assert.strictEqual(claudeCalls, 1);
        assert.strictEqual(codexCalls, 1);
        assert.strictEqual(warnings.length, 1);
        assert.isTrue(breaker.isOpen("claude", 0));
        assert.isFalse(breaker.isOpen("codex", 0));

        // Turn 2 & 3: Skips cooled-down Claude completely, goes straight to Codex, no duplicate warning.
        assert.strictEqual(
          yield* run("check the lint errors"),
          "Got it, passing that to the agent.",
        );
        assert.strictEqual(
          yield* run("check the sidebar rows"),
          "Got it, passing that to the agent.",
        );
        assert.strictEqual(claudeCalls, 1);
        assert.strictEqual(codexCalls, 3);
        assert.strictEqual(warnings.length, 1);

        // Once Claude's cooldown expires, primary is healthy again.
        claudeLimited = false;
        yield* TestClock.adjust(RATE_LIMIT_COOLDOWN);
        assert.strictEqual(
          yield* run("check the tests again"),
          "Got it, asking Claude about the build.",
        );
        assert.strictEqual(claudeCalls, 2);
        assert.strictEqual(codexCalls, 3);
        pool.close();
      }),
  );

  it.effect("fails over immediately on HTTP 429 error from primary", () =>
    Effect.gen(function* () {
      const breaker = makeVoiceBrainBreaker();
      let claudeCalls = 0;
      let agyCalls = 0;

      const pool = makeVoiceBrainPool({
        breaker,
        eagerWarm: false,
        entries: [
          {
            provider: "claude",
            start: () =>
              makeStubBrain("claude", {
                react: () => {
                  claudeCalls++;
                  return Effect.fail({ message: "HTTP 429 Too Many Requests" });
                },
              }),
          },
          {
            provider: "antigravity",
            start: () =>
              makeStubBrain("antigravity", {
                react: () => {
                  agyCalls++;
                  return Effect.succeed("Got it, asking the agent about the deploy.");
                },
              }),
          },
        ],
      });

      assert.strictEqual(
        yield* reactTo(pool, "check the deploy logs", breaker),
        "Got it, asking the agent about the deploy.",
      );
      assert.strictEqual(claudeCalls, 1);
      assert.strictEqual(agyCalls, 1);
      assert.isTrue(breaker.isOpen("claude", 0));
      pool.close();
    }),
  );

  it.effect("hedges to secondary when primary is slow and takes first valid response", () =>
    Effect.gen(function* () {
      let slowCalls = 0;
      let fastCalls = 0;

      const pool = makeVoiceBrainPool({
        eagerWarm: false,
        hedgeDelay: Duration.millis(500),
        providerTimeout: Duration.millis(3_000),
        entries: [
          {
            provider: "claude",
            start: () =>
              makeStubBrain("claude", {
                react: () => {
                  slowCalls++;
                  return Effect.sleep(Duration.millis(2_000)).pipe(
                    Effect.as("Got it, slow primary reply."),
                  );
                },
              }),
          },
          {
            provider: "codex",
            start: () =>
              makeStubBrain("codex", {
                react: () => {
                  fastCalls++;
                  return Effect.sleep(Duration.millis(100)).pipe(
                    Effect.as("Got it, fast hedged reply."),
                  );
                },
              }),
          },
        ],
      });

      const fiber = yield* Effect.forkChild(reactTo(pool, "check the sidebar rows"));
      // Before hedgeDelay: only primary has started.
      yield* TestClock.adjust(Duration.millis(400));
      assert.strictEqual(slowCalls, 1);
      assert.strictEqual(fastCalls, 0);

      // Past hedgeDelay + secondary's 100ms: hedged secondary wins!
      yield* TestClock.adjust(Duration.millis(250));
      const reply = yield* Fiber.join(fiber);
      assert.strictEqual(reply, "Got it, fast hedged reply.");
      assert.strictEqual(fastCalls, 1);
      pool.close();
    }),
  );

  it.effect("trips primary breaker on timeout and fails over to secondary", () =>
    Effect.gen(function* () {
      const breaker = makeVoiceBrainBreaker();
      let primaryCalls = 0;
      let secondaryCalls = 0;

      const pool = makeVoiceBrainPool({
        breaker,
        eagerWarm: false,
        hedgeDelay: Duration.millis(5_000),
        providerTimeout: Duration.millis(400),
        entries: [
          {
            provider: "claude",
            start: () =>
              makeStubBrain("claude", {
                react: () => {
                  primaryCalls++;
                  return Effect.never;
                },
              }),
          },
          {
            provider: "codex",
            start: () =>
              makeStubBrain("codex", {
                react: () => {
                  secondaryCalls++;
                  return Effect.succeed("Got it, passing along your request.");
                },
              }),
          },
        ],
      });

      const fiber = yield* Effect.forkChild(reactTo(pool, "check the test suite", breaker));
      yield* TestClock.adjust(Duration.millis(450));
      const reply = yield* Fiber.join(fiber);
      assert.strictEqual(reply, "Got it, passing along your request.");
      assert.strictEqual(primaryCalls, 1);
      assert.strictEqual(secondaryCalls, 1);
      assert.isTrue(breaker.isOpen("claude", 450));
      pool.close();
    }),
  );

  it.effect("returns null gracefully with zero stall when all providers are rate-limited", () =>
    Effect.gen(function* () {
      const breaker = makeVoiceBrainBreaker();
      let claudeCalls = 0;
      let codexCalls = 0;

      const pool = makeVoiceBrainPool({
        breaker,
        eagerWarm: false,
        entries: [
          {
            provider: "claude",
            start: () =>
              makeStubBrain("claude", {
                react: () => {
                  claudeCalls++;
                  return Effect.fail({ message: "429 Too Many Requests" });
                },
              }),
          },
          {
            provider: "codex",
            start: () =>
              makeStubBrain("codex", {
                react: () => {
                  codexCalls++;
                  return Effect.succeed("Quota exceeded for this billing period.");
                },
              }),
          },
        ],
      });

      assert.isNull(yield* reactTo(pool, "check the build status", breaker));
      assert.strictEqual(claudeCalls, 1);
      assert.strictEqual(codexCalls, 1);
      assert.isFalse(pool.hasHealthyProvider?.(0));

      // Next turn skips both immediately with zero calls and zero stall.
      assert.isNull(yield* reactTo(pool, "check the tests too", breaker));
      assert.strictEqual(claudeCalls, 1);
      assert.strictEqual(codexCalls, 1);
      pool.close();
    }),
  );

  it.effect("routes W122 spoken summaries through the pool with failover and fallback", () =>
    Effect.gen(function* () {
      const breaker = makeVoiceBrainBreaker();
      let claudeSummaries = 0;
      let codexSummaries = 0;

      const pool = makeVoiceBrainPool({
        breaker,
        eagerWarm: false,
        entries: [
          {
            provider: "claude",
            start: () =>
              makeStubBrain("claude", {
                react: () => Effect.succeed("unused"),
                summarize: () => {
                  claudeSummaries++;
                  return Effect.succeed("You've hit your 5-hour limit · resets 8pm");
                },
              }),
          },
          {
            provider: "codex",
            start: () =>
              makeStubBrain("codex", {
                react: () => Effect.succeed("unused"),
                summarize: () => {
                  codexSummaries++;
                  return Effect.succeed(
                    "Row height is set in two places, so CSS alone clips scrolling. Should I tighten both modes together? The details are on screen.",
                  );
                },
              }),
          },
        ],
      });

      const prepared = yield* prepareReplySpeech({
        markdown: LONG_PROSE,
        brain: pool,
      });
      assert.strictEqual(prepared.source, "summary");
      assert.include(prepared.text, "Should I tighten both modes together?");
      assert.strictEqual(claudeSummaries, 1);
      assert.strictEqual(codexSummaries, 1);
      assert.isTrue(breaker.isOpen("claude", 0));

      // Second summary skips cooled-down Claude and goes straight to Codex.
      const second = yield* prepareReplySpeech({
        markdown: LONG_PROSE,
        brain: pool,
      });
      assert.strictEqual(second.source, "summary");
      assert.strictEqual(claudeSummaries, 1);
      assert.strictEqual(codexSummaries, 2);

      // When Codex is also tripped, prepareReplySpeech falls back to lead sentences immediately.
      breaker.trip("codex", "HTTP 429", 0);
      const fallback = yield* prepareReplySpeech({
        markdown: LONG_PROSE,
        brain: pool,
      });
      assert.strictEqual(fallback.source, "fallback");
      assert.strictEqual(codexSummaries, 2);
      pool.close();
    }),
  );
});

describe("provider adapters", () => {
  it.effect("runs startCodexVoiceBrain over a stand-in codex app-server", () =>
    Effect.gen(function* () {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "voice-brain-codex-"));
      const script = NodePath.join(dir, "codex");
      NodeFS.writeFileSync(
        script,
        [
          "#!/usr/bin/env node",
          "let buf = '';",
          "process.stdin.setEncoding('utf8');",
          "const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');",
          "process.stdin.on('data', (chunk) => {",
          "  buf += chunk;",
          "  let i;",
          "  while ((i = buf.indexOf('\\n')) >= 0) {",
          "    const msg = JSON.parse(buf.slice(0, i));",
          "    buf = buf.slice(i + 1);",
          "    if (msg.method === 'initialize') out({ id: msg.id, result: {} });",
          "    else if (msg.method === 'thread/start') out({ id: msg.id, result: { thread: { id: 'th-1' } } });",
          "    else if (msg.method === 'turn/start') {",
          "      out({ id: msg.id, result: { turn: { id: 't-1' } } });",
          "      const text = msg.params.input[0].text;",
          "      out({ method: 'item/agentMessage/delta', params: { delta: 'Codex: ' + text } });",
          "      out({ method: 'turn/completed', params: { turn: { status: 'completed', error: null } } });",
          "    }",
          "  }",
          "});",
          "process.stdin.on('end', () => process.exit(0));",
        ].join("\n"),
      );
      NodeFS.chmodSync(script, 0o755);

      const brain = startCodexVoiceBrain({ executable: script });
      assert.strictEqual(brain.provider, "codex");
      const reply = yield* brain.react("check the build");
      assert.strictEqual(reply, "Codex: check the build");
      brain.close();
      const after = yield* brain.react("anything").pipe(Effect.flip);
      assert.strictEqual(after.message, "closed");
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }),
  );

  it.effect("runs startAntigravityVoiceBrain over a stand-in antigravity acp process", () =>
    Effect.gen(function* () {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "voice-brain-agy-"));
      const script = NodePath.join(dir, "antigravity");
      NodeFS.writeFileSync(
        script,
        [
          "#!/usr/bin/env node",
          "let buf = '';",
          "process.stdin.setEncoding('utf8');",
          "const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');",
          "process.stdin.on('data', (chunk) => {",
          "  buf += chunk;",
          "  let i;",
          "  while ((i = buf.indexOf('\\n')) >= 0) {",
          "    const msg = JSON.parse(buf.slice(0, i));",
          "    buf = buf.slice(i + 1);",
          "    if (msg.method === 'initialize') out({ id: msg.id, result: {} });",
          "    else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 'sess-1' } });",
          "    else if (msg.method === 'session/set_model' || msg.method === 'session/set_config_option') out({ id: msg.id, result: {} });",
          "    else if (msg.method === 'session/prompt') {",
          "      const text = msg.params.prompt[0].text;",
          "      out({ method: 'session/update', params: { sessionId: 'sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Agy: ' + text } } } });",
          "      out({ id: msg.id, result: { stopReason: 'end_turn' } });",
          "    }",
          "  }",
          "});",
          "process.stdin.on('end', () => process.exit(0));",
        ].join("\n"),
      );
      NodeFS.chmodSync(script, 0o755);

      const brain = startAntigravityVoiceBrain({ executable: script, geminiDir: dir });
      assert.strictEqual(brain.provider, "antigravity");
      const reply = yield* brain.react("check the deploy");
      assert.strictEqual(reply, "Agy: check the deploy");
      brain.close();
      const after = yield* brain.react("anything").pipe(Effect.flip);
      assert.strictEqual(after.message, "closed");
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }),
  );

  it.effect("runs startAnthropicApiVoiceBrain and propagates HTTP 429 Retry-After errors", () =>
    Effect.gen(function* () {
      let limited = false;
      const brain = startAnthropicApiVoiceBrain({
        apiKey: "test-key",
        fetch: (async () => {
          if (limited) {
            return new Response("rate_limit_error", {
              status: 429,
              headers: { "retry-after": "120" },
            });
          }
          return new Response(
            JSON.stringify({ content: [{ type: "text", text: "Got it, asking about the API." }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }) as typeof globalThis.fetch,
      });

      assert.strictEqual(brain.provider, "anthropic-api");
      assert.strictEqual(yield* brain.react("the api check"), "Got it, asking about the API.");

      limited = true;
      const err = yield* brain.react("the api check").pipe(Effect.flip);
      assert.include(err.message, "HTTP 429");
      assert.include(err.message, "Retry-After: 120");
      brain.close();
    }),
  );
});
