import type { EnvironmentId } from "@t3tools/contracts";

import { requestEnvironmentRoute, requestFirstAnswering } from "../environmentRequest";

/** The server's route (apps/server/src/personal/threadTools/http.ts) owns the profile file. */
const ROUTE = "/api/personal/thread-tools/defaults";

/** The Personal settings page, where William sets each server's default. */
export const PERSONAL_SETTINGS_PATH = "/settings/personal";

export interface DefaultToolUser {
  readonly threadId: string;
  readonly title: string;
  /** At work now; its switches can change only once it finishes. */
  readonly running: boolean;
}

/** What a server's tool definitions cost a prompt: Claude's count, or an estimate. */
export interface ServerSize {
  /** Every tool definition plus the server's instructions. */
  readonly tokens: number;
  /** The part a deferring provider puts in the prompt up front; the rest loads on a tool search. */
  readonly upfront: number;
  readonly tools: number;
  readonly measuredAt: string;
  /** Estimated from the definitions' length (Codex reports definitions, not tokens). */
  readonly estimated?: boolean;
}

/** The providers whose own servers the fork server lists. */
export type NativeProvider = "claude" | "codex" | "cursor" | "antigravity" | "gemini";

export const PROVIDER_LABELS: Readonly<Record<NativeProvider, string>> = {
  claude: "Claude",
  codex: "Codex",
  cursor: "Cursor",
  antigravity: "Antigravity",
  gemini: "Gemini CLI",
};

/** A thread's provider (its driver kind, such as `claudeAgent`) as the fork server names it. */
export function nativeProvider(driver: string | null | undefined): NativeProvider | null {
  if (driver === "claudeAgent") return "claude";
  return driver === "codex" || driver === "cursor" || driver === "antigravity" ? driver : null;
}

/**
 * How each provider loads MCP tools, which decides what a server costs it up front. Claude and
 * Codex defer MCP tools behind tool search; Antigravity reaches T3's own tools through
 * `tool_search` and `tool_call` but lists other servers' tools in full; Cursor lists everything.
 */
const DEFERS: Readonly<
  Record<NativeProvider, { readonly own: boolean; readonly others: boolean }>
> = {
  claude: { own: true, others: true },
  codex: { own: true, others: true },
  antigravity: { own: true, others: false },
  cursor: { own: false, others: false },
  gemini: { own: false, others: false },
};

/**
 * What a server costs this provider's prompt each turn, and whether that is an estimate. `own`:
 * T3's own server, which some providers defer when they list other servers in full. Without a
 * provider, Claude's figure.
 */
export function upfrontFor(
  size: ServerSize,
  provider: NativeProvider | null,
  own: boolean,
): { readonly tokens: number; readonly estimated: boolean } {
  const target = provider ?? "claude";
  const defers = own ? DEFERS[target].own : DEFERS[target].others;
  return {
    tokens: defers ? size.upfront : size.tokens,
    estimated: size.estimated === true || target !== "claude",
  };
}

export interface DefaultToolServer {
  readonly id: string;
  readonly label: string;
  readonly providers: ReadonlyArray<NativeProvider>;
  /** Providers that load it where T3 cannot switch it off; empty when it is switchable. */
  readonly locked: ReadonlyArray<NativeProvider>;
  readonly toolCount: number | null;
  readonly on: boolean;
  /** T3's own servers: always on. */
  readonly fixed: boolean;
  /** `t3`: T3's own servers and the ones T3's settings define; `provider`: a provider loads it. */
  readonly source: "t3" | "provider";
  /** A T3-managed server's URL or command, or "claude.ai" for a connector. */
  readonly detail: string;
  /** Null until a Claude session counts it or a Codex session lists its tools. */
  readonly size: ServerSize | null;
  /** Open threads following the default that called this server's tools in recent turns. */
  readonly usedBy: ReadonlyArray<DefaultToolUser>;
}

export interface DefaultToolsListing {
  readonly servers: ReadonlyArray<DefaultToolServer>;
}

export interface DefaultToolsSaveResult extends DefaultToolsListing {
  readonly kept: ReadonlyArray<string>;
  readonly skipped: ReadonlyArray<{ readonly threadId: string; readonly reason: string }>;
}

/**
 * The listing from `target`, or, without one, from the first of `candidates` (this machine's
 * environment first) whose server answers the route. Rejects when none does.
 */
export async function loadDefaultTools(
  target: EnvironmentId | null,
  candidates: ReadonlyArray<EnvironmentId>,
): Promise<{ readonly environmentId: EnvironmentId; readonly listing: DefaultToolsListing }> {
  if (target !== null) {
    const listing = (await requestEnvironmentRoute(target, ROUTE)) as DefaultToolsListing;
    return { environmentId: target, listing };
  }
  const answer = await requestFirstAnswering(candidates, ROUTE);
  if (answer === null) throw new Error("No connected T3 server serves default tools.");
  return { environmentId: answer.environmentId, listing: answer.body as DefaultToolsListing };
}

/**
 * Sets one server's default. With `keepOn`, those threads first get their own "on" switch, so
 * turning the default off leaves them as they are.
 */
export async function saveDefaultTool(
  environmentId: EnvironmentId,
  id: string,
  on: boolean,
  keepOn: ReadonlyArray<string> = [],
): Promise<DefaultToolsSaveResult> {
  const body = JSON.stringify({ defaults: { [id]: on ? "on" : "off" }, keepOn });
  return (await requestEnvironmentRoute(environmentId, ROUTE, {
    method: "POST",
    body,
  })) as DefaultToolsSaveResult;
}

/** Where a server comes from, as dim metadata: "T3 · http://…", "claude.ai · Claude", "Claude, Codex". */
export function serverSource(server: DefaultToolServer): string {
  if (server.source === "t3") return server.detail ? `T3 · ${server.detail}` : "T3";
  const providers = server.providers.map((provider) => PROVIDER_LABELS[provider]).join(", ");
  return [server.detail, providers].filter((part) => part.length > 0).join(" · ");
}

/** "480", "28.6k". */
export function formatTokens(tokens: number): string {
  if (tokens < 1000) return String(Math.round(tokens));
  const thousands = tokens / 1000;
  return `${thousands >= 100 ? Math.round(thousands) : thousands.toFixed(1)}k`;
}
