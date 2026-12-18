// oxlint-disable effecttsgo/node-builtin-import -- writes a stand-in `claude` script for the process test.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as TestClock from "effect/testing/TestClock";

import {
  cleanReaction,
  isRateLimitError,
  isRateLimitText,
  makeStreamParser,
  makeVoiceBrainBreaker,
  parseRateLimitCooldownMs,
  promisesOutcome,
  RATE_LIMIT_COOLDOWN,
  reactTo,
  shouldReact,
  startClaudeVoiceBrain,
  type VoiceBrain,
  VOICE_BRAIN_MODEL,
  VOICE_BRAIN_PROMPT,
  voiceBrainArgs,
} from "./voiceBrain.ts";

const fakeBrain = (react: VoiceBrain["react"]): VoiceBrain & { closed: () => boolean } => {
  let closed = false;
  return {
    react,
    close: () => {
      closed = true;
    },
    closed: () => closed,
  };
};

describe("voice brain prompt rules", () => {
  it("tells the model to react to his words and never promise, answer or decide", () => {
    const prompt = VOICE_BRAIN_PROMPT.toLowerCase();
    for (const rule of [
      "reflect his actual words",
      "never promise an outcome",
      "never answer his question yourself",
      "never guess a cause",
      "never make or confirm a decision",
      "never approve or deny",
      "at most 15 words",
    ])
      assert.include(prompt, rule);
  });

  it("runs Haiku at low effort with no tools, settings, MCP or saved session", () => {
    const args = voiceBrainArgs();
    const after = (flag: string) => args[args.indexOf(flag) + 1];
    assert.strictEqual(VOICE_BRAIN_MODEL, "claude-haiku-5-5");
    assert.strictEqual(after("--model"), VOICE_BRAIN_MODEL);
    assert.strictEqual(after("--effort"), "low");
    assert.strictEqual(after("--tools"), "");
    assert.strictEqual(after("--setting-sources"), "");
    for (const flag of ["--strict-mcp-config", "--no-session-persistence", "-p"])
      assert.include(args, flag);
  });

  it("drops reactions that claim an outcome, a cause, a time or a decision", () => {
    for (const promise of [
      "Got it, that's fixed now.",
      "Done.",
      "It should work after the restart.",
      "It's because the pause detection cuts at thirty seconds.",
      "I'll let you know what the agent finds.",
      "The agent will have it in a minute.",
      "Approved, going ahead.",
      "That will be fixed shortly.",
    ]) {
      assert.isTrue(promisesOutcome(promise), promise);
      assert.isNull(cleanReaction(promise), promise);
    }
    for (const fine of [
      "Got it, asking the agent why you keep getting cut off.",
      "I'll pass on the sidebar row height.",
      "Asking the agent whether the tests passed on the last build.",
    ]) {
      assert.isFalse(promisesOutcome(fine), fine);
      assert.strictEqual(cleanReaction(fine), fine);
    }
  });

  it("speaks plain words only, without tags, markdown or a ramble", () => {
    assert.strictEqual(
      cleanReaction('**Got it**, asking about "the build". [[none]]'),
      "Got it, asking about the build.",
    );
    assert.isNull(cleanReaction("  [[hold]] "));
    assert.isNull(cleanReaction(Array.from({ length: 30 }, () => "word").join(" ")));
  });

  it("leaves stop, approvals and yes or no to the deterministic path", () => {
    for (const control of ["Stop.", "yes", "No.", "go ahead", "hold on", "thanks", "okay do it"])
      assert.isFalse(shouldReact(control), control);
    for (const turn of [
      "it cut me off again, can you get the agent to look at why",
      "make the sidebar rows a bit shorter",
      "no wait, make that default on",
    ])
      assert.isTrue(shouldReact(turn), turn);
  });
});

describe("reactTo", () => {
  it.effect("returns the cleaned reaction", () =>
    Effect.gen(function* () {
      const brain = fakeBrain((turn) => Effect.succeed(`Got it, asking about ${turn}.`));
      assert.strictEqual(
        yield* reactTo(brain, "the failing build please"),
        "Got it, asking about the failing build please.",
      );
    }),
  );

  it.effect("falls back to nothing when the model fails or promises", () =>
    Effect.gen(function* () {
      const crashed = fakeBrain(() => Effect.fail({ message: "Voice brain exited (1)" }));
      assert.isNull(yield* reactTo(crashed, "check the build for me"));
      const promising = fakeBrain(() => Effect.succeed("Done, it's fixed."));
      assert.isNull(yield* reactTo(promising, "check the build for me"));
    }),
  );

  it.effect("never asks the model about a control turn", () =>
    Effect.gen(function* () {
      let asked = 0;
      const brain = fakeBrain(() => {
        asked++;
        return Effect.succeed("Stopping.");
      });
      assert.isNull(yield* reactTo(brain, "stop"));
      assert.strictEqual(asked, 0);
    }),
  );
});

