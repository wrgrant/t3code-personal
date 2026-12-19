import { assert, describe, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProjectId,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import {
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3AcpPromptWithInstructions,
  t3CodeOrchestrationInstructions,
  t3CodeOrchestrationSections,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import {
  DEFAULT_WORKER_MODEL_CLASSES_CONFIG,
  WORKER_MODEL_CLASS_GUIDANCE,
  readWorkerModelClassesConfig,
} from "@t3tools/shared/personal/workerModelClasses";
import * as Effect from "effect/Effect";

import {
  applyWorkerModelClass,
  resolveEffortOptions,
  resolveWorkerModelClass,
  summarizeWorkerModelClasses,
} from "./resolveModelClass.ts";

function makeModel(
  slug: string,
  name: string,
  effortOptionId?: string,
  choices: ReadonlyArray<string> = ["low", "medium", "high", "xhigh"],
): ServerProviderModel {
  return {
    slug,
    name,
    isCustom: false,
    capabilities:
      effortOptionId === undefined
        ? null
        : {
            optionDescriptors: [
              {
                id: effortOptionId,
                label: "Effort",
                type: "select",
                role: "reasoning",
                options: choices.map((id) => ({ id, label: id })),
              },
            ],
          },
  };
}

function makeProvider(input: {
  readonly instanceId: string;
  readonly driver: string;
  readonly enabled?: boolean;
  readonly installed?: boolean;
  readonly status?: ServerProvider["status"];
  readonly models: ReadonlyArray<ServerProviderModel>;
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver: ProviderDriverKind.make(input.driver),
    enabled: input.enabled ?? true,
    installed: input.installed ?? true,
    version: "1.0.0",
    status: input.status ?? "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-19T12:00:00.000Z",
    models: input.models,
    slashCommands: [],
    skills: [],
  };
}

const fullProviders: ReadonlyArray<ServerProvider> = [
  makeProvider({
    instanceId: "antigravity",
    driver: "acp",
    models: [
      makeModel("gemini-4-hydrogen", "Gemini 4 Hydrogen", "thinkingLevel", [
        "low",
        "medium",
        "high",
      ]),
      makeModel("gemini-4-neon", "Gemini 4 Neon", "thinkingLevel", ["low", "medium", "high"]),
    ],
  }),
  makeProvider({
    instanceId: "codex",
    driver: "codex",
    models: [
      makeModel("gpt-6-luna", "GPT-6 Luna", "reasoningEffort"),
      makeModel("gpt-6.2-sol", "GPT-6.2 Sol", "reasoningEffort"),
      makeModel("gpt-6.3-astra", "GPT-6.3 Astra", "reasoningEffort"),
    ],
  }),
  makeProvider({
    instanceId: "claudeAgent",
    driver: "claudeAgent",
    models: [
      makeModel("claude-haiku-5-5", "Claude Haiku 5.5", "effort"),
      makeModel("claude-sonnet-5-5", "Claude Sonnet 5.5", "effort"),
      makeModel("claude-opus-5-5", "Claude Opus 5.5", "effort"),
    ],
  }),
  makeProvider({
    instanceId: "pi_qwen_local",
    driver: "pi",
    models: [makeModel("ollama-local/qwen4:35b-a3b", "Qwen4 35B Local", "reasoningEffort")],
  }),
];

const isRunnable = (provider: ServerProvider) =>
  provider.enabled && provider.installed && provider.status === "ready";

describe("workerModelClasses", () => {
  it("resolves fast, standard, and heavy classes to the first enabled provider and maps effort", () => {
    const fast = resolveWorkerModelClass({
      modelClass: "fast",
      providers: fullProviders,
      isProviderRunnable: isRunnable,
    });
    assert.deepEqual(fast, {
      modelClass: "fast",
      providerInstanceId: ProviderInstanceId.make("antigravity"),
      model: "gemini-4-hydrogen",
      effort: "medium",
      options: [{ id: "thinkingLevel", value: "medium" }],
      fallbackIndex: 0,
    });

    const standard = resolveWorkerModelClass({
      modelClass: "standard",
      providers: fullProviders,
      isProviderRunnable: isRunnable,
    });
    assert.deepEqual(standard, {
      modelClass: "standard",
      providerInstanceId: ProviderInstanceId.make("antigravity"),
      model: "gemini-4-neon",
      effort: "medium",
      options: [{ id: "thinkingLevel", value: "medium" }],
      fallbackIndex: 0,
    });

    const heavy = resolveWorkerModelClass({
      modelClass: "heavy",
      providers: fullProviders,
      isProviderRunnable: isRunnable,
    });
    assert.deepEqual(heavy, {
      modelClass: "heavy",
      providerInstanceId: ProviderInstanceId.make("antigravity"),
      model: "gemini-4-neon",
      effort: "high",
      options: [{ id: "thinkingLevel", value: "high" }],
      fallbackIndex: 0,
    });
  });

  it("falls back to the next enabled provider when the preferred provider is disabled", () => {
    const providersWithAntigravityDisabled = fullProviders.map((provider) =>
      provider.instanceId === "antigravity" ? { ...provider, enabled: false } : provider,
    );

    const fast = resolveWorkerModelClass({
      modelClass: "fast",
      providers: providersWithAntigravityDisabled,
      isProviderRunnable: isRunnable,
    });
    assert.deepEqual(fast, {
      modelClass: "fast",
      providerInstanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6-luna",
      effort: "medium",
      options: [{ id: "reasoningEffort", value: "medium" }],
      fallbackIndex: 1,
    });

    const providersWithOnlyClaude = fullProviders.map((provider) =>
      provider.instanceId === "claudeAgent" ? provider : { ...provider, enabled: false },
    );
    const heavy = resolveWorkerModelClass({
      modelClass: "heavy",
      providers: providersWithOnlyClaude,
      isProviderRunnable: isRunnable,
    });
    assert.deepEqual(heavy, {
      modelClass: "heavy",
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-opus-5-5",
      effort: "high",
      options: [{ id: "effort", value: "high" }],
      fallbackIndex: 2,
    });
  });

  it.effect("applies top-level or target.modelClass and respects explicit target overrides", () =>
    Effect.gen(function* () {
      const fromTopLevel = yield* applyWorkerModelClass({
        modelClass: "fast",
        target: undefined,
        providers: fullProviders,
        isProviderRunnable: isRunnable,
      });
      assert.deepEqual(fromTopLevel, {
        providerInstanceId: ProviderInstanceId.make("antigravity"),
        model: "gemini-4-hydrogen",
        options: [{ id: "thinkingLevel", value: "medium" }],
      });

      const projectId = ProjectId.make("project:worker-class-test");
      const fromTarget = yield* applyWorkerModelClass({
        modelClass: undefined,
        target: {
          modelClass: "standard",
          projectId,
          options: [{ id: "thinkingLevel", value: "low" }],
        },
        providers: fullProviders,
        isProviderRunnable: isRunnable,
      });
      assert.deepEqual(fromTarget, {
        modelClass: "standard",
        projectId,
        providerInstanceId: ProviderInstanceId.make("antigravity"),
        model: "gemini-4-neon",
        options: [{ id: "thinkingLevel", value: "low" }],
      });

      // Explicit target.model takes precedence over modelClass
      const explicitModelOverride = yield* applyWorkerModelClass({
        modelClass: "fast",
        target: {
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-5-5",
        },
        providers: fullProviders,
        isProviderRunnable: isRunnable,
      });
      assert.deepEqual(explicitModelOverride, {
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-5-5",
      });

      // Explicit target.model alone (inheriting parent provider) also takes precedence
      const explicitModelOnly = yield* applyWorkerModelClass({
        modelClass: "heavy",
        target: { model: "gpt-6-luna" },
        providers: fullProviders,
        isProviderRunnable: isRunnable,
      });
      assert.deepEqual(explicitModelOnly, { model: "gpt-6-luna" });

      // No modelClass -> unchanged
      const untouched = yield* applyWorkerModelClass({
        modelClass: undefined,
        target: undefined,
        providers: fullProviders,
        isProviderRunnable: isRunnable,
      });
      assert.isUndefined(untouched);
    }),
  );

  it.effect("fails with provider_unavailable when no provider in a class is available", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        applyWorkerModelClass({
          modelClass: "heavy",
          target: undefined,
          providers: fullProviders.map((provider) => ({ ...provider, enabled: false })),
          isProviderRunnable: isRunnable,
        }),
      );
      assert.equal(error.code, "provider_unavailable");
      assert.include(error.message, 'Worker model class "heavy"');
      assert.include(error.message, "antigravity/gemini-4-neon");
    }),
  );

  it("summarizes model classes for orchestrator_capabilities", () => {
    const providersWithOnlyLocal = fullProviders.map((provider) =>
      provider.instanceId === "pi_qwen_local" ? provider : { ...provider, enabled: false },
    );
    const summaries = summarizeWorkerModelClasses({
      providers: providersWithOnlyLocal,
      isProviderRunnable: isRunnable,
    });
    assert.equal(summaries.length, 3);
    assert.deepEqual(summaries[0], {
      modelClass: "fast",
      description: summaries[0]!.description,
      available: true,
      providerInstanceId: ProviderInstanceId.make("pi_qwen_local"),
      model: "ollama-local/qwen4:35b-a3b",
      effort: "low",
      options: [{ id: "reasoningEffort", value: "low" }],
    });
    assert.equal(summaries[1]!.modelClass, "standard");
    assert.equal(summaries[1]!.available, false);
    assert.isNull(summaries[1]!.providerInstanceId);
    assert.equal(summaries[2]!.modelClass, "heavy");
    assert.equal(summaries[2]!.available, false);
  });

  it("handles models without reasoning option descriptors gracefully", () => {
    const plainModel = makeModel("plain-model", "Plain Model");
    assert.isUndefined(resolveEffortOptions(plainModel, "high"));
  });

  it("sanitizes stored config and falls back to defaults for invalid entries", () => {
    const parsed = readWorkerModelClassesConfig({
      classes: {
        fast: [{ providerInstanceId: "codex", model: "gpt-6-luna", effort: "low" }],
        standard: [{ providerInstanceId: "", model: "" }],
      },
      updatedAt: "2026-12-19T12:00:00.000Z",
    });
    assert.deepEqual(parsed.classes.fast, [
      { providerInstanceId: "codex", model: "gpt-6-luna", effort: "low" },
    ]);
    assert.deepEqual(parsed.classes.standard, DEFAULT_WORKER_MODEL_CLASSES_CONFIG.classes.standard);
    assert.deepEqual(parsed.classes.heavy, DEFAULT_WORKER_MODEL_CLASSES_CONFIG.classes.heavy);
  });

  it("injects concise worker model class routing guidance into orchestration instructions", () => {
    const sections = t3CodeOrchestrationSections(true);
    assert.include(sections[0]!, WORKER_MODEL_CLASS_GUIDANCE);
    assert.include(t3CodeOrchestrationInstructions(), WORKER_MODEL_CLASS_GUIDANCE);
    assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "pick `fast`");
    assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "`standard`");
    assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "`heavy` ONLY");
    assert.include(
      T3_CODE_ORCHESTRATION_INSTRUCTIONS,
      "Do not blindly inherit a heavy parent model",
    );

    const acpPrompt = t3AcpPromptWithInstructions({
      prompt: "Delegate a scout.",
      state: {
        interactionMode: "default",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.include(acpPrompt, WORKER_MODEL_CLASS_GUIDANCE);

    const cursorPrompt = t3OrchestrationPrompt({
      prompt: "Delegate a scout.",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
      orchestrationDelivered: false,
      deviceInstructionsDelivered: false,
      browserInstructionsDelivered: false,
    });
    assert.include(cursorPrompt, WORKER_MODEL_CLASS_GUIDANCE);

    const openCodeSystem = t3OrchestrationSystemPrompt(true, false, false);
    assert.isDefined(openCodeSystem);
    assert.include(openCodeSystem!, WORKER_MODEL_CLASS_GUIDANCE);
  });
});
