import { describe, expect, it } from "vite-plus/test";

import {
  openWorkItemCount,
  ownsPin,
  QUIET_STORED_ROW_LAYOUT,
  withPersonalPartsHidden,
} from "./rowParts.ts";
import { readVoiceSettings } from "./voiceSettings.ts";

describe("row parts", () => {
  it("count a thread's own open items", () => {
    const items = [
      { ownerThreadId: "a", status: "worker on it" },
      { ownerThreadId: "a", status: "waiting on William" },
      { ownerThreadId: "a", status: "done" },
      { ownerThreadId: "a", status: "dropped" },
      { ownerThreadId: "b", status: "blocked" },
    ];
    expect(openWorkItemCount(items, "a")).toBe(2);
    expect(openWorkItemCount(items, "c")).toBe(0);
  });

  it("hide in a layout saved before they existed, and leave the stock layout alone", () => {
    expect(withPersonalPartsHidden({})).toEqual({});
    expect(withPersonalPartsHidden({ top: ["title"], hidden: ["agents"] }).hidden).toEqual([
      "agents",
      "age",
      "quietStatus",
      "divider",
      "openWorkItems",
      "pinned",
    ]);
    expect(withPersonalPartsHidden(QUIET_STORED_ROW_LAYOUT)).toBe(QUIET_STORED_ROW_LAYOUT);
  });
});

describe("ownsPin", () => {
  const layout = (shown: string[], hidden: string[]) => ({
    top: shown.map((id) => ({ id })),
    middle: [],
    bottom: [],
    hidden: hidden.map((id) => ({ id })),
  });
  it("takes the pin when the part is placed, or hidden in a quiet row; a stock row keeps upstream's", () => {
    expect(ownsPin(layout(["title", "pinned", "quietStatus"], []))).toBe(true);
    expect(ownsPin(layout(["title", "age", "quietStatus"], ["pinned"]))).toBe(true);
    expect(ownsPin(layout(["title", "time"], ["quietStatus", "pinned"]))).toBe(false);
  });
});

describe("shared voice settings", () => {
  it("keep only valid values, over the current ones", () => {
    const current = readVoiceSettings({ engine: "local", endOfTurnMs: 2000 });
    expect(current).toMatchObject({ engine: "local", endOfTurnMs: 2000 });
    expect(readVoiceSettings({ engine: "carrier-pigeon" }, current).engine).toBe("local");
    expect(readVoiceSettings({ endOfTurnMs: 99_999 }, current).endOfTurnMs).toBeLessThanOrEqual(
      3000,
    );
    expect(readVoiceSettings(null)).toMatchObject({ engine: "codex", endOfTurnMs: 1500 });
  });
});
