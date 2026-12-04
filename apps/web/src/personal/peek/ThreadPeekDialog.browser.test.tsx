import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily; importing it here keeps its first transform out of the timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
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

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

it("Option-click on a sidebar thread peeks at it and replies without leaving", async () => {
  await page.viewport(1280, 800);
  const origin = threadWithHistory("peek-origin", 1);
  const other = threadWithHistory("peek-other", 2);
  using _environment = installFakeEnvironment([origin, other]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const path = `/${ENVIRONMENT_ID}/${origin.id}`;
  const router = getRouter(createMemoryHistory({ initialEntries: [path] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText(`Answer 0 for ${origin.id}.`)).toBeVisible();

  const row = page.getByTestId("sidebar-row-slim").filter({ hasText: other.title });
  await userEvent.click(row, { modifiers: ["Alt"] });
  const peek = page.getByTestId("thread-peek");
  await expect.element(peek.getByText(`Answer 1 for ${other.id}.`)).toBeVisible();
  expect(router.state.location.pathname).toBe(path);

  await userEvent.click(peek.getByTestId("composer-editor"));
  await userEvent.keyboard("Keep going{Enter}");
  // The reply lands in the peeked thread through T3's own composer, not the thread behind it.
  await expect.element(peek.getByText("Keep going", { exact: true })).toBeVisible();
  expect(router.state.location.pathname).toBe(path);

  await userEvent.keyboard("{Escape}");
  await expect.element(peek).not.toBeInTheDocument();
  expect(router.state.location.pathname).toBe(path);
});
