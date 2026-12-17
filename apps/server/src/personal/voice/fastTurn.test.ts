import { assert, describe, it } from "@effect/vitest";
import type { ModelSelection, ProviderOptionDescriptor } from "@t3tools/contracts";

import {
  CONTINUE_BRIEF,
  effortPlan,
  endFastCall,
  FAST_BRIEF,
  resetFastTurns,
  startFastCall,
  turnModelSelection,
  voiceBrief,
} from "./fastTurn.ts";
import { voiceSpeech } from "./relay.ts";

const select = (
  id: string,
  options: ReadonlyArray<string>,
  extra: Partial<{ currentValue: string; role: "reasoning"; isDefault: string }> = {},
): ProviderOptionDescriptor => ({
  id,
  label: id,
  type: "select",
  options: options.map((option) => ({
    id: option,
    label: option,
    ...(extra.isDefault === option ? { isDefault: true } : {}),
  })),
  ...(extra.currentValue === undefined ? {} : { currentValue: extra.currentValue }),
  ...(extra.role === undefined ? {} : { role: extra.role }),
});

const selection = (
  instanceId: string,
  model: string,
  options?: ModelSelection["options"],
): ModelSelection =>
  ({ instanceId, model, ...(options === undefined ? {} : { options }) }) as ModelSelection;

const spoken = "personal-voice:codex-1:utt-3";
const follow = "personal-voice:codex-1:continue-msg-9";

describe("fast answers: the effort a model lowers to", () => {
  it("finds each provider's effort control", () => {
    // Codex: reasoningEffort, default from the catalog.
    assert.deepStrictEqual(
      effortPlan(selection("codex", "gpt-6.2-sol"), [
        select("reasoningEffort", ["minimal", "low", "medium", "high", "xhigh"], {
          isDefault: "high",
        }),
      ]),
      { optionId: "reasoningEffort", low: "low", normal: "high" },
    );
    // Claude: effort, chosen on the thread; the boolean thinking switch isn't the effort.
    assert.deepStrictEqual(
      effortPlan(selection("claudeAgent", "claude-opus-5-5", [{ id: "effort", value: "max" }]), [
        { id: "thinking", label: "Thinking", type: "boolean" },
        select("effort", ["low", "medium", "high", "xhigh", "max"], { isDefault: "high" }),
      ]),
      { optionId: "effort", low: "low", normal: "max" },
    );
    // An ACP agent (Grok, Gemini): its own id, marked as the reasoning control.
    assert.deepStrictEqual(
      effortPlan(selection("acp-grok", "grok-5"), [
        select("mode", ["ask", "code"]),
        select("thought_budget", ["Low", "Medium", "High"], {
          role: "reasoning",
          currentValue: "High",
        }),
      ]),
      { optionId: "thought_budget", low: "Low", normal: "High" },
    );
    // Pi: thinking as a select.
    assert.deepStrictEqual(
      effortPlan(selection("pi", "qwen"), [
        select("thinking", ["off", "low", "medium", "high"], { currentValue: "medium" }),
      ]),
      { optionId: "thinking", low: "low", normal: "medium" },
    );
  });

  it("lowers nothing it can't, or that already runs low", () => {
    assert.isNull(effortPlan(selection("x", "m"), undefined));
    assert.isNull(effortPlan(selection("x", "m"), [select("effort", ["medium", "high"])]));
    assert.isNull(
      effortPlan(selection("x", "m", [{ id: "effort", value: "low" }]), [
        select("effort", ["low", "high"]),
      ]),
    );
    // No value to restore: never lower what can't be put back.
    assert.isNull(effortPlan(selection("x", "m"), [select("effort", ["low", "high"])]));
  });
});

