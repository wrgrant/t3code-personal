import { describe, expect, it } from "vite-plus/test";

import {
  type AgentNote,
  notesByMessage,
  notificationMessageId,
  serverNoticeKind,
  shortNoteId,
  shortNoteText,
  shouldRefetchNotes,
} from "./agentNotes";

const note = (eventId: string, overrides: Partial<AgentNote> = {}): AgentNote => ({
  eventId,
  class: "routine",
  senderThreadId: "worker",
  senderTitle: "Worker",
  text: `text of ${eventId}`,
  createdAt: Date.parse("2026-12-15T08:00:00.000Z"),
  deliveredMessageId: null,
  ...overrides,
});

describe("notesByMessage", () => {
  it("groups delivered notes under the message that carried them, oldest first", () => {
    const grouped = notesByMessage([
      note("message:b", {
        deliveredMessageId: "m1",
        createdAt: Date.parse("2026-12-15T08:02:00.000Z"),
      }),
      note("message:a", {
        deliveredMessageId: "m1",
        createdAt: Date.parse("2026-12-15T08:01:00.000Z"),
      }),
      note("message:c", { deliveredMessageId: "m2" }),
      note("message:waiting"),
      note("message:fyi", { class: "fyi" }),
    ]);
    expect([...grouped.keys()]).toEqual(["m1", "m2"]);
    expect(grouped.get("m1")!.map((n) => n.eventId)).toEqual(["message:a", "message:b"]);
  });
});

describe("shortNoteText", () => {
  it("keeps the first line, cut to one row", () => {
    expect(shortNoteText("  W12 merged\nmore detail")).toBe("W12 merged");
    const long = "x".repeat(300);
    expect(shortNoteText(long)).toHaveLength(140);
    expect(shortNoteText(long).endsWith("…")).toBe(true);
  });
});

describe("shortNoteId", () => {
  it("keeps the id's last segment", () => {
    expect(shortNoteId("mcp:151e5f73:thread-send:note-1")).toBe("note-1");
    expect(shortNoteId("message:abc")).toBe("abc");
    expect(shortNoteId("evt-1")).toBe("evt-1");
  });
});

describe("shouldRefetchNotes", () => {
  const at = Date.parse("2026-12-15T08:00:00.000Z");
  it("asks once for any message, and again only just after its anchor", () => {
    expect(shouldRefetchNotes({ anchor: at, fetchedAt: null, now: at })).toBe(true);
    expect(shouldRefetchNotes({ anchor: at, fetchedAt: at + 1_000, now: at + 2_000 })).toBe(true);
    expect(shouldRefetchNotes({ anchor: at, fetchedAt: at + 6_000, now: at + 7_000 })).toBe(false);
    expect(shouldRefetchNotes({ anchor: at, fetchedAt: at - 1_000, now: at + 3 * 60_000 })).toBe(
      false,
    );
  });

  it("review 2 L1: a queued message whose run starts minutes later is asked about then", () => {
    const started = at + 4 * 60_000;
    // Keyed on the message alone, the window had closed.
    expect(shouldRefetchNotes({ anchor: at, fetchedAt: at + 1_000, now: started + 1_000 })).toBe(
      false,
    );
    expect(
      shouldRefetchNotes({ anchor: started, fetchedAt: at + 1_000, now: started + 1_000 }),
    ).toBe(true);
  });
});

describe("notification rows", () => {
  it("recover the message a row was sent as, and which of T3's own messages it is", () => {
    const wake = notificationMessageId(
      "turn-item:message:personal-work-item-batch-message%3Aabc123",
    );
    expect(wake).toBe("personal-work-item-batch-message:abc123");
    expect(serverNoticeKind(wake)).toBe("wake");
    expect(
      serverNoticeKind(notificationMessageId("turn-item:message:personal-restart-notice%3Ar1")),
    ).toBe("restart");
    expect(serverNoticeKind(notificationMessageId("turn-item:message:mcp%3Aother"))).toBe(null);
    expect(notificationMessageId("work-1")).toBe(null);
  });
});
