import { OPTIONAL_NAVIGATION_ENTRIES as UPSTREAM_OPTIONAL_ENTRIES } from "@t3tools/client-runtime/navigation-entries";
import { msg } from "gt-react-native";

/**
 * The fork's navigation tabs. Upstream's tab list (`navigation-tab-order.ts`) spreads these in, so
 * Work is shown, hidden and reached in Settings → Navigation tabs like the built-in pages.
 */
export const PERSONAL_TABS = ["work"] as const;
export type PersonalTab = (typeof PERSONAL_TABS)[number];

export const PERSONAL_TAB_LABELS = {
  work: msg({ context: "navigation tab, open work items across threads" })`Work`,
} as const satisfies Readonly<Record<PersonalTab, unknown>>;

export const PERSONAL_TAB_ICONS = {
  work: "checkmark.circle",
} as const satisfies Readonly<Record<PersonalTab, string>>;

/**
 * Whether the phone's tab bar can draw a tab. The iPhone dock is native
 * (`modules/t3-native-controls/ios/T3SidebarTabBarView.swift`) and draws only the ids it knows,
 * so fork tabs take upstream's overflow path instead: a row at the top of Settings, which opens
 * the tab in the Settings slot. A native build that teaches the dock `work` can drop this.
 */
export const drawsInTabBar = (tab: string) => !PERSONAL_TABS.some((personal) => personal === tab);

/** The enabled tabs past the bar's four slots, then every tab the bar can't draw. */
export const barOverflow = <T extends string>(enabled: ReadonlyArray<T>): T[] => [
  ...enabled.filter(drawsInTabBar).slice(4),
  ...enabled.filter((tab) => !drawsInTabBar(tab)),
];

/** The entries Settings → Navigation tabs lists for showing and hiding: upstream's, then ours. */
export const OPTIONAL_NAVIGATION_ENTRIES = [
  ...UPSTREAM_OPTIONAL_ENTRIES,
  ...PERSONAL_TABS,
] as const;
