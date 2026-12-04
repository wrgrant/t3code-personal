import { type KeyboardEvent, useRef } from "react";

import { cn } from "~/lib/utils";

/**
 * A row of choices that takes focus as one Tab stop. Arrows or Ctrl+N / Ctrl+P move, typing jumps
 * to a match, and digits pick by position when `numbered`. Enter submits the form around it.
 */
export function ChoiceRow(props: {
  label: string;
  items: ReadonlyArray<{ readonly id: string; readonly label: string }>;
  value: string | null;
  onChange: (id: string) => void;
  onSubmit: () => void;
  numbered?: boolean;
}) {
  const typed = useRef({ text: "", at: 0 });
  const index = props.items.findIndex((item) => item.id === props.value);
  const move = (by: number) => {
    const count = props.items.length;
    if (count === 0) return;
    const next = props.items[(((index === -1 ? 0 : index + by) % count) + count) % count];
    if (next) props.onChange(next.id);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const key = event.key;
    const chord = event.ctrlKey || event.metaKey;
    const handled = () => {
      event.preventDefault();
      event.stopPropagation();
    };
    if (key === "Enter" && !event.shiftKey) return (handled(), props.onSubmit());
    if (key === "ArrowRight" || key === "ArrowDown" || (chord && key === "n"))
      return (handled(), move(1));
    if (key === "ArrowLeft" || key === "ArrowUp" || (chord && key === "p"))
      return (handled(), move(-1));
    if (chord || event.altKey || key.length !== 1) return;
    if (props.numbered && /^[1-9]$/.test(key)) {
      const item = props.items[Number(key) - 1];
      if (item) props.onChange(item.id);
      return handled();
    }
    // Type-ahead: letters typed within a second build one search.
    const now = event.timeStamp;
    typed.current = {
      text: (now - typed.current.at < 1_000 ? typed.current.text : "") + key.toLowerCase(),
      at: now,
    };
    const match = props.items.find((item) =>
      item.label.toLowerCase().replace(/\s+/g, "").includes(typed.current.text),
    );
    if (match) props.onChange(match.id);
    handled();
  };
  return (
    <div className="flex min-w-0 items-center gap-2">
      <span className="w-12 shrink-0 text-xs text-muted-foreground">{props.label}</span>
      <div
        role="radiogroup"
        aria-label={props.label}
        tabIndex={0}
        onKeyDown={onKeyDown}
        className="group/choices flex min-w-0 flex-wrap gap-1 rounded-md p-0.5 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {props.items.map((item, position) => {
          const checked = item.id === props.value;
          return (
            <button
              key={item.id}
              type="button"
              role="radio"
              aria-checked={checked}
              tabIndex={-1}
              onClick={() => props.onChange(item.id)}
              className={cn(
                "inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs",
                checked
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
              )}
            >
              {props.numbered ? (
                <span aria-hidden className="tabular-nums text-muted-foreground/70">
                  {position + 1}
                </span>
              ) : null}
              {item.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}
