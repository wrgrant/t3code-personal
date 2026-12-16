import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { useState, useSyncExternalStore } from "react";

import "~/index.css";

import { render } from "../../../test/render";
import { cardInView, createCardPositions, stepCard } from "./decisionCards";
import type { Pager } from "./CardPager";
import { DecisionCardView } from "./WorkItemDecisionCard";

const positions = createCardPositions();
const KEY = positions.key("env", "thread");

/** A thread's open cards above the composer, paged as `WorkItemDecisionCard` pages them. */
function Cards(props: { initial: ReadonlyArray<string> }) {
  const [cards, setCards] = useState(() =>
    props.initial.map((header, index) => ({ requestId: `decision:item${index}:1`, header })),
  );
  const position = useSyncExternalStore(positions.subscribe, () => positions.get(KEY));
  const inView = cardInView(cards, position);
  if (inView === null) return <p>No cards</p>;
  const pager: Pager | undefined =
    cards.length > 1
      ? {
          index: inView.index,
          total: cards.length,
          onStep: (delta) => {
            const next = stepCard(cards, inView.index, delta);
            if (next !== undefined) positions.set(KEY, next);
          },
        }
      : undefined;
  return (
    <DecisionCardView
      key={inView.card.requestId}
      header={inView.card.header}
      body={<p>{inView.card.header}?</p>}
      options={[{ label: "Yes", description: "Yes" }]}
      canOperate
      pager={pager}
      onSend={() => {
        setCards((open) => open.filter((card) => card !== inView.card));
        return Promise.resolve(undefined);
      }}
      onDismiss={() => Promise.resolve(undefined)}
    />
  );
}

it("pages through open cards with buttons and arrow keys, then moves on when one is answered", async () => {
  await using screen = await render(<Cards initial={["Rankings", "Logo", "Budget", "Trip"]} />, {
    router: false,
  });
  const pager = screen.getByRole("group", { name: "Open cards" });
  await expect.element(pager.getByText("1 of 4")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Previous card" })).toBeDisabled();

  await userEvent.click(screen.getByRole("button", { name: "Next card" }));
  await expect.element(screen.getByRole("region", { name: "Logo" })).toBeVisible();
  await expect.element(pager.getByText("2 of 4")).toBeVisible();

  // Focus stays on the pager across the page, so the arrow keys carry on from there.
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(screen.getByRole("region", { name: "Budget" })).toBeVisible();
  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(screen.getByRole("region", { name: "Logo" })).toBeVisible();

  // Arrow keys in the answer field move the caret, not the card.
  await userEvent.click(screen.getByRole("textbox", { name: "Your answer" }));
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(screen.getByRole("region", { name: "Logo" })).toBeVisible();

  // Answering the card in view brings the next one, not the oldest.
  await userEvent.click(screen.getByRole("button", { name: "Yes" }));
  await expect.element(screen.getByRole("region", { name: "Budget" })).toBeVisible();
  await expect.element(pager.getByText("2 of 3")).toBeVisible();
});

it("shows no pager for a single card", async () => {
  await using screen = await render(<Cards initial={["Only one"]} />, { router: false });
  await expect.element(screen.getByRole("region", { name: "Only one" })).toBeVisible();
  expect(screen.getByRole("group", { name: "Open cards" }).query()).toBeNull();
});
