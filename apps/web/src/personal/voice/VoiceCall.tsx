import type { ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate, useParams, useRouter } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  ArrowLeftIcon,
  CornerDownLeftIcon,
  MicIcon,
  MicOffIcon,
  PhoneIcon,
  PhoneOffIcon,
  PinIcon,
  RefreshCwIcon,
  Settings2Icon,
  SkipForwardIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { create } from "zustand";

import {
  ComposerControl,
  ComposerControlIcon,
  type ComposerControlSize,
} from "~/components/chat/ComposerControl";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { Switch } from "~/components/ui/switch";
import { cn } from "~/lib/utils";
import { useThreadShell } from "~/state/entities";
import {
  type CallStatus,
  callStatus,
  continueOnLocal,
  cutOffEngine,
  dismissCall,
  dismissHangupError,
  endTurn,
  formatCallTime,
  hangUp,
  reconnect,
  refreshCall,
  setFollowLocked,
  setLabelTurns,
  skipSpeech,
  startCall,
  subscribeThreadSwitch,
  switchThread,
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

/** Counts the call bars in a chat on screen, so the host floats one only where no chat shows one. */
function useRegisterInlineBar(active: boolean) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a bar's presence is its mount lifetime, which only an effect sees
  useEffect(() => {
    if (!active) return;
    useVoiceCallStore.setState((state) => ({ inlineBars: state.inlineBars + 1 }));
    return () => useVoiceCallStore.setState((state) => ({ inlineBars: state.inlineBars - 1 }));
  }, [active]);
}

/** How many call pills sit under a thread header, so the update banner can sit below them. */
const useCallPills = create<{ count: number }>(() => ({ count: 0 }));

/** Whether a call pill shows under the thread header (the update banner shares that spot). */
export const useCallPillShown = () => useCallPills((state) => state.count > 0);

/**
 * Who has the floor, as one fixed-size mark so the bar never changes width: a steady green dot
 * while it listens, a ripple while the voice speaks, a turning ring while the agent works, an
 * amber pulse when a request waits on William, grey when muted or connecting.
 */
