import { describe, expect, it } from "vite-plus/test";

import { compareMessageMatchRecency, newestMessageMatchesFirst } from "./messageSearchRecency.ts";

describe("newestMessageMatchesFirst", () => {
  it("orders by the matching message's time, undated last, keeping ties in rank order", () => {
    const ranked = [
      { id: "best-old", messageCreatedAt: "2026-01-01T00:00:00.000Z" },
      { id: "undated", messageCreatedAt: null },
      { id: "newest", messageCreatedAt: "2026-12-01T00:00:00.000Z" },
      { id: "tie-a", messageCreatedAt: "2026-06-01T00:00:00.000Z" },
      { id: "invalid", messageCreatedAt: "not a date" },
      { id: "tie-b", messageCreatedAt: "2026-06-01T00:00:00.000Z" },
    ];
    expect(newestMessageMatchesFirst(ranked).map((match) => match.id)).toEqual([
      "newest",
      "tie-a",
      "tie-b",
      "best-old",
      "undated",
      "invalid",
    ]);
  });

  it("treats two undated matches as equal", () => {
    expect(compareMessageMatchRecency({}, { messageCreatedAt: null })).toBe(0);
  });
});
