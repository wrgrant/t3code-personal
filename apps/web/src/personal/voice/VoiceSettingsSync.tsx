import type { EnvironmentId } from "@t3tools/contracts";
import { readVoiceSettings, VOICE_SETTINGS_ROUTE } from "@t3tools/shared/personal/voiceSettings";
import { useEffect } from "react";

import { useClientSettings, useClientSettingsHydrated } from "~/hooks/useSettings";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "~/state/environments";

import {
  personalServerCandidates,
  requestEnvironmentRoute,
  requestFirstAnswering,
} from "../environmentRequest";
import {
  DEFAULT_DYNAMIC_TURN,
  DEFAULT_END_OF_TURN_MS,
  DEFAULT_FAST_ANSWERS,
  DEFAULT_KEEP_CALL_AUDIO,
  DEFAULT_MIC_MODE,
  DEFAULT_SUMMARIZE_LONG_REPLIES,
  DEFAULT_TURN_CUES,
  DEFAULT_VOICE_REACTIONS,
  localCallVoice,
  useVoiceCallSettings,
} from "./voiceCallSettings";

let server: EnvironmentId | null = null;
let applying = false;
/** Read aloud's local model, voice and speed, and the server's copy, as `model\nvoice\nspeed`. */
let wantedVoice: string | null = null;
let serverVoice: string | null = null;

const voiceKey = (body: unknown) => {
  const settings = readVoiceSettings(body);
  return `${settings.localVoiceModel}\n${settings.localVoice}\n${settings.localVoiceSpeed}`;
};

/** Sends Read aloud's local voice when the server's copy differs. */
function pushLocalVoice() {
  if (server === null || wantedVoice === null || wantedVoice === serverVoice) return;
  const [localVoiceModel, localVoice, speed] = wantedVoice.split("\n");
  serverVoice = wantedVoice;
  void requestEnvironmentRoute(server, VOICE_SETTINGS_ROUTE, {
    method: "POST",
    body: JSON.stringify({ localVoiceModel, localVoice, localVoiceSpeed: Number(speed) }),
  }).catch(() => {
    serverVoice = null;
  });
}

function apply(body: unknown) {
  const settings = readVoiceSettings(body);
  const current = useVoiceCallSettings.getState();
  if (
    current.engine === settings.engine &&
    (current.micMode ?? DEFAULT_MIC_MODE) === settings.micMode &&
    current.endOfTurnMs === settings.endOfTurnMs &&
    current.turnCues === settings.turnCues &&
    current.dynamicTurn === settings.dynamicTurn &&
    current.fastAnswers === settings.fastAnswers &&
    current.keepCallAudio === settings.keepCallAudio &&
    current.voiceReactions === settings.voiceReactions &&
    current.summarizeLongReplies === settings.summarizeLongReplies
  )
    return;
  applying = true;
  useVoiceCallSettings.setState({
    engine: settings.engine,
    micMode: settings.micMode,
    endOfTurnMs: settings.endOfTurnMs,
    turnCues: settings.turnCues,
    dynamicTurn: settings.dynamicTurn,
    fastAnswers: settings.fastAnswers,
    keepCallAudio: settings.keepCallAudio,
    voiceReactions: settings.voiceReactions,
    summarizeLongReplies: settings.summarizeLongReplies,
  });
  applying = false;
}

/**
 * Keeps Settings › Personal › Voice calls in step with the fork server's copy, which the phone
 * shares: reads it on start and whenever the window comes back, and sends each change made here.
 * A server without the route leaves the window's own saved choice in charge. Read aloud's local
 * model, voice and speed go along, so local calls speak with them.
 */
export function VoiceSettingsSync() {
  const readAloud = useClientSettings((value) => value.readAloud);
  const hydrated = useClientSettingsHydrated();
  const choice = hydrated ? localCallVoice(readAloud) : null;
  const choiceKey =
    choice === null
      ? null
      : `${choice.localVoiceModel}\n${choice.localVoice}\n${choice.localVoiceSpeed}`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sends Read aloud's local voice to the fork server, which has no push channel
  useEffect(() => {
    wantedVoice = choiceKey;
    pushLocalVoice();
  }, [choiceKey]);
  const primary = usePrimaryEnvironmentId();
  const connected = useConnectedEnvironmentIds();
  const key = personalServerCandidates(primary, connected).join("\n");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the fork server's voice settings, which have no push channel
  useEffect(() => {
    if (key === "") return;
    const candidates = key.split("\n") as EnvironmentId[];
    const pull = () =>
      void requestFirstAnswering(candidates, VOICE_SETTINGS_ROUTE).then((answer) => {
        if (answer === null) return;
        server = answer.environmentId;
        apply(answer.body);
        serverVoice = voiceKey(answer.body);
        pushLocalVoice();
      });
    pull();
    const onVisible = () => {
      if (document.visibilityState === "visible") pull();
    };
    document.addEventListener("visibilitychange", onVisible);
    const unsubscribe = useVoiceCallSettings.subscribe((next, previous) => {
      if (applying || server === null) return;
      if (
        next.engine === previous.engine &&
        (next.micMode ?? DEFAULT_MIC_MODE) === (previous.micMode ?? DEFAULT_MIC_MODE) &&
        next.endOfTurnMs === previous.endOfTurnMs &&
        next.turnCues === previous.turnCues &&
        next.dynamicTurn === previous.dynamicTurn &&
        next.fastAnswers === previous.fastAnswers &&
        next.keepCallAudio === previous.keepCallAudio &&
        next.voiceReactions === previous.voiceReactions &&
        next.summarizeLongReplies === previous.summarizeLongReplies
      )
        return;
      void requestEnvironmentRoute(server, VOICE_SETTINGS_ROUTE, {
        method: "POST",
        body: JSON.stringify({
          engine: next.engine,
          micMode: next.micMode ?? DEFAULT_MIC_MODE,
          endOfTurnMs: next.endOfTurnMs ?? DEFAULT_END_OF_TURN_MS,
          turnCues: next.turnCues ?? DEFAULT_TURN_CUES,
          dynamicTurn: next.dynamicTurn ?? DEFAULT_DYNAMIC_TURN,
          fastAnswers: next.fastAnswers ?? DEFAULT_FAST_ANSWERS,
          keepCallAudio: next.keepCallAudio ?? DEFAULT_KEEP_CALL_AUDIO,
          voiceReactions: next.voiceReactions ?? DEFAULT_VOICE_REACTIONS,
          summarizeLongReplies: next.summarizeLongReplies ?? DEFAULT_SUMMARIZE_LONG_REPLIES,
        }),
      }).catch(() => undefined);
    });
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      unsubscribe();
    };
  }, [key]);
  return null;
}