function StatusMark({ status }: { status: CallStatus }) {
  return (
    <span aria-hidden className="relative flex size-4 items-center justify-center" data-call-mark>
      {status === "working" ? (
        <span className="size-2.5 animate-spin rounded-full border-2 border-info border-t-transparent motion-reduce:animate-none" />
      ) : (
        <>
          {status === "speaking" ? (
            <span className="absolute inset-0 animate-ping rounded-full bg-info/60 motion-reduce:animate-none" />
          ) : null}
          <span
            className={cn(
              "relative size-2 rounded-full",
              status === "listening" && "bg-success",
              status === "speaking" && "bg-info",
              status === "your-turn" && "animate-pulse bg-warning motion-reduce:animate-none",
              status === "muted" && "bg-muted-foreground",
              status === "connecting" &&
                "animate-pulse bg-muted-foreground motion-reduce:animate-none",
            )}
          />
        </>
      )}
    </span>
  );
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

type PopoverSide = "top" | "bottom";

/** The way back to the call's thread, shown on the pill while another thread is open. */
export interface CallBarBackTo {
  readonly title: string;
  readonly open: () => void;
  /** Moves the live call to the thread currently on screen. */
  readonly moveHere?: () => void;
}

/**
 * The live call. Its one job: show who has the floor and keep mute and hang up one click away,
 * at a width that never changes. Who has the floor, the running time, mute and hang up. With `backTo`,
 * the running time becomes a button back to the call's thread ("← David · 3:12").
 */
export function CallBar({
  size = "sm",
  floating = false,
  side = "top",
  backTo,
}: {
  size?: ComposerControlSize;
  floating?: boolean;
  /** Where its popovers open: below for the pill pinned under the thread header. */
  side?: PopoverSide;
  backTo?: CallBarBackTo;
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
        "relative flex items-center gap-0.5",
        floating &&
          "max-w-full rounded-full border bg-popover px-1.5 py-1 text-popover-foreground shadow-lg",
      )}
      data-voice-call-bar={status}
    >
      {state.phase === "live" && status === "speaking" ? (
        <ComposerControl
          size={size}
          aria-label={gt`Skip`}
          aria-keyshortcuts="Escape"
          title={gt`Skip (Esc)`}
          className="text-info hover:bg-info/10 hover:text-info [&_svg:not([class*='text-'])]:text-info"
          onClick={() => void skipSpeech()}
          data-voice-call-skip
          data-voice-call-status={status}
        >
          <ComposerControlIcon icon={SkipForwardIcon} size={size} />
        </ComposerControl>
      ) : (
        <Popover>
          <PopoverTrigger
            render={
              <ComposerControl
                size={size}
                aria-label={gt`${label(status)}. Call transcript`}
                title={label(status)}
              />
            }
            data-voice-call-status={status}
          >
            <StatusMark status={status} />
          </PopoverTrigger>
          <PopoverPopup side={side} align="start" width="md" aria-label={gt`Call transcript`}>
            <div className="flex flex-col gap-3">
              <CallTranscript state={state} />
              {state.phase === "live" ? (
                <>
                  <label className="flex items-center justify-between gap-3 border-t pt-2 text-sm">
                    <span>{gt`Keep call here`}</span>
                    <Switch
                      size="sm"
                      checked={state.followLocked}
                      onCheckedChange={(locked) => setFollowLocked(locked)}
                      data-voice-call-follow-lock
                    />
                  </label>
                  <label className="flex items-center justify-between gap-3 border-t pt-2 text-sm">
                    <span>{gt`Label my turns`}</span>
                    <Switch
                      size="sm"
                      checked={state.labelTurns}
                      onCheckedChange={(on) => void setLabelTurns(on)}
                      data-voice-call-label-turns
                    />
                  </label>
                </>
              ) : null}
            </div>
          </PopoverPopup>
        </Popover>
      )}
      <span role="status" className="sr-only">
        {label(status)}
      </span>
      {state.phase === "live" && state.followLocked ? (
        <ComposerControl
          size={size}
          aria-label={gt`Call pinned to this thread. Click to let it follow you`}
          title={gt`Pinned to this thread. Click to follow`}
          onClick={() => setFollowLocked(false)}
          data-voice-call-pinned
        >
          <ComposerControlIcon icon={PinIcon} size={size} />
        </ComposerControl>
      ) : null}
      {backTo === undefined ? (
        <span
          className="min-w-[5ch] px-1 text-center text-muted-foreground text-sm tabular-nums"
          role="timer"
          aria-label={gt`Call time`}
        >
          {formatCallTime(elapsed)}
        </span>
      ) : (
        <>
          <ComposerControl
            size={size}
            className="min-w-0"
            aria-label={gt`Back to the call in ${backTo.title}`}
            title={gt`Back to the call`}
            onClick={backTo.open}
            data-voice-call-back
          >
            <ComposerControlIcon icon={ArrowLeftIcon} size={size} />
            {backTo.title !== "" ? (
              <span data-composer-control-label className="max-w-36 truncate sm:max-w-48">
                {backTo.title}
              </span>
            ) : null}
            <span
              className="min-w-[5ch] text-start text-muted-foreground tabular-nums"
              role="timer"
            >
              {backTo.title !== "" ? `· ${formatCallTime(elapsed)}` : formatCallTime(elapsed)}
            </span>
          </ComposerControl>
          {backTo.moveHere !== undefined ? (
            <ComposerControl
              size={size}
              className="shrink-0"
              aria-label={gt`Move call here`}
              title={gt`Move call to this thread`}
              onClick={backTo.moveHere}
              data-voice-call-move-here
            >
              <span data-composer-control-label>{gt`Move here`}</span>
            </ComposerControl>
          ) : null}
        </>
      )}
      {state.phase === "live" && state.hangupError !== null ? (
        <VoiceProblem
          key={`hangup:${state.hangupError}`}
          message={state.hangupError}
          side={side}
          showSettings={false}
          onDismiss={dismissHangupError}
        />
      ) : state.phase === "live" && state.voiceProblem !== null ? (
        <VoiceProblem key={state.voiceProblem} message={state.voiceProblem} side={side} />
      ) : null}
      {state.phase === "live" && state.labelTurns ? (
        <ComposerControl
          size={size}
          aria-label={gt`End my turn`}
          aria-keyshortcuts="Space"
          title={gt`End my turn (Space)`}
          onClick={() => void endTurn("tap")}
          data-voice-call-end-turn
        >
          <ComposerControlIcon icon={CornerDownLeftIcon} size={size} />
        </ComposerControl>
      ) : null}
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
 * The voice can't speak or play a reply: a notice beside the bar, never in it, so the bar keeps its
 * width. It is announced in full, opens Read aloud settings, and can be put away for this message.
 */
function VoiceProblem({
  message,
  side,
  showSettings = true,
  onDismiss,
}: {
  message: string;
  side: PopoverSide;
  showSettings?: boolean;
  onDismiss?: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const [hidden, setHidden] = useState(false);
  if (hidden) return null;
  return (
    <div
      role="alert"
      className={cn(
        "absolute end-0 z-10 flex w-max max-w-72 items-center gap-1 rounded-lg border bg-popover py-1 ps-2.5 pe-1 text-popover-foreground text-sm shadow-md",
        side === "top" ? "bottom-full mb-2" : "top-full mt-2",
      )}
      data-voice-call-problem
    >
      <TriangleAlertIcon aria-hidden className="size-4 shrink-0 text-destructive" />
      <span className="min-w-0 px-1">{message}</span>
      {showSettings ? (
        <ComposerControl
          size="sm"
          className="shrink-0"
          aria-label={gt`Open Read aloud settings`}
          title={gt`Read aloud settings`}
          onClick={() => void navigate({ to: "/settings/voice", hash: "read-aloud-section" })}
        >
          <ComposerControlIcon icon={Settings2Icon} size="sm" />
        </ComposerControl>
      ) : null}
      <ComposerControl
        size="sm"
        className="shrink-0"
        aria-label={gt`Dismiss`}
        onClick={() => {
          setHidden(true);
          onDismiss?.();
        }}
      >
        <ComposerControlIcon icon={XIcon} size="sm" />
      </ComposerControl>
    </div>
  );
}

/** The call unit's shading: one tinted, rounded control in the theme's muted tokens. */
const CALL_UNIT_CLASS =
  "flex min-w-0 shrink-0 items-center rounded-full bg-muted ring-1 ring-border/60 ring-inset dark:bg-white/10 dark:ring-white/15";

/**
 * The composer's call unit, right before the model picker (`PersonalCallControl`). Idle, it is
 * the call button. During a call, in the call's own thread, it holds every call control as one
 * unit (who has the floor, the time, mute and hang up, with any voice problem beside it), in
 * place of the pill. In another thread it steps aside: the pill under the header leads back.
 */
export function VoiceCallComposerUnit(props: {
  threadRef: ScopedThreadRef | null;
  size?: ComposerControlSize;
}) {
  const gt = useGT();
  const phase = useVoiceCallStore((state) => state.phase);
  const callThread = useVoiceCallStore((state) => state.threadRef);
  const size = props.size ?? "sm";
  const onCall = phase !== "idle" && sameThread(callThread, props.threadRef);
  useRegisterInlineBar(onCall);
  if (props.threadRef === null) return null;
  if (onCall)
    return (
      <div className={cn(CALL_UNIT_CLASS, "px-0.5")} data-voice-call-unit>
        <CallBar size={size} />
      </div>
    );
  if (phase !== "idle") return null;
  const threadRef = props.threadRef;
  return (
    <div className={CALL_UNIT_CLASS} data-voice-call-unit>
      <ComposerControl
        size={size}
        className="rounded-full"
        aria-label={gt`Call this thread`}
        title={gt`Call this thread`}
        onClick={() => void startCall(threadRef)}
        data-voice-call-button
      >
        <ComposerControlIcon icon={PhoneIcon} size={size} />
      </ComposerControl>
    </div>
  );
}

/**
 * The call's pill, pinned under the thread header while a call runs and another thread is open,
 * so the way back to the call is one click and never covers the composer or the messages. In the
 * call's own thread the composer's call unit holds the controls instead. Mounted in `ChatView`
 * above the timeline.
 */
export function VoiceCallPill(props: { threadRef: ScopedThreadRef | null }) {
  const navigate = useNavigate();
  const phase = useVoiceCallStore((state) => state.phase);
  const callThread = useVoiceCallStore((state) => state.threadRef);
  const callTitle = useThreadShell(callThread)?.title ?? "";
  const shown = phase !== "idle" && callThread !== null && !sameThread(callThread, props.threadRef);
  useRegisterInlineBar(shown);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a pill's presence is its mount lifetime, which only an effect sees
  useEffect(() => {
    if (!shown) return;
    useCallPills.setState((state) => ({ count: state.count + 1 }));
    return () => useCallPills.setState((state) => ({ count: state.count - 1 }));
  }, [shown]);
  if (!shown) return null;
  const viewedThread = props.threadRef;
  const canMoveHere =
    phase === "live" &&
    viewedThread !== null &&
    viewedThread.environmentId === callThread.environmentId;
  const backTo: CallBarBackTo = {
    title: callTitle,
    open: () =>
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: callThread.environmentId, threadId: callThread.threadId },
      }),
    ...(canMoveHere ? { moveHere: () => void switchThread(viewedThread) } : {}),
  };
  return (
    <div className="flex shrink-0 justify-center px-3 pt-2 pb-1" data-voice-call-pill>
      <CallBar floating side="bottom" backTo={backTo} />
    </div>
  );
}

