import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  ThreadId,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { LOCAL_PLAYBACK_REASONS, TURN_CUE_KINDS } from "@t3tools/shared/personal/voiceCall";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as ServerConfig from "../../config.ts";
import { authenticateRawRouteWithScope } from "../../http.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { requireSettingsSecret } from "../../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { soulSlugOf } from "../agentRoles.ts";
import { shellIsRunning } from "../settleWhenDone.ts";
import { makeVoiceBroker, VOICE_ENGINES, type VoiceBroker, type VoiceCallError } from "./broker.ts";
import { makeCodexEngine } from "./codexEngine.ts";
import { makeGptLiveEngine, VoiceEngineError } from "./engine.ts";
import { AntigravityInstallation } from "../../provider/AntigravityInstallation.ts";
import { CodexInstallation } from "../../provider/CodexInstallation.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import { initialRelayState, type RelayState } from "./relay.ts";
import { type LocalVoiceSession, makeLocalEngine } from "./localEngine.ts";
import { type CallVoicePick, makeCallVoice, planCallVoice } from "./callVoice.ts";
import {
  DEFAULT_VOICE_BRAIN_PROVIDER,
  sharedVoiceBrainBreaker,
  startClaudeVoiceBrain,
} from "./voiceBrain.ts";
import {
  ANTHROPIC_API_VOICE_BRAIN_PROVIDER,
  ANTIGRAVITY_VOICE_BRAIN_PROVIDER,
  CODEX_VOICE_BRAIN_PROVIDER,
  makeVoiceBrainPool,
  startAnthropicApiVoiceBrain,
  startAntigravityVoiceBrain,
  startCodexVoiceBrain,
  type VoiceBrainPoolEntry,
} from "./voiceBrainPool.ts";
import * as LocalSpeechSynthesis from "../../speech/LocalSpeechSynthesis.ts";
import { removeSpeechFillerWords } from "../../speech/fillerWords.ts";
import * as SpeechService from "../../speech/SpeechService.ts";
import type { PhoneCalls } from "../phoneCalls/PhoneCalls.ts";
import * as PhoneCallsHttp from "../phoneCalls/http.ts";
import * as VoiceSettings from "./voiceSettings.ts";
import { type CallAudioRecorder, makeCallAudioRecorder } from "./lab/callAudio.ts";
import { labRoutes } from "./lab/labRoutes.ts";
import { makeOnnxSpeakerEmbedder, SPEAKER_MODEL_FILENAME } from "./speakerEmbedding.ts";
import { setVoiceSwitchRuntime } from "./switchTool.ts";
import type { SwitchCandidate } from "./threadMatch.ts";
import { makeVoiceprintService, voiceprintRoutes } from "./voiceprint.ts";

/**
 * Voice call mode's server: the broker with real dependencies and its routes. The OpenAI key is
 * the speech key already kept in the server's settings secret store (Settings › Voice, OpenAI);
 * it is read here, per call, and never sent to the renderer.
 */
const CALL_ROUTE = "/api/personal/voice/call";
const HANGUP_ROUTE = "/api/personal/voice/hangup";
/** Moves a live call to a new target thread without reconnecting the voice engine. */
const SWITCH_ROUTE = "/api/personal/voice/switch";
const PAUSE_ROUTE = "/api/personal/voice/pause";
/** A new offer for a live call whose voice connection dropped; the call carries on. */
const RECONNECT_ROUTE = "/api/personal/voice/reconnect";
/** The client's mic: William speaking (repeated while he talks) or quiet. */
const MIC_ROUTE = "/api/personal/voice/mic";
/** The client's audio link is up: the call's first words can be said (broker `ready`). */
const READY_ROUTE = "/api/personal/voice/ready";
const LABEL_TURNS_ROUTE = "/api/personal/voice/label-turns";
const END_TURN_ROUTE = "/api/personal/voice/end-turn";
const SKIP_ROUTE = "/api/personal/voice/skip";
const LOCAL_HEAR_ROUTE = "/api/personal/voice/local/hear";
const LOCAL_SPEECH_ROUTE = "/api/personal/voice/local/speech";
const LOCAL_AUDIO_ROUTE = "/api/personal/voice/local/audio";
const LOCAL_AUDIO_PART_ROUTE = "/api/personal/voice/local/audio-part";
/** Said once at call start and thrown away: the model's first synthesis pays its warm-up. */
const WARM_UP_TEXT = "Ready.";
/** A turn cue's clip in the call's voice (`turnCues.ts`): no transcript, no message. */
const LOCAL_CUE_ROUTE = "/api/personal/voice/local/cue";
/** Each end of playback on the client, with its reason (`LocalPlaybackEvent`): the log and the lab timeline. */
const LOCAL_PLAYED_ROUTE = "/api/personal/voice/local/played";

