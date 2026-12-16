import { useGT } from "gt-react";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { type KeyboardEvent, useEffect, useRef } from "react";

import { ComposerBanner } from "~/components/chat/ComposerBanner";

/** Paging through a thread's open cards: which one is in view, of how many, and a step. */
export interface Pager {
  readonly index: number;
  readonly total: number;
  readonly onStep: (delta: -1 | 1) => void;
}

/**
 * The card in view remounts on every page (each card keeps its own draft), so the pager that paged
 * takes focus back on the new card, and the arrow keys keep working.
 */
let refocus: -1 | 1 | undefined;

/** "1 of N" between previous and next, in the card's title row. Changes only what's in view. */
export function CardPager({ index, total, onStep }: Pager) {
  const gt = useGT();
  const group = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves DOM focus onto the remounted card's pager once, on mount, after William paged
  useEffect(() => {
    if (refocus === undefined) return;
    const buttons = group.current?.querySelectorAll("button");
    const button = buttons?.[refocus === -1 ? 0 : 1];
    refocus = undefined;
    (button?.disabled === false
      ? button
      : group.current?.closest<HTMLElement>("[tabindex]")
    )?.focus();
  }, []);
  const step = (delta: -1 | 1) => {
    refocus = delta;
    onStep(delta);
  };
  return (
    <div
      ref={group}
      role="group"
      aria-label={gt`Open cards`}
      className="flex flex-none items-center"
      data-card-pager
    >
      <ComposerBanner.Dismiss
        aria-label={gt`Previous card`}
        disabled={index === 0}
        onClick={() => step(-1)}
      >
        <ChevronLeftIcon className="size-3.5" />
      </ComposerBanner.Dismiss>
      <ComposerBanner.Count aria-live="polite" className="px-0.5 font-normal">
        {gt`${{ position: index + 1 }} of ${{ total }}`}
      </ComposerBanner.Count>
      <ComposerBanner.Dismiss
        aria-label={gt`Next card`}
        disabled={index === total - 1}
        onClick={() => step(1)}
      >
        <ChevronRightIcon className="size-3.5" />
      </ComposerBanner.Dismiss>
    </div>
  );
}

/** Left and right arrows page the card while focus is in it, but never inside a text field. */
export function pageWithArrowKeys(event: KeyboardEvent<HTMLElement>, pager: Pager | undefined) {
  if (pager === undefined) return;
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const delta = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
  if (delta === 0) return;
  const target = event.target as HTMLElement;
  if (target.closest("input, textarea, [contenteditable=true]") !== null) return;
  event.preventDefault();
  if (event.currentTarget.contains(document.activeElement)) refocus = delta;
  pager.onStep(delta);
}
