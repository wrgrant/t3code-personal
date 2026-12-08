import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";

import { requestEnvironmentRoute } from "../environmentRequest";
import type { AgentRole } from "./agentShelf.logic";

/** The server's route (apps/server/src/personal/agentRoles.ts) owns the roles. */
const ROUTE = "/api/personal/agent-roles";

interface AgentRolesState {
  /** A mirror of every connected server's agent roles, by thread key. */
  roles: Readonly<Record<string, AgentRole>>;
  /** Each environment's keys, so one environment's refresh leaves the others' roles. */
  byEnvironment: Readonly<Record<string, ReadonlyArray<string>>>;
  /** Environments whose server answered without the fork's route (an upstream server). */
  unserved: Readonly<Record<string, true>>;
}

export const useAgentRolesStore = create<AgentRolesState>()(() => ({
  roles: {},
  byEnvironment: {},
  unserved: {},
}));

export function useAgentRole(threadKey: string | null): AgentRole | null {
  return useAgentRolesStore((state) =>
    threadKey === null ? null : (state.roles[threadKey] ?? null),
  );
}

export function canMakeAgent(threadRef: ScopedThreadRef): boolean {
  return !(threadRef.environmentId in useAgentRolesStore.getState().unserved);
}

const isNotFound = (error: unknown) =>
  typeof error === "object" && error !== null && "status" in error && error.status === 404;

function setEnvironmentRoles(
  environmentId: EnvironmentId,
  entries: ReadonlyArray<readonly [string, AgentRole]>,
) {
  useAgentRolesStore.setState((state) => {
    const roles: Record<string, AgentRole> = { ...state.roles };
    for (const key of state.byEnvironment[environmentId] ?? []) delete roles[key];
    for (const [key, role] of entries) roles[key] = role;
    return {
      roles,
      byEnvironment: { ...state.byEnvironment, [environmentId]: entries.map(([key]) => key) },
    };
  });
}

/** Replaces the environment's part of the mirror with its server's roles. */
export async function refreshAgentRoles(environmentId: EnvironmentId): Promise<void> {
  let body: { roles?: Readonly<Record<string, AgentRole>> };
  try {
    body = (await requestEnvironmentRoute(environmentId, ROUTE)) as typeof body;
  } catch (error) {
    if (isNotFound(error)) {
      setEnvironmentRoles(environmentId, []);
      useAgentRolesStore.setState((state) => ({
        unserved: { ...state.unserved, [environmentId]: true },
      }));
    }
    throw error;
  }
  setEnvironmentRoles(
    environmentId,
    Object.entries(body.roles ?? {}).map(
      ([threadId, role]) =>
        [scopedThreadKey({ environmentId, threadId } as ScopedThreadRef), role] as const,
    ),
  );
}

function setLocal(key: string, role: AgentRole | null) {
  useAgentRolesStore.setState((state) => {
    const { [key]: _previous, ...rest } = state.roles;
    return { roles: role === null ? rest : { ...rest, [key]: role } };
  });
}

/**
 * Sets the thread's role on its own environment's server. The mirror moves at once; a failed
 * request puts it back and calls `onError`.
 */
export function setAgentRole(
  threadRef: ScopedThreadRef,
  role: AgentRole | null,
  onError: (error: unknown) => void = () => {},
): void {
  const key = scopedThreadKey(threadRef);
  const previous = useAgentRolesStore.getState().roles[key] ?? null;
  if (previous === role) return;
  setLocal(key, role);
  requestEnvironmentRoute(threadRef.environmentId, ROUTE, {
    method: "POST",
    body: JSON.stringify({ threadId: threadRef.threadId, role }),
  }).catch((error: unknown) => {
    setLocal(key, previous);
    onError(error);
  });
}
