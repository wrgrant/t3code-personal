import { assert, describe, it } from "@effect/vitest";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { makeVoiceBroker, type VoiceDispatch } from "./broker.ts";
import {
  initialCallState,
  onBackgroundThreadEvent,
  onThreadEvent,
  onThreadSwitch,
  VOICE_COMMAND_PREFIX,
} from "./callSession.ts";
import type { VoiceEngine, VoiceEngineEvent } from "./engine.ts";
import { FAST_BRIEF, resetFastTurns, VOICE_BRIEF, voiceBrief } from "./fastTurn.ts";
import { initialRelayState, type RelayState } from "./relay.ts";
import { executeVoiceSwitch, type VoiceSwitchRuntime } from "./switchTool.ts";
import { isBackRequest, resolveSwitchTarget, type SwitchCandidate } from "./threadMatch.ts";

function fakeEngine(finalTranscripts = false, endpointsItself = false) {
  const said: Array<{ text: string; delegationId: string | null; exact?: boolean }> = [];
  const instructions: string[] = [];
  let starts = 0;
  let closed = 0;
  let emit: ((event: VoiceEngineEvent, eventId?: string) => void) | null = null;
  const engine: VoiceEngine = {
    name: endpointsItself ? "local" : "codex-subscription",
    needsApiKey: false,
    finalTranscripts,
    endpointsItself,
    start: () =>
      Effect.sync(() => {
        starts += 1;
        return {
          id: `call-${starts}`,
          sdpAnswer: "v=0-answer",
          attach: (handler) =>
            Effect.sync(() => {
              emit = handler;
            }),
          say: (text, delegationId, exact) =>
            said.push({ text, delegationId, ...(exact ? { exact: true } : {}) }),
          instruct: (text) => instructions.push(text),
          close: () => {
            closed += 1;
            emit = null;
          },
        };
      }),
  };
  return {
    engine,
    said,
    instructions,
    starts: () => starts,
    closed: () => closed,
    send: (event: VoiceEngineEvent, eventId?: string) => emit?.(event, eventId),
  };
}

function runEvent(
  threadId: string,
  runId: string,
  status: string,
  userMessageId?: string,
): OrchestrationV2DomainEvent {
  return {
    id: `ev-${threadId}-${runId}-${status}`,
    type: "run.created",
    threadId,
    nodeId: null,
    occurredAt: "2026-12-17T12:00:00.000Z",
    payload: {
      id: runId,
      status,
      ...(userMessageId === undefined ? {} : { userMessageId }),
    },
  } as unknown as OrchestrationV2DomainEvent;
}

function assistantMessageEvent(
  threadId: string,
  messageId: string,
  runId: string,
  text: string,
  streaming: boolean,
): OrchestrationV2DomainEvent {
  return {
    id: `ev-${threadId}-${messageId}-${streaming ? "s" : "f"}`,
    type: "message.updated",
    threadId,
    nodeId: null,
    occurredAt: "2026-12-17T12:00:01.000Z",
    payload: {
      id: messageId,
      role: "assistant",
      runId,
      text,
      streaming,
    },
  } as unknown as OrchestrationV2DomainEvent;
}

