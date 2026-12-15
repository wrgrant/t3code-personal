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
import {
  DEFAULT_END_OF_TURN_MS,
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
  const labels: Record<VoiceCallEngine, string> = {
    codex: gt`Codex subscription`,
    local: gt`On this computer`,
    openai: gt`OpenAI API key`,
  };
  return (
    <SettingsSection id="personal-voice-call" title={gt`Voice calls`}>
      <SettingsRow
        id="personal-voice-call-engine"
        devicePreference
        title={gt`Voice`}
        description={gt`Codex subscription uses your Codex sign-in, no key. On this computer is free and private: Parakeet hears you, Kokoro speaks (install it under Voice › Read aloud). OpenAI API key uses the OpenAI key under Voice and is billed. Saved in this window.`}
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
        devicePreference
        title={gt`Pause before sending`}
        description={gt`How long you can pause mid-thought before the call sends what you said. Longer waits through a pause to think; shorter answers faster. During a call, change it from the call bar; it applies from your next turn.`}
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
    </SettingsSection>
  );
}
