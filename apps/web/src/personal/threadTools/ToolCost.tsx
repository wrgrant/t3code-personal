import { useGT } from "gt-react";
import type { ReactElement } from "react";

import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { cn } from "~/lib/utils";
import {
  formatTokens,
  type NativeProvider,
  PROVIDER_LABELS,
  type ServerSize,
  upfrontFor,
} from "./defaultTools";

/** One hue for every cost mark: the theme's info blue (passes the dataviz checks in both modes). */
const ON_FILL = "bg-info";
/** What turning a server on would add: the same mark, recessive. */
const OFF_FILL = "bg-muted-foreground/40";

export interface CostPart {
  readonly id: string;
  readonly label: string;
  readonly size: ServerSize;
  /** What it costs the thread's provider each turn. */
  readonly upfront: number;
  readonly estimated: boolean;
}

/** A server's size as a part of a total, for `provider` (Claude's figures without one). */
export function costPart(
  server: { readonly id: string; readonly label: string; readonly size: ServerSize },
  provider: NativeProvider | null,
  own: boolean,
): CostPart {
  const upfront = upfrontFor(server.size, provider, own);
  return { ...server, upfront: upfront.tokens, estimated: upfront.estimated };
}

/** The hover text for a server's size, in plain terms, for the thread's provider. */
export function useDescribeSize() {
  const gt = useGT();
  return (size: ServerSize | null, provider: NativeProvider | null = null, own = false): string => {
    if (size === null) {
      return gt`Size unknown until first use: a Claude session counts it, a Codex session lists its tools for an estimate.`;
    }
    const source = size.estimated
      ? gt`Estimated from its tool definitions (about 2.4 characters a token).`
      : gt`Claude’s count.`;
    const full = gt`Full ≈ ${{ tokens: size.tokens.toLocaleString() }} tokens for ${{ count: String(size.tools) }} tools and instructions.`;
    if (provider === null) return `${full} ${source}`;
    const upfront = upfrontFor(size, provider, own);
    return `${gt`${{ provider: PROVIDER_LABELS[provider] }} pays ≈ ${{ upfront: upfront.tokens.toLocaleString() }} tokens up front each turn.`} ${full} ${source}`;
  };
}

/** Wraps `children` in a hover tooltip showing `label`, for text that truncates. */
export function HoverText(props: { label: string; children: ReactElement }) {
  return <SharedTooltipTrigger render={props.children} label={props.label} />;
}

/** "≈ est.", dim, after a figure that is an estimate. */
function EstimateMark() {
  const gt = useGT();
  return <span className="text-muted-foreground/70" data-size-estimate>{` ${gt`est.`}`}</span>;
}

/** "49 · 28.6k": up front in the text color, full size dimmer; or the full size alone. */
export function SizeFigures(props: {
  upfront: number | null;
  tokens: number;
  estimated: boolean;
  className?: string;
}) {
  return (
    <span className={cn("whitespace-nowrap tabular-nums", props.className)}>
      {props.upfront === null ? null : (
        <span className="text-foreground/80" data-size-upfront={props.upfront}>
          {`${props.estimated ? "≈ " : ""}${formatTokens(props.upfront)}`}
        </span>
      )}
      <span
        className={props.upfront === null ? "text-foreground/80" : "text-muted-foreground/70"}
        data-size-full={props.tokens}
      >
        {`${props.upfront === null ? (props.estimated ? "≈ " : "") : " · "}${formatTokens(props.tokens)}`}
      </span>
      {props.estimated ? <EstimateMark /> : null}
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
  const upfront = props.parts.reduce((sum, part) => sum + part.upfront, 0);
  const tokens = props.parts.reduce((sum, part) => sum + part.size.tokens, 0);
  const estimated = props.parts.some((part) => part.estimated);
  const label = gt`≈ ${{ upfront: formatTokens(upfront) }} tokens up front, ≈ ${{ tokens: formatTokens(tokens) }} full`;
  return (
    <div className={cn("space-y-1.5", props.className)} data-tool-cost-total={tokens}>
      <p className="flex items-baseline justify-between gap-3 text-muted-foreground text-xs">
        <span className="tabular-nums">
          <span className="font-medium text-foreground">{`≈ ${formatTokens(upfront)}`}</span>
          {` ${gt`up front`} · `}
          <span className="font-medium text-foreground/70">{`≈ ${formatTokens(tokens)}`}</span>
          {` ${gt`full`}`}
          {estimated ? <EstimateMark /> : null}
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
            label={gt`${{ label: part.label }}: ≈ ${{ upfront: formatTokens(part.upfront) }} up front, ≈ ${{ tokens: formatTokens(part.size.tokens) }} full`}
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
 * A server's sizes above a short bar of its full size, on a scale shared by the list; the bar is
 * recessive while the server is off. `upfront` null shows the full size alone.
 */
export function ServerCost(props: {
  size: ServerSize | null;
  upfront: { readonly tokens: number; readonly estimated: boolean } | null;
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
            <SizeFigures
              upfront={props.upfront?.tokens ?? null}
              tokens={size.tokens}
              estimated={props.upfront?.estimated ?? size.estimated === true}
            />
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
