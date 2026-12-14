import { afterEach, describe, expect, it } from "vite-plus/test";

import * as Rules from "./rules.ts";
import { WorkItemStore } from "./WorkItemStore.ts";

const stores: WorkItemStore[] = [];
const open = () => {
  const store = new WorkItemStore(":memory:");
  stores.push(store);
  return store;
};
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

const add = (store: WorkItemStore, extra: Partial<Rules.AddRequest> = {}) => {
  const added = Rules.addItem(
    store,
    {
      ownerThreadId: "thread-a",
      requester: "william",
      title: "Panel finish",
      wakeOwner: false,
      ...extra,
    },
    1,
  );
  if (!added.ok) throw new Error(added.message);
  return added.value;
};

const failure = (result: Rules.RuleResult<unknown>) => (result.ok ? undefined : result.message);

describe("waiting on William only through a card", () => {
  it("refuses the status on item_add and item_update, pointing to the card", () => {
    const store = open();
    const message = failure(
      Rules.addItem(
        store,
        {
          ownerThreadId: "thread-a",
          requester: "william",
          title: "Gate",
          status: "waiting on William",
          wakeOwner: false,
        },
        1,
      ),
    );
    expect(message).toContain("t3_request_decision");
    expect(message).toContain("needs");
    expect(store.listAll()).toHaveLength(0);

    const item = add(store);
    expect(
      failure(Rules.updateItem(store, "thread-a", item.ref, { status: "waiting on William" }, 2)),
    ).toContain("t3_request_decision");
    expect(store.get(item.id)?.status).toBe("worker on it");
  });

  it("asking sets the status, needs and due in one step, and shows them", () => {
    const store = open();
    add(store);
    const asked = Rules.askOnItem(store, "thread-a", "W1", { needs: "go", due: "2026-12-11" }, 2);
    if (!asked.ok) throw new Error(asked.message);
    expect(Rules.presentItem(asked.value)).toMatchObject({
      status: "waiting on William",
      needs: "go",
      due: "2026-12-11",
    });
    // The same ask again keeps the revision, so the open card is amended in place.
    const again = Rules.askOnItem(store, "thread-a", "W1", { needs: "go", due: "2026-12-11" }, 3);
    expect(again.ok && again.value.revision).toBe(asked.value.revision);
    // A different need is a new ask.
    const changed = Rules.askOnItem(store, "thread-a", "W1", { needs: "review" }, 4);
    expect(changed.ok && [changed.value.needs, changed.value.due]).toEqual(["review", null]);
  });

  it("keeps needs while the item waits, and clears it when the status moves on", () => {
    const store = open();
    add(store);
    Rules.askOnItem(store, "thread-a", "W1", { needs: "do", due: "2026-12-12" }, 2);
    const noted = Rules.updateItem(store, "thread-a", "W1", { note: "Still waiting" }, 3);
    expect(noted.ok && [noted.value.needs, noted.value.due]).toEqual(["do", "2026-12-12"]);
    const left = Rules.updateItem(store, "thread-a", "W1", { status: "worker on it" }, 4);
    expect(left.ok && [left.value.needs, left.value.due]).toEqual([null, null]);
    expect(left.ok && Rules.presentItem(left.value)).not.toHaveProperty("needs");
  });

  it("lets an older waiting item without needs keep changing its other fields", () => {
    const store = open();
    // An item from before cards set the status: written straight to the store.
    const legacy = store.add(
      {
        ownerThreadId: "thread-a",
        requester: "william",
        title: "Old",
        status: "waiting on William",
      },
      1,
    );
    const result = Rules.updateItem(store, "thread-a", legacy.ref, { note: "Context" }, 2);
    expect(result.ok && [result.value.status, result.value.needs]).toEqual([
      "waiting on William",
      null,
    ]);
  });
});

describe("what a card must carry", () => {
  it("refuses a review or do card without an attachment; input and go may be text", () => {
    expect(Rules.checkAsk("review", undefined)).toMatch(/review card needs `attachment`/);
    expect(Rules.checkAsk("do", undefined)).toMatch(/do card needs `attachment`/);
    expect(Rules.checkAsk("do", { open: [] })).toMatch(/attachment/);
    expect(Rules.checkAsk("review", { text: "The post" })).toBeUndefined();
    expect(Rules.checkAsk("do", { open: [{ target: "/notes/steps/index.md" }] })).toBeUndefined();
    expect(Rules.checkAsk("input", undefined)).toBeUndefined();
    expect(Rules.checkAsk("go", undefined)).toBeUndefined();
  });

  it("takes due as an ISO date", () => {
    expect(Rules.parseDue("2026-12-11")).toEqual({ ok: true, value: "2026-12-11" });
    expect(Rules.parseDue("Friday").ok).toBe(false);
    expect(Rules.parseDue("")).toEqual({ ok: true, value: null });
  });
});

