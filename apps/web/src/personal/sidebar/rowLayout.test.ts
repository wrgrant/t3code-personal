import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_SIDEBAR_ROW_LAYOUT,
  drawsQuietRow,
  isDefaultSidebarRowLayout,
  moveSidebarRowToken,
  resolveSidebarRowLayout,
  storedSidebarRowLayout,
} from "~/components/sidebar/sidebarRowLayout";

describe("the quiet row preset", () => {
  it("is the web app's default layout, read through upstream's module", () => {
    const layout = resolveSidebarRowLayout({});
    expect(layout.top.map((token) => token.id)).toEqual([
      "title",
      "environment",
      "terminals",
      "issues",
      "spacer",
      "time",
    ]);
    expect(layout.hidden.map((token) => token.id)).toEqual([
      "projectIcon",
      "projectName",
      "branch",
      "pullRequest",
      "agents",
      "subagents",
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
});
