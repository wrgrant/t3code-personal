import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import type { AgentRole } from "./agentShelf.logic";
import { useAgentRolesStore } from "./agentRolesStore";

const ENVIRONMENT = EnvironmentId.make("environment-shelf");
const VISITED = "2026-12-10T09:00:00.000Z";
const AREA_KEY = "t3-personal:area-agents-expanded";

const shells = vi.hoisted(() => ({ current: [] as ReadonlyArray<unknown> }));
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useQuietThreadShells: () => shells.current as never,
}));
// The shelf polls each agent's items; the test has no server.
vi.mock(import("../workItems/workItemsClient"), async (original) => ({
  ...(await original()),
  fetchWorkItemsWithWakes: () => new Promise(() => {}),
}));

const { AgentsShelf } = await import("./AgentsShelf");

type ShellState = "quiet" | "working" | "input" | "unread";

function shell(id: string, title: string, state: ShellState = "quiet"): EnvironmentThreadShell {
  return {
    environmentId: ENVIRONMENT,
    id: ThreadId.make(id),
    title,
    lastVisitedAt: VISITED,
    hasPendingApprovals: false,
    hasPendingUserInput: state === "input",
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    runtime: state === "working" ? { status: "running" } : null,
    blockedOnThreadWait: false,
    connectionPhase: null,
    remoteWorking: false,
    latestRun:
      state === "unread"
        ? { status: "completed", completedAt: "2026-12-10T09:30:00.000Z" }
        : { status: "completed", completedAt: "2026-12-10T08:00:00.000Z" },
  } as unknown as EnvironmentThreadShell;
}

/** Seeds the shelf's threads and roles with a clean localStorage; `using` clears them after. */
function seed(agents: ReadonlyArray<readonly [EnvironmentThreadShell, AgentRole]>): Disposable {
  localStorage.clear();
  shells.current = agents.map(([thread]) => thread);
  useAgentRolesStore.setState({
    roles: Object.fromEntries(
      agents.map(([thread, role]) => [
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
        role,
      ]),
    ),
  });
  return {
    [Symbol.dispose]: () => {
      shells.current = [];
      useAgentRolesStore.setState({ roles: {} });
      localStorage.clear();
    },
  };
}

const sidebar = () => {
  const container = document.createElement("div");
  container.style.width = "280px";
  return container;
};

const inner: ReadonlyArray<readonly [EnvironmentThreadShell, AgentRole]> = [
  [shell("david", "David"), "inner"],
  [shell("walt", "Walt"), "inner"],
];

describe("Agents shelf sections", () => {
  it("lists area agents in their own section, collapsed until opened", async () => {
    using _seeded = seed([
      ...inner,
      [shell("t3", "T3 Personal"), "area"],
      [shell("epsa", "EPSA Webmaster"), "area"],
    ]);
    await using screen = await render(<AgentsShelf onContextMenu={() => {}} />, {
      container: sidebar(),
    });
    await expect.element(screen.getByRole("list", { name: "Agents" })).toBeVisible();
    const toggle = screen.getByTestId("sidebar-area-agents-shelf-toggle");
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.container.textContent).not.toContain("T3 Personal");

    await toggle.click();
    const area = screen.getByRole("list", { name: "Area agents" });
    await expect.element(area.getByText("EPSA Webmaster")).toBeVisible();
    await expect.element(area.getByText("T3 Personal")).toBeVisible();
    expect(screen.getByRole("list", { name: "Agents" }).element().textContent).not.toContain(
      "T3 Personal",
    );
  });

  it("keeps the area section open across a reload", async () => {
    using _seeded = seed([...inner, [shell("t3", "T3 Personal"), "area"]]);
    {
      await using screen = await render(<AgentsShelf onContextMenu={() => {}} />, {
        container: sidebar(),
      });
      await screen.getByTestId("sidebar-area-agents-shelf-toggle").click();
      await expect.element(screen.getByText("T3 Personal")).toBeVisible();
    }
    expect(localStorage.getItem(AREA_KEY)).toBe("true");
    await using reloaded = await render(<AgentsShelf onContextMenu={() => {}} />, {
      container: sidebar(),
    });
    await expect
      .element(reloaded.getByTestId("sidebar-area-agents-shelf-toggle"))
      .toHaveAttribute("aria-expanded", "true");
    await expect.element(reloaded.getByText("T3 Personal")).toBeVisible();
  });

  it("hides the area section when no thread has the area role", async () => {
    using _seeded = seed(inner);
    await using screen = await render(<AgentsShelf onContextMenu={() => {}} />, {
      container: sidebar(),
    });
    await expect.element(screen.getByRole("list", { name: "Agents" })).toBeVisible();
    expect(screen.container.querySelector('[data-agents-shelf="area-agents"]')).toBeNull();
  });

  it("shows a pending input on the collapsed header, and drops it once opened", async () => {
    using _seeded = seed([
      ...inner,
      [shell("t3", "T3 Personal", "working"), "area"],
      [shell("epsa", "EPSA Webmaster", "input"), "area"],
    ]);
    await using screen = await render(<AgentsShelf onContextMenu={() => {}} />, {
      container: sidebar(),
    });
    const header = screen.getByTestId("sidebar-area-agents-shelf-toggle");
    const mark = () => header.element().querySelector("[data-agent-section-attention]");
    await expect.poll(() => mark()?.getAttribute("data-agent-section-attention")).toBe("input");
    await header.click();
    await expect.poll(() => mark()).toBeNull();
  });

  it("shows a finished run to review on the collapsed header", async () => {
    using _seeded = seed([...inner, [shell("t3", "T3 Personal", "unread"), "area"]]);
    await using screen = await render(<AgentsShelf onContextMenu={() => {}} />, {
      container: sidebar(),
    });
    const header = screen.getByTestId("sidebar-area-agents-shelf-toggle");
    await expect
      .poll(() =>
        header
          .element()
          .querySelector("[data-agent-section-attention]")
          ?.getAttribute("data-agent-section-attention"),
      )
      .toBe("unread");
  });

  it("flags a committed SOUL no thread runs on, with Attach only for the agent it names", async () => {
    using _seeded = seed([...inner, [shell("t3", "T3 Personal"), "inner"]]);
    useAgentRolesStore.setState({ unmappedSouls: { [ENVIRONMENT]: ["t3-personal", "muse"] } });
    await using screen = await render(<AgentsShelf onContextMenu={() => {}} />, {
      container: sidebar(),
    });
    const line = (slug: string) =>
      screen.container.querySelector(`[data-unattached-soul="${slug}"]`);
    await expect.poll(() => line("t3-personal")?.textContent).toContain("t3-personal: no thread");
    await expect
      .element(screen.getByRole("button", { name: "Attach to T3 Personal" }))
      .toBeVisible();
    expect(line("muse")?.querySelector("button")).toBeNull();
    useAgentRolesStore.setState({ unmappedSouls: {} });
  });
});
