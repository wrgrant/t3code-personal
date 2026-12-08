import { describe, expect, it } from "vite-plus/test";

import {
  formatWake,
  nextWakeAt,
  sortAgents,
  summarizeAgentItems,
  waitingOnWilliamCount,
  windowCheckIn,
} from "./agentShelf.logic";

const item = (status: string, wakeAt?: string) =>
  ({ status, ...(wakeAt === undefined ? {} : { wakeAt }) }) as {
    status: "worker on it" | "waiting on William" | "blocked" | "done" | "dropped";
    wakeAt?: string;
  };

describe("agent shelf order", () => {
  it("lists the inner circle first, then area agents, each alphabetical", () => {
    const sorted = sortAgents([
      { role: "area", title: "Studio" },
      { role: "inner", title: "Walt" },
      { role: "area", title: "EPSA webmaster" },
      { role: "inner", title: "david" },
      { role: "area", title: "T3 Personalization" },
    ]);
    expect(sorted.map((a) => a.title)).toEqual([
      "david",
      "Walt",
      "EPSA webmaster",
      "Studio",
      "T3 Personalization",
    ]);
  });
});

describe("next wake", () => {
  it("is the earliest wake among open items", () => {
    expect(
      nextWakeAt([
        item("worker on it", "2026-12-11T17:00:00.000Z"),
        item("waiting on William", "2026-12-09T17:00:00.000Z"),
        item("blocked"),
      ])?.toISOString(),
    ).toBe("2026-12-09T17:00:00.000Z");
  });

  it("ignores closed items, items without a wake and unparseable times", () => {
    expect(
      nextWakeAt([
        item("done", "2026-12-08T09:00:00.000Z"),
        item("dropped", "2026-12-08T10:00:00.000Z"),
        item("blocked", "not a time"),
        item("worker on it"),
      ]),
    ).toBeNull();
    expect(nextWakeAt([])).toBeNull();
  });
});

describe("waiting count", () => {
  it("counts only open items waiting on William", () => {
    expect(
      waitingOnWilliamCount([
        item("waiting on William"),
        item("waiting on William"),
        item("blocked"),
        item("done"),
      ]),
    ).toBe(2);
    expect(summarizeAgentItems([item("worker on it")])).toEqual({ nextWake: null, waiting: 0 });
  });
});

describe("wake label", () => {
  const options = { locale: "en-US", timeZone: "America/Los_Angeles", hour12: false } as const;
  // Monday Dec 7 2026, 10:00 in Los Angeles.
  const now = new Date("2026-12-07T18:00:00.000Z");

  it("shows the time alone today, and for a wake already due", () => {
    expect(formatWake(new Date("2026-12-07T23:30:00.000Z"), now, options)).toBe("15:30");
    expect(formatWake(new Date("2026-12-06T17:00:00.000Z"), now, options)).toBe("09:00");
  });

  it("adds the weekday within the week, by the local calendar day", () => {
    expect(formatWake(new Date("2026-12-11T17:00:00.000Z"), now, options)).toBe("Fri 09:00");
    // 01:00 UTC Tuesday is still Monday evening in Los Angeles.
    expect(formatWake(new Date("2026-12-08T01:00:00.000Z"), now, options)).toBe("17:00");
    expect(
      formatWake(new Date("2026-12-11T17:00:00.000Z"), now, { ...options, hour12: true }),
    ).toBe("Fri 9am");
    expect(
      formatWake(new Date("2026-12-08T07:30:00.000Z"), now, { ...options, hour12: true }),
    ).toBe("11:30pm");
  });

  it("shows only the date a week or more out", () => {
    expect(formatWake(new Date("2026-12-20T17:00:00.000Z"), now, options)).toBe("Dec 20");
  });
});

describe("check-in window", () => {
  const user = (id: string) => ({ id, kind: "message" as const, message: { role: "user" } });
  const assistant = (id: string) => ({
    id,
    kind: "message" as const,
    message: { role: "assistant" },
  });
  const work = (id: string) => ({ id, kind: "work" as const });

  it("starts at the latest assistant message and counts what it holds back", () => {
    const entries = [user("u1"), assistant("a1"), user("u2"), work("w1"), assistant("a2")];
    const window = windowCheckIn(entries);
    expect(window.entries.map((e) => e.id)).toEqual(["a2"]);
    expect(window.hidden).toBe(4);
  });

  it("keeps what came after the latest reply, such as William's newer message", () => {
    const window = windowCheckIn([user("u1"), assistant("a1"), user("u2"), work("w2")]);
    expect(window.entries.map((e) => e.id)).toEqual(["a1", "u2", "w2"]);
    expect(window.hidden).toBe(1);
  });

  it("holds its anchor while the conversation goes on, so William's question stays in view", () => {
    const opened = windowCheckIn([user("u1"), assistant("a1")]);
    expect(opened.anchorId).toBe("a1");
    const later = windowCheckIn(
      [user("u1"), assistant("a1"), user("u2"), assistant("a2")],
      opened.anchorId,
    );
    expect(later.entries.map((e) => e.id)).toEqual(["a1", "u2", "a2"]);
    // An anchor no longer loaded falls back to the latest reply.
    expect(windowCheckIn([user("u1"), assistant("a2")], "gone").entries.map((e) => e.id)).toEqual([
      "a2",
    ]);
  });

  it("shows everything when there is no earlier history to hold back", () => {
    expect(windowCheckIn([user("u1"), work("w1")]).hidden).toBe(0);
    expect(windowCheckIn([assistant("a1"), user("u2")]).hidden).toBe(0);
    expect(windowCheckIn([]).entries).toEqual([]);
  });
});
