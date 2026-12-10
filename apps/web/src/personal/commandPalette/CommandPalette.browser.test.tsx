import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { openCommandPalette } from "~/commandPaletteBus";
import { useCommandPaletteStore } from "~/commandPaletteStore";
import { LAST_USED_PROJECT_STORAGE_KEY } from "~/hooks/useHandleNewThread";
import { removeLocalStorageItem } from "~/hooks/useLocalStorage";
import { makeThreadFixture } from "~/test-fixtures";
import { usePeekStore } from "~/personal/peek/peekStore";
import { useSettleWhenDoneStore } from "~/personal/settleWhenDone/settleWhenDoneStore";
import { useWorkIndexStore } from "~/personal/work/workIndexStore";
import type { Project, Thread } from "~/types";
import { CommandPalette } from "~/components/CommandPalette";

const entities = vi.hoisted(() => ({
  projects: [] as ReadonlyArray<Project>,
  threads: [] as ReadonlyArray<Thread>,
  activeThread: undefined as Thread | undefined,
  delegatedUnderParent: new Set<string>() as ReadonlySet<string>,
  handleNewThread: vi.fn(async () => undefined),
  settleAction: null as (() => Promise<void>) | null,
}));
vi.mock(import("~/personal/environmentRequest"), async (original) => ({
  ...(await original()),
  requestEnvironmentRoute: async () => ({ armed: true }),
}));
vi.mock(import("~/components/CommandPaletteThreadActions"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useCommandPaletteThreadActions: (input) => {
      const actions = actual.useCommandPaletteThreadActions(input);
      return entities.settleAction
        ? [
            {
              kind: "action",
              value: "thread-action:settle",
              title: "Settle thread",
              searchTerms: [],
              icon: null,
              run: entities.settleAction,
            },
          ]
        : actions;
    },
  };
});
vi.mock("~/state/server", async (original) => {
  const actual = await original<typeof import("~/state/server")>();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  const { THREAD_JUMP_KEYBINDING_COMMANDS } = await import("@t3tools/contracts");
  // The default jump bindings are desktop-only; these hold in the browser too.
  const jumpBindings = compileResolvedKeybindingsConfig(
    THREAD_JUMP_KEYBINDING_COMMANDS.map((command, index) => ({
      key: `mod+${index + 1}`,
      command,
    })),
  );
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(jumpBindings) };
});
vi.mock("~/hooks/useHandleNewThread", async (original) => {
  const actual = await original<typeof import("~/hooks/useHandleNewThread")>();
  return {
    ...actual,
    useHandleNewThread: () => ({
      ...actual.useHandleNewThread(),
      activeThread: entities.activeThread,
      handleNewThread: entities.handleNewThread,
    }),
  };
});
vi.mock("~/state/entities", async (original) => ({
  ...(await original<typeof import("~/state/entities")>()),
  useProjects: () => entities.projects,
  useVisibleThreadShells: () => entities.threads,
  useDelegatedUnderParent: () => entities.delegatedUnderParent,
}));

function setup(state: Partial<typeof entities> = {}) {
  // Earlier browser test files share this origin's localStorage; a remembered project
  // that is not listed here hides the default "New thread in <project>" row.
  removeLocalStorageItem(LAST_USED_PROJECT_STORAGE_KEY);
  useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
  entities.projects = state.projects ?? [];
  entities.threads = state.threads ?? [];
  entities.activeThread = state.activeThread;
  entities.delegatedUnderParent = state.delegatedUnderParent ?? new Set();
  entities.settleAction = state.settleAction ?? null;
  entities.handleNewThread.mockClear();
}