const StartBody = Schema.Struct({
  threadId: Schema.String,
  sdp: Schema.String,
  engine: Schema.optional(Schema.Literals(VOICE_ENGINES)),
  /** How long William's silence ends his turn (Settings › Personal); the server default if absent. */
  endOfTurnMs: Schema.optional(Schema.Number),
  /** Whether finished words end his turn sooner than the pause (Settings › Personal); on if absent. */
  dynamicTurn: Schema.optional(Schema.Boolean),
  /** The engine of a call that was cut off, when this call continues it. */
  continuesFrom: Schema.optional(Schema.Literals(VOICE_ENGINES)),
  /** That call's id: the words it held open this call's first turn. */
  continuesCallId: Schema.optional(Schema.String),
  /** The agent's ring this call answers: the call opens with its reason and decision. */
  ringId: Schema.optional(Schema.String),
  /** The client reports its audio link up on the ready route; the first words wait for it. */
  reportsReady: Schema.optional(Schema.Boolean),
});
const ReconnectBody = Schema.Struct({ callId: Schema.String, sdp: Schema.String });
const MicBody = Schema.Struct({ callId: Schema.String, speaking: Schema.Boolean });
const ReadyBody = Schema.Struct({ callId: Schema.String });
/** End-of-turn windows outside this range are clamped: shorter cuts him off, longer drags. */
const END_OF_TURN_RANGE = { min: 300, max: 5_000 } as const;
const clampEndOfTurn = (ms: number | undefined) =>
  ms === undefined || !Number.isFinite(ms)
    ? undefined
    : Math.min(END_OF_TURN_RANGE.max, Math.max(END_OF_TURN_RANGE.min, Math.round(ms)));
const HangupBody = Schema.Struct({ callId: Schema.String });
const SwitchBody = Schema.Struct({ callId: Schema.String, threadId: Schema.String });
const PauseBody = Schema.Struct({ callId: Schema.String, endOfTurnMs: Schema.Number });
const LabelTurnsBody = Schema.Struct({ callId: Schema.String, on: Schema.Boolean });
const EndTurnBody = Schema.Struct({ callId: Schema.String });
const SkipBody = Schema.Struct({
  callId: Schema.String,
  itemId: Schema.optional(Schema.Number),
  replyId: Schema.optional(Schema.String),
});
/** One utterance: 16 kHz mono Float32 PCM, base64. */
const HearBody = Schema.Struct({
  callId: Schema.String,
  pcm: Schema.String,
  /** A piece of a turn still going (older clients leave it out: each piece is a turn). */
  continues: Schema.optional(Schema.Boolean),
  /** Turn cues the client just played, so their echo isn't taken as William. */
  alsoSaid: Schema.optional(Schema.Array(Schema.String)),
});

