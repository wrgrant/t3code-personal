import { formatPause } from "@t3tools/shared/personal/voiceCall";
import { useGT } from "gt-react";

import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import {
  DEFAULT_DYNAMIC_TURN,
  DEFAULT_END_OF_TURN_MS,
  DEFAULT_FAST_ANSWERS,
  DEFAULT_KEEP_CALL_AUDIO,
  DEFAULT_SUMMARIZE_LONG_REPLIES,
  DEFAULT_TURN_CUES,
  DEFAULT_VOICE_REACTIONS,
  END_OF_TURN_CHOICES_MS,
  type VoiceCallEngine,
  VOICE_CALL_ENGINES,
  useVoiceCallSettings,
} from "./voiceCallSettings";
import { setCallPause } from "./voiceCallStore";

/** Settings › Personal › Voice calls: which voice layer the call button uses, and how patient it is. */
export function VoiceCallSection() {
  const gt = useGT();
  const engine = useVoiceCallSettings((settings) => settings.engine);
  const endOfTurnMs = useVoiceCallSettings(
    (settings) => settings.endOfTurnMs ?? DEFAULT_END_OF_TURN_MS,
  );
  const turnCues = useVoiceCallSettings((settings) => settings.turnCues ?? DEFAULT_TURN_CUES);
  const dynamicTurn = useVoiceCallSettings(
    (settings) => settings.dynamicTurn ?? DEFAULT_DYNAMIC_TURN,
  );
  const fastAnswers = useVoiceCallSettings(
    (settings) => settings.fastAnswers ?? DEFAULT_FAST_ANSWERS,
  );
  const keepCallAudio = useVoiceCallSettings(
    (settings) => settings.keepCallAudio ?? DEFAULT_KEEP_CALL_AUDIO,
  );
  const voiceReactions = useVoiceCallSettings(
    (settings) => settings.voiceReactions ?? DEFAULT_VOICE_REACTIONS,
  );
  const summarizeLongReplies = useVoiceCallSettings(
    (settings) => settings.summarizeLongReplies ?? DEFAULT_SUMMARIZE_LONG_REPLIES,
  );
  const labels: Record<VoiceCallEngine, string> = {
    codex: gt`Codex subscription`,
    local: gt`On this computer`,
    openai: gt`OpenAI API key`,
  };
  return (
    <SettingsSection id="personal-voice-call" title={gt`Voice calls`}>
      <SettingsRow
        id="personal-voice-call-engine"
        title={gt`Voice`}
        description={gt`Codex subscription uses your Codex sign-in, no key. On this computer is free and private: Parakeet hears you, Kokoro speaks (install it under Voice › Read aloud). OpenAI API key uses the OpenAI key under Voice and is billed. Shared with the phone.`}
        control={
          <Select
            value={engine}
            onValueChange={(next) => {
              if (VOICE_CALL_ENGINES.includes(next as VoiceCallEngine))
                useVoiceCallSettings.setState({ engine: next as VoiceCallEngine });
            }}
          >
            <SelectTrigger size="sm" className="w-48 shrink-0" aria-label={gt`Voice`}>
              <SelectValue>{labels[engine]}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {VOICE_CALL_ENGINES.map((option) => (
                <SelectItem hideIndicator key={option} value={option}>
                  {labels[option]}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      <SettingsRow
        id="personal-voice-call-end-of-turn"
        title={gt`Pause before sending`}
        description={gt`How long you can pause mid-thought before the call sends what you said. Longer waits through a pause to think; shorter answers faster. With Dynamic on, it's the longest the call waits. During a call, change it from the call bar; it applies from your next turn.`}
        control={
          <Select
            value={String(endOfTurnMs)}
            onValueChange={(next) => {
              const ms = Number(next);
              if (END_OF_TURN_CHOICES_MS.includes(ms)) void setCallPause(ms);
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-48 shrink-0"
              aria-label={gt`Pause before sending`}
            >
              <SelectValue>{formatPause(endOfTurnMs)}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {END_OF_TURN_CHOICES_MS.map((option) => (
                <SelectItem hideIndicator key={option} value={String(option)}>
                  {formatPause(option)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      <SettingsRow
        id="personal-voice-call-dynamic-turn"
        title={gt`Dynamic`}
        description={gt`Sends a finished sentence after half a second, and waits the whole pause when you trail off ("um", "and", "I want you to"). Off, every turn waits the whole pause. Applies from your next call. Shared with the phone.`}
        control={
          <Switch
            checked={dynamicTurn}
            aria-label={gt`Dynamic`}
            onCheckedChange={(enabled) => useVoiceCallSettings.setState({ dynamicTurn: enabled })}
          />
        }
      />
      <SettingsRow
        id="personal-voice-call-fast-answers"
        title={gt`Fast answers`}
        description={gt`On a call, your turns run on the thread's model at low reasoning effort and the answer is spoken first. Bigger work (changes, messages to people, deeper research) carries on at the thread's usual effort with the usual approvals, and its outcome is read out when ready. Typed messages are unchanged. Applies from your next call. Shared with the phone.`}
        control={
          <Switch
            checked={fastAnswers}
            aria-label={gt`Fast answers`}
            onCheckedChange={(enabled) => useVoiceCallSettings.setState({ fastAnswers: enabled })}
          />
        }
      />
      <SettingsRow
        id="personal-voice-call-summarize-long-replies"
        title={gt`Summarize long replies`}
        description={gt`Replies over about 80 words or full of code, tables or file paths are spoken as a 2–4 sentence summary instead of read verbatim. The written reply in the thread is unchanged. Applies from your next call. Shared with the phone.`}
        control={
          <Switch
            checked={summarizeLongReplies}
            aria-label={gt`Summarize long replies`}
            onCheckedChange={(enabled) =>
              useVoiceCallSettings.setState({ summarizeLongReplies: enabled })
            }
          />
        }
      />
      <SettingsRow
        id="personal-voice-call-reactions"
        title={gt`Voice reactions`}
        description={gt`Local voice only. Fills long waits: when the agent hasn't started answering 2 seconds after you finish, Claude Haiku, on your Claude sign-in, says one short line showing it heard you ("Got it, asking about the build"). A quick answer plays with no reaction. It never answers or promises results, and your words still go to the agent exactly as said. Applies from your next call. Shared with the phone.`}
        control={
          <Switch
            checked={voiceReactions}
            aria-label={gt`Voice reactions`}
            onCheckedChange={(enabled) =>
              useVoiceCallSettings.setState({ voiceReactions: enabled })
            }
          />
        }
      />
      <SettingsRow
        id="personal-voice-call-turn-cues"
        title={gt`Turn cues`}
        description={gt`Experimental, local voice only. A short "Got it" when your turn is taken and no reply has started, and one "One moment" after ten quiet seconds while the agent works. Real replies cut them off. Shared with the phone.`}
        control={
          <Switch
            checked={turnCues}
            aria-label={gt`Turn cues`}
            onCheckedChange={(enabled) => useVoiceCallSettings.setState({ turnCues: enabled })}
          />
        }
      />
      <SettingsRow
        id="personal-voice-call-keep-audio"
        title={gt`Keep call audio for tuning`}
        description={gt`Your side of each call is kept on this computer, never synced or uploaded, to tune when a call decides you've finished. Up to 5 GB; the oldest calls are deleted first. Applies from your next call. Shared with the phone.`}
        control={
          <Switch
            checked={keepCallAudio}
            aria-label={gt`Keep call audio for tuning`}
            onCheckedChange={(enabled) => useVoiceCallSettings.setState({ keepCallAudio: enabled })}
          />
        }
      />
    </SettingsSection>
  );
}
