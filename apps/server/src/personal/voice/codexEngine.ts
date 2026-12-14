// oxlint-disable effecttsgo/node-builtin-import -- a call-length JSON-RPC child on stdio; its callbacks feed a queue.
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";

import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { codexRateLimitsToLimits } from "../../provider/codexUsageLimits.ts";
import {
  type VoiceEngine,
  VoiceEngineError,
  type VoiceEngineEvent,
  type VoiceEngineSession,
} from "./engine.ts";
import type { CallUsageReading } from "./usageSummary.ts";

/**
 * Codex subscription voice, the default engine: William's ChatGPT plan, no API key. Each call runs
 * its own `codex app-server` with his login and starts realtime v3 over WebRTC, the only transport
 * a ChatGPT login may use. Final user transcripts are the requests; replies go to `appendSpeech`.
 * Codex's own handoff turn runs on a throwaway read-only thread told to do nothing.
 */

export const CODEX_VOICE_NAME = "codex-subscription";

/** The voice's standing prompt: it is only the voice, and the agent's words come to it as text. */
export const CODEX_VOICE_PROMPT = [
  "You are only the voice of a coding agent that works elsewhere. You cannot do work, read files",
  "or answer questions about the work yourself, and you never guess results.",
  "When the user asks for something, answers a question, approves, denies or says stop, reply with",
  "at most three words such as 'On it.' or 'Got it.' and nothing else; the request is passed on.",
  "Text you are given to speak is the agent's update: say it plainly and briefly.",
  "Never read code, file paths or URLs aloud.",
].join(" ");

/** The throwaway Codex thread behind the voice gets each request too; it must not act on it. */
export const CODEX_BACKING_INSTRUCTIONS = [
  "You are a silent relay. Another agent does the work. To every message reply with exactly",
  "'Passed on.' and nothing else. Never run tools, read files or answer the request.",
].join(" ");

const START_TIMEOUT_MS = 20_000;

interface RpcMessage {
  readonly id?: number;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: unknown;
  readonly error?: { readonly message?: string };
}

const USAGE_READ_TIMEOUT_MS = 5_000;

/**
 * Tokens in a realtime notification's `usage` object, if Codex sends one. The app-server protocol
 * defines no realtime usage event (codex-cli 0.177); realtime items are open JSON, so any `usage`
 * they carry, at the top or one level down, is counted.
 */
export function realtimeUsageTokens(params: Record<string, unknown>): number | null {
  const candidates = [
    params.usage,
    ...Object.values(params).map((value) =>
      typeof value === "object" && value !== null
        ? (value as Record<string, unknown>).usage
        : undefined,
    ),
  ];
  for (const usage of candidates) {
    if (typeof usage !== "object" || usage === null) continue;
    const fields = usage as Record<string, unknown>;
    const number = (key: string) => (typeof fields[key] === "number" ? (fields[key] as number) : 0);
    const total = number("total_tokens") || number("totalTokens");
    const parts =
      number("input_tokens") +
      number("output_tokens") +
      number("inputTokens") +
      number("outputTokens");
    if (total > 0 || parts > 0) return total > 0 ? total : parts;
  }
  return null;
}

type CodexSnapshot = Parameters<typeof codexRateLimitsToLimits>[0]["snapshot"];

/**
 * An `account/rateLimits/read` answer in the call's terms: the plan's `codex` windows, then any
 * other limit Codex reports (none today; a separate voice allowance would show up here).
 */
