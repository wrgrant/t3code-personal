/**
 * The voice call's settings, kept on the fork server so the desktop and the phone share them:
 * which engine the call button uses, and the pause that ends William's turn. Served at
 * `VOICE_SETTINGS_ROUTE` (`apps/server/src/personal/voice/voiceSettings.ts`).
 */
import {
  clampPause,
  DEFAULT_MIC_MODE,
  DEFAULT_PAUSE_MS,
  VOICE_CALL_ENGINES,
  VOICE_MIC_MODES,
  type VoiceCallEngine,
  type VoiceMicMode,
} from "./voiceCall/voiceCall.ts";

export const VOICE_SETTINGS_ROUTE = "/api/personal/voice/settings";
export const VOICEPRINT_ROUTE = "/api/personal/voice/voiceprint";
export const VOICEPRINT_ENROLL_ROUTE = "/api/personal/voice/voiceprint/enroll";

export const SPEAKER_LOCK_SENSITIVITIES = ["relaxed", "balanced", "strict"] as const;
export type SpeakerLockSensitivity = (typeof SPEAKER_LOCK_SENSITIVITIES)[number];

/**
 * Calibrated cosine-similarity thresholds for WeSpeaker CAM++_LM (512-dim L2-normalized embeddings).
 * Relaxed favors zero false-rejects; Balanced is the default; Strict rejects even similar voices.
 */
export const SPEAKER_LOCK_THRESHOLDS: Record<SpeakerLockSensitivity, number> = {
  relaxed: 0.4,
  balanced: 0.5,
  strict: 0.6,
};

export interface VoiceprintStatus {
  readonly enrolled: boolean;
  readonly sampleCount: number;
  readonly modelReady: boolean;
  readonly threshold: number;
  readonly sensitivity: SpeakerLockSensitivity;
  readonly updatedAt?: string;
}

/**
 * What a local call says while waiting for the agent's real reply:
 * - `"off"`: stay silent until the real reply starts.
 * - `"cues"`: short cached cues ("Got it", "Still working") on local calls.
 * - `"reactions"`: one fast spoken reaction only when a reply takes >2 s, with no overlapping cues.
 */
export const WAITING_FEEDBACK_MODES = ["off", "cues", "reactions"] as const;
export type WaitingFeedbackMode = (typeof WAITING_FEEDBACK_MODES)[number];
export const DEFAULT_WAITING_FEEDBACK: WaitingFeedbackMode = "reactions";

export function waitingFeedbackToFlags(mode: WaitingFeedbackMode): {
  readonly turnCues: boolean;
  readonly voiceReactions: boolean;
} {
  return {
    turnCues: mode === "cues",
    voiceReactions: mode === "reactions",
  };
}

/**
 * Resolves `waitingFeedback` from a stored/posted settings object, migrating legacy `turnCues` and
 * `voiceReactions` booleans seamlessly (`voiceReactions` true -> `"reactions"`, else `turnCues`
 * true -> `"cues"`, else `"off"`).
 */
export function resolveWaitingFeedback(
  raw: {
    readonly waitingFeedback?: unknown;
    readonly turnCues?: unknown;
    readonly voiceReactions?: unknown;
  },
  base: Pick<
    VoiceSettings,
    "waitingFeedback" | "turnCues" | "voiceReactions"
  > = DEFAULT_VOICE_SETTINGS,
): WaitingFeedbackMode {
  const explicit = WAITING_FEEDBACK_MODES.find((mode) => mode === raw.waitingFeedback);
  if (explicit !== undefined) return explicit;
  const hasTurnCues = typeof raw.turnCues === "boolean";
  const hasVoiceReactions = typeof raw.voiceReactions === "boolean";
  if (!hasTurnCues && !hasVoiceReactions) return base.waitingFeedback;
  const voiceReactions = hasVoiceReactions ? (raw.voiceReactions as boolean) : base.voiceReactions;
  const turnCues = hasTurnCues ? (raw.turnCues as boolean) : base.turnCues;
  if (voiceReactions) return "reactions";
  if (turnCues) return "cues";
  return "off";
}

