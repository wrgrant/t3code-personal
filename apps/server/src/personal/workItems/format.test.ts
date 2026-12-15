import { assert, describe, it } from "@effect/vitest";

import { formatTurnBlock, formatWakeDigest } from "./format.ts";
import type { WorkItem } from "./WorkItemStore.ts";

const item = (overrides: Partial<WorkItem>): WorkItem => ({
  id: "wi_1",
  ref: "W1",
  ownerThreadId: "david",
  requester: "william",
  title: "Login fix",
  status: "worker on it",
  needs: null,
  due: null,
  links: {},
  note: null,
  deadline: null,
  blockedOn: [],
  wakeAt: null,
  answer: null,
  result: null,
  eventId: null,
  takenUpAt: null,
  proofRequired: false,
  vaultRefs: [],
  nextAction: null,
  wakeVersion: 0,
  revision: 0,
  createdAt: 0,
  updatedAt: 0,
  ...overrides,
});

describe("formatTurnBlock", () => {
  it("is skipped when there is nothing to say", () => {
    assert.strictEqual(formatTurnBlock({ open: [], closed: [] }), undefined);
    assert.strictEqual(formatTurnBlock({ open: [], closed: [], extra: "  \n" }), undefined);
  });

  it("lists open items with links, what waits on William and what closed", () => {
    const block = formatTurnBlock({
      open: [
        item({ links: { prUrl: "https://github.com/o/r/pull/7", workerThreadId: "worker-1" } }),
        item({ id: "wi_3", ref: "W3", title: "Copy review", status: "waiting on William" }),
      ],
      closed: [item({ id: "wi_2", ref: "W2", status: "done" })],
      extra: "Focus: ship login",
    });
    assert.strictEqual(
      block,
      [
        "<state-of-play>",
        "Work items (yours to keep current with item_add / item_update):",
        "- W1 [worker on it] Login fix · PR https://github.com/o/r/pull/7 · worker thread worker-1",
        "- W3 [waiting on William] Copy review",
        "Waiting on William: W3",
        "Closed since last turn: W2 done",
        "Focus: ship login",
        "</state-of-play>",
      ].join("\n"),
    );
  });

  it("carries only the hook's output when there are no items", () => {
    assert.strictEqual(
      formatTurnBlock({ open: [], closed: [], extra: "Screen: Figma\n" }),
      "<state-of-play>\nScreen: Figma\n</state-of-play>",
    );
  });
});

describe("formatWakeDigest", () => {
  it("names items and why the thread woke", () => {
    const digest = formatWakeDigest([
      { item: item({ note: "Ask about rollout" }), reason: { kind: "due" } },
      { item: item({}), reason: { kind: "done", ownerThreadId: "worker" } },
    ]);
    assert.include(digest, "Due W1 Login fix");
    assert.include(digest, "Done wi_1 Login fix");
    assert.notInclude(digest, "Ask about rollout");
  });

  it("carries William's answer on the revisit of a waiting ask, not on a stale one", () => {
    const answer = { text: "Later, tonight", at: 1 };
    const waiting = item({ status: "waiting on William", answer });
    assert.include(
      formatWakeDigest([{ item: waiting, reason: { kind: "due" } }]),
      'Due W1 Login fix · William answered "Later, tonight"',
    );
    assert.notInclude(
      formatWakeDigest([{ item: item({ answer }), reason: { kind: "due" } }]),
      "William answered",
    );
  });
});
