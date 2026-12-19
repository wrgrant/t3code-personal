import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/http";
import { WebSocket } from "undici";

import type { VoiceBrain } from "./voiceBrain.ts";

/**
 * The voice layer behind a call: Codex subscription voice (`codexEngine.ts`, the default) and
 * GPT-Live with an OpenAI key (below, the fallback) share this interface. Credentials stay on the
 * server; the renderer gets only the SDP answer.
 */

/** What the broker hears from the voice layer. */
export type VoiceEngineEvent =
  /**
   * The voice model handed a request to us. GPT-Live's carries no text (the broker builds it from
   * the input transcript up to `offsetMs`); a tool-calling engine sets `text` itself.
   */
  | {
      readonly type: "delegation";
      readonly id: string;
      readonly offsetMs: number;
      readonly text?: string;
    }
  | {
      readonly type: "input-transcript";
      readonly delta: string;
      readonly startMs: number;
      readonly endMs: number;
    }
  | { readonly type: "output-transcript"; readonly delta: string }
  | { readonly type: "notice"; readonly text: string }
  | { readonly type: "usage"; readonly seconds: number }
  | { readonly type: "closed"; readonly reason: string }
  | { readonly type: "error"; readonly message: string };

/** A live session: its id, the renderer's SDP answer, and the control channel. */
export interface VoiceEngineSession {
  readonly id: string;
  readonly sdpAnswer: string;
  /** Opens the control channel. Each event carries its engine event id, for replay dedupe. */
  readonly attach: (
    onEvent: (event: VoiceEngineEvent, eventId: string | undefined) => void,
  ) => Effect.Effect<void, VoiceEngineError>;
  /**
   * Something for the voice to say, paraphrased; tied to a delegation when it answers one.
   * `exact`: a fixed line, such as an answered ring's opening, said word for word.
   * `replyId`: the assistant message this speech belongs to, so Skip drops only that reply.
   */
  readonly say: (
    text: string,
    delegationId: string | null,
    exact?: boolean,
    replyId?: string,
  ) => void;
  /** Drops the currently playing/queued audio for a skipped item or reply, without barge-in. */
  readonly skip?: (itemId?: number, replyId?: string | null) => void;
  /** The call's warm Haiku voice brain, if this engine already started one (shared with summaries). */
  readonly brain?: VoiceBrain | null;
  /** A behavior instruction for the voice, such as "the next answer is about this approval". */
  readonly instruct: (text: string) => void;
  readonly close: () => void;
  /** Why the voice can't speak on this call (no local voice installed), for the call bar. */
  readonly problem?: () => string | null;
}

export interface VoiceEngine {
  readonly name: string;
  /** Whether a call needs the OpenAI speech key from the server's secret store. */
  readonly needsApiKey: boolean;
  /** The engine sends every finished utterance as a delegation with its text (Codex, local). */
  readonly finalTranscripts?: boolean;
  /** The engine finds the end of William's turn itself, with the call's window (local). */
  readonly endpointsItself?: boolean;
  readonly start: (input: {
    /** The OpenAI speech key, for engines that need one; null otherwise. */
    readonly apiKey: string | null;
    readonly sdpOffer: string;
    readonly instructions: string;
  }) => Effect.Effect<VoiceEngineSession, VoiceEngineError>;
}

/** The voice layer refused or dropped the session; `message` never holds the key. */
export class VoiceEngineError extends Schema.TaggedError<VoiceEngineError>()("VoiceEngineError", {
  message: Schema.String,
}) {}

export const GPT_LIVE_MODEL = "gpt-live-1.1";
const OPENAI_API = "https://api.openai.com/v1";

/** The voice's standing instructions: relay, never do the work itself. */
export const RELAY_INSTRUCTIONS = [
  "You are the voice of a coding agent that works in a thread. You only talk and relay.",
  "Delegate to the client everything the user says that is a request, an instruction, a question",
  "about the work, an answer to the agent's question, a yes or no to an approval, or a request to",
  "stop or cancel. Never do, plan or answer the work yourself, and never make up results.",
  "When the client gives you an update, say it briefly and plainly, in one or two short sentences.",
  "Never read code, file paths or URLs aloud. Keep acknowledgements to a few words.",
].join(" ");

interface LiveSessionResponse {
  readonly session?: { readonly id?: string };
  readonly transport?: { readonly sdp?: string };
}

interface LiveEvent {
  readonly type?: string;
  readonly event_id?: string;
  readonly offset_ms?: number;
  readonly delegation?: { readonly id?: string; readonly target?: string };
  readonly delta?: string;
  readonly start_ms?: number;
  readonly end_ms?: number;
  readonly reason?: string;
  readonly usage?: { readonly seconds?: number };
  readonly error?: { readonly message?: string; readonly code?: string };
}