describe("a Later answer", () => {
  it("is told apart from an answer that settles the ask", () => {
    for (const text of [
      "Later",
      "later — after the trip",
      " Not now",
      "Snooze",
      "Ask me again later",
    ])
      expect(Rules.isLaterAnswer(text)).toBe(true);
    for (const text of ["Done", "Approve", "Laterally, yes", "Ship it later today? No, now"])
      expect(Rules.isLaterAnswer(text)).toBe(false);
  });

  it("comes back at 9:00 the next morning", () => {
    // oxlint-disable-next-line effecttsgo/global-date -- checks local wall-clock hours.
    const at = new Date(Rules.laterRevisitAt(new Date(2026, 11, 10, 22, 15).getTime()));
    expect([at.getDate(), at.getHours(), at.getMinutes()]).toEqual([11, 9, 0]);
  });
});

describe("explicit approval on review and go cards", () => {
  const NOW = 0;
  const kind = (needs: "input" | "review" | "go" | "do", text: string, options?: string[]) =>
    Rules.answerOutcome(text, needs, NOW, options).kind;
  const SHIPWRIGHT =
    "Use Shipwright in place of [Product] everywhere in the draft, then show me the result";

  it("approves on a standalone affirmative, any case, with trailing punctuation or emoji", () => {
    for (const text of [
      "Yes",
      "yes!",
      "Approve",
      "Approved.",
      "ship",
      "Ship it 🚀",
      "Go",
      "go ahead",
      "Done",
      "LGTM",
      "lgtm 👍",
      "Yes, ship it!",
      "Merge",
    ]) {
      expect(Rules.isApprovalAnswer(text), text).toBe(true);
      for (const needs of ["review", "go"] as const)
        expect(kind(needs, text), text).toBe("settled");
    }
  });

  it("delivers everything else as feedback and keeps the item waiting", () => {
    for (const text of [
      SHIPWRIGHT,
      "yes but fix the headline",
      "LGTM once the CTA links to the waitlist",
      "Ship it after the pricing paragraph is cut",
      "fine",
      "ok I guess",
      "ok",
      "Drop the pricing paragraph",
      "Swap the headline for Ship the small thing",
      "No, use the blue one",
    ]) {
      expect(Rules.isApprovalAnswer(text), text).toBe(false);
      for (const needs of ["review", "go"] as const)
        expect(kind(needs, text), text).toBe("feedback");
    }
  });

  it("treats a chosen approval option as approval and a revision option as feedback", () => {
    const options = ["Approve and send", "Request changes", "Hold the pricing section"];
    expect(kind("review", "Approve and send", options)).toBe("settled");
    expect(kind("go", "Approve and send", options)).toBe("settled");
    expect(kind("review", "Request changes", options)).toBe("feedback");
    expect(kind("go", "Hold the pricing section", options)).toBe("feedback");
    // An option the agent offered that names neither revision nor delay is a decision.
    expect(kind("go", "Version B", ["Version A", "Version B"])).toBe("settled");
    // Free text that is not one of the options is classified as typed text.
    expect(kind("go", "Version C", ["Version A", "Version B"])).toBe("feedback");
  });

  it("keeps declines, cancellations, Later and questions as they were", () => {
    for (const needs of ["review", "go"] as const) {
      for (const text of ["No", "Reject", "Rejected.", "Decline", "Don't ship", "Nope"])
        expect(kind(needs, text), text).toBe("settled");
      for (const text of ["Cancel", "Cancel, the coaches already replied", "Drop it", "Never mind"])
        expect(kind(needs, text), text).toBe("settled");
      expect(kind(needs, "Later")).toBe("later");
      expect(Rules.answerOutcome("Later", needs, NOW)).toEqual({
        kind: "later",
        revisitAt: Rules.laterRevisitAt(NOW),
      });
      expect(kind(needs, "Does the CTA still link to the waitlist?")).toBe("clarify");
    }
  });

  it("leaves input and do cards as they were", () => {
    for (const text of [SHIPWRIGHT, "fine", "Matte", "yes but fix X"])
      expect(kind("input", text), text).toBe("settled");
    expect(kind("do", "Done")).toBe("settled");
    expect(kind("do", "Mark done")).toBe("settled");
    expect(kind("do", "Drop the second step")).toBe("settled");
    expect(kind("do", "fine")).toBe("unfinished");
  });

  it("tells the owner plainly that feedback was not approval", () => {
    const note = Rules.heldAnswerNote("W1", { kind: "feedback" });
    expect(note).toContain("feedback, not approval");
    expect(note).toContain("W1 stays open and waiting on William");
  });
});
