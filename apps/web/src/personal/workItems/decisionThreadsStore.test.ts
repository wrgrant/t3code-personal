import { beforeEach, describe, expect, it } from "vite-plus/test";

import {
  decisionCardThreadKeys,
  setDecisionCardThreads,
  useDecisionThreadsStore,
} from "./decisionThreadsStore";

describe("decisionThreadsStore", () => {
  beforeEach(() => useDecisionThreadsStore.setState({ byEnvironment: {} }));

  it("keys each environment's card threads as scoped thread keys", () => {
    setDecisionCardThreads("env-a", ["thread-1", "thread-2"]);
    setDecisionCardThreads("env-b", ["thread-1"]);
    const keys = decisionCardThreadKeys(useDecisionThreadsStore.getState().byEnvironment);
    expect([...keys].toSorted()).toEqual(["env-a:thread-1", "env-a:thread-2", "env-b:thread-1"]);
  });

  it("keeps the same state when a poll returns the same threads", () => {
    setDecisionCardThreads("env-a", ["thread-1"]);
    const before = useDecisionThreadsStore.getState().byEnvironment;
    setDecisionCardThreads("env-a", ["thread-1"]);
    expect(useDecisionThreadsStore.getState().byEnvironment).toBe(before);
  });

  it("drops a thread once its card closes", () => {
    setDecisionCardThreads("env-a", ["thread-1"]);
    setDecisionCardThreads("env-a", []);
    expect(decisionCardThreadKeys(useDecisionThreadsStore.getState().byEnvironment).size).toBe(0);
  });
});
