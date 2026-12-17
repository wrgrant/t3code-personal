import type { AgentNote } from "@t3tools/shared/personal/agentNotes";
import { agentNotesRoute, withWilliamsOwn } from "@t3tools/shared/personal/agentNotes";
import { describe, expect, it } from "vite-plus/test";

import { notesAskDelay, threadNotesFrom } from "./agentNotes.logic";

const NOW = Date.parse("2026-12-17T15:00:00.000Z");

const note = (eventId: string, deliveredMessageId: string | null, at = NOW): AgentNote => ({
  eventId,
  class: "routine",
  senderThreadId: null,
  senderTitle: null,
  senderLabel: "sync-upstream",
  text: `note ${eventId}`,
  createdAt: at,
  deliveredMessageId,
});

describe("the phone's agent notes", () => {
  it("reads the desktop's notes route and groups each turn's notes under its message", () => {
    expect(agentNotesRoute("thread:david")).toBe(
      "/api/personal/work-items/notes?threadId=thread%3Adavid",
    );
    const entry = threadNotesFrom(
      [note("b", "m1", NOW + 1), note("a", "m1"), note("c", "m2"), note("w", null)],
      undefined,
      NOW,
    );
    expect(entry.count).toBe(4);
    expect(entry.byMessage.get("m1")!.map((n) => n.eventId)).toEqual(["a", "b"]);
    expect(entry.byMessage.get("m2")!.map((n) => n.eventId)).toEqual(["c"]);
    // A stock server or a failed request keeps what was shown, and counts as asked.
    const kept = threadNotesFrom(null, entry, NOW + 5_000);
    expect(kept.count).toBe(4);
    expect(kept.byMessage).toBe(entry.byMessage);
    expect(kept.fetchedAt).toBe(NOW + 5_000);
    expect(threadNotesFrom(null, undefined, NOW)).toMatchObject({ count: 0, fetchedAt: NOW });
  });

  it("asks once at first, then only around new turns of an agent's thread or one with notes", () => {
    const fresh = new Date(NOW - 10_000).toISOString();
    const old = new Date(NOW - 10 * 60_000).toISOString();
    const base = { messageId: "m1", createdAt: fresh, agent: false, now: NOW };
    expect(notesAskDelay({ ...base, entry: undefined })).toBe(0);
    const none = threadNotesFrom([], undefined, NOW - 20_000);
    // An ordinary thread with no notes asks once only.
    expect(notesAskDelay({ ...base, entry: none })).toBeNull();
    // David's (an agent's) thread asks again just after a new turn starts, never about an old one.
    expect(notesAskDelay({ ...base, agent: true, entry: none })).toBe(1_500);
    expect(notesAskDelay({ ...base, agent: true, createdAt: old, entry: none })).toBeNull();
    // A thread that has had notes keeps asking, until this message's notes are in.
    const some = threadNotesFrom([note("z", "m0")], undefined, NOW - 20_000);
    expect(notesAskDelay({ ...base, entry: some })).toBe(1_500);
    const got = threadNotesFrom([note("z", "m1")], undefined, NOW - 20_000);
    expect(notesAskDelay({ ...base, entry: got })).toBeNull();
  });

  it("shows William's own CLI sends as his, from the ids the notes route names", () => {
    const entry = threadNotesFrom([], undefined, NOW, ["m-william"]);
    expect([...entry.williamMessageIds]).toEqual(["m-william"]);
    // An answer without the ids (a page by message) or no answer keeps the ones known.
    expect([...threadNotesFrom([], entry, NOW + 1).williamMessageIds]).toEqual(["m-william"]);
    expect([...threadNotesFrom(null, entry, NOW + 2).williamMessageIds]).toEqual(["m-william"]);
    expect(threadNotesFrom(null, undefined, NOW).williamMessageIds.size).toBe(0);

    const agent = { text: "Morning, anything I need to know?", attribution: "agent" as const };
    // His --author william send unfolds; any other agent or author keeps the "Agent" fold.
    expect(withWilliamsOwn(agent, "m-william", entry.williamMessageIds).attribution).toBeNull();
    expect(withWilliamsOwn(agent, "m-sync", entry.williamMessageIds).attribution).toBe("agent");
    expect(withWilliamsOwn(agent, "m-william", undefined).attribution).toBe("agent");
    // Automations and the T3 Code label stay as they are.
    const automation = { text: "Daily run", attribution: "automation" as const };
    expect(withWilliamsOwn(automation, "m-william", entry.williamMessageIds)).toBe(automation);
  });
});