describe("rate-limit detection and circuit breaker", () => {
  it("detects Claude usage-limit text and HTTP/provider rate-limit errors without false-positiving on normal reactions", () => {
    for (const limitText of [
      "You've hit your 5-hour limit · resets 8pm (America/Chicago)",
      "You've hit your limit · resets 5pm",
      "Claude AI usage limit reached.",
      "Rate limit exceeded. Please try again later.",
      "API Error: 429 Too Many Requests",
      "Error: overloaded_error",
      "Your credit balance is too low to access the Anthropic API.",
      "Quota exceeded for this billing period.",
    ]) {
      assert.isTrue(isRateLimitText(limitText), limitText);
      assert.isTrue(isRateLimitError(limitText), limitText);
      assert.isNull(cleanReaction(limitText), limitText);
    }

    for (const errorOnly of ["HTTP 429", "overloaded", "rate_limit", "status 529", "quota"]) {
      assert.isTrue(isRateLimitError(errorOnly), errorOnly);
    }

    for (const fine of [
      "Got it, asking the agent about the rate limit bug.",
      "I'll pass on the quota check to the agent.",
      "Asking the agent why the server is busy.",
    ]) {
      assert.isFalse(isRateLimitText(fine), fine);
      assert.strictEqual(cleanReaction(fine), fine);
    }
  });

  it("parses reset times and retry delays, falling back to null when absent", () => {
    // 2026-12-17T23:00:00Z is 17:00:00 America/Chicago; 8pm is 3 hours later.
    const nowMs = Date.parse("2026-12-17T23:00:00Z");
    assert.strictEqual(
      parseRateLimitCooldownMs(
        "You've hit your 5-hour limit · resets 8pm (America/Chicago)",
        nowMs,
      ),
      3 * 60 * 60_000,
    );
    assert.strictEqual(parseRateLimitCooldownMs("Retry-After: 120", nowMs), 120_000);
    assert.strictEqual(
      parseRateLimitCooldownMs("Please try again in 10 minutes.", nowMs),
      10 * 60_000,
    );
    assert.strictEqual(parseRateLimitCooldownMs("Resets in 1h 30m", nowMs), 90 * 60_000);
    // Clamped to at least 1 minute.
    assert.strictEqual(parseRateLimitCooldownMs("Retry-After: 5", nowMs), 60_000);
    assert.isNull(parseRateLimitCooldownMs("HTTP 429 Too Many Requests", nowMs));
  });

  it.effect(
    "trips once with a single warning, skips during cooldown, and resumes after cooldown expires",
    () =>
      Effect.gen(function* () {
        const warnings: Array<unknown> = [];
        const testLogger = Logger.make((options) => {
          if (options.logLevel === "Warn") warnings.push(options.message);
        });
        const breaker = makeVoiceBrainBreaker();
        let calls = 0;
        let failLimit = true;
        const brain = fakeBrain(() => {
          calls++;
          if (failLimit) {
            return Effect.succeed("You've hit your 5-hour limit · resets in 15m");
          }
          return Effect.succeed("Got it, asking the agent about the tests.");
        });

        const run = (turn: string) =>
          reactTo(brain, turn, breaker).pipe(Effect.provide(Logger.layer([testLogger])));

        assert.isNull(yield* run("check whether the tests passed"));
        assert.strictEqual(calls, 1);
        assert.strictEqual(warnings.length, 1);

        // Subsequent turns during cooldown immediately skip without invoking the client or re-logging.
        assert.isNull(yield* run("look at the lint errors too"));
        assert.isNull(yield* run("and check the sidebar rows"));
        assert.strictEqual(calls, 1);
        assert.strictEqual(warnings.length, 1);

        // Once cooldown expires, normal reactions work again.
        failLimit = false;
        yield* TestClock.adjust(RATE_LIMIT_COOLDOWN);
        assert.strictEqual(
          yield* run("check the build status please"),
          "Got it, asking the agent about the tests.",
        );
        assert.strictEqual(calls, 2);
      }),
  );

  it.effect(
    "isolates per-provider cooldowns so another provider works while the limited one cools down",
    () =>
      Effect.gen(function* () {
        const breaker = makeVoiceBrainBreaker();
        let claudeCalls = 0;
        const claudeBrain: VoiceBrain = {
          provider: "claude",
          react: () => {
            claudeCalls++;
            return Effect.fail({ message: "429 Too Many Requests" });
          },
          close: () => undefined,
        };
        let otherCalls = 0;
        const otherBrain: VoiceBrain = {
          provider: "other",
          react: () => {
            otherCalls++;
            return Effect.succeed("Got it, passing that along.");
          },
          close: () => undefined,
        };

        assert.isNull(yield* reactTo(claudeBrain, "check the build please", breaker));
        assert.strictEqual(claudeCalls, 1);
        assert.isNull(yield* reactTo(claudeBrain, "check the tests please", breaker));
        assert.strictEqual(claudeCalls, 1);

        // Switching providers is not blocked by Claude's cooldown, and Claude stays cooled down independently.
        assert.strictEqual(
          yield* reactTo(otherBrain, "check the tests please", breaker),
          "Got it, passing that along.",
        );
        assert.strictEqual(otherCalls, 1);
        assert.isTrue(breaker.isOpen("claude", 0));
        breaker.reset("claude");
        assert.isFalse(breaker.isOpen("claude", 0));
      }),
  );

  it("treats stream-json assistant rate_limit errors and limit results as turn errors", () => {
    const ends: Array<string | null> = [];
    const parse = makeStreamParser({
      onText: () => undefined,
      onTurnEnd: (error) => ends.push(error),
    });
    parse(
      `${JSON.stringify({ type: "assistant", error: "rate_limit" })}\n` +
        `${JSON.stringify({ type: "result", subtype: "success" })}\n` +
        `${JSON.stringify({ type: "result", subtype: "success", result: "You've hit your 5-hour limit · resets 8pm" })}\n`,
    );
    assert.deepStrictEqual(ends, ["rate_limit", "You've hit your 5-hour limit · resets 8pm"]);
  });
});

