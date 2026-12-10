import { describe, expect, it } from "vite-plus/test";

import { recallCounts, shouldRefetch, vaultRelative } from "./recallLine";

const note = { path: "/Users/w/Documents/My vault/memory/a.md", title: "A", lift: 0.1 };
const thread = { threadId: "t", title: "T", link: null, updatedAt: null };
const item = {
  ref: "W2",
  title: "I",
  status: "blocked",
  ownerThreadId: "o",
  ownerThreadTitle: "O",
};

describe("recallCounts", () => {
  it("counts each kind, and is null when nothing was recalled", () => {
    expect(recallCounts({ notes: [note, note], threads: [thread] })).toEqual({
      notes: 2,
      threads: 1,
      items: 0,
    });
    expect(recallCounts({ notes: [], threads: [], items: [item] })).toEqual({
      notes: 0,
      threads: 0,
      items: 1,
    });
    expect(recallCounts({ notes: [], threads: [], items: [] })).toBeNull();
  });
});

describe("vaultRelative", () => {
  it("shows a note's place in the vault", () => {
    expect(vaultRelative(note.path)).toBe("memory/a.md");
    expect(vaultRelative("/elsewhere/x.md")).toBe("x.md");
  });
});

describe("shouldRefetch", () => {
  const created = "2026-12-10T00:00:00.000Z";
  const at = Date.parse(created);
  it("asks again until a fetch lands after the message's recall could have", () => {
    expect(
      shouldRefetch({ messageCreatedAt: created, fetchedAt: null, attempts: 0, now: at }),
    ).toBe(true);
    expect(
      shouldRefetch({
        messageCreatedAt: created,
        fetchedAt: at + 1_000,
        attempts: 1,
        now: at + 1_000,
      }),
    ).toBe(true);
    expect(
      shouldRefetch({
        messageCreatedAt: created,
        fetchedAt: at + 6_000,
        attempts: 2,
        now: at + 6_000,
      }),
    ).toBe(false);
  });
  it("stops for old messages and after a few tries", () => {
    expect(
      shouldRefetch({
        messageCreatedAt: created,
        fetchedAt: at,
        attempts: 1,
        now: at + 3 * 60_000,
      }),
    ).toBe(false);
    expect(shouldRefetch({ messageCreatedAt: created, fetchedAt: at, attempts: 4, now: at })).toBe(
      false,
    );
  });
});
