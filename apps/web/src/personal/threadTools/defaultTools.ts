import type { EnvironmentId } from "@t3tools/contracts";
import { create } from "zustand";

import { requestEnvironmentRoute, requestFirstAnswering } from "../environmentRequest";

/** The server's route (apps/server/src/personal/threadTools/http.ts) owns the profile file. */
const ROUTE = "/api/personal/thread-tools/defaults";

export interface DefaultToolUser {
  readonly threadId: string;
  readonly title: string;
  /** At work now; its switches can change only once it finishes. */
  readonly running: boolean;
}

export interface DefaultToolServer {
  readonly id: string;
  readonly label: string;
  readonly providers: ReadonlyArray<"claude" | "codex">;
  readonly toolCount: number | null;
  readonly on: boolean;
  /** T3's own servers: always on. */
  readonly fixed: boolean;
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

interface DefaultToolsState {
  readonly open: boolean;
  /** The environment whose defaults to show: the open thread's, or null for the first fork server. */
  readonly environmentId: EnvironmentId | null;
}

export const useDefaultToolsStore = create<DefaultToolsState>(() => ({
  open: false,
  environmentId: null,
}));

/** Each environment's server keeps its own defaults; pass the thread's environment when there is one. */
export function openDefaultTools(environmentId: EnvironmentId | null = null): void {
  useDefaultToolsStore.setState({ open: true, environmentId });
}

export function closeDefaultTools(): void {
  useDefaultToolsStore.setState({ open: false });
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

/** "Claude · Codex · 12 tools", or "T3" for T3's own servers. */
export function describeServer(server: DefaultToolServer): string {
  if (server.fixed) return "T3";
  const providers = server.providers.map((p) => (p === "claude" ? "Claude" : "Codex"));
  const tools =
    server.toolCount === null
      ? []
      : [`${server.toolCount} tool${server.toolCount === 1 ? "" : "s"}`];
  return [...providers, ...tools].join(" · ");
}