const PlayedBody = Schema.Struct({
  kind: Schema.String,
  reason: Schema.String,
  itemId: Schema.optional(Schema.Number),
  text: Schema.optional(Schema.String),
  playedMs: Schema.optional(Schema.Number),
  level: Schema.optional(Schema.Number),
  bar: Schema.optional(Schema.Number),
  echoGate: Schema.optional(Schema.Boolean),
});

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const resolver = yield* SecretResolver.SecretResolver;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const recordDir = path.join(config.stateDir, "personal", "voice-calls");
  const speakerEmbedder = makeOnnxSpeakerEmbedder({
    modelPath: path.join(config.stateDir, "personal", "models", SPEAKER_MODEL_FILENAME),
  });
  const voiceprint = yield* makeVoiceprintService({
    filePath: path.join(config.stateDir, "personal", "voiceprint.json"),
    embedder: speakerEmbedder,
    getSettings: () => VoiceSettings.current(),
    fs,
    path,
  });
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const recorder = makeCallAudioRecorder({
    dir: path.join(config.stateDir, "personal", "voice-lab"),
    enabled: () => VoiceSettings.current().keepCallAudio,
    now: Date.now,
    onError: (message, cause) => runFork(Effect.logWarning(message, { cause })),
  });

  const apiKey = settings.getSettings.pipe(
    Effect.flatMap(({ cloudSpeechCredentials }) =>
      cloudSpeechCredentials.openai === ""
        ? Effect.succeed(null)
        : requireSettingsSecret(resolver, cloudSpeechCredentials.openai),
    ),
    Effect.map((key) => (typeof key === "string" && key.trim() !== "" ? key.trim() : null)),
    Effect.orElseSucceed(() => null),
  );

  const initialRelay = (threadId: string) =>
    projections.getThreadShell(ThreadId.make(threadId)).pipe(
      Effect.orElseSucceed(() => null),
      Effect.map((shell): RelayState | null => {
        if (shell === null || shell.deletedAt !== null) return null;
        const request = shell.pendingRuntimeRequest;
        const approval =
          request !== null && request.kind !== "user_input" && request.kind !== "auth_refresh";
        return {
          ...initialRelayState,
          activeRunId: shellIsRunning(shell) ? shell.latestRunId : null,
          pending: approval
            ? { kind: "approval", requestId: request.id, prompt: "a request in this thread" }
            : null,
        };
      }),
    );

  const threadTitle = (threadId: string) =>
    projections.getThreadShell(ThreadId.make(threadId)).pipe(
      Effect.orElseSucceed(() => null),
      Effect.map((shell) => (shell !== null && shell.deletedAt === null ? shell.title : null)),
    );

  const isArchived = (threadId: string) =>
    projections.getThreadShell(ThreadId.make(threadId)).pipe(
      Effect.orElseSucceed(() => null),
      Effect.map((shell) => shell !== null && shell.archivedAt !== null),
    );

  const listSwitchCandidates = Effect.fn("VoiceCall.listSwitchCandidates")(
    function* () {
      const decode = yield* projections.readShellSnapshot();
      const [shells, projects] = yield* Effect.all([decode, projectStore.listShells()]);
      const projectTitles = new Map(projects.map((project) => [project.id, project.title]));
      const toCandidate = (
        shell: (typeof shells.threads)[number],
        archived: boolean,
      ): SwitchCandidate => {
        const id = String(shell.id);
        const soulSlug = soulSlugOf(id);
        return {
          threadId: id,
          title: shell.title,
          projectTitle: projectTitles.get(shell.projectId),
          soulSlug,
          isAgent: soulSlug !== undefined,
          archived,
          updatedAt: DateTime.toEpochMillis(shell.updatedAt),
        };
      };
      return [
        ...shells.threads
          .filter((shell) => shell.deletedAt === null)
          .map((shell) => toCandidate(shell, false)),
        ...shells.archivedThreads
          .filter((shell) => shell.deletedAt === null)
          .map((shell) => toCandidate(shell, true)),
      ] as ReadonlyArray<SwitchCandidate>;
    },
    Effect.orElseSucceed(() => [] as ReadonlyArray<SwitchCandidate>),
  );

  const speech = yield* SpeechService.SpeechService;
  const synthesis = yield* LocalSpeechSynthesis.LocalSpeechSynthesis;
  const NO_LOCAL_VOICE = "Install Kokoro under Settings › Voice › Read aloud.";
  /** The installed read-aloud models a call can speak with. */
  const installedVoices = synthesis.catalog.pipe(
    Effect.map((catalog) =>
      catalog.models
        .filter((model) => model.install?.state === "installed")
        .map((model) => ({
          id: model.id,
          name: model.name,
          voices: model.voices,
          speedApplied: model.speedAppliedByProvider !== false,
        })),
    ),
  );
  const synthesize = Effect.fn("synthesize")(function* (
    voice: CallVoicePick,
    text: string,
    speed: number,
    onBytes?: (bytes: Uint8Array) => void,
  ) {
    const parts = yield* synthesis
      .stream({ text, model: voice.model, voice: voice.voice, speed, language: "en" })
      .pipe(
        Stream.filter((part): part is Uint8Array => part instanceof Uint8Array),
        Stream.tap((part) => Effect.sync(() => onBytes?.(part))),
        Stream.runCollect,
        Effect.mapError((error) => ({ message: error.message })),
      );
    const mp3 = new Uint8Array(parts.reduce((size, part) => size + part.byteLength, 0));
    let offset = 0;
    for (const part of parts) {
      mp3.set(part, offset);
      offset += part.byteLength;
    }
    return mp3;
  });
  const http = yield* HttpClient.HttpClient;
  const codex = yield* CodexInstallation;
  const antigravity = yield* Effect.serviceOption(AntigravityInstallation);
  const providers = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);

  const resolveAntigravityProfileDir = Effect.gen(function* () {
    const profilesRoot = path.join(config.stateDir, "providers", "antigravity");
    const entries = yield* fs.readDirectory(profilesRoot);
    for (const name of entries) {
      const candidate = path.join(profilesRoot, name);
      const acpDir = path.join(candidate, "antigravity-acp");
      if (yield* fs.exists(acpDir)) return candidate;
    }
    return null;
  }).pipe(Effect.orElseSucceed(() => null));

  /**
   * Builds a multi-provider fast voice brain pool (Codex Luna → Claude Haiku → Antigravity
   * Hydrogen → optional Anthropic API fallback) sharing `sharedVoiceBrainBreaker`.
   */
  const startVoiceBrainPool = Effect.gen(function* () {
    const entries: Array<VoiceBrainPoolEntry> = [];
    const codexExec = yield* codex.resolve().pipe(
      Effect.map((installed) => installed.executablePath),
      Effect.orElseSucceed(() => null),
    );
    if (codexExec !== null) {
      entries.push({
        provider: CODEX_VOICE_BRAIN_PROVIDER,
        start: () =>
          startCodexVoiceBrain({ executable: codexExec, breaker: sharedVoiceBrainBreaker }),
      });
    }
    entries.push({
      provider: DEFAULT_VOICE_BRAIN_PROVIDER,
      start: () => startClaudeVoiceBrain({ breaker: sharedVoiceBrainBreaker }),
    });
    if (antigravity._tag === "Some") {
      const [agyExec, geminiDir] = yield* Effect.all([
        antigravity.value.resolve().pipe(
          Effect.map((installed) => installed.executablePath),
          Effect.orElseSucceed(() => null),
        ),
        resolveAntigravityProfileDir,
      ]);
      if (agyExec !== null && geminiDir !== null) {
        entries.push({
          provider: ANTIGRAVITY_VOICE_BRAIN_PROVIDER,
          start: () =>
            startAntigravityVoiceBrain({
              executable: agyExec,
              geminiDir,
              breaker: sharedVoiceBrainBreaker,
            }),
        });
      }
    }
    const anthropicApiKeyOption = yield* Config.option(Config.Redacted("ANTHROPIC_API_KEY")).pipe(
      Effect.orElseSucceed(() => Option.none<Redacted.Redacted<string>>()),
    );
    const anthropicApiKey = Option.isSome(anthropicApiKeyOption)
      ? Redacted.value(anthropicApiKeyOption.value).trim()
      : "";
    if (anthropicApiKey !== "") {
      entries.push({
        provider: ANTHROPIC_API_VOICE_BRAIN_PROVIDER,
        start: () => startAnthropicApiVoiceBrain({ apiKey: anthropicApiKey }),
      });
    }
    return makeVoiceBrainPool({
      entries,
      breaker: sharedVoiceBrainBreaker,
    });
  }).pipe(Effect.catchCause(() => Effect.succeed(null)));

  const local = makeLocalEngine({
    // Checked at call start, so the call bar can say so before William talks.
    synthesisProblem: installedVoices.pipe(
      Effect.map((installed) => (installed.length === 0 ? NO_LOCAL_VOICE : null)),
      Effect.catchCause(() => Effect.succeed(null)),
    ),
    // The model and voice Read aloud uses (Settings › Voice), with Kokoro standing by.
    voice: Effect.gen(function* () {
      const { localVoiceModel, localVoice, localVoiceSpeed } = VoiceSettings.current();
      const installed = yield* installedVoices;
      const plan = planCallVoice(installed, {
        model: localVoiceModel,
        voice: localVoice,
      });
      // Loads the model and pays its first-synthesis warm-up (Qwen3-TTS: about 10 s and 6 s)
      // while the call connects, so the first reply starts at once.
      if (plan.chosen !== null)
        yield* Effect.forkDetach(
          synthesis.prepare(plan.chosen.model).pipe(
            Effect.andThen(synthesize(plan.chosen, WARM_UP_TEXT, localVoiceSpeed)),
            Effect.catchCause(() => Effect.void),
          ),
        );
      // Read aloud's speed: a model that takes one speaks at it, the client plays the rest faster.
      return makeCallVoice({
        plan,
        synthesize: (pick, text, onBytes) => synthesize(pick, text, localVoiceSpeed, onBytes),
        speed: localVoiceSpeed,
        speedApplied: (model) =>
          installed.find((entry) => entry.id === model)?.speedApplied !== false,
      });
    }).pipe(Effect.catchCause(() => Effect.succeed(null))),
    // Fillers stay in what's heard ("um" says he hasn't finished) and leave what's sent.
    transcribe: (pcm) =>
      speech
        .transcribe(pcm, {
          ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
          speechRemoveFillerWords: false,
        })
        .pipe(Effect.mapError((error) => ({ message: error.message }))),
    clean: (text) => removeSpeechFillerWords(text, "en"),
    // Multi-provider fast brain pool reacts to turns and summarizes long replies (W126).
    brain: Effect.gen(function* () {
      const current = VoiceSettings.current();
      if (current.waitingFeedback !== "reactions" && !current.summarizeLongReplies) return null;
      return yield* startVoiceBrainPool;
    }).pipe(Effect.catchCause(() => Effect.succeed(null))),
    brainBreaker: sharedVoiceBrainBreaker,
    reactionsEnabled: Effect.sync(() => VoiceSettings.current().waitingFeedback === "reactions"),
    verifySpeaker: (pcm) => voiceprint.verify(pcm),
  });

  const broker = makeVoiceBroker({
    engines: {
      codex: makeCodexEngine(
        codex.resolve().pipe(
          Effect.map((executable) => executable.executablePath),
          Effect.mapError(
            (cause) => new VoiceEngineError({ message: `Codex isn't installed: ${cause.message}` }),
          ),
        ),
      ),
      local: local.engine,
      openai: makeGptLiveEngine(http),
    },
    apiKey,
    initialRelay,
    threadTitle,
    isArchived,
    threadEvents: engine.streamDomainEvents.pipe(
      Stream.catchCause((cause) =>
        Stream.fromEffect(Effect.logWarning("Voice call lost the thread's events", { cause })).pipe(
          Stream.drain,
        ),
      ),
    ),
    dispatch: (command) =>
      engine.dispatch(command).pipe(
        Effect.as(true),
        Effect.catchCause((cause) =>
          Effect.logWarning("Voice call command refused", {
            commandId: command.commandId,
            cause,
          }).pipe(Effect.as(false)),
        ),
      ),
    fastAnswers: Effect.sync(() => VoiceSettings.current().fastAnswers),
    summarizeLongReplies: Effect.sync(() => VoiceSettings.current().summarizeLongReplies),
    // Shared with non-local engines (Codex) when summarizing long replies; local calls reuse session.brain.
    brain: Effect.gen(function* () {
      if (!VoiceSettings.current().summarizeLongReplies) return null;
      return yield* startVoiceBrainPool;
    }).pipe(Effect.catchCause(() => Effect.succeed(null))),
    // Read once per call: which effort options each model offers, for its fast turns.
    descriptors: Effect.gen(function* () {
      if (providers._tag === "None") return () => undefined;
      const snapshot = yield* providers.value.getProviders;
      return (instanceId: string, model: string) =>
        snapshot
          .find((provider) => provider.instanceId === instanceId)
          ?.models.find((entry) => entry.slug === model)?.capabilities?.optionDescriptors;
    }).pipe(Effect.orElseSucceed(() => () => undefined)),
    saveRecord: (snapshot) =>
      writeFileStringAtomically({
        filePath: path.join(recordDir, `${snapshot.callId}.json`),
        contents: `${JSON.stringify(snapshot, null, 2)}\n`,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.catchCause((cause) => Effect.logWarning("Voice call record not saved", { cause })),
        Effect.andThen(
          snapshot.live ? Effect.void : Effect.promise(() => recorder.finish(snapshot)),
        ),
      ),
  });
  return {
    broker,
    localSession: local.session,
    recorder,
    listSwitchCandidates,
    voiceprint,
    disposeSpeakerEmbedder: () => Effect.promise(() => speakerEmbedder.dispose()),
  };
});

