import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";

import { requestEnvironmentRoute } from "../environmentRequest";
import type { AgentRole } from "./agentShelf.logic";

/** The server's route (apps/server/src/personal/agentRoles.ts) owns the roles. */
const ROUTE = "/api/personal/agent-roles";

/** Why an agent's SOUL.md isn't reaching it, or "ok" (`personal/agentSoul/soulFile.ts`). */
export type SoulStatus =
  | "ok"
  | "missing"
  | "uncommitted"
  | "symlink"
  | "over-cap"
  | "invalid-slug"
  | "unreadable";

export interface AgentSoulMirror {
  readonly slug: string;
  readonly status: SoulStatus | null;
}

interface AgentRolesState {
  /** A mirror of every connected server's agent roles, by thread key. */
  roles: Readonly<Record<string, AgentRole>>;
  /** Each agent's SOUL.md slug and load status, by thread key. */
  souls: Readonly<Record<string, AgentSoulMirror>>;
  /** Each environment's keys, so one environment's refresh leaves the others' roles. */
  byEnvironment: Readonly<Record<string, ReadonlyArray<string>>>;
  /** Environments whose server answered without the fork's route (an upstream server). */
  unserved: Readonly<Record<string, true>>;
  /** Each environment's committed SOUL.md slugs that no agent thread is mapped to. */
  unmappedSouls: Readonly<Record<string, ReadonlyArray<string>>>;
}

export const useAgentRolesStore = create<AgentRolesState>()(() => ({
  roles: {},
  souls: {},
  byEnvironment: {},
  unserved: {},
  unmappedSouls: {},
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
  soulEntries: ReadonlyArray<readonly [string, AgentSoulMirror]> = [],
) {
  useAgentRolesStore.setState((state) => {
    const roles: Record<string, AgentRole> = { ...state.roles };
    const souls: Record<string, AgentSoulMirror> = { ...state.souls };
    for (const key of state.byEnvironment[environmentId] ?? []) {
      delete roles[key];
      delete souls[key];
    }
    for (const [key, role] of entries) roles[key] = role;
    for (const [key, soul] of soulEntries) souls[key] = soul;
    return {
      roles,
      souls,
      byEnvironment: { ...state.byEnvironment, [environmentId]: entries.map(([key]) => key) },
    };
  });
}

/** Replaces the environment's part of the mirror with its server's roles. */
export async function refreshAgentRoles(environmentId: EnvironmentId): Promise<void> {
  let body: {
    roles?: Readonly<Record<string, AgentRole>>;
    soul?: Readonly<Record<string, string>>;
    soulStatus?: Readonly<Record<string, SoulStatus>>;
    unmappedSouls?: ReadonlyArray<string>;
  };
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
  const keyOf = (threadId: string) =>
    scopedThreadKey({ environmentId, threadId } as ScopedThreadRef);
  setEnvironmentRoles(
    environmentId,
    Object.entries(body.roles ?? {}).map(([threadId, role]) => [keyOf(threadId), role] as const),
    Object.entries(body.soul ?? {}).map(
      ([threadId, slug]) =>
        [keyOf(threadId), { slug, status: body.soulStatus?.[threadId] ?? null }] as const,
    ),
  );
  useAgentRolesStore.setState((state) => ({
    unmappedSouls: { ...state.unmappedSouls, [environmentId]: body.unmappedSouls ?? [] },
  }));
}

export function useAgentSoul(threadKey: string | null): AgentSoulMirror | null {
  return useAgentRolesStore((state) =>
    threadKey === null ? null : (state.souls[threadKey] ?? null),
  );
}

/** Points the agent at `agents/<slug>/SOUL.md`, or clears it with null, then refreshes the mirror. */
export async function setAgentSoul(threadRef: ScopedThreadRef, slug: string | null): Promise<void> {
  await requestEnvironmentRoute(threadRef.environmentId, ROUTE, {
    method: "POST",
    body: JSON.stringify({ threadId: threadRef.threadId, soul: slug }),
  });
  await refreshAgentRoles(threadRef.environmentId);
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