describe("fast answers: the turn's model selection", () => {
  const descriptors = (instanceId: string) =>
    instanceId === "claudeAgent"
      ? [select("effort", ["low", "medium", "high"], { isDefault: "high" })]
      : undefined;

  it("lowers only William's spoken turns on a live fast call", () => {
    resetFastTurns();
    const thread = selection("claudeAgent", "claude-opus-5-5", [{ id: "effort", value: "high" }]);
    // No call: untouched.
    assert.strictEqual(turnModelSelection("t1", spoken, thread), thread);
    startFastCall("t1", "codex-1", descriptors);
    assert.deepStrictEqual(turnModelSelection("t1", spoken, thread).options, [
      { id: "effort", value: "low" },
    ]);
    // The thread's next turn names its own effort, and so is untouched.
    assert.strictEqual(turnModelSelection("t1", "typed", thread), thread);
    // A follow-up the agent asked for, a typed message, another thread: untouched.
    assert.strictEqual(turnModelSelection("t1", follow, thread), thread);
    assert.strictEqual(turnModelSelection("t2", spoken, thread), thread);
    // A model with no effort option (switched mid-call): untouched.
    const other = selection("antigravity", "gemini-4");
    assert.strictEqual(turnModelSelection("t1", spoken, other), other);
    endFastCall("t1", "codex-1");
    assert.strictEqual(turnModelSelection("t1", spoken, thread), thread);
  });

  it("restores the effort explicitly when the thread's selection names none", () => {
    resetFastTurns();
    const thread = selection("claudeAgent", "claude-opus-5-5");
    startFastCall("t1", "codex-1", descriptors);
    assert.deepStrictEqual(turnModelSelection("t1", spoken, thread).options, [
      { id: "effort", value: "low" },
    ]);
    endFastCall("t1", "codex-1");
    // Claude's live process and ACP sessions keep the last effort, so the next turn says "high".
    assert.deepStrictEqual(turnModelSelection("t1", "typed", thread).options, [
      { id: "effort", value: "high" },
    ]);
    // Once.
    assert.strictEqual(turnModelSelection("t1", "typed-2", thread), thread);
  });

  it("a newer call doesn't end on an older call's hang-up", () => {
    resetFastTurns();
    startFastCall("t1", "codex-2", descriptors);
    endFastCall("t1", "codex-1");
    assert.strictEqual(voiceBrief("t1", spoken), FAST_BRIEF);
  });

  it("briefs spoken turns and follow-ups on a fast call only", () => {
    resetFastTurns();
    assert.isUndefined(voiceBrief("t1", spoken));
    startFastCall("t1", "codex-1", descriptors);
    assert.strictEqual(voiceBrief("t1", spoken), FAST_BRIEF);
    assert.strictEqual(voiceBrief("t1", follow), CONTINUE_BRIEF);
    assert.isUndefined(voiceBrief("t1", "typed"));
    assert.isUndefined(voiceBrief("t1", undefined));
    assert.match(FAST_BRIEF, /\[\[continue:/);
    assert.match(FAST_BRIEF, /\[\[quiet\]\]/);
  });
});

describe("fast answers: what the call says", () => {
  it("drops handoff, tool and model chatter from the car call", () => {
    assert.strictEqual(
      voiceSpeech(
        "I handed off the MetroHealth sandbox setup and verification. Your merge approval was already on record. Elios · Area owner. Next, did you and Colleen decide about New Year's Day?",
        true,
      ).speak,
      "Your merge approval was already on record. Next, did you and Colleen decide about New Year's Day?",
    );
    for (const chatter of [
      "I'll delegate that to a worker.",
      "I asked a subagent to look.",
      "Running that with low effort.",
      "Let me check that using Claude.",
      "Another agent owns this.",
      "I made two tool calls.",
      "Need to read the file first.",
    ])
      assert.strictEqual(voiceSpeech(chatter, true).speak, "", chatter);
    // Substance that names a product is kept.
    assert.strictEqual(
      voiceSpeech("The Codex build failed on the parser test.", true).speak,
      "The Codex build failed on the parser test.",
    );
  });

  it("takes out the markers and returns the follow-up", () => {
    assert.deepStrictEqual(
      voiceSpeech("I'll merge it once checks pass.\n[[continue: Merge PR 12 when green.]]", true),
      { speak: "I'll merge it once checks pass.", tasks: ["Merge PR 12 when green."] },
    );
    assert.deepStrictEqual(voiceSpeech("[[quiet]]", true), { speak: "", tasks: [] });
  });

  it("off, replies are spoken as before", () => {
    assert.deepStrictEqual(voiceSpeech("I handed off the setup.", false), {
      speak: "I handed off the setup.",
      tasks: [],
    });
  });
});