describe("voice follow: state machine", () => {
  it("switches target thread, records history, instructs realtime voice, and speaks verbatim cue", () => {
    const start = initialCallState(1_000, initialRelayState, true);
    const step = onThreadSwitch(
      start,
      {
        fromThreadId: "thread-david",
        fromTitle: "David",
        toThreadId: "thread-walt",
        toTitle: "Walt",
        toRelay: { ...initialRelayState, activeRunId: "run-walt-1" },
        by: "sidebar",
      },
      2_000,
    );

    assert.strictEqual(step.state.switches.length, 1);
    assert.strictEqual(step.state.switches[0]?.fromThreadId, "thread-david");
    assert.strictEqual(step.state.switches[0]?.toThreadId, "thread-walt");
    assert.strictEqual(step.state.switches[0]?.by, "sidebar");
    assert.isTrue(step.state.working);
    assert.strictEqual(step.state.relay.activeRunId, "run-walt-1");
    assert.isTrue(step.state.backgroundThreads.has("thread-david"));

    const instruct = step.outputs.find((output) => output.type === "instruct");
    assert.isDefined(instruct);
    assert.include(instruct.text, "Walt");

    const cue = step.outputs.find((output) => output.type === "say");
    assert.isDefined(cue);
    assert.strictEqual(cue.text, "Now in Walt.");
    assert.strictEqual(cue.exact, true);
  });

  it("reads pending approval on target thread after switching", () => {
    const start = initialCallState(1_000, initialRelayState, true);
    const step = onThreadSwitch(
      start,
      {
        fromThreadId: "thread-a",
        fromTitle: "David",
        toThreadId: "thread-b",
        toTitle: "Software Factory",
        toRelay: {
          ...initialRelayState,
          pending: { kind: "approval", requestId: "req-1", prompt: "run pnpm test" },
        },
        by: "tool",
      },
      2_000,
    );

    const says = step.outputs.filter((output) => output.type === "say");
    assert.strictEqual(says.length, 2);
    assert.strictEqual(says[0]?.text, "Now in Software Factory.");
    assert.include(says[1]?.text ?? "", "run pnpm test");
  });

  it("summarizes and queues completed replies from background threads, ignoring streaming partials", () => {
    let state = initialCallState(1_000, initialRelayState, true);
    // Own run starts on David.
    state = onThreadEvent(
      state,
      runEvent("thread-david", "run-1", "running", `${VOICE_COMMAND_PREFIX}call-1:utt-1`),
      1_500,
    ).state;

    // Switch to Walt while David is still working.
    state = onThreadSwitch(
      state,
      {
        fromThreadId: "thread-david",
        fromTitle: "David",
        toThreadId: "thread-walt",
        toTitle: "Walt",
        toRelay: initialRelayState,
        by: "sidebar",
      },
      2_000,
    ).state;

    // Streaming partial from David is ignored.
    const partial = onBackgroundThreadEvent(
      state,
      assistantMessageEvent("thread-david", "msg-1", "run-1", "Working on it...", true),
      2_500,
    );
    assert.strictEqual(partial.state.held.length, 0);

    // Final reply from David is summarized and queued in held.
    const done = onBackgroundThreadEvent(
      partial.state,
      assistantMessageEvent("thread-david", "msg-1", "run-1", "All 12 tests passed.", false),
      3_000,
    );
    assert.strictEqual(done.state.held.length, 1);
    assert.strictEqual(done.state.held[0], "David finished: All 12 tests passed.");

    // Switching back to David restores spokenMessageIds so msg-1 is not repeated.
    const back = onThreadSwitch(
      done.state,
      {
        fromThreadId: "thread-walt",
        fromTitle: "Walt",
        toThreadId: "thread-david",
        toTitle: "David",
        toRelay: initialRelayState,
        by: "tool",
      },
      4_000,
    );
    assert.isTrue(back.state.relay.spokenMessageIds.has("msg-1"));
  });
});

