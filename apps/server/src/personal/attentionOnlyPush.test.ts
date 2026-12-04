import { assert, describe, it } from "@effect/vitest";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import { attentionOnlyRelayState } from "./attentionOnlyPush.ts";

const state = (phase: RelayAgentActivityState["phase"]) =>
  ({ phase, threadTitle: "Thread" }) as unknown as RelayAgentActivityState;

describe("attentionOnlyRelayState", () => {
  it("clears a finished thread instead of pushing it", () => {
    assert.strictEqual(attentionOnlyRelayState(state("completed")), null);
  });

  it("keeps states that need the owner", () => {
    for (const phase of [
      "waiting_for_input",
      "waiting_for_approval",
      "failed",
      "running",
    ] as const) {
      const input = state(phase);
      assert.strictEqual(attentionOnlyRelayState(input), input);
    }
  });

  it("passes the clear state through", () => {
    assert.strictEqual(attentionOnlyRelayState(null), null);
  });
});
