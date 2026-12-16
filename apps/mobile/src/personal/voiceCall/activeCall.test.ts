import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { isCallThread } from "./activeCall";

const threadRef = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("david") };

describe("active call", () => {
  it("names the call's thread and no other", () => {
    const call = { threadRef, title: "David", startedAt: 1 };
    expect(isCallThread(call, "env", "david")).toBe(true);
    expect(isCallThread(call, "env", "other")).toBe(false);
    expect(isCallThread(call, "other", "david")).toBe(false);
    expect(isCallThread(null, "env", "david")).toBe(false);
  });
});
