import { RunId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { deriveMessagesTimelineRows } from "~/components/chat/MessagesTimeline.logic";
import type { TimelineEntry } from "~/session-logic";
import { backgroundRunIds } from "./backgroundFold";

const runId = RunId.make("run-bg");

const userMessage = (
  id: string,
  run: RunId,
  author: { createdBy: "user" | "agent"; creationSource: "web" | "server" | "mcp" },
  at: string,
): TimelineEntry => ({
  id: `${id}-entry`,
  kind: "message",
  createdAt: at,
  message: {
    id: id as never,
    role: "user",
    text: "wake",
    runId: run,
    createdAt: at,
    updatedAt: at,
    streaming: false,
    createdBy: author.createdBy,
    creationSource: author.creationSource as never,
  },
});

const turn = (
  starter: TimelineEntry,
  extra: ReadonlyArray<TimelineEntry> = [],
): TimelineEntry[] => [
  starter,
  ...extra,
  {
    id: "work-entry",
    kind: "work",
    createdAt: "2026-12-15T08:00:02Z",
    entry: {
      id: "work-1",
      createdAt: "2026-12-15T08:00:02Z",
      runId,
      label: "Ran command",
      tone: "tool",
      itemType: "command_execution",
      toolLifecycleStatus: "completed",
    },
  },
  {
    id: "assistant-final-entry",
    kind: "message",
    createdAt: "2026-12-15T08:00:05Z",
    message: {
      id: "assistant-final" as never,
      role: "assistant",
      text: "Nothing new.",
      runId,
      createdAt: "2026-12-15T08:00:05Z",
      updatedAt: "2026-12-15T08:00:06Z",
      streaming: false,
    },
  },
];

const notification = (messageId: string, run: RunId, at: string): TimelineEntry => {
  const item = {
    type: "notification",
    runId: run,
    source: { kind: "system" },
    outcome: "updated",
    summary: "Assigned W1 Check the export",
  };
  const id = `turn-item:message:${encodeURIComponent(messageId)}`;
  return {
    id,
    kind: "work",
    createdAt: at,
    entry: {
      id,
      createdAt: at,
      runId: run,
      label: item.summary,
      tone: "info",
      itemType: "notification",
      structuredPayload: item as never,
      projectedItem: { item } as never,
    },
  };
};

const WAKE = "personal-work-item-batch-message:b1";
const NOTICE = "personal-restart-notice:q1";

const rowsFor = (entries: TimelineEntry[], background: ReadonlySet<RunId> | undefined) =>
  deriveMessagesTimelineRows({
    timelineEntries: entries,
    latestRun: {
      runId,
      status: "completed",
      startedAt: "2026-12-15T08:00:00Z",
      completedAt: "2026-12-15T08:02:00Z",
    },
    isWorking: false,
    activeTurnStartedAt: null,
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    ...(background === undefined ? {} : { backgroundRunIds: background }),
  });

const server = { createdBy: "agent", creationSource: "server" } as const;
const agent = { createdBy: "agent", creationSource: "mcp" } as const;
const william = { createdBy: "user", creationSource: "web" } as const;

describe("backgroundRunIds", () => {
  it("names runs only agents, T3 or automations spoke into", () => {
    const other = RunId.make("run-william");
    const steered = RunId.make("run-steered");
    const ids = backgroundRunIds([
      userMessage("wake", runId, server, "2026-12-15T08:00:00Z"),
      userMessage("ask", other, william, "2026-12-15T08:10:00Z"),
      userMessage("note", steered, agent, "2026-12-15T08:20:00Z"),
      userMessage("steer", steered, william, "2026-12-15T08:21:00Z"),
    ]);
    expect([...ids]).toEqual([runId]);
  });
});

describe("review 2 M1: runs T3's own notification rows started", () => {
  it("a work-item wake's run folds once the server has named the answer wakes", () => {
    const entries = turn(notification(WAKE, runId, "2026-12-15T08:00:00Z"));
    expect([...backgroundRunIds(entries, new Set())]).toEqual([runId]);
    // Until the server has said which wakes carried an answer, nothing folds.
    expect([...backgroundRunIds(entries, undefined)]).toEqual([]);
    const rows = rowsFor(entries, backgroundRunIds(entries, new Set()));
    expect(rows.map((row) => row.kind)).toEqual(["work", "turn-fold"]);
    expect(rows[1]).toMatchObject({ label: "Background · worked for 2m 0s" });
  });

  it("a wake carrying William's card answer never folds", () => {
    const entries = turn(notification(WAKE, runId, "2026-12-15T08:00:00Z"));
    const ids = backgroundRunIds(entries, new Set([WAKE]));
    expect([...ids]).toEqual([]);
    expect(rowsFor(entries, ids).map((row) => row.id)).toContain("assistant-final-entry");
  });

  it("a restart notice's run folds", () => {
    const entries = turn(notification(NOTICE, runId, "2026-12-15T08:00:00Z"));
    expect([...backgroundRunIds(entries, undefined)]).toEqual([runId]);
  });

  it("a wake run William steered into stays his", () => {
    const entries = turn(notification(WAKE, runId, "2026-12-15T08:00:00Z"), [
      userMessage("steer", runId, william, "2026-12-15T08:00:01Z"),
    ]);
    expect([...backgroundRunIds(entries, new Set())]).toEqual([]);
  });
});

describe("folding a background turn", () => {
  it("folds the answer with the work, under a Background label; the starting message stays", () => {
    const entries = turn(userMessage("wake", runId, server, "2026-12-15T08:00:00Z"));
    const folded = rowsFor(entries, backgroundRunIds(entries));
    expect(folded.map((row) => row.id)).toEqual(["wake-entry", "turn-fold:run-bg"]);
    expect(folded[1]).toMatchObject({ kind: "turn-fold", label: "Background · worked for 2m 0s" });
  });

  it("leaves a turn upstream's way when the thread doesn't fold background turns", () => {
    const entries = turn(userMessage("wake", runId, server, "2026-12-15T08:00:00Z"));
    expect(rowsFor(entries, undefined).map((row) => row.id)).toEqual([
      "wake-entry",
      "turn-fold:run-bg",
      "assistant-final-entry",
    ]);
  });

  it("never folds William's own turn", () => {
    const entries = turn(userMessage("ask", runId, william, "2026-12-15T08:00:00Z"));
    expect(rowsFor(entries, backgroundRunIds(entries)).map((row) => row.id)).toContain(
      "assistant-final-entry",
    );
  });
});

describe("t3 thread send --author william", () => {
  it("a CLI ask William sent himself never folds; an agent's CLI send still does", () => {
    const cli = userMessage(
      "cli-ask",
      runId,
      { createdBy: "agent", creationSource: "mcp" },
      "2026-12-15T08:00:00Z",
    );
    expect(backgroundRunIds([cli]).has(runId)).toBe(true);
    expect(backgroundRunIds([cli], undefined, new Set(["cli-ask"])).has(runId)).toBe(false);
    expect(backgroundRunIds([cli], undefined, new Set(["other"])).has(runId)).toBe(true);
  });
});
