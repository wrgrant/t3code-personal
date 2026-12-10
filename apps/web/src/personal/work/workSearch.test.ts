import type { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { WorkItem } from "../workItems/workItemsClient";
import {
  filterStripItems,
  filterWorkItems,
  indexedItems,
  matchScore,
  ownerChoices,
  paletteWorkMatches,
  requesterChoices,
  type WorkIndex,
  workSearchFromUrl,
} from "./workSearch";

const env = "env-1" as EnvironmentId;
const item = (overrides: Partial<WorkItem> & Pick<WorkItem, "ref" | "title">): WorkItem => ({
  id: `${overrides.ownerThreadId ?? "a"}-${overrides.ref}`,
  ownerThreadId: "a",
  requester: "william",
  status: "worker on it",
  links: {},
  updatedAt: "2026-12-10T10:00:00.000Z",
  ...overrides,
});

const index: WorkIndex = {
  environmentId: env,
  items: [
    item({ ref: "W1", title: "Ship the login fix", updatedAt: "2026-12-09T10:00:00.000Z" }),
    item({
      ref: "W10",
      title: "Gift budget",
      note: "Kids and grandparents",
      status: "waiting on William",
    }),
    item({ ref: "W2", title: "Old task", status: "done", ownerThreadId: "b", requester: "a" }),
    item({
      ref: "W1",
      title: "Research login providers",
      ownerThreadId: "b",
      requester: "ea-jobs",
      status: "blocked",
    }),
  ],
  threads: {
    a: { title: "Fork work", archived: false },
    b: { title: "Agents", archived: false },
  },
};
const items = indexedItems([index]);
const keys = (rows: ReadonlyArray<WorkItem>) =>
  rows.map((row) => `${row.ownerThreadId} ${row.ref}`);

describe("matchScore", () => {
  it("needs every word in the ref, title or note", () => {
    expect(matchScore(index.items[0]!, "login fix")).toBe(2);
    expect(matchScore(index.items[1]!, "grandparents")).toBe(1);
    expect(matchScore(index.items[0]!, "login budget")).toBe(0);
  });

  it("matches a ref exactly, so W1 doesn't find W10", () => {
    expect(matchScore(index.items[0]!, "w1")).toBe(3);
    expect(matchScore(index.items[1]!, "W1")).toBe(0);
    expect(matchScore(index.items[1]!, "W10 gift")).toBe(3);
  });
});

describe("filterWorkItems", () => {
  it("shows open items by default, waiting on William first, then most recent", () => {
    expect(keys(filterWorkItems(items, { q: "", status: "open" }))).toEqual([
      "a W10",
      "b W1",
      "a W1",
    ]);
  });

  it("filters by status, owner, requester and words together", () => {
    expect(keys(filterWorkItems(items, { q: "", status: "closed" }))).toEqual(["b W2"]);
    expect(keys(filterWorkItems(items, { q: "", status: "open", owner: "b" }))).toEqual(["b W1"]);
    expect(keys(filterWorkItems(items, { q: "", status: "open", requester: "william" }))).toEqual([
      "a W10",
      "a W1",
    ]);
    expect(keys(filterWorkItems(items, { q: "login", status: "open" }))).toEqual(["b W1", "a W1"]);
    expect(keys(filterWorkItems(items, { q: "", status: "waiting" }))).toEqual(["a W10"]);
  });
});

describe("paletteWorkMatches", () => {
  it("finds open items by ref or title, ref matches first, and nothing for an empty query", () => {
    expect(keys(paletteWorkMatches(items, "w1", 8))).toEqual(["b W1", "a W1"]);
    expect(keys(paletteWorkMatches(items, "old", 8))).toEqual([]);
    expect(paletteWorkMatches(items, " ", 8)).toEqual([]);
    expect(paletteWorkMatches(items, "login", 1)).toHaveLength(1);
  });
});

describe("filterStripItems", () => {
  it("keeps the strip's order", () => {
    expect(filterStripItems(index.items, "i").map((row) => row.title)).toEqual([
      "Ship the login fix",
      "Gift budget",
      "Research login providers",
    ]);
  });
});

describe("choices", () => {
  it("lists owners by title and William first among requesters", () => {
    expect(ownerChoices(items, [index])).toEqual([
      { value: "b", label: "Agents" },
      { value: "a", label: "Fork work" },
    ]);
    expect(requesterChoices(items, [index], "William")).toEqual([
      { value: "william", label: "William" },
      { value: "ea-jobs", label: "ea-jobs" },
      { value: "a", label: "Fork work" },
    ]);
  });
});

describe("workSearchFromUrl", () => {
  it("keeps known filters and drops the default and junk", () => {
    expect(workSearchFromUrl({ q: "login", status: "open", owner: "", x: 1 })).toEqual({
      q: "login",
    });
    expect(workSearchFromUrl({ status: "waiting", requester: "william" })).toEqual({
      status: "waiting",
      requester: "william",
    });
    expect(workSearchFromUrl({ status: "bogus" })).toEqual({});
  });
});