describe("voice follow: broker routing and no-reconnect rebinding", () => {
  it.effect(
    "routes utterances to new thread, injects transition brief once, and queues old-thread replies",
    () =>
      Effect.gen(function* () {
        resetFastTurns();
        const fake = fakeEngine(true, true);
        const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const dispatched: Array<VoiceDispatch> = [];
        const titles: Record<string, string> = {
          "thread-david": "David",
          "thread-walt": "Walt",
          "thread-old": "Old Archive",
        };
        const relays: Record<string, RelayState> = {
          "thread-david": initialRelayState,
          "thread-walt": initialRelayState,
          "thread-old": initialRelayState,
        };
        const broker = makeVoiceBroker({
          engines: { local: fake.engine },
          apiKey: Effect.succeed(null),
          initialRelay: (id) => Effect.succeed(relays[id] ?? null),
          threadTitle: (id) => Effect.succeed(titles[id] ?? null),
          isArchived: (id) => Effect.succeed(id === "thread-old"),
          threadEvents: Stream.fromQueue(events),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
              return true;
            }),
          saveRecord: () => Effect.void,
          fastAnswers: Effect.succeed(false),
        });

        const started = yield* broker.start("thread-david", "", "local", 0);
        assert.strictEqual(fake.starts(), 1);
        assert.strictEqual(
          voiceBrief("thread-david", `${VOICE_COMMAND_PREFIX}${started.callId}:utt-1`),
          VOICE_BRIEF,
        );

        // Utterance 1 goes to David.
        fake.send({ type: "delegation", id: "utt-1", offsetMs: 0, text: "Check the inbox status" });
        yield* TestClock.adjust("200 millis");
        assert.strictEqual(dispatched.length, 1);
        assert.strictEqual(String(dispatched[0]?.threadId), "thread-david");

        // David starts running on that voice command.
        yield* Queue.offer(
          events,
          runEvent(
            "thread-david",
            "run-david-1",
            "running",
            `${VOICE_COMMAND_PREFIX}${started.callId}:utt-1`,
          ),
        );
        yield* TestClock.adjust("100 millis");

        // Refuses archived thread cleanly.
        const archivedResult = yield* broker
          .switchThread(started.callId, "thread-old", "sidebar")
          .pipe(Effect.result);
        assert.strictEqual(archivedResult._tag, "Failure");
        if (archivedResult._tag === "Failure") {
          assert.strictEqual(archivedResult.failure.reason, "archived");
        }

        // Switch to Walt without reconnecting the engine.
        const switched = yield* broker.switchThread(started.callId, "thread-walt", "sidebar");
        assert.isTrue(switched.switched);
        assert.strictEqual(switched.threadId, "thread-walt");
        assert.strictEqual(switched.title, "Walt");
        assert.strictEqual(fake.starts(), 1);
        assert.strictEqual(fake.closed(), 0);
        assert.isTrue(fake.instructions.some((line) => line.includes("Walt")));
        assert.isTrue(
          fake.said.some((item) => item.text === "Now in Walt." && item.exact === true),
        );

        // First spoken turn on Walt gets the one-line transition note, second turn gets normal brief.
        const firstBrief = voiceBrief(
          "thread-walt",
          `${VOICE_COMMAND_PREFIX}${started.callId}:utt-2`,
        );
        assert.isDefined(firstBrief);
        assert.include(firstBrief, 'William just switched his voice call here from "David".');
        const secondBrief = voiceBrief(
          "thread-walt",
          `${VOICE_COMMAND_PREFIX}${started.callId}:utt-3`,
        );
        assert.strictEqual(secondBrief, VOICE_BRIEF);
        // Old thread no longer gets a voice brief.
        assert.isUndefined(
          voiceBrief("thread-david", `${VOICE_COMMAND_PREFIX}${started.callId}:utt-9`),
        );

        // Utterance 2 goes to Walt.
        fake.send({
          type: "delegation",
          id: "utt-2",
          offsetMs: 0,
          text: "What is on the build queue",
        });
        yield* TestClock.adjust("200 millis");
        assert.strictEqual(dispatched.length, 2);
        assert.strictEqual(String(dispatched[1]?.threadId), "thread-walt");

        // While in Walt, David finishes his run — reply is summarized and queued in held.
        yield* Queue.offer(
          events,
          assistantMessageEvent(
            "thread-david",
            "msg-david-1",
            "run-david-1",
            "Inbox is clear.",
            false,
          ),
        );
        yield* TestClock.adjust("200 millis");
        const snap = yield* broker.get(started.callId);
        assert.isNotNull(snap);
        assert.strictEqual(snap.threadId, "thread-walt");
        assert.strictEqual(snap.threadTitle, "Walt");
        assert.strictEqual(snap.switchCount, 1);
        assert.strictEqual(snap.held, 1);

        yield* broker.hangup(started.callId);
        resetFastTurns();
      }).pipe(Effect.provide(Logger.layer([]))),
  );

  it.effect("rebinds fast-turn prompt when switching on a fast call", () =>
    Effect.gen(function* () {
      resetFastTurns();
      const fake = fakeEngine(true, false);
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const broker = makeVoiceBroker({
        engines: { codex: fake.engine },
        apiKey: Effect.succeed(null),
        initialRelay: () => Effect.succeed(initialRelayState),
        threadTitle: (id) => Effect.succeed(id === "thread-a" ? "David" : "Software Factory"),
        threadEvents: Stream.fromQueue(events),
        dispatch: () => Effect.succeed(true),
        saveRecord: () => Effect.void,
        fastAnswers: Effect.succeed(true),
      });

      const started = yield* broker.start("thread-a", "v=0-offer", "codex", 1_500);
      yield* broker.switchThread(started.callId, "thread-b", "tool");
      // Codex session stayed open with zero reconnects.
      assert.strictEqual(fake.starts(), 1);
      assert.strictEqual(fake.closed(), 0);
      assert.isTrue(fake.instructions.some((line) => line.includes("Software Factory")));

      const brief = voiceBrief("thread-b", `${VOICE_COMMAND_PREFIX}${started.callId}:utt-2`);
      assert.isDefined(brief);
      assert.include(brief, "low reasoning effort");
      assert.include(brief, 'William just switched his voice call here from "David".');
      const nextBrief = voiceBrief("thread-b", `${VOICE_COMMAND_PREFIX}${started.callId}:utt-3`);
      assert.strictEqual(nextBrief, FAST_BRIEF);

      yield* broker.hangup(started.callId);
      resetFastTurns();
    }).pipe(Effect.provide(Logger.layer([]))),
  );
});

