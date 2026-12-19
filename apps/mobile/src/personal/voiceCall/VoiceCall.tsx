import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import {
  type CallStatus,
  callStatus,
  cutOffEngine,
  formatCallTime,
  type VoiceCallEngine,
} from "@t3tools/shared/personal/voiceCall";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import {
  AccessibilityInfo,
  ActionSheetIOS,
  Animated,
  Easing,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  Switch,
  View,
} from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import {
  continueOnLocal,
  dismissCall,
  endTurn,
  flushAndMute,
  hangUp,
  reconnect,
  type PhoneCallState,
  setLabelTurns,
  setMuted,
  setVoiceCallEngine,
  setVoiceCallMicMode,
  skipSpeech,
  startCall,
  toggleMute,
  useVoiceCall,
} from "./voiceCallStore";

/**
 * The phone's call controls, mounted in `ThreadComposer`: `VoiceCallButton` beside the mic starts
 * a call (long-press picks the engine); `VoiceCallBar` above the composer shows the live call.
 */

const sameThread = (a: ScopedThreadRef | null, environmentId: EnvironmentId, threadId: ThreadId) =>
  a !== null && a.environmentId === environmentId && a.threadId === threadId;

function useNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the wall clock changes without any client event
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

function useEngineLabels(): Record<VoiceCallEngine, string> {
  const gt = useGT();
  return {
    codex: gt`Codex subscription`,
    local: gt`On the Mac (Parakeet and Kokoro)`,
    openai: gt`OpenAI API key`,
  };
}

function useStatusLabel() {
  const gt = useGT();
  return (status: CallStatus): string => {
    switch (status) {
      case "connecting":
        return gt`Connecting`;
      case "speaking":
        return gt`Speaking`;
      case "listening":
        return gt`Listening`;
      case "your-turn":
        return gt`Your answer`;
      case "working":
        return gt`Agent working`;
      case "muted":
        return gt`Muted`;
    }
  };
}

const STATUS_DOT: Record<CallStatus, string> = {
  connecting: "bg-foreground-muted",
  speaking: "bg-sky-500",
  listening: "bg-emerald-500",
  "your-turn": "bg-amber-500",
  working: "bg-sky-500",
  muted: "bg-foreground-muted",
};

/** States that move: the voice speaking, the agent at work, a request waiting, connecting. */
const PULSING: ReadonlySet<CallStatus> = new Set([
  "speaking",
  "working",
  "your-turn",
  "connecting",
]);

/**
 * Who has the floor, as one fixed-size dot so the bar never changes width: steady green while it
 * listens, a slow pulse while the voice speaks, the agent works or a request waits. Still when the
 * system asks for reduced motion. The label is spoken by VoiceOver, never shown.
 */
function StatusMark(props: { readonly status: CallStatus }) {
  const [opacity] = useState(() => new Animated.Value(1));
  const pulsing = PULSING.has(props.status);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the pulse is an animation the status starts and stops
  useEffect(() => {
    let loop: Animated.CompositeAnimation | null = null;
    let cancelled = false;
    opacity.setValue(1);
    if (!pulsing) return;
    void AccessibilityInfo.isReduceMotionEnabled().then((reduced) => {
      if (cancelled || reduced) return;
      const half = props.status === "working" ? 900 : 550;
      loop = Animated.loop(
        Animated.sequence([
          Animated.timing(opacity, {
            toValue: 0.35,
            duration: half,
            easing: Easing.inOut(Easing.quad),
            useNativeDriver: true,
          }),
          Animated.timing(opacity, {
            toValue: 1,
            duration: half,
            easing: Easing.inOut(Easing.quad),
            useNativeDriver: true,
          }),
        ]),
      );
      loop.start();
    });
    return () => {
      cancelled = true;
      loop?.stop();
    };
  }, [opacity, pulsing, props.status]);
  return (
    <View className="size-3 items-center justify-center">
      <Animated.View style={{ opacity }}>
        <View
          className={cn(
            "size-2.5 rounded-full",
            props.status === "working" ? "border-2 border-sky-500" : STATUS_DOT[props.status],
          )}
        />
      </Animated.View>
    </View>
  );
}

/** Long-press on the call button: which voice the next call uses. */
function chooseEngine(
  labels: Record<VoiceCallEngine, string>,
  words: { readonly title: string; readonly cancel: string },
  current: VoiceCallEngine,
) {
  const engines: ReadonlyArray<VoiceCallEngine> = ["codex", "local", "openai"];
  if (Platform.OS !== "ios") return;
  ActionSheetIOS.showActionSheetWithOptions(
    {
      title: words.title,
      options: [...engines.map((engine) => labels[engine]), words.cancel],
      cancelButtonIndex: engines.length,
      destructiveButtonIndex: undefined,
      userInterfaceStyle: undefined,
    },
    (index) => {
      const engine = engines[index];
      if (engine !== undefined && engine !== current) setVoiceCallEngine(engine);
    },
  );
}

