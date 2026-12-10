import { describe, expect, it } from "vite-plus/test";

import { buildRootGroups, filterCommandPaletteGroups } from "~/components/CommandPalette.logic";
import type { EnvironmentId } from "@t3tools/contracts";
import { registerWorkRow } from "../work/workPaletteItems";
import { filterPersonalPaletteGroups, QUICK_JUMP_KEYS } from "./paletteGroups";

const item = (value: string, title: string) => ({
  kind: "action" as const,
  value,
  title,
  searchTerms: [title],
  icon: null,
  run: async () => {},
});

describe("personal palette groups", () => {
  const recentThreadItems = Array.from({ length: 12 }, (_, index) =>
    item(`thread:${index}`, `Conversation ${index + 1}`),
  );
  const activeGroups = buildRootGroups({
    actionItems: [item("settle", "Settle thread"), item("t3-docs", "Open T3 docs")],
    recentThreadItems,
  });
  const input = (query: string, threads = recentThreadItems) => ({
    activeGroups,
    query,
    isInSubmenu: false,
    projectSearchItems: [],
    threadSearchItems: threads,
  });
  const values = (groups: ReturnType<typeof filterPersonalPaletteGroups>) =>
    groups.flatMap((group) => group.items.map((row) => row.value));

  it("opens on numbered recent threads and keeps commands searchable", () => {
    const open = filterPersonalPaletteGroups(input(""));
    expect(open.map((group) => group.value)).toEqual(["recent-threads"]);
    expect(open[0]?.items.map((row) => row.quickJump).join("")).toBe(QUICK_JUMP_KEYS);
    expect(values(filterPersonalPaletteGroups(input("settle")))).toEqual(["settle"]);
    expect(values(filterPersonalPaletteGroups(input("Conversation 12")))).toContain("thread:11");
  });

  it("lists threads above an equally good command match, except after >", () => {
    const threads = [item("thread:t3", "T3 sidebar polish")];
    // Upstream breaks the tie toward commands; the fork puts threads first.
    expect(values(filterCommandPaletteGroups(input("t3", threads)))[0]).toBe("t3-docs");
    expect(values(filterPersonalPaletteGroups(input("t3", threads)))).toEqual([
      "thread:t3",
      "t3-docs",
    ]);
    expect(values(filterPersonalPaletteGroups(input(">t3", threads)))).toEqual(["t3-docs"]);
  });

  it("searches work items as their own group under the threads, never as commands", () => {
    const workRow = item("work-item:local:1", "W12 Gift budget");
    registerWorkRow(workRow, {
      environmentId: "local" as EnvironmentId,
      id: "1",
      ref: "W12",
      ownerThreadId: "t",
      requester: "william",
      title: "Gift budget",
      status: "worker on it",
      links: {},
      updatedAt: "2026-12-10T10:00:00.000Z",
    });
    const withWork = buildRootGroups({
      actionItems: [item("settle", "Settle thread"), workRow],
      recentThreadItems: [],
    });
    const run = (query: string, threads: ReturnType<typeof item>[] = []) =>
      filterPersonalPaletteGroups({
        activeGroups: withWork,
        query,
        isInSubmenu: false,
        projectSearchItems: [],
        threadSearchItems: threads,
      });
    expect(values(run(""))).not.toContain("work-item:local:1");
    expect(values(run(">gift"))).toEqual([]);
    expect(run("w12").map((group) => group.value)).toEqual(["work-items"]);
    const budget = run("budget", [item("thread:b", "Budget planning")]);
    expect(budget.map((group) => group.value)).toEqual(["threads-search", "work-items"]);
  });
});
