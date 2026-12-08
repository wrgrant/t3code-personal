import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, type ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const requestEnvironmentRoute =
  vi.fn<
    (environmentId: string, route: string, init?: { method?: string; body?: string }) => unknown
  >();
vi.mock("../environmentRequest", () => ({
  requestEnvironmentRoute: async (...args: Parameters<typeof requestEnvironmentRoute>) =>
    requestEnvironmentRoute(...args),
}));

const { canWatch, refreshWatch, toggleWatch, useWatchStore } = await import("./watchStore");

const ref = (environmentId: string, threadId = "thread-1") =>
  ({
    environmentId: EnvironmentId.make(environmentId),
    threadId: ThreadId.make(threadId),
  }) as ScopedThreadRef;

afterEach(() => {
  requestEnvironmentRoute.mockReset();
  useWatchStore.setState({ watched: {}, byEnvironment: {}, unserved: {} });
});

describe("watch (client mirror)", () => {
  it("watches on the thread's own environment and shows the ring at once, then stops", async () => {
    requestEnvironmentRoute.mockResolvedValue({ watched: true });
    expect(toggleWatch(ref("env-remote"))).toBe(true);
    expect(scopedThreadKey(ref("env-remote")) in useWatchStore.getState().watched).toBe(true);
    await vi.waitFor(() => expect(requestEnvironmentRoute).toHaveBeenCalled());
    const [environmentId, route, init] = requestEnvironmentRoute.mock.calls[0]!;
    expect(environmentId).toBe("env-remote");
    expect(route).toBe("/api/personal/watch");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init!.body))).toEqual({ threadId: "thread-1", watched: true });
    expect(toggleWatch(ref("env-remote"))).toBe(false);
    expect(useWatchStore.getState().watched).toEqual({});
  });

  it("takes the ring back when the server can't be reached", async () => {
    requestEnvironmentRoute.mockRejectedValue(new Error("offline"));
    const onError = vi.fn();
    expect(toggleWatch(ref("env-local"), onError)).toBe(true);
    await vi.waitFor(() => expect(onError).toHaveBeenCalled());
    expect(useWatchStore.getState().watched).toEqual({});
  });

  it("mirrors each environment's list, so a settled thread loses its watch and others stay", async () => {
    requestEnvironmentRoute.mockResolvedValueOnce({ threadIds: ["thread-1"] });
    await refreshWatch(EnvironmentId.make("env-a"));
    requestEnvironmentRoute.mockResolvedValueOnce({ threadIds: ["thread-2"] });
    await refreshWatch(EnvironmentId.make("env-b"));
    requestEnvironmentRoute.mockResolvedValueOnce({ threadIds: [] });
    await refreshWatch(EnvironmentId.make("env-a"));
    expect(useWatchStore.getState().watched).toEqual({
      [scopedThreadKey(ref("env-b", "thread-2"))]: true,
    });
  });

  it("stops offering watching on an environment whose server lacks the route", async () => {
    expect(canWatch(ref("env-upstream"))).toBe(true);
    requestEnvironmentRoute.mockRejectedValueOnce({ status: 404 });
    await expect(refreshWatch(EnvironmentId.make("env-upstream"))).rejects.toBeDefined();
    expect(canWatch(ref("env-upstream"))).toBe(false);
    expect(canWatch(ref("env-fork"))).toBe(true);
  });
});
