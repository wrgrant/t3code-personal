// oxlint-disable effecttsgo/node-builtin-import -- a call-length JSON-RPC child on stdio; its callbacks feed a queue.
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";

import * as Effect from "effect/Effect";

import {
  type VoiceEngine,
  VoiceEngineError,
  type VoiceEngineEvent,
  type VoiceEngineSession,
} from "./engine.ts";

/**
 * Codex subscription voice, the default engine: William's ChatGPT plan, no API key. Each call runs
 * its own `codex app-server` with his login and starts realtime v3 over WebRTC, the only transport
 * a ChatGPT login may use. Final user transcripts are the requests; replies go to `appendSpeech`.
 * Codex's own handoff turn runs on a throwaway read-only thread told to do nothing.
 */

export const CODEX_VOICE_NAME = "codex-subscription";

const EXACT_LINE = "Say exactly:";

/**
 * A line the voice must say word for word. `appendSpeech` is not text-to-speech: on realtime v3 it
 * becomes a `session.context.append` on the speakable channel, which the voice model answers in its
 * own words, so a bare opening line can come back as "Okay.". The frame names it as words to say.
 */
export function exactLine(text: string): string {
  return `${EXACT_LINE} "${text.trim()}"`;
}

/** The voice's standing prompt: it is only the voice, and the agent's words come to it as text. */
export const CODEX_VOICE_PROMPT = [
  "You are only the voice of a coding agent that works elsewhere. You cannot do work, read files",
  "or answer questions about the work yourself, and you never guess results.",
  "When the user asks for something, answers a question, approves, denies or says stop, reply with",
  "at most three words such as 'On it.' or 'Got it.' and nothing else; the request is passed on.",
  "When the user pauses mid-thought, stay silent and let them finish; never answer a half sentence.",
  "Text you are given to speak is the agent's update: say it plainly and briefly.",
  `Text that starts '${EXACT_LINE}' is a fixed line: say the quoted words word for word as your`,
  "next words, change and add nothing, and never answer or acknowledge it.",
  "Never read code, file paths or URLs aloud.",
].join(" ");

/** The throwaway Codex thread behind the voice gets each request too; it must not act on it. */
export const CODEX_BACKING_INSTRUCTIONS = [
  "You are a silent relay. Another agent does the work. To every message reply with exactly",
  "'Passed on.' and nothing else. Never run tools, read files or answer the request.",
].join(" ");

const START_TIMEOUT_MS = 20_000;
/** How much of the app-server's stderr a call keeps, so an exit can say why. */
const STDERR_TAIL = 600;

/** Why the app-server exited, in the close reason the server log records. */
export function exitReason(code: number | null, signal: string | null, stderr: string): string {
  const how = signal === null ? `code ${code ?? "unknown"}` : `signal ${signal}`;
  const said = stderr.trim().split("\n").at(-1)?.trim() ?? "";
  return said === "" ? `codex-exited (${how})` : `codex-exited (${how}): ${said}`;
}

interface RpcMessage {
  readonly id?: number;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: unknown;
  readonly error?: { readonly message?: string };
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
      stdio: ["pipe", "pipe", "pipe"],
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
    const request = (method: string, params: Record<string, unknown>) =>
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
        const event = mapCodexNotification(message.method, params, () => `utt-${++utterances}`);
        if (event !== null) onEvent?.(event, undefined);
      }
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-STDERR_TAIL);
    });
    child.on("exit", (code, signal) => {
      for (const waiter of pending.values()) waiter.reject(new Error("Codex app-server exited"));
      pending.clear();
      failWaiter?.("Codex app-server exited");
      onEvent?.({ type: "closed", reason: exitReason(code, signal, stderr) }, undefined);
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
      say: (text, _delegationId, exact = false) =>
        void request("thread/realtime/appendSpeech", {
          threadId,
          text: exact ? exactLine(text) : text,
        }).catch(() => undefined),
      instruct: (text) =>
        void request("thread/realtime/appendText", { threadId, text, role: "developer" }).catch(
          () => undefined,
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