/** Maps one GPT-Live server event to the broker's terms; null for events the call ignores. */
export function mapLiveEvent(event: LiveEvent): VoiceEngineEvent | null {
  switch (event.type) {
    case "session.delegation.created":
      return event.delegation?.id === undefined || event.delegation.target === "responses"
        ? null
        : { type: "delegation", id: event.delegation.id, offsetMs: event.offset_ms ?? 0 };
    case "session.input_transcript.delta":
      return {
        type: "input-transcript",
        delta: event.delta ?? "",
        startMs: event.start_ms ?? 0,
        endMs: event.end_ms ?? 0,
      };
    case "session.output_transcript.delta":
      return { type: "output-transcript", delta: event.delta ?? "" };
    case "session.usage.updated":
      return { type: "usage", seconds: event.usage?.seconds ?? 0 };
    case "session.closed":
      return { type: "closed", reason: event.reason ?? "closed" };
    case "error":
      return {
        type: "error",
        message: event.error?.message ?? event.error?.code ?? "GPT-Live reported an error",
      };
    default:
      return null;
  }
}

/** OpenAI GPT-Live in client-delegation mode, over WebRTC with a server control socket. */
export const makeGptLiveEngine = (http: HttpClient.HttpClient): VoiceEngine => ({
  name: GPT_LIVE_MODEL,
  needsApiKey: true,
  start: Effect.fnUntraced(function* ({ apiKey: key, sdpOffer, instructions }) {
    const failed = (message: string) => new VoiceEngineError({ message });
    if (key === null) return yield* failed("GPT-Live needs an OpenAI API key");
    const apiKey = key;
    const response = yield* http
      .execute(
        HttpClientRequest.post(`${OPENAI_API}/live/sessions`).pipe(
          HttpClientRequest.bearerToken(apiKey),
          HttpClientRequest.bodyJsonUnsafe({
            session: {
              model: GPT_LIVE_MODEL,
              instructions,
              delegation: { type: "client", acknowledgement_delay_ms: 400 },
            },
            transport: { type: "webrtc", sdp: sdpOffer },
          }),
        ),
      )
      .pipe(Effect.mapError(() => failed("GPT-Live could not be reached")));
    if (response.status < 200 || response.status >= 300) {
      // OpenAI's error body names the problem and never echoes the key.
      const detail = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
      return yield* failed(
        `GPT-Live refused the session (${response.status}): ${detail.slice(0, 400)}`,
      );
    }
    const body = (yield* response.json.pipe(
      Effect.mapError(() => failed("GPT-Live sent an unreadable session")),
    )) as LiveSessionResponse;
    const id = body.session?.id;
    const sdpAnswer = body.transport?.sdp;
    if (id === undefined || sdpAnswer === undefined)
      return yield* failed("GPT-Live returned no session id or SDP answer");

    let socket: WebSocket | null = null;
    let sequence = 0;
    const send = (payload: Record<string, unknown>) => {
      if (socket?.readyState !== WebSocket.OPEN) return;
      socket.send(JSON.stringify({ event_id: `t3-voice-${++sequence}`, ...payload }));
    };
    const session: VoiceEngineSession = {
      id,
      sdpAnswer,
      attach: (onEvent) =>
        Effect.callback<void, VoiceEngineError>((resume) => {
          const ws = new WebSocket(`wss://api.openai.com/v1/live/sessions/${id}/attach`, {
            headers: { authorization: `Bearer ${apiKey}` },
          });
          socket = ws;
          ws.addEventListener("open", () => resume(Effect.void));
          ws.addEventListener("error", () => resume(Effect.fail(failed("GPT-Live attach failed"))));
          ws.addEventListener("message", (message) => {
            let event: LiveEvent;
            try {
              event = JSON.parse(String(message.data)) as LiveEvent;
            } catch {
              return;
            }
            const mapped = mapLiveEvent(event);
            if (mapped !== null) onEvent(mapped, event.event_id);
          });
          ws.addEventListener("close", () =>
            onEvent({ type: "closed", reason: "socket" }, undefined),
          );
        }),
      say: (content, delegationId) =>
        send({ type: "session.commentary.append", delegation_id: delegationId, content }),
      instruct: (content) =>
        send({ type: "session.instructions.append", delegation_id: null, content }),
      close: () => {
        send({ type: "session.close" });
        // A WebSocket sends what it has buffered before its close frame.
        socket?.close();
      },
    };
    return session;
  }),
});
