import { describe, expect, it } from "@effect/vitest";

import { QUICK_MODEL_LIMIT, quickModels, recentModelRefs } from "./quickModels";

const option = (instanceId: string, slug: string, extra: object = {}) => ({
  key: `${instanceId}:${slug}`,
  slug,
  selection: { instanceId, model: slug },
  ...extra,
});

const catalog = [
  option("claude", "opus"),
  option("claude", "sonnet"),
  option("claude", "haiku"),
  option("codex", "gpt-5"),
  option("codex", "gpt-5-mini"),
  option("cursor", "grok"),
  option("antigravity", "gemini"),
  option("pi", "qwen-local"),
];
const keys = (list: ReadonlyArray<{ key: string }>) => list.map((entry) => entry.key);

describe("quickModels", () => {
  it("lists pinned models first, then recent ones", () => {
    const list = quickModels({
      options: catalog,
      pinnedKeys: new Set(["codex:gpt-5"]),
      recent: [
        { instanceId: "claude", model: "opus" },
        { instanceId: "codex", model: "gpt-5" },
        { instanceId: "pi", model: "qwen-local" },
      ],
      current: null,
    });
    expect(keys(list)).toEqual(["codex:gpt-5", "claude:opus", "pi:qwen-local"]);
  });

  it("caps the list", () => {
    const list = quickModels({
      options: catalog,
      pinnedKeys: new Set(),
      recent: catalog.map((entry) => entry.selection),
      current: null,
    });
    expect(list).toHaveLength(QUICK_MODEL_LIMIT);
    expect(keys(list)).toEqual(keys(catalog.slice(0, QUICK_MODEL_LIMIT)));
  });

  it("always shows the current model, in the last place when full", () => {
    const list = quickModels({
      options: catalog,
      pinnedKeys: new Set(),
      recent: catalog.slice(0, 7).map((entry) => entry.selection),
      current: { instanceId: "pi", model: "qwen-local" },
      limit: 3,
    });
    expect(keys(list)).toEqual(["claude:opus", "claude:sonnet", "pi:qwen-local"]);
  });

  it("matches a thread's saved alias to its catalog model", () => {
    const aliased = [
      option("claude", "opus", { selection: { instanceId: "claude", model: "opus[1m]" } }),
    ];
    const list = quickModels({
      options: aliased,
      pinnedKeys: new Set(),
      recent: [{ instanceId: "claude", model: "opus[1m]" }],
      current: null,
    });
    expect(keys(list)).toEqual(["claude:opus"]);
  });

  it("skips unavailable and hidden models", () => {
    const list = quickModels({
      options: [
        option("claude", "opus", { isUnavailable: true }),
        option("codex", "gpt-5", { isHidden: true }),
        option("pi", "qwen"),
      ],
      pinnedKeys: new Set(["claude:opus"]),
      recent: [
        { instanceId: "codex", model: "gpt-5" },
        { instanceId: "pi", model: "qwen" },
      ],
      current: null,
    });
    expect(keys(list)).toEqual(["pi:qwen"]);
  });

  it("falls back to one model per provider with no pins or history", () => {
    const list = quickModels({
      options: catalog,
      pinnedKeys: new Set(),
      recent: [],
      current: null,
    });
    expect(keys(list)).toEqual([
      "claude:opus",
      "codex:gpt-5",
      "cursor:grok",
      "antigravity:gemini",
      "pi:qwen-local",
    ]);
  });
});

describe("recentModelRefs", () => {
  const thread = (instanceId: string, model: string, at: string) => ({
    modelSelection: { instanceId, model },
    latestUserMessageAt: at,
    updatedAt: at,
  });

  it("orders models by their threads' latest message, once each", () => {
    expect(
      recentModelRefs([
        thread("claude", "opus", "2026-12-01T00:00:00Z"),
        thread("codex", "gpt-5", "2026-12-03T00:00:00Z"),
        thread("claude", "opus", "2026-12-04T00:00:00Z"),
      ]),
    ).toEqual([
      { instanceId: "claude", model: "opus" },
      { instanceId: "codex", model: "gpt-5" },
    ]);
  });
});
