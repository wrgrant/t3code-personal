import { create } from "zustand";

import { requestPrimaryServer } from "../primaryServerRequest";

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

export const useDefaultToolsStore = create<{ open: boolean }>(() => ({ open: false }));

export function openDefaultTools(): void {
  useDefaultToolsStore.setState({ open: true });
}

export function closeDefaultTools(): void {
  useDefaultToolsStore.setState({ open: false });
}

export async function loadDefaultTools(): Promise<DefaultToolsListing> {
  return (await requestPrimaryServer(ROUTE)) as DefaultToolsListing;
}

/**
 * Sets one server's default. With `keepOn`, those threads first get their own "on" switch, so
 * turning the default off leaves them as they are.
 */
export async function saveDefaultTool(
  id: string,
  on: boolean,
  keepOn: ReadonlyArray<string> = [],
): Promise<DefaultToolsSaveResult> {
  const body = JSON.stringify({ defaults: { [id]: on ? "on" : "off" }, keepOn });
  return (await requestPrimaryServer(ROUTE, { method: "POST", body })) as DefaultToolsSaveResult;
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