export function codexUsageReading(
  response: unknown,
  realtimeTokens: number | null,
): CallUsageReading | null {
  if (typeof response !== "object" || response === null) return null;
  const answer = response as Record<string, unknown>;
  if (typeof answer.rateLimits !== "object" || answer.rateLimits === null) return null;
  const checkedAt = DateTime.formatIso(DateTime.nowUnsafe());
  const byId =
    typeof answer.rateLimitsByLimitId === "object" && answer.rateLimitsByLimitId !== null
      ? (answer.rateLimitsByLimitId as Record<
          string,
          CodexSnapshot & { limitName?: string | null }
        >)
      : {};
  const windowsOf = (snapshot: CodexSnapshot, prefix: string) =>
    codexRateLimitsToLimits({ snapshot, checkedAt }).windows.map((window) => ({
      id: `${prefix}${window.id}`,
      label: prefix === "" ? window.label : `${prefix}${window.label}`,
      usedPercent: window.usedPercent,
      ...(window.resetsAt === undefined ? {} : { resetsAt: window.resetsAt }),
    }));
  const others = Object.entries(byId).flatMap(([limitId, snapshot]) =>
    limitId === "codex"
      ? []
      : windowsOf({ ...snapshot, limitId: "codex" }, `${snapshot.limitName ?? limitId} `),
  );
  return {
    windows: [...windowsOf(byId.codex ?? (answer.rateLimits as CodexSnapshot), ""), ...others],
    realtimeTokens,
  };
}

/** Maps one app-server realtime notification to the broker's terms. */
export function mapCodexNotification(
  method: string,
  params: Record<string, unknown>,
  nextUtteranceId: () => string,
): VoiceEngineEvent | null {
  const text = (key: string) => (typeof params[key] === "string" ? (params[key] as string) : "");
  switch (method) {
    case "thread/realtime/transcript/delta":
      return params.role === "user"
        ? { type: "input-transcript", delta: text("delta"), startMs: 0, endMs: 0 }
        : { type: "output-transcript", delta: text("delta") };
    case "thread/realtime/transcript/done":
      // The user's finished words are the request; Codex's own handoff stays unused.
      return params.role === "user" && text("text").trim() !== ""
        ? { type: "delegation", id: nextUtteranceId(), offsetMs: 0, text: text("text") }
        : null;
    case "thread/realtime/error":
      return { type: "error", message: text("message") || "Codex voice reported an error" };
    case "thread/realtime/closed":
      return { type: "closed", reason: text("reason") || "closed" };
    default:
      return null;
  }
}

