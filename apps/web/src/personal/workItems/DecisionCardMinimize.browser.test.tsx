import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import {
  isCardMinimized,
  minimizedCardKey,
  setCardMinimized,
  useCardMinimized,
  useCardMinimizeStore,
} from "./cardMinimize";
import { DecisionCardView } from "./WorkItemDecisionCard";

const KEY = minimizedCardKey("env", "thread", "decision:item-1:2");

/** The card above the composer, minimized through the same persisted store the thread uses. */
function Card(props: { onSend: (text: string) => Promise<string | undefined>; openCards: number }) {
  const minimized = useCardMinimized(KEY);
  return (
    <DecisionCardView
      header="Swap in build 47ac45efb3"
      body={<p>Click Update ready to swap in the new build.</p>}
      attachment={<p>Release notes, forty lines long</p>}
      options={[
        { label: "Swap now", description: "Restart into the new build" },
        { label: "Later", description: "Ask again tomorrow" },
      ]}
      canOperate
      onSend={props.onSend}
      onDismiss={() => Promise.resolve(undefined)}
      minimize={{
        minimized,
        openCards: props.openCards,
        onChange: (next) => setCardMinimized(KEY, next),
      }}
    />
  );
}

it("minimizes to one row, expands again with a key, keeps the draft, then answers", async () => {
  useCardMinimizeStore.setState({ minimized: {} });
  const onSend = vi.fn<(text: string) => Promise<string | undefined>>(() =>
    Promise.resolve(undefined),
  );
  await using screen = await render(<Card onSend={onSend} openCards={3} />, { router: false });
  await userEvent.type(screen.getByRole("textbox", { name: "Your answer" }), "Swap after lunch");

  await userEvent.click(screen.getByRole("button", { name: "Minimize card" }));
  const card = screen.getByRole("region", { name: "Swap in build 47ac45efb3" });
  // Compact, not hidden: the title, that it waits on William, the count and the kept draft.
  await expect.element(card.getByText("Swap in build 47ac45efb3")).toBeVisible();
  await expect.element(card.getByText("3 cards waiting on you")).toBeVisible();
  await expect.element(card.getByText("Draft kept")).toBeVisible();
  expect(card.getByText("Release notes, forty lines long").query()).toBeNull();
  expect(card.getByRole("textbox").query()).toBeNull();
  expect(card.element().getBoundingClientRect().height).toBeLessThan(48);
  // Kept in local storage, so it survives switching threads and a reload.
  expect(isCardMinimized(useCardMinimizeStore.getState(), KEY)).toBe(true);
  expect(localStorage.getItem("t3-personal:decision-cards-minimized")).toContain(
    "decision:item-1:2",
  );

  // One keypress expands it.
  (screen.getByRole("button", { name: "Expand card" }).element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect
    .element(screen.getByRole("textbox", { name: "Your answer" }))
    .toHaveValue("Swap after lunch");
  await expect.element(screen.getByText("Release notes, forty lines long")).toBeVisible();
  expect(isCardMinimized(useCardMinimizeStore.getState(), KEY)).toBe(false);

  await userEvent.click(screen.getByRole("button", { name: "Send" }));
  expect(onSend.mock.calls).toEqual([["Swap after lunch", undefined]]);
});

it("says only that it waits on William when the thread has one card", async () => {
  useCardMinimizeStore.setState({ minimized: {} });
  setCardMinimized(KEY, true);
  await using screen = await render(
    <Card onSend={() => Promise.resolve(undefined)} openCards={1} />,
    { router: false },
  );
  await expect.element(screen.getByText("Waiting on you")).toBeVisible();
  expect(page.getByText("Draft kept").query()).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Expand card" }));
  await userEvent.click(screen.getByRole("button", { name: "Swap now" }));
});
