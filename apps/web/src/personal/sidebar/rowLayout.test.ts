import { describe, expect, it } from "vite-plus/test";

import { QUIET_STORED_ROW_LAYOUT } from "@t3tools/shared/personal/rowParts";
import {
  DEFAULT_STORED_SIDEBAR_ROW_LAYOUT,
  sidebarRowLayoutProblem,
} from "@t3tools/shared/sidebarRowLayout";

import {
  DEFAULT_SIDEBAR_ROW_LAYOUT,
  SIDEBAR_ROW_ITEMS,
  drawsQuietRow,
  isDefaultSidebarRowLayout,
  moveSidebarRowToken,
  resolveSidebarRowLayout,
  storedSidebarRowLayout,
} from "~/components/sidebar/sidebarRowLayout";
import {
  MOBILE_DEFAULT_STORED_LAYOUT,
  resolveSidebarRowLayout as resolveUpstream,
} from "@t3tools/client-runtime/thread-row-layout";

describe("the quiet row preset", () => {
  it("is the web app's default layout, read through upstream's module", () => {
    const layout = resolveSidebarRowLayout({});
    expect(layout.top.map((token) => token.id)).toEqual([
      "title",
      "environment",
      "terminals",
      "issues",
      "spacer",
      "age",
      "quietStatus",
    ]);
    expect(layout.hidden.map((token) => token.id)).toEqual([
      "projectIcon",
      "projectName",
      "branch",
      "pullRequest",
      "agents",
      "subagents",
      "time",
      "divider",
      "openWorkItems",
      "pinned",
    ]);
    expect(isDefaultSidebarRowLayout(DEFAULT_SIDEBAR_ROW_LAYOUT)).toBe(true);
    // Reset in Settings saves `{}`, so a later change to the preset still reaches William.
    expect(storedSidebarRowLayout(DEFAULT_SIDEBAR_ROW_LAYOUT)).toEqual({});
  });

  it("draws the quiet row only for the preset; any edit draws upstream's cards", () => {
    expect(drawsQuietRow(resolveSidebarRowLayout({}))).toBe(true);
    const edited = moveSidebarRowToken(DEFAULT_SIDEBAR_ROW_LAYOUT, "agents", "top", 1);
    expect(drawsQuietRow(edited)).toBe(false);
    expect(drawsQuietRow(resolveSidebarRowLayout(storedSidebarRowLayout(edited)))).toBe(false);
  });

  it("hides the fork parts in a layout saved before they existed", () => {
    const saved = {
      top: ["projectIcon", "title", "spacer", "time"],
      middle: [],
      bottom: ["agents"],
      hidden: ["projectName", "environment", "branch", "terminals", "pullRequest", "issues"],
    };
    const layout = resolveSidebarRowLayout(saved);
    expect(layout.top.map((token) => token.id)).toEqual(["projectIcon", "title", "spacer", "time"]);
    expect(layout.hidden.map((token) => token.id)).toEqual(
      expect.arrayContaining(["age", "quietStatus", "divider", "openWorkItems"]),
    );
  });

  it("keeps a rearranged row's fork parts where they were dragged", () => {
    let layout = moveSidebarRowToken(DEFAULT_SIDEBAR_ROW_LAYOUT, "quietStatus", "top", 1);
    layout = moveSidebarRowToken(layout, "divider", "top", 2);
    layout = moveSidebarRowToken(layout, "openWorkItems", "top", 3);
    const reloaded = resolveSidebarRowLayout(storedSidebarRowLayout(layout));
    expect(reloaded.top.map((token) => token.id)).toEqual([
      "title",
      "quietStatus",
      "divider",
      "openWorkItems",
      "environment",
      "terminals",
      "issues",
      "spacer",
      "age",
    ]);
    expect(drawsQuietRow(reloaded)).toBe(false);
  });
});

describe("the fork parts in upstream's part list", () => {
  it("are listed in the row editor, with labels", () => {
    const ids = SIDEBAR_ROW_ITEMS.map((item) => item.id);
    expect(ids).toEqual(expect.arrayContaining(["age", "quietStatus", "divider", "openWorkItems"]));
  });

  it("pass the agents' t3_theme_set validator", () => {
    expect(sidebarRowLayoutProblem(QUIET_STORED_ROW_LAYOUT)).toBeNull();
    expect(sidebarRowLayoutProblem(DEFAULT_STORED_SIDEBAR_ROW_LAYOUT)).toBeNull();
    expect(
      sidebarRowLayoutProblem({ ...QUIET_STORED_ROW_LAYOUT, hidden: ["projectIcon"] }),
    ).toMatch(/Missing: .*divider/);
  });

  it("start hidden on upstream's own defaults, such as the phone's", () => {
    const layout = resolveUpstream({}, MOBILE_DEFAULT_STORED_LAYOUT);
    expect(layout.hidden.map((token) => token.id)).toEqual(
      expect.arrayContaining(["age", "quietStatus", "divider", "openWorkItems"]),
    );
  });
});
