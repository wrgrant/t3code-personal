import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { DecisionCardView } from "./WorkItemDecisionCard";

const options = [
  { label: "Matte", description: "Matches the trim" },
  { label: "Satin", description: "Easier to wipe clean" },
];

it("keeps a failed answer on the card with the reason and a Retry", async () => {
  const onSend = vi
    .fn<(text: string) => Promise<string | undefined>>()
    .mockResolvedValueOnce("Work item wi_1 is no longer in this thread.")
    .mockResolvedValueOnce(undefined);
  await using screen = await render(
    <DecisionCardView
      header="Panel finish"
      body={<p>Which finish?</p>}
      options={options}
      canOperate
      onSend={onSend}
      onDismiss={() => Promise.resolve(undefined)}
    />,
    { router: false },
  );
  await userEvent.type(screen.getByRole("textbox", { name: "Your answer" }), "Half and half");
  await userEvent.click(screen.getByRole("button", { name: "Matte" }));

  const alert = screen.getByRole("alert");
  await expect
    .element(alert.getByText("Not sent: Work item wi_1 is no longer in this thread."))
    .toBeVisible();
  // The answer it was for stays chosen, and the typed text stays put.
  await expect
    .element(screen.getByRole("button", { name: "Matte" }))
    .toHaveAttribute("aria-pressed", "true");
  await expect
    .element(screen.getByRole("button", { name: "Satin" }))
    .toHaveAttribute("aria-pressed", "false");
  await expect
    .element(screen.getByRole("textbox", { name: "Your answer" }))
    .toHaveValue("Half and half");

  await userEvent.click(alert.getByRole("button", { name: "Retry" }));
  expect(onSend.mock.calls).toEqual([["Matte"], ["Matte"]]);
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
});

it("shows a thrown failure too, never nothing", async () => {
  await using screen = await render(
    <DecisionCardView
      header="Panel finish"
      body={<p>Which finish?</p>}
      options={options}
      canOperate
      onSend={() => Promise.reject(new Error("Connection lost"))}
      onDismiss={() => Promise.resolve(undefined)}
    />,
    { router: false },
  );
  await userEvent.type(screen.getByRole("textbox", { name: "Your answer" }), "Gloss");
  await userEvent.click(screen.getByRole("button", { name: "Send" }));
  await expect
    .element(screen.getByRole("alert").getByText("Not sent: Connection lost"))
    .toBeVisible();
  await expect.element(screen.getByRole("textbox", { name: "Your answer" })).toHaveValue("Gloss");
});

it("says a late answer's card was withdrawn, with nothing to retry", async () => {
  const onSend = vi
    .fn<(text: string) => Promise<string | undefined>>()
    .mockResolvedValue("This card was withdrawn: settled in chat");
  await using screen = await render(
    <DecisionCardView
      header="Panel finish"
      body={<p>Which finish?</p>}
      options={options}
      canOperate
      onSend={onSend}
      onDismiss={() => Promise.resolve(undefined)}
    />,
    { router: false },
  );
  await userEvent.click(screen.getByRole("button", { name: "Matte" }));
  await expect
    .element(screen.getByRole("alert").getByText("This card was withdrawn: settled in chat"))
    .toBeVisible();
  await expect.element(page.getByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Satin" })).toBeDisabled();
  expect(onSend.mock.calls).toEqual([["Matte"]]);
});
