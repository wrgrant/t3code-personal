import type { KeyboardEvent } from "react";

import type { CommandPaletteGroup } from "~/components/CommandPalette.logic";

type PaletteItem = CommandPaletteGroup["items"][number];

/**
 * The fork's palette keys, checked before upstream's. Returns true when it handled the key.
 * - 1–9, 0 on the open palette jump to that recent thread; Option+digit types the digit instead.
 * - Tab on an empty search switches to commands only (`>`); Tab again switches back to threads.
 * - Ctrl+N and Ctrl+P move down and up.
 */
export function handlePersonalPaletteKeyDown(
  event: KeyboardEvent<HTMLInputElement>,
  input: {
    query: string;
    groups: ReadonlyArray<CommandPaletteGroup>;
    setQuery: (query: string) => void;
    executeItem: (item: PaletteItem) => void;
  },
): boolean {
  if (event.nativeEvent.isComposing || event.keyCode === 229) return false;
  const handled = () => {
    event.preventDefault();
    event.stopPropagation();
    return true;
  };
  const plain = !event.ctrlKey && !event.metaKey && !event.shiftKey;

  const recentGroup = input.groups.find((group) => group.value === "recent-threads");
  if (input.query === "" && recentGroup && plain) {
    const optionDigit = event.altKey ? /^Digit([0-9])$/.exec(event.code)?.[1] : undefined;
    const jump = event.altKey
      ? undefined
      : recentGroup.items.find((item) => item.quickJump === event.key);
    if (optionDigit !== undefined) {
      input.setQuery(optionDigit);
      return handled();
    }
    if (jump) {
      if (!event.repeat) input.executeItem(jump);
      return handled();
    }
  }

  if (
    event.key === "Tab" &&
    plain &&
    !event.altKey &&
    (input.query === "" || input.query === ">")
  ) {
    input.setQuery(input.query === "" ? ">" : "");
    return handled();
  }

  if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
    const arrow = event.key === "n" ? "ArrowDown" : event.key === "p" ? "ArrowUp" : null;
    if (arrow) {
      // Let the autocomplete move its own active descendant and scroll the virtual row.
      event.currentTarget.dispatchEvent(
        new window.KeyboardEvent("keydown", { key: arrow, bubbles: true, cancelable: true }),
      );
      return handled();
    }
  }
  return false;
}
