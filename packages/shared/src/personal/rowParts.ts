/**
 * The fork's thread-row parts and its quiet-row preset, on upstream's row layout
 * (`sidebarRowLayout`). `../sidebarRowLayout.ts` spreads the ids into upstream's item list, so the
 * agents' validator, the web editor and the phone's editor all take them; client-runtime's
 * `personal/rowParts.ts` gives them their labels. Ids are stored in settings: never rename one.
 */
import type { DefaultStoredSidebarRowLayout } from "../sidebarRowLayout.ts";

export const PERSONAL_ROW_ITEM_IDS = [
  // The age alone, apart from upstream's `time`, which shows a status in the age's place.
  "age",
  // The quiet row's status: working dot, needs-you or approval icon, unread dot, watch mark, settle.
  "quietStatus",
  // A thin vertical rule between parts.
  "divider",
  // How many work items the thread owns that are still open. A trial.
  "openWorkItems",
  // The pin on a pinned thread. Rows that show the quiet status draw it only where this is placed.
  "pinned",
] as const;
export type PersonalRowItemId = (typeof PERSONAL_ROW_ITEM_IDS)[number];

export const isPersonalRowItemId = (id: string): id is PersonalRowItemId =>
  (PERSONAL_ROW_ITEM_IDS as ReadonlyArray<string>).includes(id);

/**
 * The quiet row: the title, a remote environment's chip, running terminals and linked issues,
 * then the age and the quiet status. Everything else is hidden. The web sidebar and the phone draw
 * it as the one-line quiet row.
 */
export const QUIET_STORED_ROW_LAYOUT: DefaultStoredSidebarRowLayout = {
  top: ["title", "environment:compact", "terminals", "issues", "spacer", "age", "quietStatus"],
  middle: [],
  bottom: [],
  hidden: [
    "projectIcon",
    "projectName",
    "branch:wide",
    "pullRequest",
    "agents",
    "subagents",
    "time",
    "divider",
    "openWorkItems",
    "pinned",
  ],
};

/**
 * A saved layout from before these parts existed hides them, rather than taking the preset's
 * lines, so an arranged row never gains a second age beside upstream's `time`.
 */
export function withPersonalPartsHidden<T extends Readonly<Record<string, ReadonlyArray<string>>>>(
  stored: T,
): T {
  const lines = ["top", "middle", "bottom", "hidden"];
  if (!lines.some((line) => (stored[line]?.length ?? 0) > 0)) return stored;
  const placed = new Set(lines.flatMap((line) => (stored[line] ?? []).map((v) => v.split(":")[0])));
  const missing = PERSONAL_ROW_ITEM_IDS.filter((id) => !placed.has(id));
  return missing.length === 0
    ? stored
    : { ...stored, hidden: [...(stored.hidden ?? []), ...missing] };
}

/**
 * True when the `pinned` part owns a row's pin, so upstream's trailing pin stays out: the part is
 * placed in a line, or hidden in a row that shows the quiet status (the desktop's quiet sidebar
 * hides the pin too). A stock row, with both hidden, keeps upstream's pin.
 */
export function ownsPin(layout: {
  readonly [line in "top" | "middle" | "bottom" | "hidden"]: ReadonlyArray<{ readonly id: string }>;
}): boolean {
  const has = (line: ReadonlyArray<{ readonly id: string }>, id: string) =>
    line.some((token) => token.id === id);
  return (
    has(layout.top, "pinned") ||
    has(layout.middle, "pinned") ||
    has(layout.bottom, "pinned") ||
    !has(layout.hidden, "quietStatus")
  );
}

/** Appended to upstream's guide for agents (`t3_theme_read`). */
export const PERSONAL_ROW_LAYOUT_GUIDE =
  "Fork parts: `age` is how long ago the thread was active, alone. `quietStatus` is the quiet status: a working dot, a needs-you or approval icon, an unread dot, and Settle on hover. `divider` is a thin rule. `openWorkItems` counts the thread's open work items. `pinned` is a pinned thread's pin; in a row that shows `quietStatus`, the pin shows only where `pinned` is placed. Hide `time` when you place `age` and `quietStatus`, or the row shows its age twice.";

/** The `openWorkItems` part's number: the thread's own items not yet done or dropped. */
export function openWorkItemCount(
  items: ReadonlyArray<{ readonly ownerThreadId: string; readonly status: string }>,
  threadId: string,
): number {
  return items.filter(
    (item) =>
      item.ownerThreadId === threadId && item.status !== "done" && item.status !== "dropped",
  ).length;
}
