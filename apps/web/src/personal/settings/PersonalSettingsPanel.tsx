import { useGT } from "gt-react";

import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "~/components/settings/settingsLayout";
import { Switch } from "~/components/ui/switch";
import { useShowAgentWakeTimes } from "../agents/agentWakesStore";
import { useComposerVimStore } from "../composerVim/composerVimStore";
import { useDictationButtonStore } from "../composerRow/dictationButtonStore";
import { MemoryRecallSection } from "../memoryRecall/MemoryRecallSection";
import { DefaultToolsSection } from "../threadTools/DefaultToolsSection";
import { VoiceCallSection } from "../voice/VoiceCallSection";
import { WatchPressureSection } from "../watch/WatchPressureSection";
import { WorkerModelClassesSection } from "../workerModelClasses/WorkerModelClassesSection";

/** Settings › Personal: the fork's own settings. */
export function PersonalSettingsPanel() {
  const gt = useGT();
  const vim = useComposerVimStore((state) => state.enabled);
  const dictation = useDictationButtonStore((state) => state.show);
  const wakeTimes = useShowAgentWakeTimes((state) => state.showAgentWakeTimes);
  return (
    <SettingsPageContainer>
      <WorkerModelClassesSection />
      <DefaultToolsSection />
      <MemoryRecallSection />
      <SettingsSection id="personal-composer" title={gt`Composer`}>
        <SettingsRow
          id="personal-composer-vim"
          devicePreference
          title={gt`Vim mode`}
          description={gt`Esc for normal mode; i, a, A, I or o to type. Saved in this window.`}
          control={
            <Switch
              checked={vim}
              aria-label={gt`Composer vim mode`}
              onCheckedChange={(enabled) => useComposerVimStore.setState({ enabled })}
            />
          }
        />
        <SettingsRow
          id="personal-composer-dictation"
          devicePreference
          title={gt`Show dictation button`}
          description={gt`The mic beside Send, and its shortcut. Saved in this window.`}
          control={
            <Switch
              checked={dictation}
              aria-label={gt`Show dictation button`}
              onCheckedChange={(show) => useDictationButtonStore.setState({ show })}
            />
          }
        />
      </SettingsSection>
      <SettingsSection id="personal-agents" title={gt`Agents shelf`}>
        <SettingsRow
          id="personal-agent-wake-times"
          devicePreference
          title={gt`Agent wake times`}
          description={gt`Experimental. Always show each agent's next wake, or when it last ran. Off keeps the shelf quiet. Saved in this window.`}
          control={
            <Switch
              checked={wakeTimes}
              aria-label={gt`Agent wake times`}
              onCheckedChange={(showAgentWakeTimes) =>
                useShowAgentWakeTimes.setState({ showAgentWakeTimes })
              }
            />
          }
        />
      </SettingsSection>
      <WatchPressureSection />
      <VoiceCallSection />
    </SettingsPageContainer>
  );
}
