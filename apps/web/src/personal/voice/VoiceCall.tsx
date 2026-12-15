import type { ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  formatPause,
  PAUSE_MAX_MS,
  PAUSE_MIN_MS,
  stepPause,
} from "@t3tools/shared/personal/voiceCall";
import {
  HourglassIcon,
  MicIcon,
  MicOffIcon,
  MinusIcon,
  PhoneIcon,
  PhoneOffIcon,
  PlusIcon,
  RefreshCwIcon,
  Settings2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import {
  ComposerControl,
  ComposerControlIcon,
  type ComposerControlSize,
} from "~/components/chat/ComposerControl";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { cn } from "~/lib/utils";
import { DEFAULT_END_OF_TURN_MS, useVoiceCallSettings } from "./voiceCallSettings";
import {
  type CallStatus,
  callStatus,
  continueOnLocal,
  cutOffEngine,
  dismissCall,
  formatCallTime,
  hangUp,
  reconnect,
  refreshCall,
  setCallPause,
  startCall,
  toggleMute,
  useVoiceCallStore,
  type VoiceCallState,
} from "./voiceCallStore";

/** How often the host reads the server's view of a live call (agent at work, transcript, end). */
const REFRESH_MS = 1_500;
/** How long an ended call's bar stays before it clears itself. */
const ENDED_BAR_MS = 4_000;

const sameThread = (a: ScopedThreadRef | null, b: ScopedThreadRef | null) =>
  a !== null && b !== null && a.environmentId === b.environmentId && a.threadId === b.threadId;

/** Re-renders on an interval while `active`, for the running time and fresh-speech states. */
function useNow(active: boolean, everyMs = 500) {
  const [now, setNow] = useState(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the wall clock changes without any client event
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), everyMs);
    return () => window.clearInterval(timer);
  }, [active, everyMs]);
  return now;
}

/** Counts the inline call bars on screen, so the host floats one only when the thread isn't open. */
function useRegisterInlineBar(active: boolean) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a bar's presence is its mount lifetime, which only an effect sees
  useEffect(() => {
    if (!active) return;
    useVoiceCallStore.setState((state) => ({ inlineBars: state.inlineBars + 1 }));
    return () => useVoiceCallStore.setState((state) => ({ inlineBars: state.inlineBars - 1 }));
  }, [active]);
}

const STATUS_DOT: Record<CallStatus, string> = {
  connecting: "bg-muted-foreground animate-pulse",
  speaking: "bg-info animate-pulse",
  listening: "bg-emerald-500",
  "your-turn": "bg-amber-500 animate-pulse",
  working: "bg-info",
  muted: "bg-muted-foreground",
};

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

/** The call's transcript, behind the status label: what you said, what the voice said, what it did. */
function CallTranscript({ state }: { state: VoiceCallState }) {
  const gt = useGT();
  const lines = state.transcript.filter((line) => line.text.trim() !== "");
  if (lines.length === 0)
    return <p className="text-muted-foreground text-sm">{gt`Nothing said yet.`}</p>;
  return (
    <ol className="flex max-h-72 flex-col gap-1.5 overflow-y-auto text-sm" data-voice-transcript>
      {lines.map((line) => (
        <li
          key={`${line.at}-${line.speaker}`}
          className={cn(line.speaker === "call" && "text-muted-foreground")}
        >
          <span className="me-1.5 font-medium">
            {line.speaker === "you" ? gt`You` : line.speaker === "voice" ? gt`Voice` : "·"}
          </span>
          {line.text}
        </li>
      ))}
    </ol>
  );
}

/**
 * The pause before sending, tunable mid-call: shorter or longer by a quarter second, applied from
 * William's next turn and saved as the setting.
 */
