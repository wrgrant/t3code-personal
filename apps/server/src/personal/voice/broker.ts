import {
  CommandId,
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import { voiceContinueTasks } from "@t3tools/shared/personal/voiceMarkers";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import {
  type CallOutput,
  type CallState,
  DEFAULT_END_OF_TURN_MS,
  FOLLOW_UP_PREFIX,
  heldWords,
  initialCallState,
  JOIN_TRAILING_MS,
  MAX_CALL_MS,
  onBackgroundThreadEvent,
  onEndTurnTap,
  onEngineEvent,
  onLabelTurns,
  onMicActivity,
  onReconnected,
  onSkip,
  onThreadEvent,
  onThreadSwitch,
  onTick,
  type ThreadSwitch,
  type TranscriptLine,
  VOICE_COMMAND_PREFIX,
} from "./callSession.ts";
import {
  RELAY_INSTRUCTIONS,
  type VoiceEngine,
  type VoiceEngineEvent,
  type VoiceEngineSession,
} from "./engine.ts";
import {
  type DescriptorLookup,
  isContinueTurn,
  isSpokenTurn,
  moveVoiceCall,
  registerVoiceCall,
  startFastCall,
  unregisterVoiceCall,
} from "./fastTurn.ts";
import { LIVE_RUN, type RelayState, type VoiceAction } from "./relay.ts";
import { prepareReplySpeech } from "./replySpeech.ts";
import type { VoiceBrain } from "./voiceBrain.ts";

/**
 * The session broker: starts a call for a thread, runs it, and ends it. One fiber per call reads
 * a queue of engine events, thread events and clock ticks, folds them through `callSession`, and
 * performs what comes out. Every dependency is passed in, so tests drive it with a fake engine.
 */

/** How often the call checks the clock: the most a turn end or a held word waits past its time. */
const TICK = "100 millis";

/**
 * A peer call's first words wait for the client's audio link: words the Codex voice is given
 * before the client's WebRTC link is up go unsaid, and it says a short "I hear you" as the link
 * comes up instead (README: phoneIncomingCalls). The client reports the link up on `/ready`;
 * the words go this long after, so the voice has the link too.
 */
export const READY_SETTLE_MS = 300;
/** A client that said it would report its link but never did: the first words go anyway. */
export const READY_FALLBACK_MS = 15_000;
/** How long a detached post-hangup watcher waits for an in-flight fast turn to emit `[[continue]]`. */
export const POST_HANGUP_WATCH_MS = 5 * 60_000;
/** Brief grace window after a watched run reports "completed" in case its final message arrives right after. */
const POST_HANGUP_COMPLETE_GRACE_MS = 2_000;

export type VoiceCallError =
  | { readonly reason: "no-thread" }
  | { readonly reason: "archived" }
  | { readonly reason: "no-key" }
  | { readonly reason: "busy" }
  | { readonly reason: "no-engine" }
  | { readonly reason: "no-call" }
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
  /** Title of the active target thread. */
  readonly threadTitle: string;
  /** Monotonic counter incremented on every thread switch, so clients follow tool-driven switches. */
  readonly switchCount: number;
  readonly switches: ReadonlyArray<ThreadSwitch>;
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
  /** Why the voice connection dropped, while the call waits for a reconnect; null while it is up. */
  readonly dropped: string | null;
  /** The engine's last error, so a drop explains itself. */
  readonly lastError: string | null;
  /** His words a dropped connection left unsent; a continuing call starts with them. */
  readonly heldWords: string;
  /** Why the voice can't speak on this call (no local voice installed); null when it can. */
  readonly voiceProblem: string | null;
  /** "Label my turns": his turn ends only when he taps (a training mode for the turn lab). */
  readonly labelTurns: boolean;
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
  /** Human-readable title for a thread (for spoken cues and background-reply prefixes). */
  readonly threadTitle?: (threadId: string) => Effect.Effect<string | null>;
  /** Whether a thread is archived and must not be switched into. */
  readonly isArchived?: (threadId: string) => Effect.Effect<boolean>;
  readonly threadEvents: Stream.Stream<OrchestrationV2DomainEvent>;
  /** Sends a command to the thread; false when the thread refused it. */
  readonly dispatch: (command: VoiceDispatch) => Effect.Effect<boolean>;
  readonly saveRecord: (snapshot: CallSnapshot) => Effect.Effect<void>;
  /** Fast answers (the shared voice setting), read at call start; omitted, off. */
  readonly fastAnswers?: Effect.Effect<boolean>;
  /** Summarize long or code-heavy replies (the shared voice setting), read at call start; omitted, off. */
  readonly summarizeLongReplies?: Effect.Effect<boolean>;
  /**
   * Warm Haiku process for summarizing long replies on engines that didn't start their own
   * (`session.brain`); local calls reuse their own process. Omitted, fallback to lead sentences.
   */
  readonly brain?: Effect.Effect<VoiceBrain | null>;
  /** The models' option descriptors, for lowering a fast turn's effort; omitted, none lowered. */
  readonly descriptors?: Effect.Effect<DescriptorLookup>;
}

