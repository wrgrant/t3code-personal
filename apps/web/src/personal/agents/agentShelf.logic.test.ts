import { describe, expect, it } from "vite-plus/test";

import {
  type AgentRowInput,
  agentRowDetail,
  agentRowNote,
  formatAgo,
  formatWake,
  formatWakeDay,
  sectionAttention,
  sortAgents,
  splitAgentSections,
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

describe("agent shelf sections", () => {
  it("puts the inner circle in Agents and area agents in their own section, each alphabetical", () => {
    const { inner, area } = splitAgentSections([
      { role: "area", title: "Studio" },
      { role: "inner", title: "Walt" },
      { role: "area", title: "EPSA webmaster" },
      { role: "inner", title: "david" },
      { role: "area", title: "T3 Personalization" },
    ]);
    expect(inner.map((a) => a.title)).toEqual(["david", "Walt"]);
    expect(area.map((a) => a.title)).toEqual(["EPSA webmaster", "Studio", "T3 Personalization"]);
  });

  it("leaves a section empty when no agent has its role", () => {
    expect(splitAgentSections([{ role: "inner", title: "Walt" }]).area).toEqual([]);
    expect(splitAgentSections([{ role: "area", title: "Studio" }]).inner).toEqual([]);
  });
});

describe("collapsed section attention", () => {
  const quiet = { working: false, needsInput: false, unread: false };

  it("is null when every agent is quiet, or there are none", () => {
    expect(sectionAttention([])).toBeNull();
    expect(sectionAttention([quiet, quiet])).toBeNull();
  });

  it("shows a pending input over a finished run to review, and both over work in progress", () => {
    expect(sectionAttention([quiet, { ...quiet, working: true }])).toBe("working");
    expect(
      sectionAttention([
        { ...quiet, working: true },
        { ...quiet, unread: true },
      ]),
    ).toBe("unread");
    expect(
      sectionAttention([
        { ...quiet, unread: true },
        { ...quiet, needsInput: true },
        { ...quiet, working: true },
      ]),
    ).toBe("input");
  });

  it("counts an agent that asks for input while still running as input", () => {
    expect(sectionAttention([{ working: true, needsInput: true, unread: false }])).toBe("input");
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

describe("agent row", () => {
  const format = { locale: "en-US", timeZone: "America/Los_Angeles", hour12: true } as const;
  // Tuesday Dec 8 2026, 10:00 in Los Angeles.
  const now = new Date("2026-12-08T18:00:00.000Z");
  const min = (n: number) => new Date(now.getTime() + n * 60_000);
  const wake = (at: Date, source = "ea-jobs", label?: string) => ({
    at: at.toISOString(),
    source,
    ...(label === undefined ? {} : { label }),
  });
  const row = (input: Partial<AgentRowInput>): AgentRowInput => ({
    nextWake: null,
    overdueWake: null,
    lastRunAt: null,
    queued: 0,
    now,
    showWakeTimes: false,
    format,
    ...input,
  });

  it("is quiet for an agent that wakes within two hours or ran within the hour", () => {
    // David: ea-jobs wakes him in 10 minutes, his item waits for Monday.
    expect(agentRowNote(row({ nextWake: wake(min(10)), lastRunAt: min(-200) }))).toBeNull();
    expect(agentRowNote(row({ nextWake: wake(min(119)) }))).toBeNull();
    expect(
      agentRowNote(row({ nextWake: wake(min(6 * 24 * 60), "work item"), lastRunAt: min(-30) })),
    ).toBeNull();
    // Nothing known says nothing rather than a misleading time.
    expect(agentRowNote(row({}))).toBeNull();
    expect(agentRowNote(row({ lastRunAt: min(-3000) }))).toBeNull();
  });

  it("shows when an agent asleep a while next wakes, shortest", () => {
    expect(agentRowNote(row({ nextWake: wake(min(300)), lastRunAt: min(-90) }))).toEqual({
      kind: "asleep",
      text: "3pm",
    });
    // Monday Dec 14, 9am.
    expect(agentRowNote(row({ nextWake: wake(new Date("2026-12-14T17:00:00.000Z")) }))).toEqual({
      kind: "asleep",
      text: "Mon",
    });
    expect(agentRowNote(row({ nextWake: wake(new Date("2026-12-21T17:00:00.000Z")) }))).toEqual({
      kind: "asleep",
      text: "Dec 21",
    });
  });

  it("marks a reported wake over 30 minutes late with no run since", () => {
    const overdueWake = wake(min(-45));
    expect(agentRowNote(row({ overdueWake, nextWake: wake(min(10_000)) }))).toEqual({
      kind: "overdue",
      text: "9:15am",
    });
    expect(agentRowNote(row({ overdueWake, lastRunAt: min(-40) }))).toBeNull();
    expect(agentRowNote(row({ overdueWake: wake(min(-20)) }))).toBeNull();
  });

  it("always shows the next wake, else the last run, with showAgentWakeTimes", () => {
    const show = { showWakeTimes: true };
    expect(agentRowNote(row({ ...show, nextWake: wake(min(42)), lastRunAt: min(-5) }))).toEqual({
      kind: "wake",
      text: "10:42am",
    });
    expect(agentRowNote(row({ ...show, lastRunAt: min(-12) }))).toEqual({
      kind: "ran",
      text: "ran 12m ago",
    });
    expect(agentRowNote(row(show))).toBeNull();
  });

  it("puts the next wake and its source, a missed wake, the last run and the queue on hover", () => {
    expect(
      agentRowDetail(
        row({
          nextWake: wake(min(10), "ea-jobs", "heartbeat"),
          lastRunAt: min(-12),
          queued: 9,
        }),
      ),
    ).toEqual([
      "Next wake 10:10am · ea-jobs: heartbeat",
      "Last ran 12m ago",
      "9 items queued for your decision window",
    ]);
    expect(agentRowDetail(row({ overdueWake: wake(min(-45)), queued: 1 }))).toEqual([
      "No wake scheduled",
      "Missed ea-jobs wake at 9:15am",
      "Not run yet",
      "1 item queued for your decision window",
    ]);
  });

  it("formats short days and elapsed time", () => {
    expect(formatWakeDay(min(30), now, format)).toBe("10:30am");
    expect(formatAgo(min(0), now)).toBe("just now");
    expect(formatAgo(min(-180), now)).toBe("3h ago");
    expect(formatAgo(min(-3000), now)).toBe("2d ago");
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
