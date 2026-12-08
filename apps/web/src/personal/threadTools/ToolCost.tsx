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
  readonly size: ServerSize;
}

/** The hover text for a server's size, in plain terms. */
export function useDescribeSize() {
  const gt = useGT();
  return (size: ServerSize | null): string =>
    size === null
      ? gt`Size unknown until first use: a Claude session with it on counts it.`
      : gt`Up front ≈ ${{ upfront: size.upfront.toLocaleString() }} tokens: what a Claude session pays each turn with tool search on. Full ≈ ${{ tokens: size.tokens.toLocaleString() }} tokens for ${{ count: String(size.tools) }} tools and instructions: what a provider without deferral pays, and what the tools cost once loaded.`;
}

/** Wraps `children` in a hover tooltip showing `label`, for text that truncates. */
export function HoverText(props: { label: string; children: ReactElement }) {
  return <SharedTooltipTrigger render={props.children} label={props.label} />;
}

/** "49 · 28.6k": up front in the text color, full size dimmer. */
export function SizeFigures(props: { upfront: number; tokens: number; className?: string }) {
  return (
    <span className={cn("whitespace-nowrap tabular-nums", props.className)}>
      <span className="text-foreground/80" data-size-upfront={props.upfront}>
        {formatTokens(props.upfront)}
      </span>
      <span className="text-muted-foreground/70" data-size-full={props.tokens}>
        {` · ${formatTokens(props.tokens)}`}
      </span>
    </span>
  );
}

/**
 * The servers that are on: both totals, and one thin bar of their full sizes split by server
 * (2px surface gaps), with how many have no size yet. Hover names each part.
 */
export function CostSummary(props: {
  parts: ReadonlyArray<CostPart>;
  unknown: number;
  className?: string;
}) {
  const gt = useGT();
  const upfront = props.parts.reduce((sum, part) => sum + part.size.upfront, 0);
  const tokens = props.parts.reduce((sum, part) => sum + part.size.tokens, 0);
  const label = gt`≈ ${{ upfront: formatTokens(upfront) }} tokens up front, ≈ ${{ tokens: formatTokens(tokens) }} full`;
  return (
    <div className={cn("space-y-1.5", props.className)} data-tool-cost-total={tokens}>
      <p className="flex items-baseline justify-between gap-3 text-muted-foreground text-xs">
        <span className="tabular-nums">
          <span className="font-medium text-foreground">{`≈ ${formatTokens(upfront)}`}</span>
          {` ${gt`up front`} · `}
          <span className="font-medium text-foreground/70">{`≈ ${formatTokens(tokens)}`}</span>
          {` ${gt`full`}`}
        </span>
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
          ...props.parts.map((part) => `${part.label} ${formatTokens(part.size.tokens)}`),
        ].join(", ")}
      >
        {props.parts.map((part) => (
          <HoverText
            key={part.id}
            label={gt`${{ label: part.label }}: ≈ ${{ upfront: formatTokens(part.size.upfront) }} up front, ≈ ${{ tokens: formatTokens(part.size.tokens) }} full`}
          >
            <span
              className={cn("h-full min-w-1 first:rounded-s-full last:rounded-e-full", ON_FILL)}
              style={{ flexGrow: part.size.tokens, flexBasis: 0 }}
            />
          </HoverText>
        ))}
      </div>
    </div>
  );
}

/**
 * A server's two sizes above a short bar of its full size, on a scale shared by the list; the
 * bar is recessive while the server is off.
 */
export function ServerCost(props: {
  size: ServerSize | null;
  max: number;
  on: boolean;
  title: string;
  /** What to print when the size is unknown. */
  unknown: string;
  className?: string;
}) {
  const { size } = props;
  return (
    <HoverText label={props.title}>
      <span
        className={cn("flex shrink-0 flex-col items-end gap-1", props.className)}
        data-tool-cost={size?.tokens ?? "unknown"}
      >
        <span className="text-xs leading-none">
          {size === null ? (
            <span className="text-muted-foreground">{props.unknown}</span>
          ) : (
            <SizeFigures upfront={size.upfront} tokens={size.tokens} />
          )}
        </span>
        <span className="h-1 w-full overflow-hidden rounded-full bg-muted">
          {size === null || props.max <= 0 ? null : (
            <span
              className={cn("block h-full rounded-full", props.on ? ON_FILL : OFF_FILL)}
              style={{ width: `${Math.max(4, (size.tokens / props.max) * 100)}%` }}
            />
          )}
        </span>
      </span>
    </HoverText>
  );
}