type Input =
  | {
      readonly type: "engine";
      readonly event: VoiceEngineEvent;
      readonly eventId?: string;
      /** Which session sent it; a replaced session's late events are dropped. */
      readonly generation: number;
    }
  | { readonly type: "mic"; readonly speaking: boolean }
  | { readonly type: "reconnected" }
  /** The client's audio link is up: the held first words can be said. */
  | { readonly type: "ready" }
  | { readonly type: "thread"; readonly event: OrchestrationV2DomainEvent }
  | { readonly type: "background-thread"; readonly event: OrchestrationV2DomainEvent }
  | {
      readonly type: "switch";
      readonly toThreadId: string;
      readonly toTitle: string;
      readonly toRelay: RelayState;
      readonly by: "sidebar" | "tool";
      readonly done: Deferred.Deferred<void>;
    }
  | { readonly type: "tick" }
  | { readonly type: "pause"; readonly ms: number }
  | { readonly type: "label-turns"; readonly on: boolean }
  | { readonly type: "end-turn" }
  | { readonly type: "skip"; readonly itemId?: number; readonly replyId?: string }
  | {
      readonly type: "summary-ready";
      readonly text: string;
      readonly delegationId: string | null;
      readonly replyId: string;
      readonly source: "spoken" | "summary" | "fallback";
      readonly ms: number;
    }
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
      // A follow-up the agent asked for waits for its turn to finish; William's words steer.
      return action.queued === true
        ? {
            type: "message.dispatch",
            commandId,
            threadId: thread,
            messageId: MessageId.make(commandId),
            text: action.text,
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "mcp",
          }
        : {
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

/**
 * What the voice says once an action has gone to the thread. A fast call says nothing for a sent
 * message: the answer itself follows in seconds, and a follow-up is the agent's own business.
 */
function confirmation(action: VoiceAction, fast: boolean): string {
  switch (action.type) {
    case "message":
      return fast || action.queued === true ? "" : "Sent to the agent.";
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
  /** The active target thread; changes when William or an agent switches threads. */
  threadId: string;
  threadTitle: string;
  readonly engine: string;
  readonly engineName: VoiceEngineName;
  readonly inputs: Queue.Queue<Input>;
  /** The voice session; a reconnect replaces it on the same call. */
  session: VoiceEngineSession;
  generation: number;
  reconnecting: boolean;
  lastError: string | null;
  state: CallState;
  /** The pause William chose; the server waits it out only when the engine doesn't. */
  pauseMs: number;
  endReason: string | null;
  fiber: Fiber.Fiber<void> | null;
  /** What the voice is to say while the client's audio link isn't up yet; null once it is. */
  heldSays: Array<{
    readonly text: string;
    readonly delegationId: string | null;
    readonly exact: boolean;
    readonly replyId?: string;
  }> | null;
  /** When the held words go: the fallback, or just after the client reports its link up. */
  sayAt: number;
}

interface WatchedThread {
  readonly threadId: string;
  readonly ownFastRunIds: Set<string>;
  readonly liveFastRunIds: Set<string>;
  /** True when William spoke on this thread and its run hasn't appeared yet. */
  pendingExchange: boolean;
  /** Runs for which we already saw a final assistant message (so `completed` can stop immediately). */
  readonly finalMessageRunIds: Set<string>;
  /** Messages already processed while the call was live. */
  readonly seenMessageIds: Set<string>;
}

function collectWatchedThreads(
  call: LiveCall,
  fast: boolean,
  continueRunIds: ReadonlySet<string>,
): Map<string, WatchedThread> {
  const watched = new Map<string, WatchedThread>();
  if (!fast) return watched;

  const addThread = (
    threadId: string,
    ownRunIds: ReadonlySet<string>,
    liveOwnRunIds: ReadonlySet<string>,
    activeRunId: string | null,
    hasPendingExchange: boolean,
    spokenMessageIds: ReadonlySet<string>,
  ) => {
    const ownFastRunIds = new Set([...ownRunIds].filter((id) => !continueRunIds.has(id)));
    const liveFastRunIds = new Set([...liveOwnRunIds].filter((id) => !continueRunIds.has(id)));
    if (activeRunId !== null && ownFastRunIds.has(activeRunId)) {
      liveFastRunIds.add(activeRunId);
    }
    const pendingExchange = hasPendingExchange && liveFastRunIds.size === 0;
    if (liveFastRunIds.size === 0 && !pendingExchange) return;
    watched.set(threadId, {
      threadId,
      ownFastRunIds,
      liveFastRunIds,
      pendingExchange,
      finalMessageRunIds: new Set(),
      seenMessageIds: new Set(spokenMessageIds),
    });
  };

  addThread(
    call.threadId,
    call.state.ownRunIds,
    call.state.liveOwnRunIds,
    call.state.relay.activeRunId,
    call.state.exchange !== null,
    call.state.relay.spokenMessageIds,
  );
  for (const [threadId, bg] of call.state.backgroundThreads) {
    addThread(
      threadId,
      bg.ownRunIds,
      bg.liveOwnRunIds,
      bg.relay.activeRunId,
      bg.hasPendingExchange === true,
      bg.relay.spokenMessageIds,
    );
  }
  return watched;
}

export function makeVoiceBroker(deps: BrokerDeps) {
  const calls = new Map<string, LiveCall>();
  /** Already-dispatched `[[continue]]` handoffs (`${threadId}:${messageId}`), preventing duplicates. */
  const dispatchedContinues = new Set<string>();
  /** Cleanup handles for detached post-hangup watchers, so `hangupAll` stops them on shutdown. */
  const activeWatchers = new Set<Effect.Effect<void>>();

  const dispatchContinue = Effect.fnUntraced(function* (
    callId: string,
    targetThreadId: string,
    messageId: string,
    task: string,
  ) {
    const key = `${targetThreadId}:${messageId}`;
    if (dispatchedContinues.has(key)) return false;
    dispatchedContinues.add(key);
    const command = commandFor(callId, targetThreadId, `continue-${messageId}`, {
      type: "message",
      text: `${FOLLOW_UP_PREFIX}${task}`,
      queued: true,
    });
    yield* Effect.logInfo("Voice call dispatches continue follow-up", {
      callId,
      threadId: targetThreadId,
      messageId,
      commandId: command.commandId,
    });
    yield* Effect.uninterruptible(deps.dispatch(command)).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Voice call continue dispatch failed", {
          callId,
          threadId: targetThreadId,
          messageId,
          cause,
        }),
      ),
      Effect.forkDetach,
    );
    return true;
  });

  const snapshot = (call: LiveCall, now: number): CallSnapshot => ({
    callId: call.callId,
    threadId: call.threadId,
    threadTitle: call.threadTitle,
    switchCount: call.state.switches.length,
    switches: call.state.switches,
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
    dropped: call.state.dropped?.reason ?? null,
    lastError: call.lastError,
    heldWords: heldWords(call.state),
    voiceProblem: call.session.problem?.() ?? null,
    labelTurns: call.state.labelTurns,
    transcript: call.state.transcript,
  });

  /** Attaches a session's control channel to the call, tagging its events with a generation. */
  const attach = (call: LiveCall, session: VoiceEngineSession, generation: number) =>
    session.attach((event, eventId) => {
      Queue.offerUnsafe(call.inputs, {
        type: "engine",
        event,
        generation,
        ...(eventId === undefined ? {} : { eventId }),
      });
    });

  const start = Effect.fnUntraced(function* (
    threadId: string,
    sdpOffer: string,
    engineName: VoiceEngineName = DEFAULT_ENGINE,
    endOfTurnMs: number = DEFAULT_END_OF_TURN_MS,
    /** The engine whose call was cut off, when this call continues it on another engine. */
    continuesFrom?: VoiceEngineName,
    /** The cut-off call's id: the words it held open this call's first turn. */
    continuesCallId?: string,
    /** What the call says first: an agent's ring William answered (README: phoneIncomingCalls). */
    opening?: string,
    /** The client reports its audio link up (`ready`); until then the voice says nothing. */
    waitsForLink = false,
    /** Dynamic end of turn: finished words wait less than the pause (`turnWaitMs`). */
    dynamicTurn = true,
  ) {
    // One call at a time keeps the cost and the audio obvious.
    for (const call of calls.values())
      if (call.endReason === null) return yield* Effect.fail<VoiceCallError>({ reason: "busy" });
    const initial = yield* deps.initialRelay(threadId);
    if (initial === null) return yield* Effect.fail<VoiceCallError>({ reason: "no-thread" });
    const fast = deps.fastAnswers === undefined ? false : yield* deps.fastAnswers;
    const summarize =
      deps.summarizeLongReplies === undefined ? false : yield* deps.summarizeLongReplies;
    const relay: RelayState = {
      ...initial,
      ...(fast ? { fast } : {}),
      ...(summarize ? { summarize } : {}),
    };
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
    const ownedBrain =
      session.brain !== undefined || !summarize || deps.brain === undefined
        ? null
        : yield* deps.brain;
    const summaryBrain = () => call.session.brain ?? ownedBrain;
    const callId = session.id;
    const inputs = yield* Queue.unbounded<Input>();
    const previous = continuesCallId === undefined ? undefined : calls.get(continuesCallId);
    const carry = previous === undefined ? "" : heldWords(previous.state);
    const startedAt = yield* Clock.currentTimeMillis;
    const initialTitle = deps.threadTitle === undefined ? null : yield* deps.threadTitle(threadId);
    const call: LiveCall = {
      callId,
      threadId,
      threadTitle: initialTitle ?? threadId,
      engine: engine.name,
      engineName,
      inputs,
      session,
      generation: 0,
      reconnecting: false,
      lastError: null,
      state: initialCallState(startedAt, relay, engine.finalTranscripts === true, {
        // The local engine already waited this long in the renderer before sending the words.
        endOfTurnMs: engine.endpointsItself === true ? 0 : endOfTurnMs,
        // …but a turn it closed on trailing words waits for the rest of the thought.
        joinTrailingMs: engine.endpointsItself === true ? JOIN_TRAILING_MS : 0,
        // Only a billed engine has a ceiling; the idle guard ends a forgotten call.
        maxCallMs: engine.needsApiKey ? MAX_CALL_MS : null,
        dynamicTurn,
        carry,
      }),
      pauseMs: endOfTurnMs,
      endReason: null,
      fiber: null,
      heldSays: waitsForLink ? [] : null,
      sayAt: startedAt + READY_FALLBACK_MS,
    };
    calls.set(callId, call);
    // Register voice-call prompt context (and fast-turn effort lowering when enabled).
    registerVoiceCall(threadId, callId, { fast });
    if (fast && deps.descriptors !== undefined)
      startFastCall(threadId, callId, yield* deps.descriptors);

    /** Says it now, or holds it until the client's audio link is up. */
    const say = (text: string, delegationId: string | null, exact = false, replyId?: string) => {
      if (call.heldSays === null) call.session.say(text, delegationId, exact, replyId);
      else
        call.heldSays.push({
          text,
          delegationId,
          exact,
          ...(replyId === undefined ? {} : { replyId }),
        });
    };
    const sayHeld = Effect.fnUntraced(function* (now: number) {
      const held = call.heldSays;
      if (held === null || now < call.sayAt) return;
      call.heldSays = null;
      yield* Effect.logInfo("Voice call link is up; saying the first words", {
        callId,
        waitedMs: now - startedAt,
        held: held.length,
      });
      for (const { text, delegationId, exact, replyId } of held)
        call.session.say(text, delegationId, exact, replyId);
    });
    yield* Effect.logInfo("Voice call started", {
      callId,
      threadId,
      engine: engine.name,
      fastAnswers: fast,
    });

    const perform = Effect.fnUntraced(function* (output: CallOutput) {
      switch (output.type) {
        case "say":
          yield* Effect.logInfo("Voice call says", { callId, text: output.text });
          say(output.text, output.delegationId, output.exact === true, output.replyId);
          return;
        case "summarize":
          yield* prepareReplySpeech({
            markdown: output.markdown,
            alreadySaid: output.alreadySaid,
            brain: summaryBrain(),
          }).pipe(
            Effect.flatMap((prepared) =>
              Queue.offer(inputs, {
                type: "summary-ready",
                text: prepared.text,
                delegationId: output.delegationId,
                replyId: output.replyId,
                source: prepared.source,
                ms: prepared.ms,
              }),
            ),
            Effect.ignoreCause,
            Effect.forkDetach,
          );
          return;
        case "instruct":
          call.session.instruct(output.text);
          return;
        case "dropped":
          // The next drop explains itself: the engine's reason and its last error, by call.
          yield* Effect.logWarning("Voice connection dropped; waiting for a reconnect", {
            callId,
            engine: engine.name,
            reason: output.reason,
            lastError: call.lastError,
            heldWords: heldWords(call.state),
          });
          call.session.close();
          return;
        case "act": {
          const action = output.action;
          if (action.type === "ignore") return;
          const targetThreadId = output.threadId ?? call.threadId;
          if (action.type === "message" && action.queued === true) {
            const messageId = output.delegationId.startsWith("continue-")
              ? output.delegationId.slice("continue-".length)
              : output.delegationId;
            const task = action.text.startsWith(FOLLOW_UP_PREFIX)
              ? action.text.slice(FOLLOW_UP_PREFIX.length)
              : action.text;
            yield* dispatchContinue(callId, targetThreadId, messageId, task);
            return;
          }
          yield* Effect.logInfo("Voice call acts", { callId, threadId: targetThreadId, action });
          if (action.type !== "clarify") {
            const sent = yield* deps.dispatch(
              commandFor(callId, targetThreadId, output.delegationId, action),
            );
            if (!sent) {
              say("That didn't reach the agent.", output.delegationId);
              return;
            }
          }
          const confirm = confirmation(action, call.state.relay.fast === true);
          if (confirm !== "") say(confirm, output.delegationId);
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
        if (input.type === "ready") {
          if (call.heldSays !== null) call.sayAt = Math.min(call.sayAt, now + READY_SETTLE_MS);
          yield* sayHeld(now);
          continue;
        }
        if (input.type === "skip") {
          const targetReply = input.replyId ?? call.state.lastReplyId ?? undefined;
          call.state = onSkip(call.state, targetReply, now).state;
          yield* Effect.logInfo("Voice playback ended", {
            callId,
            reason: "skipped",
            ...(input.itemId === undefined ? {} : { itemId: input.itemId }),
            ...(targetReply === undefined ? {} : { replyId: targetReply }),
          });
          call.session.skip?.(input.itemId, targetReply);
          continue;
        }
        if (input.type === "summary-ready") {
          if (call.state.skippedReplyIds?.has(input.replyId) || input.text.trim() === "") continue;
          yield* Effect.logInfo("Voice call summarizes reply", {
            callId,
            replyId: input.replyId,
            source: input.source,
            ms: input.ms,
          });
          call.state = {
            ...call.state,
            lastActivityAt: now,
            lastSpokenAt: now,
            transcript: [
              ...call.state.transcript,
              { at: now, speaker: "call", text: `Update: ${input.text}` },
            ],
          };
          say(input.text, input.delegationId, false, input.replyId);
          continue;
        }
        if (input.type === "pause") {
          // Words already waiting out the old window are judged by the new one from the next tick.
          call.pauseMs = input.ms;
          if (engine.endpointsItself !== true)
            call.state = { ...call.state, endOfTurnMs: input.ms };
          continue;
        }
        if (input.type === "switch") {
          const fromThreadId = call.threadId;
          const fromTitle = call.threadTitle;
          const step = onThreadSwitch(
            call.state,
            {
              fromThreadId,
              fromTitle,
              toThreadId: input.toThreadId,
              toTitle: input.toTitle,
              toRelay: input.toRelay,
              by: input.by,
            },
            now,
          );
          call.state = step.state;
          call.threadId = input.toThreadId;
          call.threadTitle = input.toTitle;
          moveVoiceCall(fromThreadId, input.toThreadId, callId, fromTitle);
          yield* Effect.logInfo("Voice call switched thread", {
            callId,
            fromThreadId,
            toThreadId: input.toThreadId,
            toTitle: input.toTitle,
            by: input.by,
          });
          yield* sayHeld(now);
          for (const output of step.outputs) yield* perform(output);
          Deferred.doneUnsafe(input.done, Effect.void);
          continue;
        }
        if (input.type === "engine") {
          // A replaced session's late events (its own close among them) aren't this call's.
          if (input.generation !== call.generation) continue;
          if (input.event.type === "error") {
            call.lastError = input.event.message;
            yield* Effect.logWarning("Voice engine error", {
              callId,
              message: input.event.message,
            });
          }
        }
        const step =
          input.type === "engine"
            ? onEngineEvent(call.state, input.event, input.eventId, now)
            : input.type === "thread"
              ? onThreadEvent(call.state, input.event, now)
              : input.type === "background-thread"
                ? onBackgroundThreadEvent(call.state, input.event, now)
                : input.type === "mic"
                  ? onMicActivity(call.state, input.speaking, now)
                  : input.type === "reconnected"
                    ? onReconnected(call.state, now)
                    : input.type === "label-turns"
                      ? onLabelTurns(call.state, input.on, now)
                      : input.type === "end-turn"
                        ? onEndTurnTap(call.state, now)
                        : onTick(call.state, now);
        call.state = step.state;
        yield* sayHeld(now);
        for (const output of step.outputs) yield* perform(output);
      }
    });

    const continueRunIds = new Set<string>();
    const callVoicePrefix = `${VOICE_COMMAND_PREFIX}${callId}:`;
    let postHangupWatch: Map<string, WatchedThread> | null = null;
    let watcherStopped = false;
    let feedThreadFiber: Fiber.Fiber<void> | null = null;
    let timeoutFiber: Fiber.Fiber<void> | null = null;
    let graceFiber: Fiber.Fiber<void> | null = null;

    const hasLiveWatchTargets = (watched: Map<string, WatchedThread>) => {
      for (const entry of watched.values()) {
        if (entry.liveFastRunIds.size > 0 || entry.pendingExchange) return true;
      }
      return false;
    };

    const stopWatcher: Effect.Effect<void> = Effect.suspend(() => {
      if (watcherStopped) return Effect.void;
      watcherStopped = true;
      postHangupWatch = null;
      activeWatchers.delete(stopWatcher);
      const toStop: Array<Fiber.Fiber<void>> = [];
      if (timeoutFiber !== null) toStop.push(timeoutFiber);
      if (graceFiber !== null) toStop.push(graceFiber);
      if (feedThreadFiber !== null) toStop.push(feedThreadFiber);
      return Effect.forEach(toStop, (fiber) => Fiber.interrupt(fiber).pipe(Effect.forkDetach), {
        discard: true,
      });
    });

    const handleWatchEvent = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
      const watched = postHangupWatch;
      if (watched === null) return;
      const entry = watched.get(event.threadId);
      if (entry === undefined) return;

      if (event.type === "run.created" || event.type === "run.updated") {
        const run = event.payload;
        const userMessageId = (run as { readonly userMessageId?: string }).userMessageId ?? "";
        if (isContinueTurn(userMessageId)) {
          continueRunIds.add(run.id);
          return;
        }
        const matchesSpoken =
          entry.ownFastRunIds.has(run.id) ||
          (userMessageId.startsWith(callVoicePrefix) && isSpokenTurn(userMessageId));
        if (!matchesSpoken) return;
        entry.ownFastRunIds.add(run.id);
        if (LIVE_RUN.has(run.status)) {
          entry.liveFastRunIds.add(run.id);
          entry.pendingExchange = false;
          return;
        }
        entry.liveFastRunIds.delete(run.id);
        if (entry.liveFastRunIds.size === 0) entry.pendingExchange = false;
        if (!hasLiveWatchTargets(watched)) {
          if (run.status === "completed" && !entry.finalMessageRunIds.has(run.id)) {
            if (graceFiber === null) {
              graceFiber = yield* Effect.sleep(POST_HANGUP_COMPLETE_GRACE_MS).pipe(
                Effect.andThen(stopWatcher),
                Effect.forkDetach,
              );
            }
          } else {
            yield* stopWatcher;
          }
        }
        return;
      }

      if (event.type === "message.updated") {
        const message = event.payload;
        if (message.role !== "assistant" || message.streaming) return;
        if (entry.seenMessageIds.has(message.id)) return;
        if (message.runId === null || !entry.ownFastRunIds.has(message.runId)) return;
        entry.seenMessageIds.add(message.id);
        entry.finalMessageRunIds.add(message.runId);
        const tasks = voiceContinueTasks(message.text);
        if (tasks.length > 0) {
          yield* dispatchContinue(callId, event.threadId, message.id, tasks.join(" Then: "));
        }
        if (!hasLiveWatchTargets(watched)) {
          yield* stopWatcher;
        }
      }
    });

    const feedThread = Stream.runForEach(deps.threadEvents, (event) => {
      if (event.type === "run.created" || event.type === "run.updated") {
        const userMessageId =
          (event.payload as { readonly userMessageId?: string }).userMessageId ?? "";
        if (isContinueTurn(userMessageId)) continueRunIds.add(event.payload.id);
      }
      if (postHangupWatch !== null) return handleWatchEvent(event);
      return event.threadId === call.threadId
        ? Queue.offer(inputs, { type: "thread", event })
        : call.state.backgroundThreads.has(event.threadId)
          ? Queue.offer(inputs, { type: "background-thread", event })
          : Effect.void;
    });
    const ticks = Queue.offer(inputs, { type: "tick" }).pipe(
      Effect.repeat(Schedule.spaced(TICK)),
      Effect.asVoid,
    );

    call.fiber = yield* Effect.gen(function* () {
      feedThreadFiber = yield* Effect.forkDetach(feedThread);
      const ticksFiber = yield* Effect.forkChild(ticks);
      yield* loop;
      yield* Fiber.interrupt(ticksFiber);
      unregisterVoiceCall(call.threadId, callId);
      ownedBrain?.close();
      call.session.close();

      // Drain any thread events that arrived right alongside hangup so `[[continue]]` is never dropped.
      const now = yield* Clock.currentTimeMillis;
      const remaining = yield* Queue.clear(inputs);
      const pendingContinues: Array<{
        readonly threadId: string;
        readonly messageId: string;
        readonly task: string;
      }> = [];
      let drainState: CallState = { ...call.state, ended: false };
      for (const item of remaining) {
        if (item.type !== "thread" && item.type !== "background-thread") continue;
        const step =
          item.type === "thread"
            ? onThreadEvent(drainState, item.event, now)
            : onBackgroundThreadEvent(drainState, item.event, now);
        drainState = step.state;
        for (const output of step.outputs) {
          if (
            output.type === "act" &&
            output.action.type === "message" &&
            output.action.queued === true
          ) {
            const targetThreadId = output.threadId ?? call.threadId;
            const messageId = output.delegationId.startsWith("continue-")
              ? output.delegationId.slice("continue-".length)
              : output.delegationId;
            const task = output.action.text.startsWith(FOLLOW_UP_PREFIX)
              ? output.action.text.slice(FOLLOW_UP_PREFIX.length)
              : output.action.text;
            pendingContinues.push({ threadId: targetThreadId, messageId, task });
          }
        }
      }
      call.state = { ...drainState, ended: true };

      // Synchronously hand `feedThreadFiber` into bounded post-hangup watch mode if any fast spoken
      // turns are still running (or waiting to start), otherwise interrupt it cleanly right now.
      const watched = collectWatchedThreads(call, fast, continueRunIds);
      if (watched.size > 0) {
        postHangupWatch = watched;
      }

      for (const entry of pendingContinues) {
        yield* dispatchContinue(callId, entry.threadId, entry.messageId, entry.task);
      }

      if (postHangupWatch !== null) {
        activeWatchers.add(stopWatcher);
        timeoutFiber = yield* Effect.sleep(POST_HANGUP_WATCH_MS).pipe(
          Effect.andThen(stopWatcher),
          Effect.forkDetach,
        );
      } else if (feedThreadFiber !== null) {
        yield* Fiber.interrupt(feedThreadFiber);
      }

      const ended = snapshot(call, now);
      yield* Effect.logInfo("Voice call ended", {
        callId,
        reason: call.endReason,
        seconds: Math.round(ended.elapsedMs / 1000),
        dropped: ended.dropped,
        lastError: call.lastError,
      });
      yield* deps.saveRecord(ended);
    }).pipe(Effect.forkDetach);

    const attached = yield* attach(call, session, call.generation).pipe(Effect.result);
    if (attached._tag === "Failure") {
      // The renderer would still have audio, but nothing it says could reach the thread.
      yield* Effect.logWarning("Voice call could not attach; hanging up", { callId });
      yield* Queue.offer(inputs, { type: "hangup", reason: "attach-failed" });
      return yield* Effect.fail<VoiceCallError>({ reason: "engine", message: "attach failed" });
    }
    // An answered ring says who is calling, why, and what needs deciding, before anything else.
    if (opening !== undefined && opening !== "") say(opening, null, true);
    // A call that picks up after a cut-off says so before anything else.
    if (continuesFrom !== undefined && continuesFrom !== engine.name)
      say(continuedLine(continuesFrom), null);
    // A request already waiting when the call starts is the first thing said.
    if (relay.pending?.kind === "approval")
      say(`The agent needs approval: ${relay.pending.prompt}. Approve or deny?`, null);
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

  /**
   * Gives a live call a new voice session from a fresh offer: after the connection dropped, or
   * when the client's link failed. The call, its transcript and William's held words carry on.
   */
  const reconnect = Effect.fnUntraced(function* (callId: string, sdpOffer: string) {
    const call = calls.get(callId);
    if (call === undefined || call.endReason !== null)
      return yield* Effect.fail<VoiceCallError>({ reason: "no-call" });
    if (call.reconnecting) return yield* Effect.fail<VoiceCallError>({ reason: "busy" });
    const engine = deps.engines[call.engineName];
    if (engine === undefined) return yield* Effect.fail<VoiceCallError>({ reason: "no-engine" });
    call.reconnecting = true;
    const result = yield* Effect.gen(function* () {
      const apiKey = engine.needsApiKey ? yield* deps.apiKey : null;
      if (engine.needsApiKey && apiKey === null)
        return yield* Effect.fail<VoiceCallError>({ reason: "no-key" });
      const session = yield* engine
        .start({ apiKey, sdpOffer, instructions: RELAY_INSTRUCTIONS })
        .pipe(
          Effect.mapError((error): VoiceCallError => ({
            reason: "engine",
            message: error.message,
          })),
        );
      const old = call.session;
      const generation = call.generation + 1;
      yield* attach(call, session, generation).pipe(
        Effect.mapError((): VoiceCallError => ({ reason: "engine", message: "attach failed" })),
        Effect.tapError(() => Effect.sync(() => session.close())),
      );
      call.session = session;
      call.generation = generation;
      call.lastError = null;
      old.close();
      yield* Queue.offer(call.inputs, { type: "reconnected" });
      yield* Effect.logInfo("Voice call reconnected", { callId, session: session.id });
      return session.sdpAnswer;
    }).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Voice call reconnect failed", { callId, error }),
      ),
      Effect.ensuring(Effect.sync(() => (call.reconnecting = false))),
    );
    return result;
  });

  /** The client's mic: William speaking (repeated while he talks) or quiet. */
  const micActivity = Effect.fnUntraced(function* (callId: string, speaking: boolean) {
    const call = calls.get(callId);
    if (call === undefined || call.endReason !== null) return false;
    yield* Queue.offer(call.inputs, { type: "mic", speaking });
    return true;
  });

  /** The client's audio link is up; false when there's no such live call. */
  const ready = Effect.fnUntraced(function* (callId: string) {
    const call = calls.get(callId);
    if (call === undefined || call.endReason !== null) return false;
    yield* Queue.offer(call.inputs, { type: "ready" });
    return true;
  });

  /** Changes a live call's pause before sending; false when there's no such live call. */
  const setPause = Effect.fnUntraced(function* (callId: string, ms: number) {
    const call = calls.get(callId);
    if (call === undefined || call.endReason !== null) return false;
    yield* Queue.offer(call.inputs, { type: "pause", ms });
    return true;
  });

  /** "Label my turns" on or off for a live call; false when there's no such live call. */
  const setLabelTurns = Effect.fnUntraced(function* (callId: string, on: boolean) {
    const call = calls.get(callId);
    if (call === undefined || call.endReason !== null) return false;
    yield* Queue.offer(call.inputs, { type: "label-turns", on });
    return true;
  });

  /** William tapped to end his turn now; false when there's no such live call. */
  const endTurn = Effect.fnUntraced(function* (callId: string) {
    const call = calls.get(callId);
    if (call === undefined || call.endReason !== null) return false;
    yield* Queue.offer(call.inputs, { type: "end-turn" });
    return true;
  });

  /** William skipped the reply being read: drops its remaining speech without barge-in. */
  const skip = Effect.fnUntraced(function* (callId: string, itemId?: number, replyId?: string) {
    const call = calls.get(callId);
    if (call === undefined || call.endReason !== null) return false;
    yield* Queue.offer(call.inputs, {
      type: "skip",
      ...(itemId === undefined ? {} : { itemId }),
      ...(replyId === undefined ? {} : { replyId }),
    });
    return true;
  });

  /**
   * Moves a live call to a new target thread without reconnecting the voice engine.
   * Refuses missing or archived threads; switching to the already-active thread is a no-op.
   */
  const switchThread = Effect.fnUntraced(function* (
    callId: string,
    toThreadId: string,
    by: "sidebar" | "tool" = "sidebar",
  ) {
    const call = calls.get(callId);
    if (call === undefined || call.endReason !== null)
      return yield* Effect.fail<VoiceCallError>({ reason: "no-call" });
    if (call.threadId === toThreadId) {
      return {
        threadId: call.threadId,
        title: call.threadTitle,
        previousThreadId: call.threadId,
        previousTitle: call.threadTitle,
        switched: false,
      };
    }
    if (deps.isArchived !== undefined && (yield* deps.isArchived(toThreadId))) {
      return yield* Effect.fail<VoiceCallError>({ reason: "archived" });
    }
    const toRelay = yield* deps.initialRelay(toThreadId);
    if (toRelay === null) return yield* Effect.fail<VoiceCallError>({ reason: "no-thread" });
    const toTitle =
      (deps.threadTitle === undefined ? null : yield* deps.threadTitle(toThreadId)) ?? toThreadId;
    const previousThreadId = call.threadId;
    const previousTitle = call.threadTitle;
    const done = Deferred.makeUnsafe<void>();
    yield* Queue.offer(call.inputs, {
      type: "switch",
      toThreadId,
      toTitle,
      toRelay,
      by,
      done,
    });
    yield* Deferred.await(done);
    return {
      threadId: toThreadId,
      title: toTitle,
      previousThreadId,
      previousTitle,
      switched: true,
    };
  });

  /** The currently live call, if any (one call runs at a time). */
  const activeCall = () => {
    for (const call of calls.values()) {
      if (call.endReason === null) {
        return {
          callId: call.callId,
          threadId: call.threadId,
          threadTitle: call.threadTitle,
          switches: call.state.switches,
        };
      }
    }
    return null;
  };
  const get = Effect.fnUntraced(function* (callId: string) {
    const call = calls.get(callId);
    return call === undefined ? null : snapshot(call, yield* Clock.currentTimeMillis);
  });

  const hangupAll = Effect.forEach([...calls.keys()], hangup, { discard: true }).pipe(
    Effect.andThen(
      Effect.suspend(() => {
        const watchers = [...activeWatchers];
        activeWatchers.clear();
        return Effect.forEach(watchers, (stop) => stop, { discard: true });
      }),
    ),
  );

  return {
    start,
    hangup,
    reconnect,
    switchThread,
    activeCall,
    micActivity,
    ready,
    setPause,
    setLabelTurns,
    endTurn,
    skip,
    get,
    hangupAll,
  };
}

export type VoiceBroker = ReturnType<typeof makeVoiceBroker>;
