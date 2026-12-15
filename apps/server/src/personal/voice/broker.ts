import {
  CommandId,
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import {
  type CallOutput,
  type CallState,
  DEFAULT_END_OF_TURN_MS,
  initialCallState,
  MAX_CALL_MS,
  onEngineEvent,
  onThreadEvent,
  onTick,
  type TranscriptLine,
  VOICE_COMMAND_PREFIX,
} from "./callSession.ts";
import { RELAY_INSTRUCTIONS, type VoiceEngine, type VoiceEngineEvent } from "./engine.ts";
import type { RelayState, VoiceAction } from "./relay.ts";

/**
 * The session broker: starts a call for a thread, runs it, and ends it. One fiber per call reads
 * a queue of engine events, thread events and clock ticks, folds them through `callSession`, and
 * performs what comes out. Every dependency is passed in, so tests drive it with a fake engine.
 */

const TICK = "250 millis";

export type VoiceCallError =
  | { readonly reason: "no-thread" }
  | { readonly reason: "no-key" }
  | { readonly reason: "busy" }
  | { readonly reason: "no-engine" }
  | { readonly reason: "engine"; readonly message: string };

/** The voice layers a call can use, in the order Settings offers them. */
export const VOICE_ENGINES = ["codex", "local", "openai"] as const;
export type VoiceEngineName = (typeof VOICE_ENGINES)[number];
export const DEFAULT_ENGINE: VoiceEngineName = "codex";

const ENGINE_NAMES: Record<VoiceEngineName, string> = {
  codex: "Codex voice",
  local: "the Mac's voice",
  openai: "OpenAI voice",
};

/** What a call says when it continues one that was cut off. */
export function continuedLine(from: VoiceEngineName): string {
  return `The ${ENGINE_NAMES[from]} call was cut off. I'm back on this Mac, and the thread is just as you left it.`;
}

export interface CallSnapshot {
  readonly callId: string;
  readonly threadId: string;
  readonly engine: string;
  readonly live: boolean;
  readonly endReason: string | null;
  readonly startedAt: number;
  readonly elapsedMs: number;
  readonly billedSeconds: number;
  readonly working: boolean;
  readonly pending: "approval" | "question" | null;
  /** Other agents' updates held while William talks, offered when he is free. */
  readonly held: number;
  /** The pause before sending William chose for this call. */
  readonly endOfTurnMs: number;
  readonly transcript: ReadonlyArray<TranscriptLine>;
}

/** A thread command the broker sends, in the subset of shapes it uses. */
export type VoiceDispatch = Extract<
  OrchestrationV2Command,
  { readonly type: "message.dispatch" | "run.interrupt" | "runtime-request.respond" }
>;

export interface BrokerDeps {
  /** The engines a call can use, by name; `start` picks one. */
  readonly engines: Partial<Record<VoiceEngineName, VoiceEngine>>;
  readonly apiKey: Effect.Effect<string | null>;
  /** The relay's starting point for a thread (its working run, a pending request); null when gone. */
  readonly initialRelay: (threadId: string) => Effect.Effect<RelayState | null>;
  readonly threadEvents: Stream.Stream<OrchestrationV2DomainEvent>;
  /** Sends a command to the thread; false when the thread refused it. */
  readonly dispatch: (command: VoiceDispatch) => Effect.Effect<boolean>;
  readonly saveRecord: (snapshot: CallSnapshot) => Effect.Effect<void>;
}

type Input =
  | { readonly type: "engine"; readonly event: VoiceEngineEvent; readonly eventId?: string }
  | { readonly type: "thread"; readonly event: OrchestrationV2DomainEvent }
  | { readonly type: "tick" }
  | { readonly type: "pause"; readonly ms: number }
  | { readonly type: "hangup"; readonly reason: string };

/** The thread command a spoken action sends; ids derive from the delegation, so a replay is a no-op. */
export function commandFor(
  callId: string,
  threadId: string,
  delegationId: string,
  action: Exclude<VoiceAction, { type: "clarify" | "ignore" }>,
): VoiceDispatch {
  const commandId = CommandId.make(`${VOICE_COMMAND_PREFIX}${callId}:${delegationId}`);
  const thread = ThreadId.make(threadId);
  switch (action.type) {
    case "message":
      return {
        type: "message.dispatch",
        commandId,
        threadId: thread,
        messageId: MessageId.make(commandId),
        text: action.text,
        attachments: [],
        deliveryIntent: "auto",
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      };
    case "interrupt":
      return {
        type: "run.interrupt",
        commandId,
        threadId: thread,
        runId: RunId.make(action.runId),
        reason: "Interrupted by voice",
      };
    case "respond":
      return {
        type: "runtime-request.respond",
        commandId,
        threadId: thread,
        requestId: RuntimeRequestId.make(action.requestId),
        ...(action.decision === undefined ? {} : { decision: action.decision }),
        ...(action.answers === undefined ? {} : { answers: action.answers }),
        createdBy: "user",
        creationSource: "web",
      };
  }
}

/** What the voice says once an action has gone to the thread. */
function confirmation(action: VoiceAction): string {
  switch (action.type) {
    case "message":
      return "Sent to the agent.";
    case "interrupt":
      return "Stopping the agent.";
    case "respond":
      return action.spoken;
    case "clarify":
      return action.speak;
    case "ignore":
      return "";
  }
}

interface LiveCall {
  readonly callId: string;
  readonly threadId: string;
  readonly engine: string;
  readonly inputs: Queue.Queue<Input>;
  state: CallState;
  /** The pause William chose; the server waits it out only when the engine doesn't. */
  pauseMs: number;
  endReason: string | null;
  fiber: Fiber.Fiber<void> | null;
}

export function makeVoiceBroker(deps: BrokerDeps) {
  const calls = new Map<string, LiveCall>();

  const snapshot = (call: LiveCall, now: number): CallSnapshot => ({
    callId: call.callId,
    threadId: call.threadId,
    engine: call.engine,
    live: call.endReason === null,
    endReason: call.endReason,
    startedAt: call.state.startedAt,
    elapsedMs: now - call.state.startedAt,
    billedSeconds: call.state.billedSeconds,
    working: call.state.working,
    pending: call.state.relay.pending?.kind ?? null,
    held: call.state.held.length,
    endOfTurnMs: call.pauseMs,
    transcript: call.state.transcript,
  });

  const start = Effect.fnUntraced(function* (
    threadId: string,
    sdpOffer: string,
    engineName: VoiceEngineName = DEFAULT_ENGINE,
    endOfTurnMs: number = DEFAULT_END_OF_TURN_MS,
    /** The engine whose call was cut off, when this call continues it on another engine. */
    continuesFrom?: VoiceEngineName,
  ) {
    // One call at a time keeps the cost and the audio obvious.
    for (const call of calls.values())
      if (call.endReason === null) return yield* Effect.fail<VoiceCallError>({ reason: "busy" });
    const relay = yield* deps.initialRelay(threadId);
    if (relay === null) return yield* Effect.fail<VoiceCallError>({ reason: "no-thread" });
    const engine = deps.engines[engineName];
    if (engine === undefined) return yield* Effect.fail<VoiceCallError>({ reason: "no-engine" });
    const apiKey = engine.needsApiKey ? yield* deps.apiKey : null;
    if (engine.needsApiKey && apiKey === null)
      return yield* Effect.fail<VoiceCallError>({ reason: "no-key" });
    const session = yield* engine
      .start({ apiKey, sdpOffer, instructions: RELAY_INSTRUCTIONS })
      .pipe(
        Effect.mapError((error): VoiceCallError => ({ reason: "engine", message: error.message })),
      );
    const callId = session.id;
    const inputs = yield* Queue.unbounded<Input>();
    const call: LiveCall = {
      callId,
      threadId,
      engine: engine.name,
      inputs,
      state: initialCallState(
        yield* Clock.currentTimeMillis,
        relay,
        engine.finalTranscripts === true,
        {
          // The local engine already waited this long in the renderer before sending the words.
          endOfTurnMs: engine.endpointsItself === true ? 0 : endOfTurnMs,
          // Only a billed engine has a ceiling; the idle guard ends a forgotten call.
          maxCallMs: engine.needsApiKey ? MAX_CALL_MS : null,
        },
      ),
      pauseMs: endOfTurnMs,
      endReason: null,
      fiber: null,
    };
    calls.set(callId, call);
    yield* Effect.logInfo("Voice call started", { callId, threadId, engine: engine.name });

    const perform = Effect.fnUntraced(function* (output: CallOutput) {
      switch (output.type) {
        case "say":
          yield* Effect.logInfo("Voice call says", { callId, text: output.text });
          session.say(output.text, output.delegationId);
          return;
        case "instruct":
          session.instruct(output.text);
          return;
        case "act": {
          const action = output.action;
          if (action.type === "ignore") return;
          yield* Effect.logInfo("Voice call acts", { callId, action });
          if (action.type !== "clarify") {
            const sent = yield* deps.dispatch(
              commandFor(callId, threadId, output.delegationId, action),
            );
            if (!sent) {
              session.say("That didn't reach the agent.", output.delegationId);
              return;
            }
          }
          session.say(confirmation(action), output.delegationId);
          return;
        }
        case "hangup":
          if (call.endReason === null) call.endReason = output.reason;
          return;
      }
    });

    const loop = Effect.gen(function* () {
      while (call.endReason === null) {
        const input = yield* Queue.take(inputs);
        const now = yield* Clock.currentTimeMillis;
        if (input.type === "hangup") {
          call.endReason = input.reason;
          call.state = { ...call.state, ended: true };
          break;
        }
        if (input.type === "pause") {
          // Words already waiting out the old window are judged by the new one from the next tick.
          call.pauseMs = input.ms;
          if (engine.endpointsItself !== true)
            call.state = { ...call.state, endOfTurnMs: input.ms };
          continue;
        }
        const step =
          input.type === "engine"
            ? onEngineEvent(call.state, input.event, input.eventId, now)
            : input.type === "thread"
              ? onThreadEvent(call.state, input.event, now)
              : onTick(call.state, now);
        call.state = step.state;
        for (const output of step.outputs) yield* perform(output);
      }
    });

    const feedThread = Stream.runForEach(deps.threadEvents, (event) =>
      event.threadId === threadId ? Queue.offer(inputs, { type: "thread", event }) : Effect.void,
    );
    const ticks = Queue.offer(inputs, { type: "tick" }).pipe(
      Effect.repeat(Schedule.spaced(TICK)),
      Effect.asVoid,
    );

    call.fiber = yield* Effect.gen(function* () {
      const feeders = yield* Effect.forkChild(Effect.all([feedThread, ticks], { concurrency: 2 }));
      yield* loop;
      yield* Fiber.interrupt(feeders);
      session.close();
      const ended = snapshot(call, yield* Clock.currentTimeMillis);
      yield* Effect.logInfo("Voice call ended", {
        callId,
        reason: call.endReason,
        seconds: Math.round(ended.elapsedMs / 1000),
      });
      yield* deps.saveRecord(ended);
    }).pipe(Effect.forkDetach);

    const attached = yield* session
      .attach((event, eventId) => {
        Queue.offerUnsafe(inputs, {
          type: "engine",
          event,
          ...(eventId === undefined ? {} : { eventId }),
        });
      })
      .pipe(Effect.result);
    if (attached._tag === "Failure") {
      // The renderer would still have audio, but nothing it says could reach the thread.
      yield* Effect.logWarning("Voice call could not attach; hanging up", { callId });
      yield* Queue.offer(inputs, { type: "hangup", reason: "attach-failed" });
      return yield* Effect.fail<VoiceCallError>({ reason: "engine", message: "attach failed" });
    }
    // A call that picks up after a cut-off says so before anything else.
    if (continuesFrom !== undefined && continuesFrom !== engine.name)
      session.say(continuedLine(continuesFrom), null);
    // A request already waiting when the call starts is the first thing said.
    if (relay.pending?.kind === "approval")
      session.say(`The agent needs approval: ${relay.pending.prompt}. Approve or deny?`, null);
    return { callId, sdpAnswer: session.sdpAnswer };
  });

  const hangup = Effect.fnUntraced(function* (callId: string) {
    const call = calls.get(callId);
    if (call === undefined) return false;
    if (call.endReason === null)
      yield* Queue.offer(call.inputs, { type: "hangup", reason: "hung-up" });
    if (call.fiber !== null) yield* Fiber.await(call.fiber);
    return true;
  });

  /** Changes a live call's pause before sending; false when there's no such live call. */
  const setPause = Effect.fnUntraced(function* (callId: string, ms: number) {
    const call = calls.get(callId);
    if (call === undefined || call.endReason !== null) return false;
    yield* Queue.offer(call.inputs, { type: "pause", ms });
    return true;
  });

  const get = Effect.fnUntraced(function* (callId: string) {
    const call = calls.get(callId);
    return call === undefined ? null : snapshot(call, yield* Clock.currentTimeMillis);
  });

  const hangupAll = Effect.forEach([...calls.keys()], hangup, { discard: true });

  return { start, hangup, setPause, get, hangupAll };
}

export type VoiceBroker = ReturnType<typeof makeVoiceBroker>;
