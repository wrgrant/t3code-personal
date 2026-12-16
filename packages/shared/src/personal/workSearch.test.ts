import { describe, expect, it } from "vite-plus/test";

import { matchScore, searchWorkItems, type WorkItem } from "./workSearch.ts";

const item = (over: Partial<WorkItem>): WorkItem => ({
  id: over.ref ?? "w",
  ref: "W1",
  ownerThreadId: "t",
  requester: "william",
  title: "Check the export",
  status: "worker on it",
  links: {},
  updatedAt: "2026-12-16T10:00:00Z",
  ...over,
});

describe("work search", () => {
  it("matches a ref only exactly, and ranks ref, then title, then note", () => {
    expect(matchScore(item({ ref: "W10" }), "w1")).toBe(0);
    expect(matchScore(item({}), "w1")).toBe(3);
    expect(matchScore(item({}), "export")).toBe(2);
    expect(matchScore(item({ note: "the csv one" }), "csv")).toBe(1);
  });

  it("lists waiting on William first, then newest, and leaves the input as it was", () => {
    const items = [
      item({ ref: "W1", updatedAt: "2026-12-16T09:00:00Z" }),
      item({ ref: "W2", updatedAt: "2026-12-16T11:00:00Z" }),
      item({ ref: "W3", status: "waiting on William", updatedAt: "2026-12-15T00:00:00Z" }),
      item({ ref: "W4", status: "done" }),
    ];
    const refs = (rows: WorkItem[]) => rows.map((row) => row.ref);
    expect(refs(searchWorkItems(items, "", "open"))).toEqual(["W3", "W2", "W1"]);
    expect(refs(searchWorkItems(items, "", "waiting"))).toEqual(["W3"]);
    expect(refs(searchWorkItems(items, "", "closed"))).toEqual(["W4"]);
    expect(refs(items)).toEqual(["W1", "W2", "W3", "W4"]);
  });
});
