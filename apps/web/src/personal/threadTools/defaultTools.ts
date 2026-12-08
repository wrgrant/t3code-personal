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

/** What a server's tool definitions cost a prompt, as Claude counted them. */
export interface ServerSize {
  /** Every tool definition plus the server's instructions. */
  readonly tokens: number;
  /** The part Claude puts in the prompt up front; it loads the rest when a tool is searched for. */
  readonly upfront: number;
  readonly tools: number;
  readonly measuredAt: string;
}

export interface DefaultToolServer {
  readonly id: string;
  readonly label: string;
  readonly providers: ReadonlyArray<"claude" | "codex">;
  readonly toolCount: number | null;
  readonly on: boolean;
  /** T3's own servers: always on. */
  readonly fixed: boolean;
  /** `t3`: T3's own servers and the ones T3's settings define; `provider`: a provider loads it. */
  readonly source: "t3" | "provider";
  /** A T3-managed server's URL or command, or "claude.ai" for a connector. */
  readonly detail: string;
  /** Null until a Claude session that had the server on counts it. */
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
  const providers = server.providers.map((p) => (p === "claude" ? "Claude" : "Codex")).join(", ");
  return [server.detail, providers].filter((part) => part.length > 0).join(" · ");
}

/** "480", "28.6k". */
export function formatTokens(tokens: number): string {
  if (tokens < 1000) return String(Math.round(tokens));
  const thousands = tokens / 1000;
  return `${thousands >= 100 ? Math.round(thousands) : thousands.toFixed(1)}k`;
}