/** Space ends the turn only where it does nothing else: not in a field, not on a control. */
const SPACE_OWNERS =
  "input, textarea, select, button, a[href], summary, [contenteditable]:not([contenteditable='false']), [role=textbox], [role=button], [role=switch], [role=checkbox], [role=menuitem], [role=option], [role=tab], [role=slider], [role=combobox]";

/** "Label my turns": Space ends William's turn while the window has focus and no control does. */
function useEndTurnKey(active: boolean) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a window key listener lives as long as label mode, which only an effect sees
  useEffect(() => {
    if (!active) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== " " || event.repeat || event.defaultPrevented) return;
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      const focused = document.activeElement;
      if (focused instanceof Element && focused.closest(SPACE_OWNERS) !== null) return;
      event.preventDefault();
      void endTurn("space");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active]);
}

/** Escape skips the reply being read only when no text field has focus. */
const TEXT_FIELDS =
  "input, textarea, select, [contenteditable]:not([contenteditable='false']), [role=textbox]";

/** Escape skips the voice reply currently being spoken while a call is live and no text field has focus. */
function useSkipSpeechKey(active: boolean) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a window key listener lives as long as a call is live, which only an effect sees
  useEffect(() => {
    if (!active) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.repeat || event.defaultPrevented) return;
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      const focused = document.activeElement;
      if (focused instanceof Element && focused.closest(TEXT_FIELDS) !== null) return;
      if (callStatus(useVoiceCallStore.getState(), Date.now()) !== "speaking") return;
      event.preventDefault();
      void skipSpeech();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active]);
}

