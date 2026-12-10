import { describe, expect, it } from "vite-plus/test";

import { splitAgentThreads } from "./agentRows.ts";

const thread = (id: string, title: string) => ({ id, title });
const roles: Record<string, "inner" | "area"> = { w: "area", d: "inner", t: "area" };

describe("splitAgentThreads", () => {
  const threads = [
    thread("a", "Fix login"),
    thread("w", "Walt"),
    thread("d", "David"),
    thread("t", "T3 Personalization"),
  ];

  it("moves agents out of the thread list, inner circle first", () => {
    const split = splitAgentThreads({ threads, roleOf: (entry) => roles[entry.id] });
    expect(split.threads.map((entry) => entry.id)).toEqual(["a"]);
    expect(split.agents.map((agent) => agent.title)).toEqual([
      "David",
      "T3 Personalization",
      "Walt",
    ]);
  });

  it("keeps the same array when no thread is an agent", () => {
    const plain = [thread("a", "Fix login")];
    const split = splitAgentThreads({ threads: plain, roleOf: () => undefined });
    expect(split.threads).toBe(plain);
    expect(split.agents).toEqual([]);
  });

  it("leaves agents in the list while searching", () => {
    const split = splitAgentThreads({
      threads,
      roleOf: (entry) => roles[entry.id],
      searching: true,
    });
    expect(split.threads).toBe(threads);
    expect(split.agents).toEqual([]);
  });
});
