import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import { NodeId, RunId, RuntimeRequestId, TurnItemId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { AppRoot } from "~/AppRoot";
import { openCommandPalette } from "~/commandPaletteBus";
// The thread route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { useAgentRolesStore } from "../agents/agentRolesStore";
import { setDecisionCardThreads } from "../workItems/decisionThreadsStore";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
  type FakeThread,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";

// The socket is the only fake layer.
vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

// Upstream's fakeEnvironment dropped `threadWithQuestion`; the fork keeps its own copy here.
const QUESTION_AT = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");

function threadWithQuestion(name: string, question: string): FakeThread {
  const thread = threadWithHistory(name, 1);
  const requestId = RuntimeRequestId.make(`${name}-request`);
  return {
    ...thread,
    items: [
      ...thread.items,
      {
        id: TurnItemId.make(`${name}-question`),
        threadId: thread.id,
        runId: RunId.make(`${name}-run-0`),
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "completed" as const,
        title: null,
        startedAt: QUESTION_AT,
        completedAt: QUESTION_AT,
        updatedAt: QUESTION_AT,
        type: "user_input_request",
        requestId,
        responseMode: "message",
        questions: [
          {
            id: "choice",
            header: "Choice",
            question,
            required: true,
            allowCustomAnswer: false,
            options: [{ label: "Continue", value: "continue", description: "Resume work" }],
          },
        ],
      },
    ],
    runtimeRequests: [
      {
        id: requestId,
        nodeId: NodeId.make(`${name}-node`),
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: QUESTION_AT,
        resolvedAt: null,
      },
    ],
  };
}

it("keeps age and action columns aligned when quiet rows need input", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("quiet-row", 1);
  const questionThread = threadWithQuestion("quiet-input", "Which option should we use?");
  const { id, kind, createdAt } = questionThread.runtimeRequests![0]!;
  const waiting = { ...questionThread, pendingRuntimeRequest: { id, kind, createdAt } };
  const unread = {
    ...threadWithHistory("quiet-unread", 1),
    lastVisitedAt: DateTime.makeUnsafe("2026-03-16T19:12:28.000Z"),
  };
  const settled = { ...threadWithHistory("quiet-settled", 1), recentSettled: true as const };
  using _environment = installFakeEnvironment([thread, waiting, unread, settled]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: true,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const row = page.getByTestId("sidebar-row-folder").filter({ hasText: thread.title });
  const waitingRow = page.getByTestId("sidebar-row-folder").filter({ hasText: waiting.title });
  const settle = row.getByRole("button", { name: "Settle thread" });
  const input = waitingRow.getByRole("img", { name: "Input" });
  const unreadRow = page.getByTestId("sidebar-row-folder").filter({ hasText: unread.title });
  await expect.element(settle).toBeVisible();
  await expect.element(input).toBeVisible();
  expect(input.element().querySelector("svg.lucide-message-circle-question-mark")).not.toBeNull();
  expect(
    getComputedStyle(waitingRow.getByText(waiting.title, { exact: true }).element()).fontWeight,
  ).toBe("400");
  await expect
    .element(waitingRow.getByRole("button", { name: "Settle thread" }))
    .not.toBeInTheDocument();
  await expect.element(row.getByRole("button", { name: "Snooze thread" })).not.toBeInTheDocument();
  const bounds = (candidate: typeof row, column: string) =>
    candidate.element().querySelector(`[data-sidebar-${column}]`)!.getBoundingClientRect();
  for (const column of ["age", "action"]) {
    expect(bounds(row, column).right).toBe(bounds(waitingRow, column).right);
    expect(bounds(row, column).width).toBe(bounds(waitingRow, column).width);
  }
  const action = bounds(row, "action");
  const newThread = page.getByRole("button", { name: "New thread", exact: true });
  const newThreadBounds = newThread.element().getBoundingClientRect();
  expect(action.left + action.width / 2).toBeCloseTo(
    newThreadBounds.left + newThreadBounds.width / 2,
  );
  const ageText = document.createRange();
  ageText.selectNodeContents(row.element().querySelector("[data-sidebar-age]")!);
  expect(bounds(row, "age").width).toBeCloseTo(ageText.getBoundingClientRect().width);
  const unreadDot = unreadRow.element().querySelector("[data-sidebar-unread]")!;
  const unreadSettle = unreadRow.getByRole("button", { name: "Settle thread" });
  expect(getComputedStyle(unreadDot).opacity).toBe("1");
  expect(getComputedStyle(unreadSettle.element()).opacity).toBe("0");
  await userEvent.hover(unreadRow);
  expect(getComputedStyle(unreadDot).opacity).toBe("0");
  expect(getComputedStyle(unreadSettle.element()).opacity).toBe("1");
  const right = bounds(waitingRow, "action").right;
  await userEvent.hover(waitingRow);
  await userEvent.click(waitingRow);
  await expect.element(input).toBeVisible();
  expect(bounds(waitingRow, "action").right).toBe(right);
  expect(
    getComputedStyle(waitingRow.getByText(waiting.title, { exact: true }).element()).fontWeight,
  ).toBe("400");

  await userEvent.click(page.getByRole("button", { name: /^Settled/ }));
  // Shelves read like the Pinned and Active dividers: label, visible rule, count, chevron.
  const shelf = page.getByTestId("sidebar-settled-header").element();
  expect(shelf.getBoundingClientRect().height).toBe(20);
  const rule = shelf.querySelector("button > span[aria-hidden]")!;
  expect(getComputedStyle(rule).visibility).toBe("visible");
  expect(rule.getBoundingClientRect().height).toBe(1);
  const settledRow = page.getByTestId("sidebar-row-slim").filter({ hasText: settled.title });
  const unsettler = settledRow.getByRole("button", { name: "Un-settle thread" });
  await expect.element(unsettler).toBeInTheDocument();
  await userEvent.hover(page.getByRole("combobox", { name: "Search threads" }));
  expect(getComputedStyle(unsettler.element()).opacity).toBe("0");
  const settledRight = bounds(settledRow, "action").right;
  await userEvent.hover(settledRow);
  expect(getComputedStyle(unsettler.element()).opacity).toBe("1");
  expect(bounds(settledRow, "action").right).toBe(settledRight);
});

/** A task the thread delegated (delegate_task or an app-owned subagent): it has no row of its own. */
function delegatedTask(name: string, parent: FakeThread, running: boolean): FakeThread {
  return {
    ...threadWithHistory(name, 1),
    shell: {
      lineage: {
        rootThreadId: parent.id,
        parentThreadId: parent.id,
        relationshipToParent: "subagent",
      },
      createdBy: "agent",
      status: running ? "running" : "completed",
    },
  };
}

it("shows a row as working while a delegated task under it, at any depth, is running", async () => {
  await page.viewport(1400, 900);
  const parent = threadWithHistory("delegating-parent", 1);
  const grandparent = threadWithHistory("delegating-grandparent", 1);
  const middle = delegatedTask("middle-task", grandparent, false);
  const agent = threadWithHistory("area-agent", 1);
  const idle = threadWithHistory("idle-parent", 1);
  using _environment = installFakeEnvironment([
    parent,
    delegatedTask("worker", parent, true),
    grandparent,
    middle,
    delegatedTask("nested-worker", middle, true),
    agent,
    delegatedTask("agent-worker", agent, true),
    idle,
    delegatedTask("finished-worker", idle, false),
  ]);
  useAgentRolesStore.setState({ roles: { [`${ENVIRONMENT_ID}:${agent.id}`]: "inner" } });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: true,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const rowOf = (thread: FakeThread) =>
    page.getByTestId("sidebar-row-folder").filter({ hasText: thread.title });
  const delegatedDot = (row: ReturnType<typeof rowOf>) =>
    row.getByRole("img", { name: "Subagents working" });

  await expect.element(delegatedDot(rowOf(parent))).toBeVisible();
  await expect.element(delegatedDot(rowOf(grandparent))).toBeVisible();
  // The same solid Working dot as the thread's own turn; only the label differs.
  expect(delegatedDot(rowOf(parent)).element().querySelector("[data-working-dot]")).not.toBeNull();
  await expect.element(rowOf(idle)).toBeVisible();
  expect(delegatedDot(rowOf(idle)).query()).toBeNull();
  // Delegated tasks have no rows of their own.
  expect(page.getByText("Thread worker", { exact: true }).query()).toBeNull();

  const agentRow = page.getByRole("list", { name: "Agents" }).getByText(agent.title);
  await expect.element(agentRow).toBeVisible();
  const agentItem = agentRow.element().closest("[data-agent-row]")!;
  expect(agentItem.querySelector('[aria-label="Subagents working"]')).not.toBeNull();
  useAgentRolesStore.setState({ roles: {} });
});

/**
 * A thread that handed work to `delegate_task` workers ends its own turn and waits on them: the
 * server lists each worker as a pending `subagent` task, so the thread's runtime parks at idle
 * ("waiting") and `remoteWorking` stays off. The row must still show the Working dot.
 */
function waitingOnWorkers(name: string, workers: ReadonlyArray<FakeThread>): FakeThread {
  return {
    ...threadWithHistory(name, 1),
    shell: {
      pendingBackgroundTasks: workers.map((worker) => ({
        taskId: `node:delegated-task:${worker.id}`,
        kind: "subagent" as const,
        description: worker.title,
        childThreadId: worker.id,
      })),
    },
  };
}

it("shows the Working dot on a thread waiting on its delegated workers, row, shelf and palette", async () => {
  await page.viewport(1400, 900);
  const parentBase = threadWithHistory("waiting-parent", 1);
  const agentBase = threadWithHistory("waiting-area-agent", 1);
  const worker = delegatedTask("parked-worker", parentBase, true);
  const agentWorker = delegatedTask("parked-agent-worker", agentBase, true);
  const parent = { ...waitingOnWorkers("waiting-parent", [worker]), id: parentBase.id };
  const agent = { ...waitingOnWorkers("waiting-area-agent", [agentWorker]), id: agentBase.id };
  const asking = threadWithHistory("card-thread", 1);
  const busy: FakeThread = { ...threadWithHistory("busy-thread", 1), shell: { status: "running" } };
  using _environment = installFakeEnvironment([parent, worker, agent, agentWorker, asking, busy]);
  useAgentRolesStore.setState({ roles: { [`${ENVIRONMENT_ID}:${agent.id}`]: "area" } });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: true,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  // The server reports which threads show an open decision card (`/open-cards`).
  setDecisionCardThreads(ENVIRONMENT_ID, [asking.id]);
  const rowOf = (thread: FakeThread) =>
    page.getByTestId("sidebar-row-folder").filter({ hasText: thread.title });

  const workersDot = rowOf(parent).getByRole("img", { name: "Subagents working" });
  const ownDot = rowOf(busy).getByRole("img", { name: "Working" });
  await expect.element(workersDot).toBeVisible();
  await expect.element(ownDot).toBeVisible();
  // One dot for both: the agent's own turn and its subagents' look the same; only the label differs.
  const dotOf = (mark: typeof ownDot) => mark.element().querySelector("[data-working-dot]")!;
  expect(dotOf(workersDot).className).toBe(dotOf(ownDot).className);
  expect(getComputedStyle(dotOf(workersDot)).backgroundColor).toBe(
    getComputedStyle(dotOf(ownDot)).backgroundColor,
  );
  // The card thread shows the same needs-you icon as an upstream question.
  await expect.element(rowOf(asking).getByRole("img", { name: "Input" })).toBeVisible();

  const shelf = page.getByRole("list", { name: "Area agents" });
  await userEvent.click(page.getByRole("button", { name: /Area agents/u }));
  await expect.element(shelf.getByText(agent.title)).toBeVisible();
  const agentItem = shelf.getByText(agent.title).element().closest("[data-agent-row]")!;
  expect(agentItem.querySelector('[aria-label="Subagents working"]')).not.toBeNull();
  expect(agentItem.querySelector("[data-working-dot]")).not.toBeNull();

  // Cmd+K shows the same status as the row.
  openCommandPalette();
  const paletteRow = page.getByRole("option", { name: new RegExp(parent.title, "u") });
  await expect.element(paletteRow.getByRole("img", { name: "Subagents working" })).toBeVisible();
  const busyPaletteRow = page.getByRole("option", { name: new RegExp(busy.title, "u") });
  await expect.element(busyPaletteRow.getByRole("img", { name: "Working" })).toBeVisible();
  const cardRow = page.getByRole("option", { name: new RegExp(asking.title, "u") });
  await expect.element(cardRow.getByRole("img", { name: "Awaiting Input" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  useAgentRolesStore.setState({ roles: {} });
  setDecisionCardThreads(ENVIRONMENT_ID, []);
});