/**
 * Whether the composer shows upstream's dictation (mic) button. William dictates with Wispr Flow
 * or calls the thread, so fork builds hide it; the call button stays (README: mobileVoiceCall).
 */
export const SHOW_DICTATION = false;

/** The composer's call button: starts a call on this thread (the bar hangs up). */
export function VoiceCallButton(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly hidden?: boolean;
  readonly size?: "regular" | "large";
}) {
  const gt = useGT();
  const labels = useEngineLabels();
  const phase = useVoiceCall((state) => state.phase);
  const engine = useVoiceCall((state) => state.engine);
  const callThread = useVoiceCall((state) => state.threadRef);
  if (props.hidden === true) return null;
  const onThisThread =
    (phase === "connecting" || phase === "live") &&
    sameThread(callThread, props.environmentId, props.threadId);
  // On this thread's call the bar above the composer holds hang-up; one control is enough.
  if (onThisThread) return null;
  const busy = phase === "connecting" || phase === "live";
  const iconSize = props.size === "large" ? 24 : 20;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={busy ? gt`On a call in another thread` : gt`Call this thread`}
      accessibilityHint={gt`Long-press to choose the voice`}
      disabled={busy}
      className="size-[44px] shrink-0 items-center justify-center active:opacity-70"
      style={{ opacity: busy ? 0.4 : 1 }}
      onPress={() =>
        void startCall(
          { environmentId: props.environmentId, threadId: props.threadId },
          props.title,
        )
      }
      onLongPress={() => chooseEngine(labels, { title: gt`Voice`, cancel: gt`Cancel` }, engine)}
      testID="voice-call-button"
    >
      <SymbolView
        name={{ ios: "phone", android: "smartphone" }}
        size={iconSize}
        tintColorClassName="accent-icon"
        type="monochrome"
      />
    </Pressable>
  );
}

type AppSymbolName = Parameters<typeof SymbolView>[0]["name"];

/** Where the call's audio goes, from the route's `portType:portName` list: a symbol and its name. */
function useRoute() {
  const gt = useGT();
  return (
    state: PhoneCallState,
  ): { readonly symbol: AppSymbolName; readonly name: string } | null => {
    const output = state.route?.output ?? "";
    if (output.includes("CarAudio"))
      return { symbol: { ios: "car.fill", android: "smartphone" }, name: gt`CarPlay` };
    if (output.includes("Bluetooth"))
      return {
        symbol: { ios: "headphones", android: "smartphone" },
        name: output.split(":").at(1)?.split(",")[0] ?? gt`Bluetooth`,
      };
    if (output.includes("Speaker"))
      return { symbol: { ios: "speaker.wave.2.fill", android: "smartphone" }, name: gt`Speaker` };
    if (output.includes("Receiver"))
      return { symbol: { ios: "iphone", android: "smartphone" }, name: gt`Phone` };
    return null;
  };
}

/**
 * The live call above the composer. Its one job: show who has the floor and keep mute and hang up
 * one tap away, at a width that never changes. A dot for who has the floor, the time, where the
 * audio goes, mute and hang up; the dot opens the transcript.
 */
