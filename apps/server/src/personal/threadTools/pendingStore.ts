// oxlint-disable effecttsgo/node-builtin-import -- small synchronous JSON files beside the profile.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { personalStateFile } from "./threadTools.ts";

/**
 * The thread-tools state that waits between turns: a change made mid-turn (pending until the turn
 * ends, holding the thread's queue meanwhile) and the note that opens the next turn once it has
 * applied. Kept apart from the orchestrator so its hooks read it without importing it.
 */

export type Switches = Readonly<Record<string, boolean | null>>;

export interface PendingChange {
  readonly servers: Switches;
  readonly tools: Switches;
  /** The thread's own agent asked, mid-turn: a follow-up turn starts once the change applies. */
  readonly followUp?: boolean;
  /** Applying it was refused (background work); it no longer holds the queue. */
  readonly stalled?: boolean;
}

const list = (labels: ReadonlyArray<string>) => labels.join(", ");

/** The note that opens the first turn after a change: what is on and off now. */
export function toolsNoteText(on: ReadonlyArray<string>, off: ReadonlyArray<string>): string {
  return [
    "[T3: this thread's tools changed before this turn.",
    ...(on.length > 0 ? [`Now on: ${list(on)}.`] : []),
    ...(off.length > 0 ? [`Now off: ${list(off)}.`] : []),
    "]",
  ]
    .join(" ")
    .replace(" ]", "]");
}

// ── Pending changes and notes, kept in files so a restart keeps them ─

const PENDING_FILE = "thread-tools-pending.json";
const NOTES_FILE = "thread-tools-notes.json";
const memory = new Map<string, unknown>();

function readStore<T>(file: string): Record<string, T> {
  const path = personalStateFile(file);
  if (path === undefined) return (memory.get(file) as Record<string, T> | undefined) ?? {};
  try {
    return JSON.parse(NodeFS.readFileSync(path, "utf8")) as Record<string, T>;
  } catch {
    return {};
  }
}

function writeStore<T>(file: string, all: Record<string, T>): void {
  const path = personalStateFile(file);
  if (path === undefined) {
    memory.set(file, all);
    return;
  }
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  NodeFS.writeFileSync(temp, `${JSON.stringify(all, null, 2)}\n`);
  NodeFS.renameSync(temp, path);
}

const readPending = () => readStore<PendingChange>(PENDING_FILE);
const writePending = (all: Record<string, PendingChange>) => writeStore(PENDING_FILE, all);

/** Adds a change to the thread's pending one; later switches win. Returns the merged change. */
export function addPending(threadId: string, change: PendingChange): PendingChange {
  const all = readPending();
  const before = all[threadId];
  const followUp = before?.followUp === true || change.followUp === true;
  const merged: PendingChange = {
    servers: { ...before?.servers, ...change.servers },
    tools: { ...before?.tools, ...change.tools },
    ...(followUp ? { followUp } : {}),
  };
  writePending({ ...all, [threadId]: merged });
  return merged;
}

/** A pending change that has not been refused holds the thread's queued messages for it. */
export function holdsQueue(threadId: string): boolean {
  const pending = getPending(threadId);
  return pending !== undefined && pending.stalled !== true;
}

/** Stops the pending change holding the queue, as when applying it was refused. */
export function markStalled(threadId: string): void {
  const all = readPending();
  const pending = all[threadId];
  if (pending === undefined) return;
  writePending({ ...all, [threadId]: { ...pending, stalled: true } });
}

export interface ToolsNote {
  readonly on: ReadonlyArray<string>;
  readonly off: ReadonlyArray<string>;
}

/** Records what changed for the thread's next turn to name; a later change wins per server. */
export function addToolsNote(threadId: string, change: ToolsNote): void {
  const all = readStore<ToolsNote>(NOTES_FILE);
  const before = all[threadId] ?? { on: [], off: [] };
  const on = new Set(before.on);
  const off = new Set(before.off);
  for (const label of change.on) {
    off.delete(label);
    on.add(label);
  }
  for (const label of change.off) {
    on.delete(label);
    off.add(label);
  }
  writeStore(NOTES_FILE, { ...all, [threadId]: { on: [...on], off: [...off] } });
}

/** Takes the thread's note, once. */
export function takeToolsNote(threadId: string): ToolsNote | undefined {
  const all = readStore<ToolsNote>(NOTES_FILE);
  const note = all[threadId];
  if (note === undefined) return undefined;
  const { [threadId]: _taken, ...rest } = all;
  writeStore(NOTES_FILE, rest);
  return note;
}

/** A turn's text with the note opening it, when the thread's tools changed since its last turn. */
export function withToolsNote(threadId: string, skip: boolean, text: string): string {
  if (skip || text === "") return text;
  const note = takeToolsNote(threadId);
  if (note === undefined || (note.on.length === 0 && note.off.length === 0)) return text;
  return `${toolsNoteText(note.on, note.off)}\n\n${text}`;
}

export function getPending(threadId: string): PendingChange | undefined {
  return readPending()[threadId];
}

export function pendingThreadIds(): ReadonlyArray<string> {
  return Object.keys(readPending());
}

export function clearPending(threadId: string): void {
  const all = readPending();
  if (all[threadId] === undefined) return;
  const { [threadId]: _dropped, ...rest } = all;
  writePending(rest);
}