describe("voice follow: fuzzy thread name resolution & switch tool", () => {
  const candidates: ReadonlyArray<SwitchCandidate> = [
    {
      threadId: "t-david",
      title: "David",
      projectTitle: "My vault",
      soulSlug: "david",
      isAgent: true,
      updatedAt: 500,
    },
    {
      threadId: "t-walt",
      title: "Walt · Engineering",
      projectTitle: "My vault",
      soulSlug: "walt",
      isAgent: true,
      updatedAt: 400,
    },
    {
      threadId: "t-sf-old",
      title: "Earlier triage",
      projectTitle: "Software Factory",
      updatedAt: 100,
    },
    {
      threadId: "t-sf-new",
      title: "Release train",
      projectTitle: "Software Factory",
      updatedAt: 900,
    },
    {
      threadId: "t-deploy-web",
      title: "Deploy web",
      projectTitle: "Ops",
      updatedAt: 300,
    },
    {
      threadId: "t-deploy-mobile",
      title: "Deploy mobile",
      projectTitle: "Ops",
      updatedAt: 310,
    },
    {
      threadId: "t-archived",
      title: "Old quarterly review",
      projectTitle: "My vault",
      archived: true,
      updatedAt: 50,
    },
  ];

  it("resolves agent soul slugs, conversational framing, project names, and fuzzy typos", () => {
    const david = resolveSwitchTarget("take me over to David", candidates);
    assert.strictEqual(david.kind, "match");
    if (david.kind === "match") assert.strictEqual(david.candidate.threadId, "t-david");

    const walt = resolveSwitchTarget("let's talk to Walt", candidates);
    assert.strictEqual(walt.kind, "match");
    if (walt.kind === "match") assert.strictEqual(walt.candidate.threadId, "t-walt");

    // Project name picks most recently updated active thread in that project.
    const sf = resolveSwitchTarget("go to Software Factory", candidates);
    assert.strictEqual(sf.kind, "match");
    if (sf.kind === "match") assert.strictEqual(sf.candidate.threadId, "t-sf-new");

    // Fuzzy typo ("Davd" -> "david").
    const typo = resolveSwitchTarget("Davd", candidates);
    assert.strictEqual(typo.kind, "match");
    if (typo.kind === "match") assert.strictEqual(typo.candidate.threadId, "t-david");

    // Exact ID match.
    const byId = resolveSwitchTarget("t-walt", candidates);
    assert.strictEqual(byId.kind, "match");
    if (byId.kind === "match") assert.strictEqual(byId.candidate.threadId, "t-walt");
  });

  it("flags ambiguous matches and archived threads without guessing", () => {
    const ambiguous = resolveSwitchTarget("deploy", candidates);
    assert.strictEqual(ambiguous.kind, "ambiguous");
    if (ambiguous.kind === "ambiguous") {
      assert.strictEqual(ambiguous.candidates.length, 2);
    }

    const archived = resolveSwitchTarget("Old quarterly review", candidates);
    assert.strictEqual(archived.kind, "archived");
    if (archived.kind === "archived") {
      assert.strictEqual(archived.candidate.threadId, "t-archived");
    }

    assert.isTrue(isBackRequest("back"));
    assert.isTrue(isBackRequest("go back"));
    assert.isTrue(isBackRequest("previous thread"));
    assert.isFalse(isBackRequest("David"));
  });

  it.effect("executeVoiceSwitch switches by name and switches back using history", () =>
    Effect.gen(function* () {
      const switchedTo: Array<string> = [];
      let activeThreadId = "t-david";
      let activeTitle = "David";
      const switches: Array<{
        fromThreadId: string;
        fromTitle: string;
        toThreadId: string;
        toTitle: string;
        at: number;
        by: "sidebar" | "tool";
      }> = [];

      const runtime: VoiceSwitchRuntime = {
        activeCall: () => ({
          callId: "call-1",
          threadId: activeThreadId,
          threadTitle: activeTitle,
          switches,
        }),
        listCandidates: () => Effect.succeed(candidates),
        switchThread: (_callId, toThreadId, by) =>
          Effect.sync(() => {
            const target = candidates.find((c) => c.threadId === toThreadId)!;
            const prev = { id: activeThreadId, title: activeTitle };
            switchedTo.push(toThreadId);
            switches.push({
              fromThreadId: prev.id,
              fromTitle: prev.title,
              toThreadId,
              toTitle: target.title,
              at: 10_000 + switchedTo.length * 1_000,
              by,
            });
            activeThreadId = toThreadId;
            activeTitle = target.title;
            return {
              threadId: toThreadId,
              title: target.title,
              previousThreadId: prev.id,
              previousTitle: prev.title,
              switched: true,
            };
          }),
      };

      // "back" with no history reports no_history.
      const noBack = yield* executeVoiceSwitch(runtime, "back");
      assert.strictEqual(noBack.status, "no_history");

      // Switch to Walt.
      const toWalt = yield* executeVoiceSwitch(runtime, "Walt");
      assert.strictEqual(toWalt.status, "switched");
      assert.strictEqual(toWalt.threadId, "t-walt");

      // Switch back to David.
      const backToDavid = yield* executeVoiceSwitch(runtime, "go back");
      assert.strictEqual(backToDavid.status, "switched");
      assert.strictEqual(backToDavid.threadId, "t-david");
      assert.deepStrictEqual(switchedTo, ["t-walt", "t-david"]);
    }),
  );
});