const failure = (error: VoiceCallError) => {
  switch (error.reason) {
    case "no-thread":
      return HttpServerResponse.jsonUnsafe({ error: "No such thread." }, { status: 404 });
    case "archived":
      return HttpServerResponse.jsonUnsafe(
        { error: "That thread is archived. Unarchive it first to move the call there." },
        { status: 409 },
      );
    case "no-key":
      return HttpServerResponse.jsonUnsafe(
        { error: "Add an OpenAI key in Settings › Voice to make calls." },
        { status: 412 },
      );
    case "no-call":
      return HttpServerResponse.jsonUnsafe({ error: "That call has ended." }, { status: 404 });
    case "no-engine":
      return HttpServerResponse.jsonUnsafe(
        { error: "That voice engine doesn't run on the server." },
        { status: 400 },
      );
    case "busy":
      return HttpServerResponse.jsonUnsafe(
        { error: "A call is already running." },
        { status: 409 },
      );
    case "engine":
      return HttpServerResponse.jsonUnsafe({ error: error.message }, { status: 502 });
  }
};

const searchParam = (url: string, name: string) =>
  new URL(url, "http://local").searchParams.get(name) ?? "";

/** The local engine's session for a call, or a 404. */
const localRoute = (
  localSession: (callId: string) => LocalVoiceSession | undefined,
  method: "GET" | "POST",
  route: HttpRouter.PathInput,
  scope: typeof AuthOrchestrationReadScope | typeof AuthOrchestrationOperateScope,
  handle: (
    session: LocalVoiceSession,
    request: HttpServerRequest.HttpServerRequest,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse>,
) =>
  HttpRouter.add(
    method,
    route,
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(scope);
      const request = yield* HttpServerRequest.HttpServerRequest;
      const session = localSession(searchParam(request.url, "callId"));
      if (session === undefined) return HttpServerResponse.text("Not Found", { status: 404 });
      return yield* handle(session, request);
    }),
  );

