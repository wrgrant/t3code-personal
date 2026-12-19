import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  formatPause,
  PAUSE_CHOICES_MS,
  VOICE_CALL_ENGINES,
  type VoiceCallEngine,
} from "@t3tools/shared/personal/voiceCall";
import {
  WAITING_FEEDBACK_MODES,
  type WaitingFeedbackMode,
} from "@t3tools/shared/personal/voiceSettings";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { View } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRow } from "../../components/ui/ListRow";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { ReadAloudSection } from "../../features/settings/ReadAloudSection";
import { SettingsScreen } from "../../features/settings/components/SettingsScreen";
import { SettingsSection } from "../../features/settings/components/SettingsSection";
import { SettingsSwitchRow } from "../../features/settings/components/SettingsSwitchRow";
import { connectedEnvironmentIdsAtom } from "../../state/presentation";
import { requestEnvironmentRoute } from "../environmentRoute";
import {
  setVoiceCallDynamicTurn,
  setVoiceCallEngine,
  setVoiceCallFastAnswers,
  setVoiceCallMicMode,
  setVoiceCallPause,
  setVoiceCallSummarizeLongReplies,
  setVoiceCallWaitingFeedback,
  useVoiceCall,
} from "../voiceCall/voiceCallStore";
import { useVoiceSettingsShared, useVoiceSettingsSync } from "./voiceSettingsSync";

const RECALL_ROUTE = "/api/personal/memory-recall";
const DEFAULTS_ROUTE = "/api/personal/thread-tools/defaults";

/** Where each engine runs, shown beside its name so cloud and local can't be confused. */
const ENGINE_PLACE: Record<VoiceCallEngine, "cloud" | "local"> = {
  codex: "cloud",
  local: "local",
  openai: "cloud",
};

/**
 * Settings › Personal on the phone: the desktop page at phone width. Voice calls first (the
 * engine, read aloud, the pause), then the fork's other server-backed settings. Everything here
 * is the fork server's copy, so a change on the phone or the desktop shows on both.
 */
export function PersonalSettingsScreen() {
  const gt = useGT();
  const connected = useAtomValue(connectedEnvironmentIdsAtom);
  useVoiceSettingsSync();
  return (
    <SettingsScreen
      title={gt({ context: "settings page of T3 Personal's own settings" })`Personal`}
    >
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1 bg-screen"
        contentContainerClassName="gap-6 px-5 pt-4 pb-10"
      >
        <VoiceCallSection />
        <ReadAloudSection />
        <ServerSettings candidates={[...connected]} />
      </ScrollView>
    </SettingsScreen>
  );
}

function VoiceCallSection() {
  const gt = useGT();
  const engine = useVoiceCall((state) => state.engine);
  const micMode = useVoiceCall((state) => state.micMode);
  const pauseMs = useVoiceCall((state) => state.pauseMs);
  const dynamicTurn = useVoiceCall((state) => state.dynamicTurn);
  const fastAnswers = useVoiceCall((state) => state.fastAnswers);
  const summarizeLongReplies = useVoiceCall((state) => state.summarizeLongReplies);
  const waitingFeedback = useVoiceCall((state) => state.waitingFeedback);
  const shared = useVoiceSettingsShared();
  const labels: Record<VoiceCallEngine, string> = {
    codex: gt`Codex subscription`,
    local: gt`On the Mac`,
    openai: gt`OpenAI API key`,
  };
  const details: Record<VoiceCallEngine, string> = {
    codex: gt`Cloud · Codex sign-in, no key`,
    local: gt`Local · on the Mac, free and private`,
    openai: gt`Cloud · OpenAI key, billed`,
  };
  const waitingFeedbackLabels: Record<WaitingFeedbackMode, string> = {
    off: gt`Off`,
    cues: gt`Quick cues`,
    reactions: gt`Smart replies`,
  };
  const waitingFeedbackDetails: Record<WaitingFeedbackMode, string> = {
    off: gt`Stay silent while waiting for the real reply`,
    cues: gt`Short cached cues ("Got it", "Still working") on local calls`,
    reactions: gt`Fast spoken reaction only when a reply takes over 2 s`,
  };
  const place = ENGINE_PLACE[engine] === "cloud" ? gt`Cloud` : gt`Local`;
  return (
    <>
      <SettingsSection
        title={gt`Voice calls · ${place}`}
        footer={
          shared
            ? gt`Shared with the desktop.`
            : gt`Saved on this phone only: the server can't share it yet.`
        }
      >
        {VOICE_CALL_ENGINES.map((option, index) => (
          <ListChoiceRow
            key={option}
            label={labels[option]}
            description={details[option]}
            selected={engine === option}
            separated={index > 0}
            onPress={() => setVoiceCallEngine(option)}
          />
        ))}
      </SettingsSection>
      <SettingsSection
        title={gt`Microphone`}
        footer={
          micMode === "push-to-talk"
            ? gt`Calls start muted. Press and hold the mic button to talk; release to send and mute.`
            : gt`Open mic stays live until you mute. Turn on Push-to-talk to hold the mic button while speaking.`
        }
      >
        <SettingsSwitchRow
          label={gt`Push-to-talk`}
          value={micMode === "push-to-talk"}
          onValueChange={(on) => setVoiceCallMicMode(on ? "push-to-talk" : "open")}
        />
      </SettingsSection>
      <SettingsSection
        title={gt`Pause before sending`}
        footer={
          dynamicTurn
            ? gt`Dynamic sends a finished sentence after half a second and waits the whole pause when you trail off ("um", "and"). The pause is the longest it waits.`
            : gt`How long you can pause before the call sends what you said.`
        }
      >
        <ListRow
          label={gt`Pause`}
          detail={formatPause(pauseMs)}
          onPress={() =>
            void Dialog.choose(
              gt`Pause before sending`,
              PAUSE_CHOICES_MS.map((ms) => ({
                text: ms === pauseMs ? `${formatPause(ms)} ✓` : formatPause(ms),
                onPress: () => setVoiceCallPause(ms),
              })),
            )
          }
        />
        <SettingsSwitchRow
          label={gt`Dynamic`}
          value={dynamicTurn}
          onValueChange={setVoiceCallDynamicTurn}
        />
      </SettingsSection>
      <SettingsSection
        title={gt`Replies`}
        footer={gt`Fast answers run spoken turns at low reasoning effort first while bigger work continues at normal effort. Summarize long replies reads a 2–4 sentence summary of long or code-heavy replies. Applies from your next call.`}
      >
        <SettingsSwitchRow
          label={gt`Fast answers`}
          value={fastAnswers}
          onValueChange={setVoiceCallFastAnswers}
        />
        <SettingsSwitchRow
          label={gt`Summarize long replies`}
          value={summarizeLongReplies}
          onValueChange={setVoiceCallSummarizeLongReplies}
        />
      </SettingsSection>
      <SettingsSection
        title={gt`Waiting feedback`}
        footer={gt`Local voice only. Applies from your next call. Shared with the desktop.`}
      >
        {WAITING_FEEDBACK_MODES.map((mode, index) => (
          <ListChoiceRow
            key={mode}
            label={waitingFeedbackLabels[mode]}
            description={waitingFeedbackDetails[mode]}
            selected={waitingFeedback === mode}
            separated={index > 0}
            onPress={() => setVoiceCallWaitingFeedback(mode)}
          />
        ))}
      </SettingsSection>
    </>
  );
}