export interface VoiceSettings {
  readonly engine: VoiceCallEngine;
  /** How the mic behaves on a call: open mic or push-to-talk (muted until held). */
  readonly micMode: VoiceMicMode;
  readonly endOfTurnMs: number;
  /**
   * Waiting feedback on a local call: `"off"` (silent), `"cues"` (short cached cues), or
   * `"reactions"` (fast spoken reaction after >2 s, no overlapping cues). Consolidates `turnCues`
   * and `voiceReactions` into one mutually exclusive mode.
   */
  readonly waitingFeedback: WaitingFeedbackMode;
  /** Derived from `waitingFeedback === "cues"` for backwards compatibility with older clients. */
  readonly turnCues: boolean;
  /**
   * Dynamic end of turn: a finished sentence goes after a short wait, trailing words ("um", "and",
   * "I want you to") wait the whole `endOfTurnMs`. Off, every turn waits `endOfTurnMs`.
   */
  readonly dynamicTurn: boolean;
  /**
   * Fast answers: while a call is live, each spoken turn runs on the thread's model at low
   * reasoning effort and speaks its answer first; consequential work follows at the thread's own
   * effort (`apps/server/src/personal/voice/fastTurn.ts`). Opt-in, off by default.
   */
  readonly fastAnswers: boolean;
  /** Derived from `waitingFeedback === "reactions"` for backwards compatibility with older clients. */
  readonly voiceReactions: boolean;
  /**
   * Summarize long replies: replies over ~80 spoken words or >40% code/tables/paths are spoken as
   * a 2–4 sentence summary instead of read verbatim; the written reply is unchanged. On by default.
   */
  readonly summarizeLongReplies: boolean;
  /**
   * The local call's voice: the model and voice chosen under Settings › Voice › Read aloud when it
   * reads with a local model, sent here by the desktop. "" speaks with Kokoro.
   */
  readonly localVoiceModel: string;
  readonly localVoice: string;
  /**
   * Read aloud's speed (0.7 to 1.5), sent with its model and voice. A model that takes a speed
   * (Kokoro) synthesizes at it; for one that doesn't (Qwen3-TTS), the client plays faster with the
   * pitch kept. Until the desktop sends one, calls speak at 1.1.
   */
  readonly localVoiceSpeed: number;
  /**
   * Keep call audio for tuning: William's mic on each call is kept on the server, 16 kHz FLAC with
   * a timeline, for the voice turn lab (`apps/server/src/personal/voice/lab/`). Local only, capped
   * at `CALL_AUDIO_CAP_BYTES`, oldest calls pruned first. On by default.
   */
  readonly keepCallAudio: boolean;
  /**
   * Local voiceprint lock: only listen to William's enrolled voice on local voice calls, silently
   * ignoring other speakers (e.g. kids walking into the office). Off by default until enrolled.
   */
  readonly speakerLock: boolean;
  /** How strictly local speaker verification filters other voices. */
  readonly speakerLockSensitivity: SpeakerLockSensitivity;
  /** When any changed, so a client knows the server's copy is newer than its own. */
  readonly updatedAt: string;
}

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  engine: "codex",
  micMode: DEFAULT_MIC_MODE,
  endOfTurnMs: DEFAULT_PAUSE_MS,
  waitingFeedback: DEFAULT_WAITING_FEEDBACK,
  ...waitingFeedbackToFlags(DEFAULT_WAITING_FEEDBACK),
  dynamicTurn: true,
  fastAnswers: false,
  summarizeLongReplies: true,
  localVoiceModel: "",
  localVoice: "",
  localVoiceSpeed: 1.1,
  keepCallAudio: true,
  speakerLock: false,
  speakerLockSensitivity: "balanced",
  updatedAt: "",
};

/** The most kept call audio may take on disk; the oldest calls go first past it. */
export const CALL_AUDIO_CAP_BYTES = 5 * 1024 ** 3;

const voiceName = (value: unknown) =>
  typeof value === "string" && value.length <= 160 ? value : undefined;

/** Reads a stored or posted value, keeping only what is valid. */
export function readVoiceSettings(raw: unknown, base: VoiceSettings = DEFAULT_VOICE_SETTINGS) {
  const value = (raw ?? {}) as Partial<Record<keyof VoiceSettings, unknown>>;
  const waitingFeedback = resolveWaitingFeedback(value, base);
  return {
    engine: VOICE_CALL_ENGINES.find((engine) => engine === value.engine) ?? base.engine,
    micMode: VOICE_MIC_MODES.find((mode) => mode === value.micMode) ?? base.micMode,
    endOfTurnMs: value.endOfTurnMs === undefined ? base.endOfTurnMs : clampPause(value.endOfTurnMs),
    waitingFeedback,
    ...waitingFeedbackToFlags(waitingFeedback),
    dynamicTurn: typeof value.dynamicTurn === "boolean" ? value.dynamicTurn : base.dynamicTurn,
    fastAnswers: typeof value.fastAnswers === "boolean" ? value.fastAnswers : base.fastAnswers,
    summarizeLongReplies:
      typeof value.summarizeLongReplies === "boolean"
        ? value.summarizeLongReplies
        : base.summarizeLongReplies,
    localVoiceModel: voiceName(value.localVoiceModel) ?? base.localVoiceModel,
    localVoice: voiceName(value.localVoice) ?? base.localVoice,
    localVoiceSpeed:
      typeof value.localVoiceSpeed === "number" &&
      value.localVoiceSpeed >= 0.7 &&
      value.localVoiceSpeed <= 1.5
        ? value.localVoiceSpeed
        : base.localVoiceSpeed,
    keepCallAudio:
      typeof value.keepCallAudio === "boolean" ? value.keepCallAudio : base.keepCallAudio,
    speakerLock: typeof value.speakerLock === "boolean" ? value.speakerLock : base.speakerLock,
    speakerLockSensitivity:
      SPEAKER_LOCK_SENSITIVITIES.find((level) => level === value.speakerLockSensitivity) ??
      base.speakerLockSensitivity,
    updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : base.updatedAt,
  } satisfies VoiceSettings;
}
