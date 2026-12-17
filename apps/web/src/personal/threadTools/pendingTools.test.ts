import { assert, describe, it } from "@effect/vitest";

import { followUpFor, usePendingToolsStore } from "./pendingTools";

describe("a send while a tools change waits", () => {
  it("queues as the next turn while the thread works, so it gets the new tools", () => {
    const state = { hasPending: true, working: true, steerNow: false };
    assert.strictEqual(followUpFor(state, "steer"), "queue");
    assert.strictEqual(followUpFor(state, "queue"), "queue");
  });

  it("steers when William chose Steer now, and follows the setting otherwise", () => {
    assert.strictEqual(
      followUpFor({ hasPending: true, working: true, steerNow: true }, "steer"),
      "steer",
    );
    assert.strictEqual(
      followUpFor({ hasPending: false, working: true, steerNow: false }, "steer"),
      "steer",
    );
    // An idle thread already applied the change: the send starts a turn with it.
    assert.strictEqual(
      followUpFor({ hasPending: true, working: false, steerNow: false }, "steer"),
      "steer",
    );
  });

  it("forgets Steer now once the change has applied", () => {
    const store = usePendingToolsStore.getState();
    store.set("env:thread", { claude_ai_gmail: true });
    store.setSteerNow("env:thread", true);
    assert.isTrue(usePendingToolsStore.getState().steerNow["env:thread"]);
    store.set("env:thread", {});
    assert.isUndefined(usePendingToolsStore.getState().steerNow["env:thread"]);
    assert.isUndefined(usePendingToolsStore.getState().pending["env:thread"]);
  });
});
