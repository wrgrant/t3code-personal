import { msg, T, useGT, useMessages } from "gt-react";
import {
  AlarmClockOffIcon,
  CheckCheckIcon,
  CheckIcon,
  MessageCircleQuestionIcon,
  Undo2Icon,
} from "lucide-react";
import type {
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
} from "react";

import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { useNowMinute } from "~/hooks/useNowMinute";
import { cn } from "~/lib/utils";
import { useSettleWhenDoneStore } from "~/personal/settleWhenDone/settleWhenDoneStore";
import { WatchMark, WatchPressureWash } from "~/personal/watch/WatchMark";
import { useIsWatched } from "~/personal/watch/watchStore";
import { formatRelativeTime } from "~/timestampFormat";

/**
 * The one Working dot: the thread or any of its subagents is running. Which one shows only in the
 * label ("Working" or "Subagents working"), not in the dot.
 */
export function ThreadWorkingDot() {
  return (
    <span
      aria-hidden
      data-working-dot
      className="inline-block size-1.5 rounded-full bg-info motion-safe:animate-status-pulse"
    />
  );
}

/** Compact age: minutes, then hours, then days. Exact hours and minutes add width, not meaning. */
function QuietAgeLabel(props: { timestamp: string | null }) {
  const nowMinute = useNowMinute();
  const m = useMessages();
  if (props.timestamp === null) return null;
  const parts = formatRelativeTime(props.timestamp, Date.parse(`${nowMinute}:00.000Z`), m);
  if (parts === null) return "";
  return parts.suffix === null ? m(msg({ context: "relative time" })`now`) : parts.value;
}

export type QuietRowActionKind = "settle" | "unsettle" | "unsnooze";

/**
 * The quiet row's trailing columns: a fixed-width age, then one 24px slot that shows, in order,
 * the input glyph, an approval or request status, the jump hint, or the working / unread dot that
 * gives way to the settle (or un-settle, wake) button on hover.
 */
export interface QuietRowTrailingProps {
  threadKey: string;
  hidden: boolean;
  timestamp: string | null;
  needsInput: boolean;
  status: { label: string; icon: ReactNode } | null;
  jumpHint: ReactNode;
  workingLabel: string | null;
  /** Only its subagents or delegated tasks are running, not the thread's own turn: the label says so. */
  workingDelegated?: boolean;
  unread: boolean;
  action: {
    kind: QuietRowActionKind;
    run: (event: ReactMouseEvent) => void;
    onPointerDown: (event: ReactPointerEvent) => void;
  } | null;
}

export function QuietRowTrailing(props: QuietRowTrailingProps) {
  return (
    <span className={cn("ms-auto flex h-6 shrink-0 items-center gap-1", props.hidden && "hidden")}>
      <QuietRowStatus {...props} age={<QuietRowAge timestamp={props.timestamp} />} />
    </span>
  );
}

/** The `age` part: the compact age alone. */
export function QuietRowAge(props: { timestamp: string | null }) {
  return (
    <span data-sidebar-age className="text-secondary-label text-xs whitespace-nowrap tabular-nums">
      <QuietAgeLabel timestamp={props.timestamp} />
    </span>
  );
}

/**
 * The `quietStatus` part: the settle-when-done mark, then the 24px status slot. The quiet row
 * draws its age between the two, as it always has.
 */
