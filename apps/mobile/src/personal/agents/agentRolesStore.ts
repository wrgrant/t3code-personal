import type { AgentRole, AgentWake } from "@t3tools/shared/personal/agentRows";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";

import { scopedThreadKey } from "../../lib/scopedEntities";
import { requestEnvironmentRoute } from "../environmentRoute";

/** The server's route (apps/server/src/personal/agentRoles.ts) owns the roles. */
const ROLES_ROUTE = "/api/personal/agent-roles";
const WORK_ITEMS_ROUTE = "/api/personal/work-items";

export interface AgentWakes {
  readonly nextWake: AgentWake | null;
  readonly overdueWake: AgentWake | null;
}

interface State {
  /** Every connected server's agent roles, by `scopedThreadKey`. */
  readonly roles: Readonly<Record<string, AgentRole>>;
  /** Each environment's keys, so one environment's refresh leaves the others' roles. */
  readonly byEnvironment: Readonly<Record<string, ReadonlyArray<string>>>;
  /** Each agent's next and missed wake, by `scopedThreadKey`. */
  readonly wakes: Readonly<Record<string, AgentWakes>>;
}

let state: State = { roles: {}, byEnvironment: {}, wakes: {} };
const listeners = new Set<() => void>();

function setState(next: State) {
  state = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useAgentRoles(): Readonly<Record<string, AgentRole>> {
  return useSyncExternalStore(
    subscribe,
    () => state.roles,
    () => state.roles,
  );
}

export function useAgentWakes(): Readonly<Record<string, AgentWakes>> {
  return useSyncExternalStore(
    subscribe,
    () => state.wakes,
    () => state.wakes,
  );
}

/** Replaces the environment's roles with its server's. A stock server (404) has none. */
export async function refreshAgentRoles(environmentId: EnvironmentId): Promise<void> {
  let roles: Readonly<Record<string, AgentRole>> = {};
  try {
    const body = (await requestEnvironmentRoute(environmentId, ROLES_ROUTE)) as {
      roles?: Readonly<Record<string, AgentRole>>;
    };
    roles = body.roles ?? {};
  } catch (error) {
    const notFound =
      typeof error === "object" && error !== null && "status" in error && error.status === 404;
    if (!notFound) return; // Keep the last known roles through a network blip.
  }
  const next: Record<string, AgentRole> = { ...state.roles };
  for (const key of state.byEnvironment[environmentId] ?? []) delete next[key];
  const keys: string[] = [];
  for (const [threadId, role] of Object.entries(roles)) {
    const key = scopedThreadKey(environmentId, threadId as ThreadId);
    next[key] = role;
    keys.push(key);
  }
  setState({
    ...state,
    roles: next,
    byEnvironment: { ...state.byEnvironment, [environmentId]: keys },
  });
}

/** Reads one agent's next and missed wake from the work-items route. */
export async function refreshAgentWakes(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): Promise<void> {
  const body = (await requestEnvironmentRoute(
    environmentId,
    `${WORK_ITEMS_ROUTE}?threadId=${encodeURIComponent(threadId)}&nextWake=1`,
  )) as { nextWake?: AgentWake | null; overdueWake?: AgentWake | null };
  setState({
    ...state,
    wakes: {
      ...state.wakes,
      [scopedThreadKey(environmentId, threadId)]: {
        nextWake: body.nextWake ?? null,
        overdueWake: body.overdueWake ?? null,
      },
    },
  });
}