interface RecallSettings {
  readonly enabled: boolean;
  readonly threshold: number;
  readonly threadThreshold: number;
  readonly daemonUp: boolean;
}

interface DefaultTool {
  readonly id: string;
  readonly label: string;
  readonly on: boolean;
  readonly fixed: boolean;
  readonly usedBy: ReadonlyArray<{ readonly threadId: string; readonly running: boolean }>;
}

/** Memory recall and Default tools: read from the first server that has them, written back there. */
function ServerSettings(props: { readonly candidates: ReadonlyArray<EnvironmentId> }) {
  const gt = useGT();
  const key = props.candidates.join("\n");
  const [server, setServer] = useState<EnvironmentId | null>(null);
  const [recall, setRecall] = useState<RecallSettings | null>(null);
  const [tools, setTools] = useState<ReadonlyArray<DefaultTool> | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the fork server's settings when the page shows
  useEffect(() => {
    let live = true;
    void (async () => {
      for (const environmentId of key === "" ? [] : (key.split("\n") as EnvironmentId[])) {
        try {
          const body = (await requestEnvironmentRoute(
            environmentId,
            RECALL_ROUTE,
          )) as RecallSettings;
          if (!live) return;
          setServer(environmentId);
          setRecall(body);
          const defaults = (await requestEnvironmentRoute(environmentId, DEFAULTS_ROUTE).catch(
            () => null,
          )) as { servers?: ReadonlyArray<DefaultTool> } | null;
          if (live) setTools(defaults?.servers ?? null);
          return;
        } catch {
          // Not a fork server, or offline: try the next.
        }
      }
    })();
    return () => {
      live = false;
    };
  }, [key]);

  if (server === null) return null;
  const saveRecall = (patch: Partial<RecallSettings>) =>
    void requestEnvironmentRoute(server, RECALL_ROUTE, {
      method: "POST",
      body: JSON.stringify(patch),
    }).then(
      (body) => setRecall(body as RecallSettings),
      () => undefined,
    );
  // Turning a server off keeps it on for the open threads using it, as the desktop offers first.
  const saveTool = (tool: DefaultTool, on: boolean) =>
    void requestEnvironmentRoute(server, DEFAULTS_ROUTE, {
      method: "POST",
      body: JSON.stringify({
        defaults: { [tool.id]: on ? "on" : "off" },
        keepOn: on ? [] : tool.usedBy.filter((use) => !use.running).map((use) => use.threadId),
      }),
    }).then(
      (body) => setTools((body as { servers?: ReadonlyArray<DefaultTool> }).servers ?? tools),
      () => undefined,
    );
  return (
    <>
      {recall ? (
        <SettingsSection
          title={gt`Memory recall`}
          footer={
            recall.daemonUp
              ? gt`A new thread's first message carries the notes, threads and items it's about. Lifts: note ${{ note: recall.threshold }}, thread ${{ thread: recall.threadThreshold }} (desktop).`
              : gt`vault-search isn't answering on the server's machine, so nothing is recalled.`
          }
        >
          <SettingsSwitchRow
            label={gt`First-message recall`}
            value={recall.enabled}
            onValueChange={(enabled) => saveRecall({ enabled })}
          />
        </SettingsSection>
      ) : null}
      {tools && tools.length > 0 ? (
        <SettingsSection
          title={gt`Default tools`}
          footer={gt`What every new thread starts with. Off keeps it on for open threads using it.`}
        >
          <View>
            {tools.map((tool) => (
              <SettingsSwitchRow
                key={tool.id}
                label={tool.label}
                disabled={tool.fixed}
                value={tool.on}
                onValueChange={(on) => saveTool(tool, on)}
              />
            ))}
          </View>
        </SettingsSection>
      ) : null}
    </>
  );
}