/** Follows sidebar thread navigation and agent-initiated thread switches when inside a router. */
function VoiceCallRouteFollow() {
  const navigate = useNavigate();
  const params = useParams({ strict: false }) as { environmentId?: string; threadId?: string };
  const phase = useVoiceCallStore((state) => state.phase);
  const followLocked = useVoiceCallStore((state) => state.followLocked);
  const lastRouteThreadRef = useRef<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses the UI when an agent tool moves the live call on the server
  useEffect(() => {
    return subscribeThreadSwitch((nextRef) => {
      lastRouteThreadRef.current = `${nextRef.environmentId}:${nextRef.threadId}`;
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: nextRef.environmentId, threadId: nextRef.threadId },
      });
    });
  }, [navigate]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows sidebar thread navigation while a call is live and unlocked
  useEffect(() => {
    const routeKey =
      params.environmentId !== undefined && params.threadId !== undefined
        ? `${params.environmentId}:${params.threadId}`
        : null;
    if (phase !== "live") {
      lastRouteThreadRef.current = routeKey;
      return;
    }
    if (routeKey === null || routeKey === lastRouteThreadRef.current) return;
    lastRouteThreadRef.current = routeKey;
    if (followLocked) return;
    const active = useVoiceCallStore.getState().threadRef;
    if (active === null || active.environmentId !== params.environmentId) return;
    if (active.threadId === params.threadId) return;
    void switchThread({
      environmentId: params.environmentId as ScopedThreadRef["environmentId"],
      threadId: params.threadId as ScopedThreadRef["threadId"],
    });
  }, [phase, followLocked, params.environmentId, params.threadId]);

  return null;
}

/**
 * Mounted once in `PersonalHost`: keeps a live call's state current from the server, clears an
 * ended call's bar, and floats the call bar on a page with no chat (Settings), where no pill is.
 */
export function VoiceCallHost() {
  const router = useRouter({ warn: false });
  const phase = useVoiceCallStore((state) => state.phase);
  // A failure or a cut-off stays until dismissed, so it can be read and acted on.
  const failed = useVoiceCallStore((state) => state.error !== null || cutOffEngine(state) !== null);
  const inline = useVoiceCallStore((state) => state.inlineBars);
  const labelling = useVoiceCallStore((state) => state.phase === "live" && state.labelTurns);
  useEndTurnKey(labelling);
  useSkipSpeechKey(phase === "live");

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

  return (
    <>
      {router !== null ? <VoiceCallRouteFollow /> : null}
      {phase !== "idle" && inline === 0 ? (
        <div className="fixed bottom-4 left-1/2 z-50 -translate-x-1/2" data-voice-call-floating>
          <CallBar floating />
        </div>
      ) : null}
    </>
  );
}
