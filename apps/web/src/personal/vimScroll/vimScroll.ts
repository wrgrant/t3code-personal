import { isMacPlatform } from "~/lib/utils";

/** The composer marks itself with this while vim mode is in normal mode, where Ctrl+D/U are free. */
export const VIM_NORMAL_ATTRIBUTE = "data-vim-mode";

/** The thread timeline's wrapper; the scrolling element is inside it. */
const TIMELINE_SELECTOR = "[data-assistant-citation-viewport]";

/**
 * Ctrl+D scrolls down half a page and Ctrl+U up, unless the key means something where it lands.
 * Mac only: elsewhere Ctrl is the app's mod key, and Ctrl+D toggles the diff.
 */
export function halfPageDirection(
  event: KeyboardEvent,
  isMac = isMacPlatform(navigator.platform),
): 1 | -1 | null {
  if (!isMac || !event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return null;
  if (event.defaultPrevented || event.isComposing) return null;
  const key = event.key.toLowerCase();
  const direction = key === "d" ? 1 : key === "u" ? -1 : null;
  if (direction === null || isTextField(event.target)) return null;
  return direction;
}

function isTextField(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.closest(`[${VIM_NORMAL_ATTRIBUTE}="normal"]`)) return false;
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    target.isContentEditable
  );
}

function scrollerIn(root: Element): HTMLElement | null {
  const candidates = [root, ...root.querySelectorAll("*")];
  for (const element of candidates) {
    if (!(element instanceof HTMLElement)) continue;
    const overflow = getComputedStyle(element).overflowY;
    if (
      (overflow === "auto" || overflow === "scroll") &&
      element.scrollHeight > element.clientHeight
    )
      return element;
  }
  return null;
}

/**
 * The timeline to scroll: the one around the focus (a peek or side chat), otherwise the largest
 * one on screen, which is the open thread.
 */
function findThreadScroller(focus: Element | null): HTMLElement | null {
  const timelines = [...document.querySelectorAll(TIMELINE_SELECTOR)];
  const owner =
    focus === null
      ? undefined
      : timelines.find((timeline) => {
          const pane = timeline.closest("[role=dialog], [data-side-chat-pane]");
          return pane !== null && pane.contains(focus);
        });
  const ranked = owner
    ? [owner]
    : timelines
        .filter((timeline) => timeline.closest("[role=dialog], [data-side-chat-pane]") === null)
        .toSorted((a, b) => area(b) - area(a));
  for (const timeline of ranked) {
    const scroller = scrollerIn(timeline);
    if (scroller) return scroller;
  }
  return null;
}

function area(element: Element): number {
  const rect = element.getBoundingClientRect();
  return rect.width * rect.height;
}

export function handleHalfPageScroll(event: KeyboardEvent): boolean {
  const direction = halfPageDirection(event);
  if (direction === null) return false;
  const scroller = findThreadScroller(document.activeElement);
  if (!scroller) return false;
  event.preventDefault();
  event.stopPropagation();
  scroller.scrollBy({ top: (direction * scroller.clientHeight) / 2, behavior: "smooth" });
  return true;
}
