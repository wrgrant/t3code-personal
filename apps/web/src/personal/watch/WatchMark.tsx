import type { CSSProperties } from "react";

import { cn } from "~/lib/utils";
import { useRowPressureStage, useRowPressureTint } from "./pressureStore";
import { useIsWatched } from "./watchStore";
import "./watchPressure.css";

/**
 * A watched thread's marks, drawn over the row's 24px status slot so nothing moves: a green ring
 * around the working dot, a solid green dot 2.5x the done dot's size while the finish is unseen,
 * and the ring alone once it has been opened.
 */
export function WatchMark(props: { finishedUnseen: boolean; className?: string | undefined }) {
  return (
    <span
      aria-hidden
      data-watch-mark={props.finishedUnseen ? "done" : "ring"}
      className={cn(
        "pointer-events-none absolute rounded-full",
        props.finishedUnseen ? "size-[15px] bg-success" : "size-3 border-2 border-success",
        props.className,
      )}
    />
  );
}

/** The palette's done dot: the big green dot for a watched thread, upstream's gray one otherwise. */
export function PaletteDoneDot(props: { threadKey: string }) {
  const watched = useIsWatched(props.threadKey);
  return watched ? (
    <span aria-hidden data-watch-mark="done" className="size-[15px] rounded-full bg-success" />
  ) : (
    <span aria-hidden className="size-1.5 rounded-full bg-muted-foreground/65" />
  );
}

/**
 * Watch pressure on the whole row (see pressureMachine.ts): a wash that rises from 2 min, breathes
 * from 5, and marks the row the lock leaves uncovered from 8. Positioned over the row, so it never
 * shifts the layout.
 */
export function WatchPressureWash(props: { threadKey: string }) {
  const stage = useRowPressureStage(props.threadKey);
  const tint = useRowPressureTint(props.threadKey);
  if (stage === null || stage === "dot") return null;
  return (
    <span
      aria-hidden
      data-watch-pressure={stage}
      data-watch-pressure-row={props.threadKey}
      style={{ "--watch-pressure-tint": tint / 100 } as CSSProperties}
    />
  );
}
