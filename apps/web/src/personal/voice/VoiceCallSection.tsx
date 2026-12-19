import { formatPause } from "@t3tools/shared/personal/voiceCall";
import { useGT } from "gt-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import { Button } from "~/components/ui/button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { useClientSettings } from "~/hooks/useSettings";
import { readAloudController } from "~/speech/readAloud";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "~/state/environments";
import { personalServerCandidates } from "../environmentRequest";
import {
  activeOutputDevice,
  clearEchoProfile,
  formatEchoProfile,
  measureOutputEcho,
  type OutputDeviceInfo,
  useEchoProfiles,
} from "./echoCalibration";
import {
  DEFAULT_DYNAMIC_TURN,
  DEFAULT_END_OF_TURN_MS,
  DEFAULT_FAST_ANSWERS,
  DEFAULT_KEEP_CALL_AUDIO,
  DEFAULT_MIC_MODE,
  DEFAULT_SPEAKER_LOCK,
  DEFAULT_SPEAKER_LOCK_SENSITIVITY,
  DEFAULT_SUMMARIZE_LONG_REPLIES,
  END_OF_TURN_CHOICES_MS,
  selectWaitingFeedback,
  setWaitingFeedback,
  SPEAKER_LOCK_SENSITIVITIES,
  type SpeakerLockSensitivity,
  type VoiceCallEngine,
  VOICE_CALL_ENGINES,
  type VoiceMicMode,
  VOICE_MIC_MODES,
  WAITING_FEEDBACK_MODES,
  type WaitingFeedbackMode,
  useVoiceCallSettings,
} from "./voiceCallSettings";
import { sendMuteShortcutLabel } from "./VoiceCall";
import { setCallPause, setMicMode } from "./voiceCallStore";
import {
  clearEnrolledVoiceprint,
  ENROLL_DURATION_MS,
  enrollVoiceprintAudio,
  recordVoiceprintAudio,
  refreshVoiceprintStatus,
  useVoiceprintStore,
} from "./voiceprintClient";

const VOICE_PREVIEW_ID = "voice-call-preview";