export const makeCodexEngine = (
  resolveExecutable: Effect.Effect<string, VoiceEngineError>,
): VoiceEngine => ({
  name: CODEX_VOICE_NAME,
  needsApiKey: false,
  finalTranscripts: true,
  start: Effect.fnUntraced(function* ({ sdpOffer }) {
    const executable = yield* resolveExecutable;
    const failed = (message: string) => new VoiceEngineError({ message });
    const child = NodeChildProcess.spawn(executable, ["app-server"], {
      stdio: ["pipe", "pipe", "ignore"],
      env: process.env,
    });
    let nextId = 0;
    let utterances = 0;
    let onEvent: ((event: VoiceEngineEvent, eventId: string | undefined) => void) | null = null;
    let threadId = "";
    let sdpWaiter: ((sdp: string) => void) | null = null;
    let failWaiter: ((message: string) => void) | null = null;
    const pending = new Map<
      number,
      { resolve: (value: unknown) => void; reject: (e: Error) => void }
    >();
    const write = (message: Record<string, unknown>) => {
      if (child.stdin.writable)
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    };
    let realtimeTokens: number | null = null;
    let rateLimitUpdates = 0;
    const request = (method: string, params: Record<string, unknown> | null) =>
      new Promise<unknown>((resolve, reject) => {
        const id = ++nextId;
        pending.set(id, { resolve, reject });
        write({ id, method, params });
      });

    let buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        let message: RpcMessage;
        try {
          message = JSON.parse(line) as RpcMessage;
        } catch {
          continue;
        }
        if (message.method === undefined && message.id !== undefined) {
          const waiter = pending.get(message.id);
          pending.delete(message.id);
          if (message.error !== undefined)
            waiter?.reject(new Error(message.error.message ?? "Codex refused the request"));
          else waiter?.resolve(message.result);
          continue;
        }
        if (message.method === undefined) continue;
        if (message.id !== undefined) {
          // The voice thread does no work, so it approves nothing.
          write({ id: message.id, result: { decision: "decline" } });
          continue;
        }
        const params = message.params ?? {};
        if (message.method === "thread/realtime/sdp" && typeof params.sdp === "string") {
          sdpWaiter?.(params.sdp);
          continue;
        }
        if (message.method === "thread/realtime/error") failWaiter?.(String(params.message ?? ""));
        if (message.method === "account/rateLimits/updated") rateLimitUpdates++;
        if (message.method.startsWith("thread/realtime/")) {
          const tokens = realtimeUsageTokens(params);
          if (tokens !== null) realtimeTokens = (realtimeTokens ?? 0) + tokens;
        }
        const event = mapCodexNotification(message.method, params, () => `utt-${++utterances}`);
        if (event !== null) onEvent?.(event, undefined);
      }
    });
    child.on("exit", () => {
      for (const waiter of pending.values()) waiter.reject(new Error("Codex app-server exited"));
      pending.clear();
      failWaiter?.("Codex app-server exited");
      onEvent?.({ type: "closed", reason: "codex-exited" }, undefined);
    });

    const begin = async () => {
      await request("initialize", {
        clientInfo: { name: "t3-personal-voice", version: "1" },
        capabilities: { experimentalApi: true },
      });
      write({ method: "initialized", params: {} });
      const started = (await request("thread/start", {
        ephemeral: true,
        cwd: NodeOS.tmpdir(),
        approvalPolicy: "never",
        sandbox: "read-only",
        developerInstructions: CODEX_BACKING_INSTRUCTIONS,
      })) as { thread?: { id?: string } };
      threadId = started.thread?.id ?? "";
      if (threadId === "") throw new Error("Codex started no thread");
      const answer = new Promise<string>((resolve, reject) => {
        sdpWaiter = resolve;
        failWaiter = (message) => reject(new Error(message));
      });
      await request("thread/realtime/start", {
        threadId,
        outputModality: "audio",
        version: "v3",
        transport: { type: "webrtc", sdp: sdpOffer },
        clientManagedHandoffs: true,
        includeStartupContext: false,
        prompt: CODEX_VOICE_PROMPT,
        initialItems: [{ role: "developer", text: CODEX_VOICE_PROMPT }],
        // Each delegation still runs a turn on the throwaway thread; interrupting it makes the
        // voice announce the call is ending, so the turn is told to do nothing instead.
        realtimeStartInstructions: CODEX_BACKING_INSTRUCTIONS,
      });
      const sdp = await answer;
      failWaiter = null;
      return sdp;
    };

    const sdpAnswer = yield* Effect.tryPromise({
      try: begin,
      catch: (cause) => failed(cause instanceof Error ? cause.message : String(cause)),
    }).pipe(
      Effect.timeoutOrElse({
        duration: START_TIMEOUT_MS,
        orElse: () => Effect.fail(failed("Codex voice sent no answer")),
      }),
      Effect.tapError(() => Effect.sync(() => child.kill())),
    );

    let closed = false;
    const session: VoiceEngineSession = {
      id: `codex-${threadId}`,
      sdpAnswer,
      attach: (handler) =>
        Effect.sync(() => {
          onEvent = handler;
        }),
      say: (text) =>
        void request("thread/realtime/appendSpeech", { threadId, text }).catch(() => undefined),
      instruct: (text) =>
        void request("thread/realtime/appendText", { threadId, text, role: "developer" }).catch(
          () => undefined,
        ),
      readUsage: () =>
        Effect.tryPromise({
          try: () => request("account/rateLimits/read", null),
          catch: (cause) => failed(cause instanceof Error ? cause.message : String(cause)),
        }).pipe(
          Effect.map((response) => codexUsageReading(response, realtimeTokens)),
          Effect.timeoutOrElse({
            duration: USAGE_READ_TIMEOUT_MS,
            orElse: () => Effect.succeed(null),
          }),
          Effect.tap(() =>
            rateLimitUpdates > 0
              ? Effect.logInfo("Codex voice saw rate-limit updates", { rateLimitUpdates })
              : Effect.void,
          ),
          Effect.orElseSucceed(() => null),
        ),
      close: () => {
        if (closed) return;
        closed = true;
        onEvent = null;
        void request("thread/realtime/stop", { threadId })
          .catch(() => undefined)
          .finally(() => child.kill());
      },
    };
    return session;
  }),
});
