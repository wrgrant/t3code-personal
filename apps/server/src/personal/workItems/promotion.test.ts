import { assert, describe, it } from "@effect/vitest";

import { isUrgent, noteConcerns, urgentItemFor } from "./promotion.ts";
import type { AgentNote, WorkItem } from "./WorkItemStore.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-17T15:00:00.000Z");

const item = (patch: Partial<WorkItem> = {}): WorkItem =>
  ({
    id: "item-1",
    ref: "W1",
    ownerThreadId: "david",
    requester: "worker",
    title: "Ship it",
    status: "worker on it",
    needs: null,
    due: null,
    links: {},
    deadline: null,
    ...patch,
  }) as WorkItem;

const note = (patch: Partial<AgentNote> = {}): AgentNote => ({
  eventId: "note-1",
  threadId: "david",
  senderThreadId: "worker",
  class: "routine",
  text: "progress",
  createdAt: NOW,
  ...patch,
});

describe("note promotion", () => {
  it("an open item is urgent once its deadline or due date comes, or while it waits on William", () => {
    assert.isFalse(isUrgent(item(), NOW), "no deadline");
    assert.isFalse(isUrgent(item({ deadline: "2026-12-18" }), NOW), "tomorrow");
    assert.isTrue(isUrgent(item({ deadline: "2026-12-17" }), NOW), "today");
    assert.isTrue(isUrgent(item({ deadline: "2026-12-01" }), NOW), "past");
    assert.isTrue(isUrgent(item({ due: "2026-12-17" }), NOW), "a card's due date");
    assert.isTrue(isUrgent(item({ status: "waiting on William" }), NOW));
    assert.isFalse(isUrgent(item({ status: "blocked", deadline: "2026-12-20" }), NOW));
    assert.isFalse(isUrgent(item({ status: "done", deadline: "2026-12-01" }), NOW), "closed");
    assert.isFalse(isUrgent(item({ status: "dropped" }), NOW + DAY));
  });

  it("a note is about the item between its sender and its recipient", () => {
    // Worker asked David (the recipient owns it).
    assert.isTrue(noteConcerns(item(), note()));
    // David asked the worker (the sender owns it).
    assert.isTrue(noteConcerns(item({ ownerThreadId: "worker", requester: "david" }), note()));
    // The sender works it through the item's link.
    assert.isTrue(
      noteConcerns(item({ requester: "william", links: { workerThreadId: "worker" } }), note()),
    );
    // Someone else's item, or a note from outside every thread, is not.
    assert.isFalse(noteConcerns(item({ requester: "other" }), note()));
    assert.isFalse(noteConcerns(item({ ownerThreadId: "other" }), note()));
    assert.isFalse(noteConcerns(item(), note({ senderThreadId: null })));
  });

  it("finds the urgent item a note is about", () => {
    const calm = item({ id: "calm" });
    const due = item({ id: "due", deadline: "2026-12-17" });
    assert.isUndefined(urgentItemFor([calm], note(), NOW));
    assert.strictEqual(urgentItemFor([calm, due], note(), NOW)?.id, "due");
  });
});