function makeProject(title: string): Project {
  return {
    id: ProjectId.make(title),
    environmentId: EnvironmentId.make("local"),
    title,
    workspaceRoot: `/work/${title}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
    scripts: [],
  };
}

describe("personal command palette", () => {
  it("finds an open work item by its ref, under the threads, and offers the Work page", async () => {
    setup();
    useWorkIndexStore.setState({
      loaded: true,
      indexes: [
        {
          environmentId: EnvironmentId.make("local"),
          items: [
            {
              id: "item-1",
              ref: "W10",
              ownerThreadId: "thread-a",
              requester: "william",
              title: "Gift budget",
              status: "waiting on William",
              links: {},
              updatedAt: "2026-12-10T10:00:00.000Z",
            },
            {
              id: "item-2",
              ref: "W1",
              ownerThreadId: "thread-a",
              requester: "william",
              title: "Ship the login fix",
              status: "worker on it",
              links: {},
              updatedAt: "2026-12-10T10:00:00.000Z",
            },
          ],
          threads: { "thread-a": { title: "Family", archived: false } },
        },
      ],
    });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    openCommandPalette();

    // Work items never sit among the commands of the open palette.
    await expect.element(page.getByRole("combobox")).toBeVisible();
    expect(page.getByRole("option", { name: /Gift budget/ }).all()).toHaveLength(0);

    await page.getByRole("combobox").fill("w10");
    const found = page.getByRole("option", { name: /W10 Gift budget/ });
    await expect.element(found).toBeVisible();
    expect(found.element().textContent).toContain("Family · waiting on you");
    expect(page.getByRole("option", { name: /Ship the login fix/ }).all()).toHaveLength(0);

    await page.getByRole("combobox").fill("work");
    await expect.element(page.getByRole("option", { name: /^Work/ }).first()).toBeVisible();
    useWorkIndexStore.setState({ indexes: [], loaded: false });
  });

  it("highlights the search action that Enter will run", async () => {
    const settleAction = vi.fn(async () => {});
    setup({ settleAction });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    openCommandPalette();

    await page.getByRole("combobox").fill("sett");
    const settle = page.getByRole("option", { name: /Settle thread/ });
    await expect.element(settle).toHaveAttribute("data-active", "true");
    await userEvent.keyboard("{Enter}");
    expect(settleAction).toHaveBeenCalledOnce();
  });

  it("puts the recent shortcut before its title and uses the outline input icon", async () => {
    const project = makeProject("Studio");
    setup({
      projects: [project],
      threads: [
        makeThreadFixture({
          id: ThreadId.make("attention-sample"),
          environmentId: project.environmentId,
          projectId: project.id,
          title: "Review the sample",
          hasPendingUserInput: true,
        }),
        makeThreadFixture({
          id: ThreadId.make("idle-sample"),
          environmentId: project.environmentId,
          projectId: project.id,
          title: "Read the sample",
        }),
      ],
    });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    openCommandPalette();

    const row = page.getByRole("option", { name: /Review the sample/ });
    await expect.element(row).toHaveAttribute("aria-keyshortcuts", "1");
    const digit = row.getByText("1", { exact: true });
    const title = row.getByText("Review the sample", { exact: true });
    const badge = row.getByRole("img", { name: "Awaiting Input" });
    await expect.element(badge).toBeVisible();
    expect(badge.element().querySelector("svg.lucide-message-circle-question-mark")).not.toBeNull();
    expect(
      digit.element().compareDocumentPosition(title.element()) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      badge.element().compareDocumentPosition(title.element()) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    const idleRow = page.getByRole("option", { name: /Read the sample/ });
    const idleTitle = idleRow.getByText("Read the sample", { exact: true });
    await expect.element(idleTitle).toBeVisible();
    const left = (element: typeof title) => element.element().getBoundingClientRect().left;
    expect(left(idleTitle)).toBe(left(title));

    await page.getByRole("combobox").fill("sample");
    await expect.element(idleTitle).toBeVisible();
    expect(left(idleTitle)).toBe(left(title));
  });

  it("filters thread attention by name and closes when Close is executed", async () => {
    const project = makeProject("Studio");
    setup({
      projects: [project],
      threads: [
        makeThreadFixture({
          id: ThreadId.make("attention-input"),
          environmentId: project.environmentId,
          projectId: project.id,
          title: "Choose a cover",
          hasPendingUserInput: true,
        }),
        makeThreadFixture({
          id: ThreadId.make("attention-approval"),
          environmentId: project.environmentId,
          projectId: project.id,
          title: "Approve the export",
          hasPendingApprovals: true,
        }),
      ],
    });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    openCommandPalette();
    const search = page.getByRole("combobox");
    await search.fill("input");
    await expect.element(page.getByRole("option", { name: /Choose a cover/ })).toBeVisible();
    const inputIcon = page
      .getByRole("img", { name: "Awaiting Input" })
      .element()
      .querySelector("svg.lucide-message-circle-question-mark")!;
    const inputStyle = getComputedStyle(inputIcon);
    expect([inputStyle.width, inputStyle.height, inputStyle.fill]).toEqual([
      "16px",
      "16px",
      "none",
    ]);
    await expect
      .element(page.getByRole("option", { name: /Approve the export/ }))
      .not.toBeInTheDocument();
    await search.fill("approval");
    await expect.element(page.getByRole("option", { name: /Approve the export/ })).toBeVisible();
    const approvalIcon = page
      .getByRole("img", { name: "Pending Approval" })
      .element()
      .querySelector("svg.lucide-shield-question-mark")!;
    const approvalStyle = getComputedStyle(approvalIcon);
    expect([approvalStyle.width, approvalStyle.height, approvalStyle.fill]).toEqual([
      "16px",
      "16px",
      "none",
    ]);
    await expect
      .element(page.getByRole("option", { name: /Choose a cover/ }))
      .not.toBeInTheDocument();
    await search.fill("close");
    await expect
      .element(page.getByRole("option", { name: /Close command palette/ }))
      .toHaveAttribute("data-active", "true");
    await userEvent.keyboard("{Enter}");
    await expect.element(search).not.toBeInTheDocument();
  });

  it("lists matching threads before commands, and Tab switches to commands", async () => {
    const project = makeProject("Studio");
    setup({
      projects: [project],
      threads: [
        makeThreadFixture({
          id: ThreadId.make("settings-thread"),
          environmentId: project.environmentId,
          projectId: project.id,
          title: "Settings page polish",
        }),
      ],
    });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    openCommandPalette();
    const search = page.getByRole("combobox");
    await expect
      .element(search)
      .toHaveAttribute("placeholder", "Search threads · Tab or > for commands");

    await search.fill("settings");
    const options = () => [...document.querySelectorAll('[role="option"]')];
    await expect.element(page.getByRole("option", { name: /Settings page polish/ })).toBeVisible();
    // Other groups can render a frame after the thread row; wait for them before reading order.
    await expect.poll(() => options().length).toBeGreaterThan(1);
    expect(options()[0]?.textContent).toContain("Settings page polish");

    await search.fill("");
    await userEvent.keyboard("{Tab}");
    await expect.element(search).toHaveValue(">");
    await userEvent.keyboard("settings");
    await expect
      .element(page.getByRole("option", { name: /Settings page polish/ }))
      .not.toBeInTheDocument();
  });
  it("arms and disarms settle-when-done for the open thread", async () => {
    const project = makeProject("Studio");
    const thread = makeThreadFixture({
      id: ThreadId.make("settle-later"),
      environmentId: project.environmentId,
      projectId: project.id,
      title: "Ship the export",
    });
    useSettleWhenDoneStore.setState({ armed: {} });
    // The server owns the arming; its route answers (mocked above), so the mirror keeps the click.
    setup({ projects: [project], threads: [thread], activeThread: thread });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

    openCommandPalette();
    await page.getByRole("combobox").fill(">settle when");
    await page.getByRole("option", { name: /^Settle when this run finishes/ }).click();
    expect(key in useSettleWhenDoneStore.getState().armed).toBe(true);

    openCommandPalette();
    await page.getByRole("combobox").fill(">settle when");
    await page.getByRole("option", { name: /Don't settle when this run finishes/ }).click();
    expect(key in useSettleWhenDoneStore.getState().armed).toBe(false);
  });
  it("peeks at the highlighted thread on Option+Enter", async () => {
    const project = makeProject("Studio");
    const thread = makeThreadFixture({
      id: ThreadId.make("peek-target"),
      environmentId: project.environmentId,
      projectId: project.id,
      title: "Render the poster",
    });
    usePeekStore.setState({ threadRef: null });
    setup({ projects: [project], threads: [thread] });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    openCommandPalette();
    const search = page.getByRole("combobox");
    await search.fill("poster");
    await expect.element(page.getByRole("option", { name: /Render the poster/ })).toBeVisible();
    await userEvent.keyboard("{Alt>}{Enter}{/Alt}");
    await expect.element(search).not.toBeInTheDocument();
    expect(usePeekStore.getState().threadRef).toEqual(
      scopeThreadRef(thread.environmentId, thread.id),
    );
    usePeekStore.setState({ threadRef: null });
  });
});
