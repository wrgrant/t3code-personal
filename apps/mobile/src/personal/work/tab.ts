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

/** The entries Settings → Navigation tabs lists for showing and hiding: upstream's, then ours. */
export const OPTIONAL_NAVIGATION_ENTRIES = [
  ...UPSTREAM_OPTIONAL_ENTRIES,
  ...PERSONAL_TABS,
] as const;
