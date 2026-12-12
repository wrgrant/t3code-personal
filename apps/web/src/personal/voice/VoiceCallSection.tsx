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
  type VoiceCallEngine,
  VOICE_CALL_ENGINES,
  useVoiceCallSettings,
} from "./voiceCallSettings";

/** Settings › Personal › Voice calls: which voice layer the composer's call button uses. */
export function VoiceCallSection() {
  const gt = useGT();
  const engine = useVoiceCallSettings((settings) => settings.engine);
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
    </SettingsSection>
  );
}
