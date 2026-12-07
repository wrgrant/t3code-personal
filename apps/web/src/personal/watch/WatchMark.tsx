import { cn } from "~/lib/utils";
import { useIsWatched } from "./watchStore";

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
