// oxlint-disable effecttsgo/node-builtin-import -- writes a stand-in `claude` script for the process test.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import {
  cleanReaction,
  makeStreamParser,
  promisesOutcome,
  reactWithin,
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

describe("reactWithin", () => {
  it.effect("returns the cleaned reaction", () =>
    Effect.gen(function* () {
      const brain = fakeBrain((turn) => Effect.succeed(`Got it, asking about ${turn}.`));
      assert.strictEqual(
        yield* reactWithin(brain, "the failing build please"),
        "Got it, asking about the failing build please.",
      );
    }),
  );

  it.effect("falls back to nothing when the model is slower than 1.5 s", () =>
    Effect.gen(function* () {
      const brain = fakeBrain(() => Effect.never);
      const fiber = yield* Effect.forkChild(reactWithin(brain, "check the build for me"));
      yield* TestClock.adjust("1499 millis");
      assert.isUndefined(fiber.pollUnsafe());
      yield* TestClock.adjust("1 millis");
      assert.isNull(yield* Fiber.join(fiber));
    }),
  );

  it.effect("falls back to nothing when the model fails or promises", () =>
    Effect.gen(function* () {
      const crashed = fakeBrain(() => Effect.fail({ message: "Voice brain exited (1)" }));
      assert.isNull(yield* reactWithin(crashed, "check the build for me"));
      const promising = fakeBrain(() => Effect.succeed("Done, it's fixed."));
      assert.isNull(yield* reactWithin(promising, "check the build for me"));
    }),
  );

  it.effect("never asks the model about a control turn", () =>
    Effect.gen(function* () {
      let asked = 0;
      const brain = fakeBrain(() => {
        asked++;
        return Effect.succeed("Stopping.");
      });
      assert.isNull(yield* reactWithin(brain, "stop"));
      assert.strictEqual(asked, 0);
    }),
  );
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
