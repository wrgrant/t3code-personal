import { createMemoryHistory } from "@tanstack/react-router";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily; importing it here keeps its first transform out of the timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { installChatRouteCommands } from "~/shortcuts/chatRouteCommands";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";
import { installQuickThreadCommands } from "./installQuickThreadCommands";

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

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

async function openOnThread(name: string) {
  await page.viewport(1280, 800);
  const thread = threadWithHistory(name, 1);
  const environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const origin = `/${ENVIRONMENT_ID}/${thread.id}`;
  const router = getRouter(createMemoryHistory({ initialEntries: [origin] }));
  await router.load();
  // main.tsx installs app-wide shortcuts in this order; AppRoot alone does not.
  const uninstallChat = installChatRouteCommands(router);
  const uninstallQuick = installQuickThreadCommands(router);
  const app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await userEvent.click(page.getByTestId("composer-editor"));
  return {
    thread,
    origin,
    router,
    async [Symbol.asyncDispose]() {
      await app[Symbol.asyncDispose]();
      uninstallQuick();
      uninstallChat();
      environment[Symbol.dispose]();
    },
  };
}

it("Command-N starts a thread from the dialog and leaves you where you were", async () => {
  const launches: Array<Record<string, unknown>> = [];
  using _launch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, (input: never) => {
    launches.push(input);
    return Effect.never;
  });
  await using view = await openOnThread("quick-origin");

  await userEvent.keyboard("{Meta>}n{/Meta}");
  const dialog = page.getByTestId("quick-thread");
  await expect.element(dialog).toBeVisible();
  await expect.element(dialog.getByText(/render/)).toBeVisible();
  // Typed straight into the dialog: it takes focus.
  await userEvent.keyboard("Quick ask{Shift>}{Enter}{/Shift}second line{Enter}");

  await expect.element(dialog).not.toBeInTheDocument();
  await vi.waitFor(() => expect(launches).toHaveLength(1));
  expect(launches[0]).toMatchObject({
    projectId: PROJECT_ID,
    initialMessage: { text: "Quick ask\nsecond line" },
  });
  expect(view.router.state.location.pathname).toBe(view.origin);
});

it("Escape closes the dialog without starting anything", async () => {
  const launches: unknown[] = [];
  using _launch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, (input: never) => {
    launches.push(input);
    return Effect.never;
  });
  await using view = await openOnThread("quick-escape");

  await userEvent.keyboard("{Meta>}n{/Meta}");
  await expect.element(page.getByTestId("quick-thread")).toBeVisible();
  await userEvent.keyboard("never mind{Escape}");
  await expect.element(page.getByTestId("quick-thread")).not.toBeInTheDocument();
  expect(launches).toHaveLength(0);
  expect(view.router.state.location.pathname).toBe(view.origin);
});

it("Tab moves from the message to the model row, and Enter starts from there", async () => {
  const launches: Array<Record<string, unknown>> = [];
  using _launch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, (input: never) => {
    launches.push(input);
    return Effect.never;
  });
  await using view = await openOnThread("quick-tab");

  await userEvent.keyboard("{Meta>}n{/Meta}");
  const dialog = page.getByTestId("quick-thread");
  await expect.element(dialog).toBeVisible();
  await userEvent.keyboard("Pick the model{Tab}");
  const model = dialog.getByRole("radiogroup", { name: "Model" });
  expect(document.activeElement).toBe(model.element());
  await expect.element(model.getByRole("radio", { checked: true })).toBeVisible();
  await userEvent.keyboard("{Enter}");

  await expect.element(dialog).not.toBeInTheDocument();
  await vi.waitFor(() => expect(launches).toHaveLength(1));
  expect(launches[0]).toMatchObject({ initialMessage: { text: "Pick the model" } });
  expect(view.router.state.location.pathname).toBe(view.origin);
});