describe("the CLI stream", () => {
  it("collects a turn's text and ends it on the result line, across chunk splits", () => {
    const texts: Array<string> = [];
    const ends: Array<string | null> = [];
    const parse = makeStreamParser({
      onText: (delta) => texts.push(delta),
      onTurnEnd: (error) => ends.push(error),
    });
    const delta = (text: string) =>
      JSON.stringify({ type: "stream_event", event: { delta: { type: "text_delta", text } } });
    const thinking = JSON.stringify({
      type: "stream_event",
      event: { delta: { type: "thinking_delta", thinking: "hmm" } },
    });
    const all = `${thinking}\n${delta("Got it,")}\n${delta(" asking.")}\nnot json\n${JSON.stringify({ type: "result", subtype: "success" })}\n`;
    parse(all.slice(0, 50));
    parse(all.slice(50));
    assert.deepStrictEqual(texts, ["Got it,", " asking."]);
    assert.deepStrictEqual(ends, [null]);
  });

  it.effect("keeps turns in order on one process and ends it on close", () =>
    Effect.gen(function* () {
      // A stand-in CLI: answers each stream-json user line with "Heard: <words>." as stream events.
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "voice-brain-"));
      const script = NodePath.join(dir, "claude");
      NodeFS.writeFileSync(
        script,
        [
          "#!/usr/bin/env node",
          "let buffer = '';",
          "process.stdin.setEncoding('utf8');",
          "process.stdin.on('data', (chunk) => {",
          "  buffer += chunk;",
          "  let i;",
          "  while ((i = buffer.indexOf('\\n')) >= 0) {",
          "    const line = JSON.parse(buffer.slice(0, i));",
          "    buffer = buffer.slice(i + 1);",
          "    const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');",
          "    out({ type: 'stream_event', event: { delta: { type: 'text_delta', text: 'Heard: ' } } });",
          "    out({ type: 'stream_event', event: { delta: { type: 'text_delta', text: line.message.content + '.' } } });",
          "    out({ type: 'result', subtype: 'success' });",
          "  }",
          "});",
          "process.stdin.on('end', () => process.exit(0));",
        ].join("\n"),
      );
      NodeFS.chmodSync(script, 0o755);
      const brain = startClaudeVoiceBrain({ executable: script });
      const [first, second] = yield* Effect.all(
        [brain.react("the build"), brain.react("the rows")],
        { concurrency: "unbounded" },
      );
      assert.strictEqual(first, "Heard: the build.");
      assert.strictEqual(second, "Heard: the rows.");
      brain.close();
      const after = yield* brain.react("anything").pipe(Effect.flip);
      assert.strictEqual(after.message, "closed");
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }),
  );
});