export function QuietRowStatus(props: QuietRowTrailingProps & { age?: ReactNode }) {
  const gt = useGT();
  const action = props.action;
  const actionLabel =
    action?.kind === "unsettle"
      ? gt`Un-settle thread`
      : action?.kind === "unsnooze"
        ? gt`Wake thread now`
        : gt`Settle thread`;
  const ActionIcon =
    action?.kind === "unsettle"
      ? Undo2Icon
      : action?.kind === "unsnooze"
        ? AlarmClockOffIcon
        : CheckIcon;
  const working = props.workingLabel !== null;
  const workingLabel =
    working && props.workingDelegated
      ? gt({ context: "thread status" })`Subagents working`
      : props.workingLabel;
  const settlesWhenDone = useSettleWhenDoneStore((state) => props.threadKey in state.armed);
  const watched = useIsWatched(props.threadKey);
  const hideOnHover = action
    ? "group-hover/sidebar-row:opacity-0 group-has-[button:focus-visible]/sidebar-row:opacity-0"
    : undefined;
  return (
    <>
      {watched ? <WatchPressureWash threadKey={props.threadKey} /> : null}
      {settlesWhenDone ? (
        <SharedTooltipTrigger
          render={
            <span
              role="img"
              aria-label={gt`Settles when this run finishes`}
              className="inline-flex size-3.5 items-center justify-center text-muted-foreground"
            />
          }
          label={gt`Settles when this run finishes`}
        >
          <CheckCheckIcon aria-hidden className="size-full" />
        </SharedTooltipTrigger>
      ) : null}
      {props.age}
      <span data-sidebar-action className="relative z-1 flex size-6 items-center justify-center">
        {props.needsInput ? (
          <SharedTooltipTrigger
            render={
              <span
                role="img"
                aria-label={gt({ context: "thread status: needs user input" })`Input`}
                className="inline-flex size-4 items-center justify-center"
              />
            }
            label={<T>Awaiting Input</T>}
          >
            <MessageCircleQuestionIcon aria-hidden className="size-full text-info-foreground" />
          </SharedTooltipTrigger>
        ) : props.status ? (
          <SharedTooltipTrigger
            render={
              <span
                role="img"
                aria-label={props.status.label}
                className="inline-flex size-4 items-center justify-center"
              />
            }
            label={props.status.label}
          >
            {props.status.icon}
          </SharedTooltipTrigger>
        ) : props.jumpHint ? (
          props.jumpHint
        ) : (
          <>
            {watched ? (
              <WatchMark finishedUnseen={!working && props.unread} className={hideOnHover} />
            ) : null}
            {working || (props.unread && !watched) ? (
              <span
                role={working ? "img" : undefined}
                aria-label={workingLabel ?? undefined}
                aria-hidden={!working || undefined}
                data-sidebar-unread={working ? undefined : ""}
                className={cn(
                  "pointer-events-none absolute inline-flex size-1.5 items-center justify-center",
                  !working && "rounded-full bg-muted-foreground/65",
                  hideOnHover,
                )}
              >
                {working ? <ThreadWorkingDot /> : null}
              </span>
            ) : null}
            {action ? (
              <SharedTooltipTrigger
                side="right"
                render={
                  <button
                    type="button"
                    aria-label={actionLabel}
                    onClick={action.run}
                    onPointerDown={action.onPointerDown}
                    className={cn(
                      "inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-sidebar-row-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      "pointer-events-none opacity-0 group-hover/sidebar-row:pointer-events-auto group-hover/sidebar-row:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100",
                    )}
                  />
                }
                label={actionLabel}
              >
                <ActionIcon aria-hidden className="size-3.5" />
              </SharedTooltipTrigger>
            ) : null}
          </>
        )}
      </span>
    </>
  );
}

/** Joins the active row to the conversation pane: an outline on the row and curved corners at the seam. */
export function QuietConversationJoin() {
  return (
    <>
      <span
        aria-hidden
        data-sidebar-conversation-outline
        className="pointer-events-none absolute inset-y-0 start-0 hidden rounded-s-md border border-e-0 border-sidebar-border md:block"
      />
      <span
        aria-hidden
        data-sidebar-conversation-join
        className="pointer-events-none absolute inset-y-0 end-0 hidden bg-background md:block"
      />
    </>
  );
}

/** The joining row's list item reaches the sidebar's edge. */
QuietConversationJoin.item =
  "relative md:-me-(--sidebar-content-inset) md:pe-(--sidebar-content-inset)";
/** The joining row's surface; below md it stays a pill. */
QuietConversationJoin.row =
  "bg-sidebar-row-active text-sidebar-foreground light:max-md:ring-1 light:max-md:ring-inset light:max-md:ring-sidebar-border/70 md:rounded-e-none md:bg-background forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2";