const localRoutes = (
  localSession: (callId: string) => LocalVoiceSession | undefined,
  recorder: CallAudioRecorder,
) =>
  Layer.mergeAll(
    localRoute(
      localSession,
      "POST",
      LOCAL_HEAR_ROUTE,
      AuthOrchestrationOperateScope,
      (session, request) =>
        Effect.gen(function* () {
          const receivedAt = yield* Clock.currentTimeMillis;
          const body = yield* request.json.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(HearBody)),
            Effect.option,
          );
          if (body._tag === "None") return HttpServerResponse.text("Bad Request", { status: 400 });
          const pcm = Uint8Array.from(Buffer.from(body.value.pcm, "base64"));
          const continues = body.value.continues ?? false;
          const heard = yield* session
            .hear(pcm, continues, body.value.alsoSaid ?? [])
            .pipe(Effect.result);
          if (heard._tag === "Failure")
            return HttpServerResponse.jsonUnsafe({ error: heard.failure.message }, { status: 502 });
          const samples = new Float32Array(pcm.buffer, 0, Math.floor(pcm.byteLength / 4));
          recorder.heard(session.id, samples, continues, receivedAt, heard.success);
          return HttpServerResponse.jsonUnsafe(heard.success);
        }),
    ),
    localRoute(
      localSession,
      "POST",
      LOCAL_PLAYED_ROUTE,
      AuthOrchestrationOperateScope,
      (session, request) =>
        Effect.gen(function* () {
          const body = yield* request.json.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(PlayedBody)),
            Effect.option,
          );
          if (
            body._tag === "None" ||
            (body.value.kind !== "reply" && body.value.kind !== "cue") ||
            !LOCAL_PLAYBACK_REASONS.some((reason) => reason === body.value.reason)
          )
            return HttpServerResponse.text("Bad Request", { status: 400 });
          const event = { ...body.value, text: body.value.text?.slice(0, 120) };
          yield* Effect.logInfo("Voice playback", { callId: session.id, ...event });
          recorder.playback(session.id, event, yield* Clock.currentTimeMillis);
          return HttpServerResponse.jsonUnsafe({ ok: true });
        }),
    ),
    localRoute(
      localSession,
      "GET",
      LOCAL_SPEECH_ROUTE,
      AuthOrchestrationReadScope,
      (session, request) =>
        Effect.succeed(
          HttpServerResponse.jsonUnsafe({
            items: session.speech(Number(searchParam(request.url, "after")) || 0),
          }),
        ),
    ),
    localRoute(
      localSession,
      "GET",
      LOCAL_CUE_ROUTE,
      AuthOrchestrationReadScope,
      (session, request) => {
        const kind = TURN_CUE_KINDS.find((entry) => entry === searchParam(request.url, "kind"));
        if (kind === undefined)
          return Effect.succeed(HttpServerResponse.text("Not Found", { status: 404 }));
        return session.cue(kind, Number(searchParam(request.url, "index"))).pipe(
          Effect.map((mp3) =>
            mp3 === null
              ? HttpServerResponse.text("Not Found", { status: 404 })
              : HttpServerResponse.jsonUnsafe({ mp3: Buffer.from(mp3).toString("base64") }),
          ),
          Effect.catch((error) =>
            Effect.succeed(
              HttpServerResponse.jsonUnsafe({ error: error.message }, { status: 502 }),
            ),
          ),
        );
      },
    ),
    localRoute(
      localSession,
      "GET",
      LOCAL_AUDIO_ROUTE,
      AuthOrchestrationReadScope,
      (session, request) =>
        session.audio(Number(searchParam(request.url, "id"))).pipe(
          Effect.tap((mp3) =>
            Effect.sync(() => {
              const id = Number(searchParam(request.url, "id"));
              const text = session.speech(id - 1).find((item) => item.id === id)?.text;
              if (mp3 !== null) recorder.reply(session.id, mp3, text);
            }),
          ),
          Effect.map((mp3) =>
            mp3 === null
              ? HttpServerResponse.text("Not Found", { status: 404 })
              : HttpServerResponse.jsonUnsafe({ mp3: Buffer.from(mp3).toString("base64") }),
          ),
          Effect.catch((error) =>
            Effect.succeed(
              HttpServerResponse.jsonUnsafe({ error: error.message }, { status: 502 }),
            ),
          ),
        ),
    ),
    // The same audio as it is synthesized, for a client that plays it as it comes.
    localRoute(
      localSession,
      "GET",
      LOCAL_AUDIO_PART_ROUTE,
      AuthOrchestrationReadScope,
      (session, request) => {
        const id = Number(searchParam(request.url, "id"));
        return session.audioPart(id, Number(searchParam(request.url, "from")) || 0).pipe(
          Effect.tap((part) =>
            part?.done === true
              ? session.audio(id).pipe(
                  Effect.tap((mp3) =>
                    Effect.sync(() => {
                      const text = session.speech(id - 1).find((item) => item.id === id)?.text;
                      if (mp3 !== null) recorder.reply(session.id, mp3, text);
                    }),
                  ),
                  Effect.ignore,
                )
              : Effect.void,
          ),
          Effect.map((part) =>
            part === null
              ? HttpServerResponse.text("Not Found", { status: 404 })
              : HttpServerResponse.jsonUnsafe({
                  mp3: Buffer.from(part.mp3).toString("base64"),
                  next: part.next,
                  done: part.done,
                }),
          ),
          Effect.catch((error) =>
            Effect.succeed(
              HttpServerResponse.jsonUnsafe({ error: error.message }, { status: 502 }),
            ),
          ),
        );
      },
    ),
  );

