import type { TimelineEntry } from "~/session-logic";
import type { WorkItem } from "../workItems/workItemsClient";

/** Inner circle: the agents William talks with. Area: an area-of-focus agent that wakes on items. */
export type AgentRole = "inner" | "area";

const ROLE_ORDER: Record<AgentRole, number> = { inner: 0, area: 1 };

/** The shelf's order: inner circle first, then area agents, each alphabetical by name. */
export function sortAgents<T extends { readonly role: AgentRole; readonly title: string }>(
  agents: ReadonlyArray<T>,
): T[] {
  return agents.toSorted(
    (a, b) =>
      ROLE_ORDER[a.role] - ROLE_ORDER[b.role] ||
      a.title.localeCompare(b.title, undefined, { sensitivity: "base", numeric: true }),
  );
}

const isOpen = (item: Pick<WorkItem, "status">) =>
  item.status !== "done" && item.status !== "dropped";

/** The agent's next wake: the earliest `wakeAt` among its open items, or null. */
export function nextWakeAt(items: ReadonlyArray<Pick<WorkItem, "status" | "wakeAt">>): Date | null {
  let earliest: number | null = null;
  for (const item of items) {
    if (!isOpen(item) || item.wakeAt === undefined) continue;
    const at = Date.parse(item.wakeAt);
    if (Number.isNaN(at)) continue;
    if (earliest === null || at < earliest) earliest = at;
  }
  return earliest === null ? null : new Date(earliest);
}

/** How many of the agent's open items wait on William. */
export function waitingOnWilliamCount(items: ReadonlyArray<Pick<WorkItem, "status">>): number {
  return items.filter((item) => item.status === "waiting on William").length;
}

const DAY_MS = 86_400_000;

function dayIndex(date: Date, timeZone: string | undefined): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
  }).formatToParts(date);
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return Date.UTC(part("year"), part("month") - 1, part("day")) / DAY_MS;
}

export interface WakeFormatOptions {
  readonly locale?: string | undefined;
  readonly timeZone?: string | undefined;
  readonly hour12?: boolean | undefined;
}

/** A compact time: "9am", "11:30pm" on a 12-hour clock, "09:00" on a 24-hour one. */
function formatCompactTime(wake: Date, options: WakeFormatOptions): string {
  const parts = new Intl.DateTimeFormat(options.locale, {
    hour: "numeric",
    minute: "2-digit",
    timeZone: options.timeZone,
    ...(options.hour12 === undefined ? {} : { hour12: options.hour12 }),
  }).formatToParts(wake);
  const value = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  const dayPeriod = value("dayPeriod");
  if (dayPeriod === "") return parts.map((part) => part.value).join("");
  const minute = value("minute");
  return `${value("hour")}${minute === "00" ? "" : `:${minute}`}${dayPeriod.toLowerCase().replace(/[^a-z]/g, "")}`;
}

/**
 * The wake as the shelf shows it, compact: "9am" today (or overdue), "Fri 9am" this week,
 * "Dec 20" further out.
 */
export function formatWake(wake: Date, now: Date, options: WakeFormatOptions = {}): string {
  const { locale, timeZone } = options;
  const time = formatCompactTime(wake, options);
  const days = dayIndex(wake, timeZone) - dayIndex(now, timeZone);
  if (days <= 0) return time;
  if (days < 7) {
    const weekday = new Intl.DateTimeFormat(locale, { weekday: "short", timeZone }).format(wake);
    return `${weekday} ${time}`;
  }
  return new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", timeZone }).format(wake);
}

/** What the agent's row needs from its items. */
export interface AgentItemSummary {
  readonly nextWake: Date | null;
  readonly waiting: number;
}

export function summarizeAgentItems(
  items: ReadonlyArray<Pick<WorkItem, "status" | "wakeAt">>,
): AgentItemSummary {
  return { nextWake: nextWakeAt(items), waiting: waitingOnWilliamCount(items) };
}

/**
 * The check-in view's timeline: everything from the anchor on, and how many earlier entries it
 * holds back. The anchor is the latest assistant message when William opened the agent; it stays
 * put while he talks with it, so his new message and the reply stay in view. Pass null to anchor on
 * the latest assistant message now. A thread with no assistant message yet shows everything.
 */
export function windowCheckIn<T extends Pick<TimelineEntry, "id" | "kind"> & { message?: unknown }>(
  entries: ReadonlyArray<T>,
  anchorId: string | null = null,
): {
  readonly entries: ReadonlyArray<T>;
  readonly hidden: number;
  readonly anchorId: string | null;
} {
  const anchored = anchorId === null ? -1 : entries.findIndex((entry) => entry.id === anchorId);
  const start =
    anchored >= 0
      ? anchored
      : entries.findLastIndex(
          (entry) =>
            entry.kind === "message" &&
            (entry.message as { role?: string } | undefined)?.role === "assistant",
        );
  if (start < 0) return { entries, hidden: 0, anchorId: null };
  const id = entries[start]!.id;
  return start === 0
    ? { entries, hidden: 0, anchorId: id }
    : { entries: entries.slice(start), hidden: start, anchorId: id };
}
