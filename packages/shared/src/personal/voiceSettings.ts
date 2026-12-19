/**
 * The voice call's settings, kept on the fork server so the desktop and the phone share them:
 * which engine the call button uses, and the pause that ends William's turn. Served at
 * `VOICE_SETTINGS_ROUTE` (`apps/server/src/personal/voice/voiceSettings.ts`).
 */
import {
  clampPause,
  DEFAULT_PAUSE_MS,
  VOICE_CALL_ENGINES,
  type VoiceCallEngine,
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

export interface VoiceSettings {
  readonly engine: VoiceCallEngine;
  readonly endOfTurnMs: number;
  /**
   * Short spoken turn cues on a local call ("Got it" once a turn is accepted, "One moment" after a
   * long wait). An experiment: on by default, one switch turns it off on the desktop and phone.
   */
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
  /**
   * Voice reactions on a local call: when the agent hasn't started answering 2 s after a turn, a
   * fast cloud model (Haiku, on the signed-in Claude CLI) fills the wait with one short
   * acknowledgement (`voiceBrain.ts` on the server). The turn still goes to the thread verbatim.
   * On by default; off, the call is as before.
   */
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
  endOfTurnMs: DEFAULT_PAUSE_MS,
  turnCues: true,
  dynamicTurn: true,
  fastAnswers: false,
  voiceReactions: true,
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
  return {
    engine: VOICE_CALL_ENGINES.find((engine) => engine === value.engine) ?? base.engine,
    endOfTurnMs: value.endOfTurnMs === undefined ? base.endOfTurnMs : clampPause(value.endOfTurnMs),
    turnCues: typeof value.turnCues === "boolean" ? value.turnCues : base.turnCues,
    dynamicTurn: typeof value.dynamicTurn === "boolean" ? value.dynamicTurn : base.dynamicTurn,
    fastAnswers: typeof value.fastAnswers === "boolean" ? value.fastAnswers : base.fastAnswers,
    voiceReactions:
      typeof value.voiceReactions === "boolean" ? value.voiceReactions : base.voiceReactions,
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
