import { describe, expect, it } from "vite-plus/test";

import { paletteThreadActivityAt } from "./threadActivity";

describe("paletteThreadActivityAt", () => {
  const base = { createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z" };

  it("uses the latest of the user's message and the last run", () => {
    expect(
      paletteThreadActivityAt({
        ...base,
        latestUserMessageAt: "2026-01-03T00:00:00.000Z",
        latestRun: {
          requestedAt: "2026-01-03T00:00:00.000Z",
          startedAt: "2026-01-03T00:01:00.000Z",
          completedAt: "2026-01-03T00:05:00.000Z",
        } as never,
      }),
    ).toBe("2026-01-03T00:05:00.000Z");
  });

  it("falls back to the last update, then to when the thread began", () => {
    expect(paletteThreadActivityAt(base)).toBe(base.updatedAt);
    expect(paletteThreadActivityAt({ ...base, updatedAt: "" })).toBe(base.createdAt);
  });
});