/** Settings › Personal › Voice calls: which voice layer the call button uses, and how patient it is. */
export function VoiceCallSection() {
  const gt = useGT();
  const engine = useVoiceCallSettings((settings) => settings.engine);
  const micMode = useVoiceCallSettings((settings) => settings.micMode ?? DEFAULT_MIC_MODE);
  const endOfTurnMs = useVoiceCallSettings(
    (settings) => settings.endOfTurnMs ?? DEFAULT_END_OF_TURN_MS,
  );
  const waitingFeedback = useVoiceCallSettings(selectWaitingFeedback);
  const dynamicTurn = useVoiceCallSettings(
    (settings) => settings.dynamicTurn ?? DEFAULT_DYNAMIC_TURN,
  );
  const fastAnswers = useVoiceCallSettings(
    (settings) => settings.fastAnswers ?? DEFAULT_FAST_ANSWERS,
  );
  const keepCallAudio = useVoiceCallSettings(
    (settings) => settings.keepCallAudio ?? DEFAULT_KEEP_CALL_AUDIO,
  );
  const summarizeLongReplies = useVoiceCallSettings(
    (settings) => settings.summarizeLongReplies ?? DEFAULT_SUMMARIZE_LONG_REPLIES,
  );
  const speakerLock = useVoiceCallSettings(
    (settings) => settings.speakerLock ?? DEFAULT_SPEAKER_LOCK,
  );
  const speakerLockSensitivity = useVoiceCallSettings(
    (settings) => settings.speakerLockSensitivity ?? DEFAULT_SPEAKER_LOCK_SENSITIVITY,
  );
  const primaryEnv = usePrimaryEnvironmentId();
  const connectedEnvs = useConnectedEnvironmentIds();
  const serverCandidatesKey = personalServerCandidates(primaryEnv, connectedEnvs).join("\n");
  const voiceprintServerId = useVoiceprintStore((state) => state.serverId);
  const voiceprintStatus = useVoiceprintStore((state) => state.status);
  const voiceprintError = useVoiceprintStore((state) => state.error);
  const [recordingVoiceprint, setRecordingVoiceprint] = useState(false);
  const [savingVoiceprint, setSavingVoiceprint] = useState(false);
  const [remainingSeconds, setRemainingSeconds] = useState(Math.ceil(ENROLL_DURATION_MS / 1000));
  const voiceprintAbortRef = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Fetch local voiceprint enrollment status from the fork server.
  useEffect(() => {
    if (serverCandidatesKey === "") return;
    const candidates = serverCandidatesKey.split("\n") as Array<NonNullable<typeof primaryEnv>>;
    void refreshVoiceprintStatus(candidates);
    return () => {
      voiceprintAbortRef.current?.abort();
    };
  }, [serverCandidatesKey]);

  const handleRecordVoiceprint = () => {
    if (recordingVoiceprint) {
      voiceprintAbortRef.current?.abort();
      return;
    }
    const targetServer = voiceprintServerId ?? primaryEnv ?? connectedEnvs[0] ?? null;
    if (targetServer === null) {
      useVoiceprintStore.setState({ error: gt`No connected server available to save voiceprint.` });
      return;
    }
    const controller = new AbortController();
    voiceprintAbortRef.current = controller;
    setRecordingVoiceprint(true);
    setRemainingSeconds(Math.ceil(ENROLL_DURATION_MS / 1000));
    useVoiceprintStore.setState({ error: null });
    void recordVoiceprintAudio({
      durationMs: ENROLL_DURATION_MS,
      onProgress: (sec) => setRemainingSeconds(sec),
      signal: controller.signal,
    })
      .then((pcm) => {
        setRecordingVoiceprint(false);
        setSavingVoiceprint(true);
        return enrollVoiceprintAudio(targetServer, pcm);
      })
      .then(() => {
        useVoiceCallSettings.setState({ speakerLock: true });
      })
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        useVoiceprintStore.setState({
          error:
            error instanceof Error ? error.message : gt`Could not record or save your voiceprint.`,
        });
      })
      .finally(() => {
        if (voiceprintAbortRef.current === controller) voiceprintAbortRef.current = null;
        setRecordingVoiceprint(false);
        setSavingVoiceprint(false);
      });
  };

  const handleClearVoiceprint = () => {
    const targetServer = voiceprintServerId ?? primaryEnv ?? connectedEnvs[0] ?? null;
    useVoiceCallSettings.setState({ speakerLock: false });
    if (targetServer === null) {
      useVoiceprintStore.setState({
        status: voiceprintStatus ? { ...voiceprintStatus, enrolled: false, sampleCount: 0 } : null,
        error: null,
      });
      return;
    }
    void clearEnrolledVoiceprint(targetServer).catch((error: unknown) => {
      useVoiceprintStore.setState({
        error: error instanceof Error ? error.message : gt`Could not clear voiceprint.`,
      });
    });
  };
  const readAloud = useClientSettings((settings) => settings.readAloud);
  const previewState = useSyncExternalStore(
    readAloudController.subscribe,
    readAloudController.getSnapshot,
  );
  const previewing = previewState.id === VOICE_PREVIEW_ID && previewState.status !== "error";
  const previewError = previewState.id === VOICE_PREVIEW_ID ? previewState.error : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Stop the voice preview if William leaves settings.
  useEffect(
    () => () => {
      if (readAloudController.getSnapshot().id === VOICE_PREVIEW_ID) readAloudController.stop();
    },
    [],
  );

  const [outputDevice, setOutputDevice] = useState<OutputDeviceInfo>({
    deviceId: "default",
    label: "",
  });
  const [checkingEcho, setCheckingEcho] = useState(false);
  const [echoError, setEchoError] = useState<string | null>(null);
  const echoAbortRef = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Resolve the browser's active output device label for this machine.
  useEffect(() => {
    let live = true;
    const refresh = () => {
      void activeOutputDevice().then((info) => {
        if (live) setOutputDevice(info);
      });
    };
    refresh();
    navigator.mediaDevices?.addEventListener?.("devicechange", refresh);
    return () => {
      live = false;
      echoAbortRef.current?.abort();
      navigator.mediaDevices?.removeEventListener?.("devicechange", refresh);
    };
  }, []);
  const storedEcho = useEchoProfiles((state) => state.profiles[outputDevice.deviceId] ?? null);

  const handleCheckEcho = () => {
    if (checkingEcho) {
      echoAbortRef.current?.abort();
      return;
    }
    const controller = new AbortController();
    echoAbortRef.current = controller;
    setCheckingEcho(true);
    setEchoError(null);
    void measureOutputEcho({ signal: controller.signal })
      .then((result) => {
        setOutputDevice({
          deviceId: result.stored.deviceId,
          label: result.stored.deviceLabel,
        });
      })
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setEchoError(
          error instanceof Error ? error.message : gt`Could not measure echo on this output.`,
        );
      })
      .finally(() => {
        if (echoAbortRef.current === controller) echoAbortRef.current = null;
        setCheckingEcho(false);
      });
  };

  const labels: Record<VoiceCallEngine, string> = {
    codex: gt`Codex subscription`,
    local: gt`On this computer`,
    openai: gt`OpenAI API key`,
  };
  const waitingFeedbackLabels: Record<WaitingFeedbackMode, string> = {
    off: gt`Off`,
    cues: gt`Quick cues`,
    reactions: gt`Smart replies`,
  };
  const waitingFeedbackDescriptions: Record<WaitingFeedbackMode, string> = {
    off: gt`Local voice only. Stay silent while waiting for the real reply. Shared with the phone.`,
    cues: gt`Local voice only. Plays short cached cues ("Got it", "Still working") while waiting, cut off as soon as the real reply starts. Shared with the phone.`,
    reactions: gt`Local voice only. Speaks one fast reaction only when a reply takes over 2 seconds, with no overlapping cues. Quick answers play directly. Applies from your next call. Shared with the phone.`,
  };
  const sensitivityLabels: Record<SpeakerLockSensitivity, string> = {
    relaxed: gt`Relaxed`,
    balanced: gt`Balanced`,
    strict: gt`Strict`,
  };
  const voiceprintEnrolled = voiceprintStatus?.enrolled === true;
  const micModeLabels: Record<VoiceMicMode, string> = {
    open: gt`Open mic`,
    "push-to-talk": gt`Push-to-talk`,
  };
  const sendMuteShortcut = sendMuteShortcutLabel();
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
        id="personal-voice-call-mic-mode"
        title={gt`Microphone mode`}
        description={gt`Open mic stays live until you mute. Push-to-talk starts muted: hold Space or the mic button to talk, release to send and mute. On desktop, press ${sendMuteShortcut} from any app during a call to Send & Mute (or unmute). Shared with the phone.`}
        control={
          <Select
            value={micMode}
            onValueChange={(next) => {
              if (VOICE_MIC_MODES.includes(next as VoiceMicMode)) setMicMode(next as VoiceMicMode);
            }}
          >
            <SelectTrigger size="sm" className="w-48 shrink-0" aria-label={gt`Microphone mode`}>
              <SelectValue>{micModeLabels[micMode]}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {VOICE_MIC_MODES.map((option) => (
                <SelectItem hideIndicator key={option} value={option}>
                  {micModeLabels[option]}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      <SettingsRow
        id="personal-voice-call-test-voice"
        title={gt`Test this voice`}
        description={
          previewError
            ? previewError
            : readAloud.provider === "off"
              ? gt`Choose a voice under Voice › Read aloud to preview it here.`
              : gt`Plays a short line in the chosen call voice at your current volume so you can check how it sounds before a call.`
        }
        control={
          <Button
            size="sm"
            variant="outline"
            disabled={readAloud.provider === "off"}
            onClick={() =>
              previewing
                ? readAloudController.stop()
                : void readAloudController.start(
                    VOICE_PREVIEW_ID,
                    gt`This is your voice call. Interrupt me whenever you want to jump in.`,
                    readAloud,
                  )
            }
          >
            {previewing ? gt`Stop` : gt`Test this voice`}
          </Button>
        }
      />
      <SettingsRow
        id="personal-voice-call-check-echo"
        title={gt`Check echo`}
        description={
          checkingEcho
            ? gt`Playing a short sweep and listening for your speakers… stay quiet for two seconds.`
            : echoError
              ? echoError
              : storedEcho !== null
                ? gt`Measured for ${storedEcho.deviceLabel || gt`default output`}: ${formatEchoProfile(storedEcho)}. Used as a warm start on this output and keeps adapting during calls.`
                : gt`Optional, per output (${outputDevice.label || gt`default output`}). Plays a 2-second sweep to measure speaker delay and echo loss so calls ignore their own voice from the first word.`
        }
        control={
          <div className="flex items-center gap-2 shrink-0">
            {storedEcho !== null && !checkingEcho && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => clearEchoProfile(outputDevice.deviceId)}
              >
                {gt`Clear`}
              </Button>
            )}
            <Button size="sm" variant="outline" onClick={handleCheckEcho}>
              {checkingEcho ? gt`Cancel` : storedEcho !== null ? gt`Check again` : gt`Check echo`}
            </Button>
          </div>
        }
      />
      <SettingsRow
        id="personal-voice-call-speaker-lock"
        title={gt`Only listen to my voice`}
        description={
          recordingVoiceprint
            ? gt`Recording your voice… ${remainingSeconds}s left. Speak naturally in your normal tone.`
            : savingVoiceprint
              ? gt`Extracting your local voiceprint…`
              : voiceprintError
                ? voiceprintError
                : voiceprintEnrolled
                  ? gt`Voiceprint saved locally (${voiceprintStatus.sampleCount} ${voiceprintStatus.sampleCount === 1 ? gt`sample` : gt`samples`}). Local voice calls silently ignore other voices in the room.`
                  : gt`Local voice only. Record ~15 seconds of your voice so calls ignore other people walking into the room. Stored only on this Mac.`
        }
        control={
          <div className="flex items-center gap-2 shrink-0">
            {voiceprintEnrolled && !recordingVoiceprint && !savingVoiceprint && (
              <Button size="sm" variant="ghost" onClick={handleClearVoiceprint}>
                {gt`Clear`}
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              disabled={savingVoiceprint}
              onClick={handleRecordVoiceprint}
            >
              {recordingVoiceprint
                ? gt`Cancel`
                : savingVoiceprint
                  ? gt`Saving…`
                  : voiceprintEnrolled
                    ? gt`Re-record`
                    : gt`Record my voice (~15 s)`}
            </Button>
            <Switch
              checked={speakerLock && voiceprintEnrolled}
              disabled={!voiceprintEnrolled}
              aria-label={gt`Only listen to my voice`}
              onCheckedChange={(enabled) => useVoiceCallSettings.setState({ speakerLock: enabled })}
            />
          </div>
        }
      />
      <SettingsRow
        id="personal-voice-call-speaker-lock-sensitivity"
        title={gt`Sensitivity`}
        description={gt`How strictly local voiceprint lock filters other voices. Balanced is recommended; Relaxed avoids missing quiet turns; Strict rejects even similar adult voices.`}
        control={
          <Select
            value={speakerLockSensitivity}
            onValueChange={(next) => {
              if (SPEAKER_LOCK_SENSITIVITIES.includes(next as SpeakerLockSensitivity))
                useVoiceCallSettings.setState({
                  speakerLockSensitivity: next as SpeakerLockSensitivity,
                });
            }}
          >
            <SelectTrigger size="sm" className="w-48 shrink-0" aria-label={gt`Sensitivity`}>
              <SelectValue>{sensitivityLabels[speakerLockSensitivity]}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {SPEAKER_LOCK_SENSITIVITIES.map((option) => (
                <SelectItem hideIndicator key={option} value={option}>
                  {sensitivityLabels[option]}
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
        id="personal-voice-call-waiting-feedback"
        title={gt`Waiting feedback`}
        description={waitingFeedbackDescriptions[waitingFeedback]}
        control={
          <ToggleGroup
            aria-label={gt`Waiting feedback`}
            variant="segmented"
            className="shrink-0"
            value={[waitingFeedback]}
            onValueChange={(next) => {
              const selected = WAITING_FEEDBACK_MODES.find((mode) => mode === next[0]);
              if (selected !== undefined) setWaitingFeedback(selected);
            }}
          >
            {WAITING_FEEDBACK_MODES.map((mode) => (
              <Toggle key={mode} value={mode}>
                {waitingFeedbackLabels[mode]}
              </Toggle>
            ))}
          </ToggleGroup>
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
