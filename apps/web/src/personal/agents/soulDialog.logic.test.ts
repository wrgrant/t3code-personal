import { describe, expect, it } from "vite-plus/test";

import {
  diffBody,
  diffLineKind,
  hasUncommittedEdits,
  type MappedSoul,
  obsidianUrl,
  soulAttachTarget,
  soulSize,
  soulState,
} from "./soulDialog.logic";

const soul = (overrides: Partial<MappedSoul> = {}): MappedSoul => ({
  threadId: "thread-wren",
  slug: "wren",
  vaultDir: "/Users/sample/Documents/Sample vault",
  path: "agents/wren/SOUL.md",
  absolutePath: "/Users/sample/Documents/Sample vault/agents/wren/SOUL.md",
  status: "ok",
  reason: "loaded",
  cap: 10_000,
  committedChars: 1200,
  pendingChars: null,
  committedBlob: "b2",
  applied: "applied",
  appliedBlob: "b2",
  appliedAt: "2026-12-01T10:00:00.000Z",
  commits: [],
  uncommitted: "",
  ...overrides,
});

describe("soulState", () => {
  it("reports a file the server can't serve, whatever the pin says", () => {
    expect(
      soulState(soul({ status: "over-cap", reason: "12000 characters, over the cap" })),
    ).toEqual({ kind: "not-loaded", reason: "12000 characters, over the cap" });
  });

  it("tells applied, pending and unknown apart", () => {
    expect(soulState(soul())).toEqual({ kind: "applied" });
    expect(soulState(soul({ applied: "pending" }))).toEqual({ kind: "pending" });
    // The pin holds a notice from when the file was broken; a failed pin is re-read every turn.
    expect(soulState(soul({ applied: "not-loaded" }))).toEqual({ kind: "unknown" });
    expect(soulState(soul({ applied: "unknown" }))).toEqual({ kind: "unknown" });
  });
});

describe("uncommitted edits and size", () => {
  it("counts a working-file diff or a never-committed file", () => {
    expect(hasUncommittedEdits(soul())).toBe(false);
    expect(hasUncommittedEdits(soul({ uncommitted: "@@ -1 +1 @@\n-a\n+b" }))).toBe(true);
    expect(
      hasUncommittedEdits(soul({ status: "uncommitted", committedChars: null, pendingChars: 40 })),
    ).toBe(true);
  });

  it("measures the committed text, else the working file", () => {
    expect(soulSize(soul())).toBe(1200);
    expect(soulSize(soul({ committedChars: null, pendingChars: 40 }))).toBe(40);
    expect(soulSize(soul({ committedChars: null }))).toBeNull();
  });
});

describe("obsidianUrl", () => {
  it("names the vault by folder and encodes the file", () => {
    expect(obsidianUrl("/Users/sample/Documents/Sample vault/", "agents/wren/SOUL.md")).toBe(
      "obsidian://open?vault=Sample%20vault&file=agents%2Fwren%2FSOUL.md",
    );
  });
});

describe("diff lines", () => {
  it("classifies and drops git's file header", () => {
    const diff = [
      "diff --git a/agents/wren/SOUL.md b/agents/wren/SOUL.md",
      "index 1..2 100644",
      "--- a/agents/wren/SOUL.md",
      "+++ b/agents/wren/SOUL.md",
      "@@ -1,2 +1,2 @@",
      " # Wren",
      "-old line",
      "+new line",
    ].join("\n");
    expect(diffBody(diff)).toEqual(["@@ -1,2 +1,2 @@", " # Wren", "-old line", "+new line"]);
    expect(diffLineKind("+new")).toBe("add");
    expect(diffLineKind("-old")).toBe("remove");
    expect(diffLineKind("@@ -1 +1 @@")).toBe("hunk");
    expect(diffLineKind(" same")).toBe("context");
  });
});

describe("soulAttachTarget", () => {
  const agent = (title: string, hasSoul = false) => ({ title, hasSoul });

  it("offers the one agent without a soul whose title names the slug", () => {
    const t3 = agent("T3 Personalization");
    expect(soulAttachTarget("t3-personal", [agent("David", true), t3])).toBe(t3);
    expect(soulAttachTarget("david", [agent("David", true)])).toBeNull();
  });

  it("offers nothing when no agent or several could be meant", () => {
    expect(soulAttachTarget("muse", [agent("David")])).toBeNull();
    expect(soulAttachTarget("t3", [agent("T3 Personal"), agent("T3 Mobile")])).toBeNull();
  });
});