export function VoiceCallBar(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const state = useVoiceCall((current) => current);
  const label = useStatusLabel();
  const labels = useEngineLabels();
  const routeOf = useRoute();
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const active = state.phase === "connecting" || state.phase === "live";
  const now = useNow(active);
  if (state.phase === "idle" || !sameThread(state.threadRef, props.environmentId, props.threadId))
    return null;

  const cutOff = cutOffEngine(state);
  if (cutOff !== null) {
    // Cut off by a limit or an error: say so plainly, and offer the same call on the Mac's voice.
    return (
      <View
        className="mb-2 items-center gap-2 self-center rounded-2xl bg-subtle-strong px-4 py-2"
        testID="voice-call-bar-cut-off"
      >
        <Text accessibilityRole="alert" className="text-center text-sm text-foreground">
          {cutOff === "codex"
            ? gt`Codex voice cut off. The thread is untouched.`
            : gt`OpenAI voice cut off. The thread is untouched.`}
        </Text>
        <View className="flex-row items-center gap-4">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Continue the call on the Mac's voice`}
            onPress={() => void continueOnLocal()}
            testID="voice-call-continue-local"
          >
            <Text className="text-sm font-semibold text-primary">{gt`Continue on the Mac`}</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Dismiss`}
            onPress={dismissCall}
          >
            <SymbolView
              name="xmark"
              size={14}
              tintColorClassName="accent-icon-muted"
              type="monochrome"
            />
          </Pressable>
        </View>
      </View>
    );
  }

  if (state.phase === "live" && state.link !== "up") {
    // The voice connection dropped under a live call; the server holds his words meanwhile.
    const dropped = state.link === "dropped";
    return (
      <View
        className="mb-2 items-center gap-2 self-center rounded-2xl bg-subtle-strong px-4 py-2"
        testID="voice-call-bar-dropped"
      >
        <Text
          accessibilityRole={dropped ? "alert" : undefined}
          className="text-center text-sm text-foreground"
        >
          {dropped ? gt`Voice connection dropped` : gt`Reconnecting voice…`}
        </Text>
        <View className="flex-row items-center gap-4">
          {dropped ? (
            <>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Reconnect the voice`}
                onPress={() => void reconnect()}
                testID="voice-call-reconnect"
              >
                <Text className="text-sm font-semibold text-primary">{gt`Reconnect`}</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Switch to the Mac's voice`}
                onPress={() => void continueOnLocal()}
                testID="voice-call-switch-local"
              >
                <Text className="text-sm font-semibold text-primary">{gt`Switch to local voice`}</Text>
              </Pressable>
            </>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Hang up`}
            onPress={() => void hangUp()}
          >
            <Text className="text-sm font-semibold text-danger">{gt`Hang up`}</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  if (state.phase === "ended") {
    const message =
      state.error === null
        ? gt`Call ended`
        : state.error.kind === "microphone"
          ? gt`Microphone access is off for T3 Personal.`
          : state.error.kind === "server"
            ? state.error.message
            : gt`The call couldn't start.`;
    return (
      <View
        className="mb-2 flex-row items-center gap-2 self-center rounded-full bg-subtle-strong px-4 py-2"
        testID="voice-call-bar-ended"
      >
        <Text
          accessibilityRole={state.error === null ? undefined : "alert"}
          className={cn("text-sm", state.error === null ? "text-foreground-muted" : "text-danger")}
        >
          {message}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Dismiss`}
          onPress={dismissCall}
        >
          <SymbolView
            name="xmark"
            size={14}
            tintColorClassName="accent-icon-muted"
            type="monochrome"
          />
        </Pressable>
      </View>
    );
  }

  const status = callStatus(state, now);
  const elapsed = state.startedAt === null ? 0 : now - state.startedAt;
  const route = routeOf(state);
  const isPtt = state.micMode === "push-to-talk";
  const pttTalking = isPtt && state.phase === "live" && !state.muted;
  const bar = (
    <View
      className="mb-2 flex-row items-center gap-1 self-center rounded-full bg-subtle-strong py-1 pl-2 pr-1"
      testID={`voice-call-bar-${status}`}
    >
      {state.phase === "live" && status === "speaking" ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Skip`}
          className="h-[40px] w-[28px] items-center justify-center active:opacity-70"
          onPress={() => void skipSpeech()}
          testID="voice-call-skip"
        >
          <SymbolView
            name={{ ios: "forward.end.fill", android: "close" }}
            size={15}
            tintColorClassName="accent-sky-500"
            type="monochrome"
          />
        </Pressable>
      ) : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`${label(status)}. Call transcript`}
          className="h-[40px] w-[28px] items-center justify-center active:opacity-70"
          onPress={() => setTranscriptOpen(true)}
          testID="voice-call-status"
        >
          <StatusMark status={status} />
        </Pressable>
      )}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={
          route === null
            ? gt`${label(status)}, ${formatCallTime(elapsed)}. Call transcript`
            : gt`${label(status)}, ${formatCallTime(elapsed)}, on ${route.name}. Call transcript`
        }
        accessibilityLiveRegion="polite"
        className="h-[40px] flex-row items-center gap-2"
        onPress={() => setTranscriptOpen(true)}
      >
        <Text
          className="min-w-[38px] text-sm text-foreground-muted"
          style={{ fontVariant: ["tabular-nums"] }}
        >
          {formatCallTime(elapsed)}
        </Text>
        <View className="size-[18px] items-center justify-center">
          {route === null ? null : (
            <SymbolView
              name={route.symbol}
              size={14}
              tintColorClassName="accent-icon-muted"
              type="monochrome"
            />
          )}
        </View>
      </Pressable>
      {state.phase === "live" && state.labelTurns ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`End my turn`}
          className="size-[40px] items-center justify-center active:opacity-70"
          onPress={() => void endTurn()}
          testID="voice-call-end-turn"
        >
          <SymbolView
            name={{ ios: "return", android: "check" }}
            size={18}
            tintColorClassName="accent-icon"
            type="monochrome"
          />
        </Pressable>
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={
          isPtt
            ? state.muted
              ? gt`Hold to talk`
              : gt`Talking, release to send`
            : state.muted
              ? gt`Unmute`
              : gt`Mute`
        }
        accessibilityState={{
          selected: isPtt ? !state.muted : state.muted,
          disabled: state.phase !== "live",
        }}
        disabled={state.phase !== "live"}
        className={cn(
          "size-[40px] items-center justify-center rounded-full active:opacity-70",
          pttTalking && "bg-emerald-500/20",
        )}
        onPress={isPtt ? undefined : toggleMute}
        onPressIn={isPtt ? () => setMuted(false) : undefined}
        onPressOut={isPtt ? () => void flushAndMute() : undefined}
        testID={isPtt ? "voice-call-ptt-mic" : "voice-call-mute"}
      >
        <SymbolView
          name={state.muted ? { ios: "mic.slash.fill", android: "remove" } : "mic"}
          size={18}
          tintColorClassName={pttTalking ? "accent-emerald-500" : "accent-icon"}
          type="monochrome"
        />
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Hang up`}
        className="size-[40px] items-center justify-center rounded-full bg-danger active:opacity-70"
        onPress={() => void hangUp()}
      >
        <SymbolView
          name={{ ios: "phone.down.fill", android: "close" }}
          size={18}
          tintColorClassName="accent-danger-foreground"
          type="monochrome"
        />
      </Pressable>
      <Modal
        visible={transcriptOpen}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={() => setTranscriptOpen(false)}
      >
        <View className="flex-1 bg-screen px-5 pt-5">
          <View className="mb-3 flex-row items-center justify-between">
            <Text className="text-lg font-t3-bold text-foreground">{gt`Call transcript`}</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Close`}
              onPress={() => setTranscriptOpen(false)}
            >
              <SymbolView
                name="xmark"
                size={16}
                tintColorClassName="accent-icon"
                type="monochrome"
              />
            </Pressable>
          </View>
          <Text className="mb-3 text-xs text-foreground-muted">
            {labels[state.engine]}
            {state.callKit ? gt` · system call` : ""}
            {state.callKitError === null ? "" : gt` · no system call: ${state.callKitError}`}
            {state.route === null ? "" : ` · ${state.route.output}`}
          </Text>
          {state.phase === "live" ? (
            <>
              <View className="mb-3 flex-row items-center justify-between">
                <Text className="text-sm text-foreground">{gt`Push-to-talk`}</Text>
                <Switch
                  accessibilityLabel={gt`Push-to-talk`}
                  value={isPtt}
                  onValueChange={(on) => setVoiceCallMicMode(on ? "push-to-talk" : "open")}
                  testID="voice-call-ptt-mode"
                />
              </View>
              <View className="mb-3 flex-row items-center justify-between">
                <Text className="text-sm text-foreground">{gt`Label my turns`}</Text>
                <Switch
                  accessibilityLabel={gt`Label my turns`}
                  value={state.labelTurns}
                  onValueChange={(on) => void setLabelTurns(on)}
                  testID="voice-call-label-turns"
                />
              </View>
            </>
          ) : null}
          <ScrollView contentContainerClassName="gap-2 pb-10">
            {state.transcript.filter((line) => line.text.trim() !== "").length === 0 ? (
              <Text className="text-sm text-foreground-muted">{gt`Nothing said yet.`}</Text>
            ) : (
              state.transcript
                .filter((line) => line.text.trim() !== "")
                .map((line) => (
                  <Text
                    key={`${line.at}-${line.speaker}`}
                    className={cn(
                      "text-sm",
                      line.speaker === "call" ? "text-foreground-muted" : "text-foreground",
                    )}
                  >
                    <Text className="font-t3-bold">
                      {line.speaker === "you"
                        ? gt`You `
                        : line.speaker === "voice"
                          ? gt`Voice `
                          : "· "}
                    </Text>
                    {line.text}
                  </Text>
                ))
            )}
          </ScrollView>
        </View>
      </Modal>
    </View>
  );
  if (state.voiceProblem === null) return bar;
  // The voice can't speak or play a reply: said on its own line above the bar, which keeps its width.
  return (
    <View className="items-center gap-1 self-center" testID="voice-call-voice-problem">
      <Text accessibilityRole="alert" className="px-4 text-center text-sm text-danger">
        {state.voiceProblem}
      </Text>
      {bar}
    </View>
  );
}