const routes = (broker: VoiceBroker, phoneCalls: PhoneCalls) =>
  Layer.mergeAll(
    HttpRouter.add(
      "POST",
      CALL_ROUTE,
      Effect.gen(function* () {
        yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(StartBody)),
          Effect.option,
        );
        if (body._tag === "None") return HttpServerResponse.text("Bad Request", { status: 400 });
        const started = yield* broker
          .start(
            body.value.threadId,
            body.value.sdp,
            body.value.engine,
            clampEndOfTurn(body.value.endOfTurnMs),
            body.value.continuesFrom,
            body.value.continuesCallId,
            body.value.ringId === undefined
              ? undefined
              : (phoneCalls.takeOpening(body.value.ringId) ?? undefined),
            body.value.reportsReady === true,
            body.value.dynamicTurn,
          )
          .pipe(Effect.result);
        if (started._tag === "Failure") return failure(started.failure);
        return HttpServerResponse.jsonUnsafe({
          callId: started.success.callId,
          sdp: started.success.sdpAnswer,
        });
      }),
    ),
    HttpRouter.add(
      "GET",
      CALL_ROUTE,
      Effect.gen(function* () {
        yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
        const request = yield* HttpServerRequest.HttpServerRequest;
        const callId = searchParam(request.url, "callId");
        const snapshot = yield* broker.get(callId);
        return snapshot === null
          ? HttpServerResponse.text("Not Found", { status: 404 })
          : HttpServerResponse.jsonUnsafe(snapshot);
      }),
    ),
    HttpRouter.add(
      "POST",
      HANGUP_ROUTE,
      Effect.gen(function* () {
        yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(HangupBody)),
          Effect.option,
        );
        if (body._tag === "None") return HttpServerResponse.text("Bad Request", { status: 400 });
        const known = yield* broker.hangup(body.value.callId);
        return HttpServerResponse.jsonUnsafe({ ended: known });
      }),
    ),
    HttpRouter.add(
      "POST",
      SWITCH_ROUTE,
      Effect.gen(function* () {
        yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(SwitchBody)),
          Effect.option,
        );
        if (body._tag === "None") return HttpServerResponse.text("Bad Request", { status: 400 });
        const switched = yield* broker
          .switchThread(body.value.callId, body.value.threadId, "sidebar")
          .pipe(Effect.result);
        if (switched._tag === "Failure") return failure(switched.failure);
        return HttpServerResponse.jsonUnsafe(switched.success);
      }),
    ),
    HttpRouter.add(
      "POST",
      RECONNECT_ROUTE,
      Effect.gen(function* () {
        yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(ReconnectBody)),
          Effect.option,
        );
        if (body._tag === "None") return HttpServerResponse.text("Bad Request", { status: 400 });
        const answer = yield* broker
          .reconnect(body.value.callId, body.value.sdp)
          .pipe(Effect.result);
        if (answer._tag === "Failure") return failure(answer.failure);
        return HttpServerResponse.jsonUnsafe({ sdp: answer.success });
      }),
    ),
    HttpRouter.add(
      "POST",
      MIC_ROUTE,
      Effect.gen(function* () {
        yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(MicBody)),
          Effect.option,
        );
        if (body._tag === "None") return HttpServerResponse.text("Bad Request", { status: 400 });
        const live = yield* broker.micActivity(body.value.callId, body.value.speaking);
        return live
          ? HttpServerResponse.jsonUnsafe({ ok: true })
          : HttpServerResponse.text("Not Found", { status: 404 });
      }),
    ),
    HttpRouter.add(
      "POST",
      READY_ROUTE,
      Effect.gen(function* () {
        yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(ReadyBody)),
          Effect.option,
        );
        if (body._tag === "None") return HttpServerResponse.text("Bad Request", { status: 400 });
        const live = yield* broker.ready(body.value.callId);
        return live
          ? HttpServerResponse.jsonUnsafe({ ok: true })
          : HttpServerResponse.text("Not Found", { status: 404 });
      }),
    ),
    HttpRouter.add(
      "POST",
      PAUSE_ROUTE,
      Effect.gen(function* () {
        yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(PauseBody)),
          Effect.option,
        );
        const ms = body._tag === "None" ? undefined : clampEndOfTurn(body.value.endOfTurnMs);
        if (body._tag === "None" || ms === undefined)
          return HttpServerResponse.text("Bad Request", { status: 400 });
        const live = yield* broker.setPause(body.value.callId, ms);
        return live
          ? HttpServerResponse.jsonUnsafe({ endOfTurnMs: ms })
          : HttpServerResponse.text("Not Found", { status: 404 });
      }),
    ),
    HttpRouter.add(
      "POST",
      LABEL_TURNS_ROUTE,
      Effect.gen(function* () {
        yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(LabelTurnsBody)),
          Effect.option,
        );
        if (body._tag === "None") return HttpServerResponse.text("Bad Request", { status: 400 });
        const live = yield* broker.setLabelTurns(body.value.callId, body.value.on);
        return live
          ? HttpServerResponse.jsonUnsafe({ labelTurns: body.value.on })
          : HttpServerResponse.text("Not Found", { status: 404 });
      }),
    ),
    HttpRouter.add(
      "POST",
      END_TURN_ROUTE,
      Effect.gen(function* () {
        yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(EndTurnBody)),
          Effect.option,
        );
        if (body._tag === "None") return HttpServerResponse.text("Bad Request", { status: 400 });
        const live = yield* broker.endTurn(body.value.callId);
        return live
          ? HttpServerResponse.jsonUnsafe({ ok: true })
          : HttpServerResponse.text("Not Found", { status: 404 });
      }),
    ),
    HttpRouter.add(
      "POST",
      SKIP_ROUTE,
      Effect.gen(function* () {
        yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(SkipBody)),
          Effect.option,
        );
        if (body._tag === "None") return HttpServerResponse.text("Bad Request", { status: 400 });
        const live = yield* broker.skip(body.value.callId, body.value.itemId, body.value.replyId);
        return live
          ? HttpServerResponse.jsonUnsafe({ ok: true })
          : HttpServerResponse.text("Not Found", { status: 404 });
      }),
    ),
  );

/** The broker and its routes; a server shutdown hangs up a running call. */
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const {
      broker,
      localSession,
      recorder,
      listSwitchCandidates,
      voiceprint,
      disposeSpeakerEmbedder,
    } = yield* make;
    setVoiceSwitchRuntime({
      activeCall: broker.activeCall,
      listCandidates: listSwitchCandidates,
      switchThread: (callId, toThreadId, by) => broker.switchThread(callId, toThreadId, by),
    });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => setVoiceSwitchRuntime(undefined)).pipe(
        Effect.andThen(broker.hangupAll),
        Effect.andThen(disposeSpeakerEmbedder()),
      ),
    );
    const phoneCalls = yield* PhoneCallsHttp.make;
    return Layer.mergeAll(
      routes(broker, phoneCalls),
      localRoutes(localSession, recorder),
      labRoutes(recorder, (callId) =>
        broker.get(callId).pipe(Effect.map((snapshot) => snapshot?.live === true)),
      ),
      PhoneCallsHttp.routes(phoneCalls),
      VoiceSettings.routes,
      voiceprintRoutes(voiceprint),
    );
  }),
).pipe(Layer.provide(Layer.mergeAll(ProjectionStore.layer, ProjectStore.layer)));
