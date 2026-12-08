import { useGT } from "gt-react";
import type { ReactElement } from "react";

import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { cn } from "~/lib/utils";
import { formatTokens, type ServerSize } from "./defaultTools";

/** One hue for every cost mark: the theme's info blue (passes the dataviz checks in both modes). */
const ON_FILL = "bg-info";
/** What turning a server on would add: the same mark, recessive. */
const OFF_FILL = "bg-muted-foreground/40";

export interface CostPart {
  readonly id: string;
  readonly label: string;
  readonly tokens: number;
}

/** The hover text for a server's size, in plain terms. */
export function useDescribeSize() {
  const gt = useGT();
  return (size: ServerSize | null): string =>
    size === null
      ? gt`Size unknown until first use: a Claude session with it on counts it.`
      : gt`≈ ${{ tokens: size.tokens.toLocaleString() }} tokens for ${{ count: String(size.tools) }} tools and instructions, as Claude counted them. ≈ ${{ upfront: size.upfront.toLocaleString() }} sit in the prompt up front; Claude loads the rest when a tool is searched for.`;
}

/** Wraps `children` in a hover tooltip showing `label`, for text that truncates. */
export function HoverText(props: { label: string; children: ReactElement }) {
  return <SharedTooltipTrigger render={props.children} label={props.label} />;
}

/**
 * The total for the servers that are on, as one thin bar split by server (2px surface gaps),
 * with the total and how many servers have no size yet. Hover names each part.
 */
export function CostSummary(props: {
  parts: ReadonlyArray<CostPart>;
  unknown: number;
  className?: string;
}) {
  const gt = useGT();
  const total = props.parts.reduce((sum, part) => sum + part.tokens, 0);
  const label = gt`≈ ${{ tokens: formatTokens(total) }} tokens`;
  return (
    <div className={cn("space-y-1.5", props.className)} data-tool-cost-total={total}>
      <p className="flex items-baseline justify-between gap-3 text-muted-foreground text-xs">
        <span className="font-medium text-foreground tabular-nums">{label}</span>
        {props.unknown > 0 ? (
          <span>{gt`${{ count: String(props.unknown) }} unknown until first use`}</span>
        ) : null}
      </p>
      <div
        className={cn(
          "flex h-1.5 w-full gap-0.5 overflow-hidden rounded-full",
          props.parts.length === 0 && "bg-muted",
        )}
        role="img"
        aria-label={[
          label,
          ...props.parts.map((part) => `${part.label} ${formatTokens(part.tokens)}`),
        ].join(", ")}
      >
        {props.parts.map((part) => (
          <HoverText
            key={part.id}
            label={gt`${{ label: part.label }}: ≈ ${{ tokens: formatTokens(part.tokens) }} tokens`}
          >
            <span
              className={cn("h-full min-w-1 first:rounded-s-full last:rounded-e-full", ON_FILL)}
              style={{ flexGrow: part.tokens, flexBasis: 0 }}
            />
          </HoverText>
        ))}
      </div>
    </div>
  );
}

/** A server's size on a scale shared by the list: its count above a short bar; "+" while off. */
export function ServerCost(props: {
  tokens: number | null;
  max: number;
  on: boolean;
  title: string;
  /** False where the row already prints the count beside it. */
  showValue?: boolean;
  className?: string;
}) {
  const { tokens } = props;
  return (
    <HoverText label={props.title}>
      <span
        className={cn("flex w-12 shrink-0 flex-col items-end gap-1", props.className)}
        data-tool-cost={tokens ?? "unknown"}
      >
        {props.showValue === false ? null : (
          <span className="text-muted-foreground text-xs tabular-nums leading-none">
            {tokens === null ? "?" : `${props.on ? "" : "+"}${formatTokens(tokens)}`}
          </span>
        )}
        <span className="h-1 w-full overflow-hidden rounded-full bg-muted">
          {tokens === null || props.max <= 0 ? null : (
            <span
              className={cn("block h-full rounded-full", props.on ? ON_FILL : OFF_FILL)}
              style={{ width: `${Math.max(4, (tokens / props.max) * 100)}%` }}
            />
          )}
        </span>
      </span>
    </HoverText>
  );
}