function PauseControl({ size }: { size: ComposerControlSize }) {
  const gt = useGT();
  const pause = useVoiceCallSettings((settings) => settings.endOfTurnMs ?? DEFAULT_END_OF_TURN_MS);
  return (
    <Popover>
      <PopoverTrigger
        render={
          <ComposerControl
            size={size}
            aria-label={gt`Pause before sending: ${formatPause(pause)}`}
            title={gt`Pause before sending`}
          />
        }
        data-voice-call-pause
      >
        <ComposerControlIcon icon={HourglassIcon} size={size} />
        <span data-composer-control-label className="tabular-nums">
          {formatPause(pause)}
        </span>
      </PopoverTrigger>
      <PopoverPopup side="top" align="center" aria-label={gt`Pause before sending`}>
        <div className="flex flex-col gap-2" data-voice-call-pause-panel>
          <p className="font-medium text-sm">{gt`Pause before sending`}</p>
          <div className="flex items-center justify-between gap-2">
            <ComposerControl
              size="sm"
              aria-label={gt`Shorter pause`}
              disabled={pause <= PAUSE_MIN_MS}
              onClick={() => void setCallPause(stepPause(pause, -1))}
            >
              <ComposerControlIcon icon={MinusIcon} size="sm" />
            </ComposerControl>
            <span className="min-w-16 text-center text-lg tabular-nums" aria-live="polite">
              {formatPause(pause)}
            </span>
            <ComposerControl
              size="sm"
              aria-label={gt`Longer pause`}
              disabled={pause >= PAUSE_MAX_MS}
              onClick={() => void setCallPause(stepPause(pause, 1))}
            >
              <ComposerControlIcon icon={PlusIcon} size="sm" />
            </ComposerControl>
          </div>
          <p className="max-w-56 text-muted-foreground text-xs">
            {gt`How long you can pause mid-thought before it sends. Applies from your next turn.`}
          </p>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

/** The live call: who has the floor, the running time, the pause, mute and hang up. */
export function CallBar({
  size = "sm",
  floating = false,
}: {
  size?: ComposerControlSize;
  floating?: boolean;
}) {
  const gt = useGT();
  const state = useVoiceCallStore();
  const label = useStatusLabel();
  const now = useNow(state.phase === "connecting" || state.phase === "live");

  const cutOff = cutOffEngine(state);
  if (cutOff !== null) {
    // Cut off by a limit or an error: say so plainly, and offer the same call on this Mac.
    return (
      <div
        role="alert"
        className={cn(
          "flex items-center gap-1 text-sm text-foreground",
          floating && "rounded-full border bg-popover px-1.5 py-1 shadow-lg",
        )}
        data-voice-call-bar="cut-off"
      >
        <span className="min-w-0 truncate px-1">
          {cutOff === "codex" ? gt`Codex voice cut off` : gt`OpenAI voice cut off`}
        </span>
        <ComposerControl
          size={size}
          className="shrink-0"
          aria-label={gt`Continue the call on this Mac`}
          onClick={() => void continueOnLocal()}
        >
          <ComposerControlIcon icon={PhoneIcon} size={size} />
          <span data-composer-control-label>{gt`Continue on this Mac`}</span>
        </ComposerControl>
        <ComposerControl size={size} aria-label={gt`Dismiss`} onClick={dismissCall}>
          <ComposerControlIcon icon={XIcon} size={size} />
        </ComposerControl>
      </div>
    );
  }

  if (state.phase === "live" && state.link !== "up") {
    // The voice connection dropped under a live call; the server holds his words meanwhile.
    const dropped = state.link === "dropped";
    return (
      <div
        role={dropped ? "alert" : "status"}
        className={cn(
          "flex items-center gap-1 text-sm text-foreground",
          floating && "rounded-full border bg-popover px-1.5 py-1 shadow-lg",
        )}
        data-voice-call-bar={state.link}
      >
        <span className="min-w-0 truncate px-1">
          {dropped ? gt`Voice dropped` : gt`Reconnecting voice…`}
        </span>
        {dropped ? (
          <>
            <ComposerControl
              size={size}
              className="shrink-0"
              aria-label={gt`Reconnect the voice`}
              onClick={() => void reconnect()}
            >
              <ComposerControlIcon icon={RefreshCwIcon} size={size} />
              <span data-composer-control-label>{gt`Reconnect`}</span>
            </ComposerControl>
            <ComposerControl
              size={size}
              className="shrink-0"
              aria-label={gt`Switch to local voice`}
              onClick={() => void continueOnLocal()}
            >
              <ComposerControlIcon icon={PhoneIcon} size={size} />
              <span data-composer-control-label>{gt`Local voice`}</span>
            </ComposerControl>
          </>
        ) : null}
        <ComposerControl
          size={size}
          aria-label={gt`Hang up`}
          className="text-destructive hover:bg-destructive/10 hover:text-destructive [&_svg:not([class*='text-'])]:text-destructive"
          onClick={() => void hangUp()}
        >
          <ComposerControlIcon icon={PhoneOffIcon} size={size} />
        </ComposerControl>
      </div>
    );
  }

  if (state.phase === "ended") {
    const message =
      state.error === null
        ? gt`Call ended`
        : state.error.kind === "microphone"
          ? gt`Microphone access is off for this app.`
          : state.error.kind === "server"
            ? state.error.message
            : gt`The call couldn't start.`;
    return (
      <div
        role="status"
        className={cn(
          "flex items-center gap-1 text-sm",
          state.error !== null ? "text-destructive" : "text-muted-foreground",
        )}
        data-voice-call-bar="ended"
      >
        <span className="max-w-64 truncate px-1">{message}</span>
        <ComposerControl size={size} aria-label={gt`Dismiss`} onClick={dismissCall}>
          <ComposerControlIcon icon={XIcon} size={size} />
        </ComposerControl>
      </div>
    );
  }

  const status = callStatus(state, now);
  const elapsed = state.startedAt === null ? 0 : now - state.startedAt;
  return (
    <div
      className={cn(
        "flex items-center gap-0.5",
        floating && "rounded-full border bg-popover px-1.5 py-1 text-popover-foreground shadow-lg",
      )}
      data-voice-call-bar={status}
    >
      <Popover>
        <PopoverTrigger render={<ComposerControl size={size} aria-label={gt`Call transcript`} />}>
          <span aria-hidden className={cn("size-2 rounded-full", STATUS_DOT[status])} />
          <span data-composer-control-label aria-live="polite">
            {label(status)}
          </span>
        </PopoverTrigger>
        <PopoverPopup side="top" align="start" width="md" aria-label={gt`Call transcript`}>
          <CallTranscript state={state} />
        </PopoverPopup>
      </Popover>
      <span
        className="px-1 text-muted-foreground text-sm tabular-nums"
        role="timer"
        aria-label={gt`Call time`}
      >
        {formatCallTime(elapsed)}
      </span>
      {state.phase === "live" && state.voiceProblem !== null ? (
        <VoiceProblem message={state.voiceProblem} size={size} />
      ) : null}
      {state.phase === "live" ? <PauseControl size={size} /> : null}
      <ComposerControl
        size={size}
        aria-label={state.muted ? gt`Unmute` : gt`Mute`}
        aria-pressed={state.muted}
        disabled={state.phase !== "live"}
        onClick={toggleMute}
      >
        <ComposerControlIcon icon={state.muted ? MicOffIcon : MicIcon} size={size} />
      </ComposerControl>
      <ComposerControl
        size={size}
        aria-label={gt`Hang up`}
        className="text-destructive hover:bg-destructive/10 hover:text-destructive [&_svg:not([class*='text-'])]:text-destructive"
        onClick={() => void hangUp()}
      >
        <ComposerControlIcon icon={PhoneOffIcon} size={size} />
      </ComposerControl>
    </div>
  );
}

/**
 * The voice can't speak (no local voice installed): one control that says so and opens Read
 * aloud settings, so the bar stays short. The full message is announced and is its tooltip.
 */
function VoiceProblem({ message, size }: { message: string; size: ComposerControlSize }) {
  const gt = useGT();
  const navigate = useNavigate();
  return (
    <>
      <span role="alert" className="sr-only">
        {message}
      </span>
      <ComposerControl
        size={size}
        className="shrink-0 text-destructive hover:text-destructive [&_svg:not([class*='text-'])]:text-destructive"
        title={message}
        aria-label={gt`No voice installed. Open Read aloud settings`}
        onClick={() => void navigate({ to: "/settings/voice", hash: "read-aloud-section" })}
      >
        <ComposerControlIcon icon={Settings2Icon} size={size} />
        <span data-composer-control-label>{gt`Install voice`}</span>
      </ComposerControl>
    </>
  );
}

/**
 * The composer's call control: a call button, or the call bar while this thread is on a call.
 * Mounted beside the thread tools in `ComposerControlsBar`.
 */
export function VoiceCallControl(props: {
  threadRef: ScopedThreadRef | null;
  size?: ComposerControlSize;
  hidden?: boolean;
}) {
  const gt = useGT();
  const phase = useVoiceCallStore((state) => state.phase);
  const callThread = useVoiceCallStore((state) => state.threadRef);
  const onThisThread = phase !== "idle" && sameThread(callThread, props.threadRef);
  useRegisterInlineBar(onThisThread && props.hidden !== true);
  if (props.threadRef === null || props.hidden === true) return null;
  if (onThisThread) return <CallBar {...(props.size === undefined ? {} : { size: props.size })} />;
  const threadRef = props.threadRef;
  const busy = phase === "connecting" || phase === "live";
  return (
    <ComposerControl
      size={props.size ?? "sm"}
      aria-label={busy ? gt`On a call in another thread` : gt`Call this thread`}
      title={busy ? gt`On a call in another thread` : gt`Call this thread`}
      disabled={busy}
      onClick={() => void startCall(threadRef)}
      data-voice-call-button
    >
      <ComposerControlIcon icon={PhoneIcon} size={props.size ?? "sm"} />
    </ComposerControl>
  );
}

/**
 * Mounted once in `PersonalHost`: keeps a live call's state current from the server, clears an
 * ended call's bar, and floats the call bar when the call's thread isn't on screen.
 */
export function VoiceCallHost() {
  const phase = useVoiceCallStore((state) => state.phase);
  // A failure or a cut-off stays until dismissed, so it can be read and acted on.
  const failed = useVoiceCallStore((state) => state.error !== null || cutOffEngine(state) !== null);
  const inline = useVoiceCallStore((state) => state.inlineBars);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the server's call state, which changes without any client event
  useEffect(() => {
    if (phase !== "live") return;
    const refresh = () => void refreshCall();
    refresh();
    const timer = window.setInterval(refresh, REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [phase]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- an ended call clears itself after a pause, a timer no event drives
  useEffect(() => {
    // A normal end clears itself.
    if (phase !== "ended" || failed) return;
    const timer = window.setTimeout(dismissCall, ENDED_BAR_MS);
    return () => window.clearTimeout(timer);
  }, [phase, failed]);

  if (phase === "idle" || inline > 0) return null;
  return (
    <div className="fixed bottom-4 left-1/2 z-50 -translate-x-1/2" data-voice-call-floating>
      <CallBar floating />
    </div>
  );
}
