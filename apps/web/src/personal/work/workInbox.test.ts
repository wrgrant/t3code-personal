import type { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { WorkItem } from "../workItems/workItemsClient";
import { dueUrgency, inboxCounts, inboxGroups, moveSelection, nextAsk } from "./workInbox";
import type { IndexedWorkItem } from "./workSearch";

const env = "env-1" as EnvironmentId;
const card = (question: string) => ({
  requestId: `decision:${question}:0`,
  question,
  attached: false,
});
const waiting = (ref: string, overrides: Partial<WorkItem> = {}): IndexedWorkItem => ({
  id: ref,
  ref,
  ownerThreadId: "a",
  requester: "william",
  title: `Item ${ref}`,
  status: "waiting on William",
  links: {},
  updatedAt: "2026-12-10T10:00:00.000Z",
  environmentId: env,
  ...overrides,
});

const items = [
  waiting("W1", {
    needs: "input",
    card: card("Pick a venue"),
    updatedAt: "2026-12-09T09:00:00.000Z",
  }),
  waiting("W2", { needs: "review", card: card("Read the post"), due: "2026-12-12" }),
  waiting("W3", { needs: "review", card: card("Approve the mockup"), due: "2026-12-11" }),
  waiting("W4", {
    needs: "do",
    card: card("Set the DNS record"),
    updatedAt: "2026-12-08T09:00:00.000Z",
  }),
  // Waiting from before cards set the status: no card, no needs.
  waiting("W5", { note: "Old ask" }),
  waiting("W6", { status: "worker on it" }),
];

describe("the Waiting inbox", () => {
  it("counts each kind of ask, and every waiting item under All", () => {
    expect(inboxCounts(items)).toEqual({ all: 5, input: 1, review: 2, go: 0, do: 1 });
  });

  it("orders asks by due date, then oldest first, and keeps items with no ask in their own group", () => {
    const groups = inboxGroups(items, "all");
    expect(groups.asked.map((item) => item.ref)).toEqual(["W3", "W2", "W4", "W1"]);
    expect(groups.repair.map((item) => item.ref)).toEqual(["W5"]);
  });

  it("narrows to one kind, which leaves out items with no ask", () => {
    const groups = inboxGroups(items, "review");
    expect(groups.asked.map((item) => item.ref)).toEqual(["W3", "W2"]);
    expect(groups.repair).toEqual([]);
  });

  it("follows the server's answerable view: its order, and only current asks with no future wake", () => {
    const view = [
      waiting("W1", { needs: "go", card: card("Ship it"), ask: "answerable", rank: 1 }),
      waiting("W2", { needs: "input", card: card("Pick one"), ask: "answerable", rank: 0 }),
      waiting("W3", { needs: "go", ask: "deferred", rank: 2, wakeAt: "2026-12-15T12:00:00Z" }),
      waiting("W4", { needs: "go", ask: "repair", rank: 3 }),
    ];
    const groups = inboxGroups(view, "all");
    expect(groups.asked.map((item) => item.ref)).toEqual(["W2", "W1"]);
    expect(groups.deferred.map((item) => item.ref)).toEqual(["W3"]);
    expect(groups.repair.map((item) => item.ref)).toEqual(["W4"]);
    expect(inboxCounts(view)).toEqual({ all: 4, input: 1, review: 0, go: 1, do: 0 });
  });

  it("marks a due date today or tomorrow, and one that has passed", () => {
    const now = new Date(2026, 11, 10, 15, 0);
    expect(dueUrgency("2026-12-10", now)).toBe("today");
    expect(dueUrgency("2026-12-11", now)).toBe("tomorrow");
    expect(dueUrgency("2026-12-09", now)).toBe("overdue");
    expect(dueUrgency("2026-12-14", now)).toBeNull();
    expect(dueUrgency(undefined, now)).toBeNull();
  });

  it("moves the keyboard cursor within the list, stopping at its ends", () => {
    const keys = ["a", "b", "c"];
    expect(moveSelection(keys, undefined, 1)).toBe("a");
    expect(moveSelection(keys, "a", 1)).toBe("b");
    expect(moveSelection(keys, "c", 1)).toBe("c");
    expect(moveSelection(keys, "a", -1)).toBe("a");
    expect(moveSelection(keys, "gone", 1)).toBe("a");
    expect(moveSelection([], undefined, 1)).toBeUndefined();
  });

  it("moves on to the next ask once one is answered, skipping rows with no card", () => {
    const rows = [
      { key: "a", asks: true },
      { key: "b", asks: false },
      { key: "c", asks: true },
      { key: "d", asks: true },
    ];
    expect(nextAsk(rows, "a")).toBe("c");
    expect(nextAsk(rows, "c")).toBe("d");
    // The last ask goes back up to the nearest one above it.
    expect(nextAsk(rows, "d")).toBe("c");
    // An answered row the filter already dropped: the first ask.
    expect(nextAsk(rows, "gone")).toBe("a");
    expect(nextAsk([{ key: "a", asks: true }], "a")).toBeUndefined();
  });
});
