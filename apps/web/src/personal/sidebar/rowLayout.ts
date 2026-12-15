export * from "@t3tools/client-runtime/thread-row-layout";

import {
  isDefaultSidebarRowLayout as upstreamIsDefault,
  resolveSidebarRowLayout as upstreamResolve,
  type SidebarRowLayout,
  type StoredSidebarRowLayout,
  storedSidebarRowLayout as upstreamStored,
} from "@t3tools/client-runtime/thread-row-layout";
import {
  DEFAULT_STORED_SIDEBAR_ROW_LAYOUT,
  type DefaultStoredSidebarRowLayout,
} from "@t3tools/shared/sidebarRowLayout";

import { QUIET_SIDEBAR } from "./quietSidebar";

export { QUIET_SIDEBAR };

/**
 * The quiet row as a layout preset: the title, a remote environment's chip, running terminals and
 * linked issues, then `time`, which the quiet row draws as its age and status slot
 * (`QuietRowTrailing`). Everything else is hidden. It is the web app's default layout, so Settings
 * › Appearance resets to it; any other layout draws upstream's cards.
 */
export const QUIET_STORED_ROW_LAYOUT: DefaultStoredSidebarRowLayout = {
  top: ["title", "environment:compact", "terminals", "issues", "spacer", "time"],
  middle: [],
  bottom: [],
  hidden: ["projectIcon", "projectName", "branch:wide", "pullRequest", "agents", "subagents"],
};

const DEFAULTS = QUIET_SIDEBAR ? QUIET_STORED_ROW_LAYOUT : DEFAULT_STORED_SIDEBAR_ROW_LAYOUT;

// Upstream's helpers with the preset as their defaults. Upstream's `sidebar/sidebarRowLayout.ts`
// re-exports this module in place of client-runtime's, so these names shadow upstream's.
export const resolveSidebarRowLayout = (stored: StoredSidebarRowLayout) =>
  upstreamResolve(stored, DEFAULTS);
export const isDefaultSidebarRowLayout = (layout: SidebarRowLayout) =>
  upstreamIsDefault(layout, DEFAULTS);
export const storedSidebarRowLayout = (layout: SidebarRowLayout) =>
  upstreamStored(layout, DEFAULTS);
export const DEFAULT_SIDEBAR_ROW_LAYOUT = resolveSidebarRowLayout({});

/** The preset draws as the quiet one-line row; any other layout draws upstream's cards. */
export const drawsQuietRow = (layout: SidebarRowLayout) =>
  QUIET_SIDEBAR && isDefaultSidebarRowLayout(layout);
