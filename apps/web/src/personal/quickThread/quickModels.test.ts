import type { ModelSelection, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { ProviderInstanceEntry } from "~/providerInstances";
import { effortControl, rankQuickModels, rememberedOptions } from "./quickModels";

const CLAUDE = "claudeAgent" as ProviderInstanceId;
const CODEX = "codex" as ProviderInstanceId;
const effortDescriptor = {
  id: "effort",
  label: "Effort",
  type: "select" as const,
  role: "reasoning" as const,
  options: [
    { id: "low", label: "Low" },
    { id: "medium", label: "Medium", isDefault: true },
    { id: "high", label: "High" },
  ],
};
const entry = (instanceId: ProviderInstanceId, models: ReadonlyArray<string>) =>
  ({
    instanceId,
    driverKind: instanceId,
    enabled: true,
    models: models.map((slug) => ({
      slug,
      name: slug.toUpperCase(),
      isCustom: false,
      capabilities: { optionDescriptors: [effortDescriptor] },
    })),
  }) as unknown as ProviderInstanceEntry;
const entries = [entry(CLAUDE, ["opus", "sonnet"]), entry(CODEX, ["gpt"])];
const pick = (instanceId: ProviderInstanceId, model: string, effort?: string): ModelSelection => ({
  instanceId,
  model,
  ...(effort ? { options: [{ id: "effort", value: effort }] } : {}),
});

describe("quick thread models", () => {
  it("offers favorites only, most recently used first", () => {
    const choices = rankQuickModels({
      favorites: [
        { provider: CLAUDE, model: "opus" },
        { provider: CODEX, model: "gpt" },
        { provider: CLAUDE, model: "sonnet" },
      ],
      entries,
      recent: [pick(CLAUDE, "sonnet"), pick(CODEX, "gpt")],
      fallback: pick(CLAUDE, "opus"),
    });
    expect(choices.map((choice) => choice.id)).toEqual([
      "claudeAgent:sonnet",
      "codex:gpt",
      "claudeAgent:opus",
    ]);
  });

  it("falls back to the default model without favorites", () => {
    const choices = rankQuickModels({
      favorites: [],
      entries,
      recent: [],
      fallback: pick(CODEX, "gpt"),
    });
    expect(choices.map((choice) => choice.id)).toEqual(["codex:gpt"]);
  });

  it("remembers each model's last effort and changes it", () => {
    const [opus] = rankQuickModels({
      favorites: [{ provider: CLAUDE, model: "opus" }],
      entries,
      recent: [],
      fallback: null,
    });
    const options = rememberedOptions(opus!, [
      pick(CODEX, "gpt", "low"),
      pick(CLAUDE, "opus", "high"),
    ]);
    const effort = effortControl(opus!, options)!;
    expect(effort.levels.map((level) => level.id)).toEqual(["low", "medium", "high"]);
    expect(effort.current).toBe("high");
    expect(effort.choose("low")).toContainEqual({ id: "effort", value: "low" });
  });
});
