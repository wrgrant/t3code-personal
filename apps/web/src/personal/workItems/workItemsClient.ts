import type { PreparedConnection } from "@t3tools/client-runtime/connection";

/** Mirrors the server's `presentItem`; the route is fork-only, so its shape lives here. */
export interface WorkItem {
  readonly id: string;
  readonly ref: string;
  readonly ownerThreadId: string;
  readonly requester: string;
  readonly title: string;
  readonly status: WorkItemStatus;
  readonly links: {
    readonly prUrl?: string;
    readonly workerThreadId?: string;
    readonly urls?: ReadonlyArray<string>;
  };
  readonly note?: string;
  readonly wakeAt?: string;
  readonly updatedAt: string;
}

export type WorkItemStatus = "worker on it" | "waiting on William" | "blocked" | "done" | "dropped";

const ROUTE = "/api/personal/work-items";

type Connection = Pick<PreparedConnection, "httpBaseUrl" | "httpAuthorization">;

/**
 * A cookie session (the local web app) or a bearer token (desktop, paired clients). A T3 Connect
 * (DPoP) connection is not supported, so the strip stays hidden there.
 */
export const supportsWorkItems = (connection: Connection): boolean =>
  connection.httpAuthorization === null || connection.httpAuthorization._tag === "Bearer";

const request = async (connection: Connection, init: RequestInit & { path: string }) => {
  const auth = connection.httpAuthorization;
  const response = await fetch(new URL(init.path, connection.httpBaseUrl), {
    ...init,
    cache: "no-store",
    credentials: auth === null ? "include" : "omit",
    headers: {
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      ...(auth?._tag === "Bearer" ? { authorization: `Bearer ${auth.token}` } : {}),
    },
  });
  if (!response.ok) throw new Error(`Work items request failed (${response.status}).`);
  return response.json() as Promise<unknown>;
};

export const fetchWorkItems = async (
  connection: Connection,
  threadId: string,
): Promise<ReadonlyArray<WorkItem>> => {
  const body = (await request(connection, {
    path: `${ROUTE}?threadId=${encodeURIComponent(threadId)}`,
    method: "GET",
  })) as { items: ReadonlyArray<WorkItem> };
  return body.items;
};

export const setWorkItemStatus = async (
  connection: Connection,
  input: { threadId: string; itemId: string; status: WorkItemStatus },
): Promise<void> => {
  await request(connection, {
    path: ROUTE,
    method: "POST",
    body: JSON.stringify({ threadId: input.threadId, item: input.itemId, status: input.status }),
  });
};
