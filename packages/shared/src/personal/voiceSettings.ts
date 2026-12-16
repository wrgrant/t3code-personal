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
  /** When any changed, so a client knows the server's copy is newer than its own. */
  readonly updatedAt: string;
}

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  engine: "codex",
  endOfTurnMs: DEFAULT_PAUSE_MS,
  turnCues: true,
  dynamicTurn: true,
  updatedAt: "",
};

/** Reads a stored or posted value, keeping only what is valid. */
export function readVoiceSettings(raw: unknown, base: VoiceSettings = DEFAULT_VOICE_SETTINGS) {
  const value = (raw ?? {}) as Partial<Record<keyof VoiceSettings, unknown>>;
  return {
    engine: VOICE_CALL_ENGINES.find((engine) => engine === value.engine) ?? base.engine,
    endOfTurnMs: value.endOfTurnMs === undefined ? base.endOfTurnMs : clampPause(value.endOfTurnMs),
    turnCues: typeof value.turnCues === "boolean" ? value.turnCues : base.turnCues,
    dynamicTurn: typeof value.dynamicTurn === "boolean" ? value.dynamicTurn : base.dynamicTurn,
    updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : base.updatedAt,
  } satisfies VoiceSettings;
}
