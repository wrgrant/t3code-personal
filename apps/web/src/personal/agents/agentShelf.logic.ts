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

/** The shelf's two sections: Agents (inner circle) and Area agents, each in shelf order. */
export function splitAgentSections<T extends { readonly role: AgentRole; readonly title: string }>(
  agents: ReadonlyArray<T>,
): { readonly inner: T[]; readonly area: T[] } {
  const sorted = sortAgents(agents);
  return {
    inner: sorted.filter((agent) => agent.role === "inner"),
    area: sorted.filter((agent) => agent.role === "area"),
  };
}

export interface AgentAttention {
  readonly working: boolean;
  readonly needsInput: boolean;
  /** A finished run William hasn't seen: something to review. */
  readonly unread: boolean;
}

/**
 * What a collapsed section's header shows so nothing hides behind it: a pending input first, then
 * a finished run to review, then work in progress; null when every agent is quiet.
 */
export function sectionAttention(
  agents: ReadonlyArray<AgentAttention>,
): "input" | "unread" | "working" | null {
  if (agents.some((agent) => agent.needsInput)) return "input";
  if (agents.some((agent) => agent.unread && !agent.working)) return "unread";
  if (agents.some((agent) => agent.working)) return "working";
  return null;
}

/** How many of the agent's open items wait on William, queued for his decision window. */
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

/**
 * The wake as the sleep note shows it, shortest: "3pm" today, "Mon" this week, "Dec 20" further
 * out. The hover detail has the exact time.
 */
export function formatWakeDay(wake: Date, now: Date, options: WakeFormatOptions = {}): string {
  const { locale, timeZone } = options;
  const days = dayIndex(wake, timeZone) - dayIndex(now, timeZone);
  if (days <= 0) return formatCompactTime(wake, options);
  if (days < 7) return new Intl.DateTimeFormat(locale, { weekday: "short", timeZone }).format(wake);
  return new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", timeZone }).format(wake);
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** "just now", "12m ago", "3h ago", "2d ago". */
export function formatAgo(at: Date, now: Date): string {
  const ms = Math.max(0, now.getTime() - at.getTime());
  if (ms < MINUTE_MS) return "just now";
  if (ms < HOUR_MS) return `${Math.floor(ms / MINUTE_MS)}m ago`;
  if (ms < DAY_MS) return `${Math.floor(ms / HOUR_MS)}h ago`;
  return `${Math.floor(ms / DAY_MS)}d ago`;
}

/** A wake the server reports for an agent (`/api/personal/work-items?nextWake=1`). */
export interface AgentWake {
  readonly at: string;
  /** `work item`, `scheduled task`, or an outside scheduler such as `ea-jobs`. */
  readonly source: string;
  readonly label?: string;
}

/** An agent that wakes within this long, or ran within `RAN_RECENTLY_MS`, shows no note. */
export const WAKES_SOON_MS = 2 * HOUR_MS;
export const RAN_RECENTLY_MS = HOUR_MS;
/** A reported wake this late with no run since is the one thing worth William's eye. */
export const OVERDUE_MS = 30 * MINUTE_MS;

export type AgentRowNote =
  /** A reported wake that passed with no run since: the time it was due. */
  | { readonly kind: "overdue"; readonly text: string }
  /** Asleep a while: when it next wakes ("3pm", "Mon"). */
  | { readonly kind: "asleep"; readonly text: string }
  /** `showAgentWakeTimes` only: the next wake, or when it last ran. */
  | { readonly kind: "wake"; readonly text: string }
  | { readonly kind: "ran"; readonly text: string };

export interface AgentRowInput {
  readonly nextWake: AgentWake | null;
  readonly overdueWake: AgentWake | null;
  readonly lastRunAt: Date | null;
  /** Items waiting on William that are not cards yet. */
  readonly queued: number;
  readonly now: Date;
  /** The experimental always-show variant. */
  readonly showWakeTimes: boolean;
  readonly format?: WakeFormatOptions;
}

const parse = (wake: AgentWake | null) => {
  if (wake === null) return null;
  const at = new Date(wake.at);
  return Number.isNaN(at.getTime()) ? null : at;
};

/** The overdue wake's time, when it is well past and the agent has not run since. */
function missedWake(input: AgentRowInput): Date | null {
  const due = parse(input.overdueWake);
  if (due === null || input.now.getTime() - due.getTime() <= OVERDUE_MS) return null;
  return input.lastRunAt !== null && input.lastRunAt.getTime() >= due.getTime() ? null : due;
}

/**
 * The dim note after an agent's name, or null for none. Quiet by default: an agent that wakes
 * soon or ran lately shows nothing, one asleep a while shows when it wakes, and a missed reported
 * wake is marked. `showWakeTimes` always shows the next wake, else when it last ran.
 */
export function agentRowNote(input: AgentRowInput): AgentRowNote | null {
  const format = input.format ?? {};
  const missed = missedWake(input);
  if (missed !== null) return { kind: "overdue", text: formatCompactTime(missed, format) };
  const next = parse(input.nextWake);
  if (input.showWakeTimes) {
    if (next !== null) return { kind: "wake", text: formatWake(next, input.now, format) };
    if (input.lastRunAt !== null)
      return { kind: "ran", text: `ran ${formatAgo(input.lastRunAt, input.now)}` };
    return null;
  }
  const now = input.now.getTime();
  if (input.lastRunAt !== null && now - input.lastRunAt.getTime() < RAN_RECENTLY_MS) return null;
  if (next === null || next.getTime() - now <= WAKES_SOON_MS) return null;
  return { kind: "asleep", text: formatWakeDay(next, input.now, format) };
}

/** The hover detail, one line each: next wake and its source, a missed wake, last run, queue. */
export function agentRowDetail(input: AgentRowInput): string[] {
  const format = input.format ?? {};
  const lines: string[] = [];
  const next = parse(input.nextWake);
  if (next !== null && input.nextWake !== null) {
    const { source, label } = input.nextWake;
    lines.push(
      `Next wake ${formatWake(next, input.now, format)} · ${label ? `${source}: ${label}` : source}`,
    );
  } else {
    lines.push("No wake scheduled");
  }
  const missed = missedWake(input);
  if (missed !== null && input.overdueWake !== null) {
    lines.push(`Missed ${input.overdueWake.source} wake at ${formatCompactTime(missed, format)}`);
  }
  lines.push(
    input.lastRunAt === null ? "Not run yet" : `Last ran ${formatAgo(input.lastRunAt, input.now)}`,
  );
  if (input.queued > 0) {
    lines.push(
      `${input.queued} ${input.queued === 1 ? "item" : "items"} queued for your decision window`,
    );
  }
  return lines;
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
