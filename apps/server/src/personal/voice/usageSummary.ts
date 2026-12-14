import {
  type RunId,
  type ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/**
 * The usage row a voice call leaves in its thread when it ends: how long it ran, on which engine,
 * and how the Codex plan's windows moved across it. The row is a `system_notice` turn item, the
 * same quiet row the fork uses for a withdrawn decision card: it shows in the timeline and nothing
 * goes to the thread's agent.
 */

/** One Codex plan window as the call read it, in T3's usage-limit terms. */
export interface UsageWindowReading {
  readonly id: string;
  readonly label: string;
  readonly usedPercent: number;
  readonly resetsAt?: string;
}

/** What an engine reports about the plan: its windows, and realtime tokens if Codex sent any. */
export interface CallUsageReading {
  readonly windows: ReadonlyArray<UsageWindowReading>;
  readonly realtimeTokens: number | null;
}

export interface CallUsageInput {
  readonly engine: string;
  readonly elapsedMs: number;
  /** Seconds the engine itself reported as billed (GPT-Live); 0 when it reports none. */
  readonly billedSeconds: number;
  readonly endReason: string | null;
  /** The last error the voice layer reported, if any. */
  readonly lastError: string | null;
  readonly before: CallUsageReading | null;
  readonly after: CallUsageReading | null;
  /** IANA zone for reset times; the server's own zone when omitted. */
  readonly timeZone?: string;
}

const ENGINE_LABELS: Record<string, string> = {
  "codex-subscription": "Codex subscription",
  local: "local, free",
};

const END_LABELS: Record<string, string> = {
  "hung-up": "hung up",
  idle: "idle",
  "max-duration": "30-minute limit",
  "engine-closed": "voice closed",
  "attach-failed": "couldn't connect",
};

function formatCallLength(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
}

const percent = (value: number) => `${Math.round(value)}%`;

function resetLabel(iso: string, timeZone: string | undefined): string {
  const at = DateTime.make(iso);
  if (Option.isNone(at)) return iso;
  return DateTime.format(at.value, {
    locale: "en-US",
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
}

function windowsPart(input: CallUsageInput): string {
  const after = input.after?.windows ?? [];
  const before = input.before?.windows ?? [];
  const shown = after.length > 0 ? after : before;
  if (shown.length === 0) return "Codex usage unavailable";
  return shown
    .map((window) => {
      const start = before.find((candidate) => candidate.id === window.id);
      const end = after.find((candidate) => candidate.id === window.id);
      const change =
        start !== undefined && end !== undefined
          ? `${percent(start.usedPercent)} → ${percent(end.usedPercent)}`
          : `${percent(window.usedPercent)} (${end === undefined ? "start" : "end"} only)`;
      const reset =
        window.resetsAt === undefined
          ? ""
          : `, resets ${resetLabel(window.resetsAt, input.timeZone)}`;
      return `${window.label} ${change}${reset}`;
    })
    .join(" · ");
}

/** The row's one line. */
export function callUsageSummary(input: CallUsageInput): string {
  const parts = [`Voice call ${formatCallLength(input.elapsedMs)}`];
  const engine = ENGINE_LABELS[input.engine] ?? `OpenAI API key (${input.engine}), billed`;
  parts.push(engine);
  if (input.engine === "codex-subscription") {
    parts.push(windowsPart(input));
    const tokens = input.after?.realtimeTokens ?? null;
    if (tokens !== null) parts.push(`${tokens.toLocaleString("en-US")} realtime tokens`);
  } else if (input.engine !== "local" && input.billedSeconds > 0) {
    parts.push(`${Math.round(input.billedSeconds)} s billed`);
  }
  if (input.endReason !== null)
    parts.push(`ended: ${END_LABELS[input.endReason] ?? input.endReason}`);
  if (input.lastError !== null) parts.push(`error: ${input.lastError}`);
  return parts.join(" · ");
}

/** The `extension.dispatch` payload that adds a call's usage row. */
const VoiceUsagePayload = Schema.Struct({
  kind: Schema.Literal("voice-call.usage"),
  callId: Schema.String,
  text: Schema.String,
});
const decodeVoiceUsage = Schema.decodeUnknownOption(VoiceUsagePayload);

export const voiceUsagePayload = (callId: string, text: string) => ({
  kind: "voice-call.usage" as const,
  callId,
  text,
});

/** The payload, when an `extension.dispatch` carries a voice call's usage row. */
export const parseVoiceUsagePayload = (payload: unknown) =>
  Option.getOrNull(decodeVoiceUsage(payload));

/** The quiet row itself: a completed info `system_notice`; nothing starts a provider turn. */
export function voiceUsageNotice(input: {
  readonly threadId: ThreadId;
  readonly callId: string;
  readonly text: string;
  readonly occurredAt: DateTime.Utc;
  readonly ordinal: number;
  readonly runId: RunId | null;
}): Omit<Extract<OrchestrationV2DomainEvent, { readonly type: "turn-item.updated" }>, "id"> {
  const { threadId, occurredAt } = input;
  return {
    type: "turn-item.updated",
    threadId,
    occurredAt,
    payload: {
      id: TurnItemId.make(`turn-item:voice-usage:${input.callId}`),
      type: "system_notice",
      threadId,
      runId: input.runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: input.ordinal,
      status: "completed",
      title: "Voice call usage",
      message: input.text,
      level: "info",
      startedAt: occurredAt,
      completedAt: occurredAt,
      updatedAt: occurredAt,
    },
  };
}
