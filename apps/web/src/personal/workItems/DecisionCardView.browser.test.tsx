import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import type { ReactNode } from "react";

import { render } from "../../../test/render";
import { CardAttachmentView, OpenButtons } from "./CardAttachment";
import { DecisionCardView, UnsentAnswerView } from "./WorkItemDecisionCard";

const options = [
  { label: "Matte", description: "Matches the trim" },
  { label: "Satin", description: "Easier to wipe clean" },
];

it("keeps a failed answer on the card with the reason and a Retry", async () => {
  const onSend = vi
    .fn<(text: string, choice?: number) => Promise<string | undefined>>()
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
  // A click sends the option's index, so the server reads its intent.
  expect(onSend.mock.calls).toEqual([
    ["Matte", 0],
    ["Matte", 0],
  ]);
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
});

it("sends a typed answer without an option, even when it matches a label", async () => {
  const onSend = vi.fn<(text: string, choice?: number) => Promise<string | undefined>>(() =>
    Promise.resolve(undefined),
  );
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
  await userEvent.type(screen.getByRole("textbox", { name: "Your answer" }), "Satin");
  await userEvent.click(screen.getByRole("button", { name: "Send" }));
  expect(onSend.mock.calls).toEqual([["Satin", undefined]]);
  // Typing a label doesn't press its button: it was not a click.
  await expect
    .element(screen.getByRole("button", { name: "Satin" }))
    .toHaveAttribute("aria-pressed", "false");
});

it("starts a revised item's card from the words written on the earlier card, and says so", async () => {
  const words = "Two fixes on v1: swap the headline, cut pricing. Does the CTA still work?";
  const onSend = vi.fn<(text: string, choice?: number) => Promise<string | undefined>>(() =>
    Promise.resolve(undefined),
  );
  const onDraftChange = vi.fn<(text: string) => void>();
  await using screen = await render(
    <DecisionCardView
      header="Launch post"
      body={<p>Review v2?</p>}
      options={[]}
      canOperate
      initialDraft={words}
      carried
      onDraftChange={onDraftChange}
      onSend={onSend}
      onDismiss={() => Promise.resolve(undefined)}
    />,
    { router: false },
  );
  await expect.element(screen.getByRole("textbox", { name: "Your answer" })).toHaveValue(words);
  await expect
    .element(screen.getByText(/Kept your unsent answer from the earlier card/u))
    .toBeVisible();
  // Editing it makes it this card's answer.
  await userEvent.type(screen.getByRole("textbox", { name: "Your answer" }), " (v2 too)");
  await expect.element(screen.getByText(/Kept your unsent answer/u)).not.toBeInTheDocument();
  expect(onDraftChange).toHaveBeenLastCalledWith(`${words} (v2 too)`);
  await userEvent.click(screen.getByRole("button", { name: "Send" }));
  expect(onSend.mock.calls).toEqual([[`${words} (v2 too)`, undefined]]);
});

it("shows words whose card closed before they were sent, until William dismisses them", async () => {
  const onDismiss = vi.fn();
  await using screen = await render(<UnsentAnswerView text="Approve" onDismiss={onDismiss} />, {
    router: false,
  });
  const notice = screen.getByRole("alert", { name: "Unsent answer" });
  await expect.element(notice.getByText(/^Not sent: this card closed/u)).toBeVisible();
  await expect.element(notice.getByText("Approve", { exact: true })).toBeVisible();
  await userEvent.click(notice.getByRole("button", { name: "Dismiss" }));
  expect(onDismiss).toHaveBeenCalledOnce();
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
    .fn<(text: string, choice?: number) => Promise<string | undefined>>()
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
  expect(onSend.mock.calls).toEqual([["Matte", 0]]);
});

const longText = Array.from(
  { length: 40 },
  (_, index) => `Line ${index + 1} of the post, word for word.`,
).join("\n");

const cardWith = (attachment: ReactNode, actions?: ReactNode) => (
  <DecisionCardView
    header="Post"
    body={<p>Post this?</p>}
    attachment={attachment}
    actions={actions}
    options={options}
    canOperate
    onSend={() => Promise.resolve(undefined)}
    onDismiss={() => Promise.resolve(undefined)}
  />
);

it("shows long text whole below the options, and expands it in place", async () => {
  await using screen = await render(
    cardWith(<CardAttachmentView attachment={{ title: "Draft", text: longText }} src={null} />),
    { router: false },
  );
  const region = screen.getByRole("region", { name: "Draft" });
  // Every line is there, never cut; the box scrolls.
  await expect
    .element(region.getByText("Line 40 of the post, word for word.", { exact: false }))
    .toBeInTheDocument();
  expect(region.element().textContent).toContain(longText);
  // The question and its options come first.
  const options = screen.getByRole("button", { name: "Matte" }).element();
  expect(
    options.compareDocumentPosition(region.element()) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  const box = region.element().querySelector("[tabindex='0']") as HTMLElement;
  const collapsed = box.clientHeight;
  expect(box.scrollHeight).toBeGreaterThan(collapsed);

  await userEvent.click(region.getByRole("button", { name: "Expand" }));
  await expect
    .element(region.getByRole("button", { name: "Collapse" }))
    .toHaveAttribute("aria-expanded", "true");
  expect(box.clientHeight).toBeGreaterThan(collapsed);
  // Nothing covers the options.
  await expect.element(screen.getByRole("button", { name: "Matte" })).toBeVisible();
});

it("keeps short text compact, with no Expand", async () => {
  await using screen = await render(
    cardWith(<CardAttachmentView attachment={{ text: "Two words" }} src={null} />),
    { router: false },
  );
  await expect
    .element(screen.getByRole("region", { name: "Text" }).getByText("Two words"))
    .toBeVisible();
  await expect.element(page.getByRole("button", { name: "Expand" })).not.toBeInTheDocument();
});

const PIXEL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

it("shows an image inside the card", async () => {
  await using screen = await render(
    cardWith(
      <CardAttachmentView attachment={{ title: "Signups graph", image: "img-1" }} src={PIXEL} />,
    ),
    { router: false },
  );
  const image = screen.getByRole("region", { name: "Signups graph" }).getByRole("img", {
    name: "Signups graph",
  });
  await expect.element(image).toHaveAttribute("src", PIXEL);
});

it("shows a page inside the card, framed", async () => {
  await using screen = await render(
    cardWith(
      <CardAttachmentView
        attachment={{ title: "Pricing chart", page: "page-1-html" }}
        src="data:text/html,<p>chart</p>"
      />,
    ),
    { router: false },
  );
  const region = screen.getByRole("region", { name: "Pricing chart" });
  await expect.element(region).toHaveAttribute("data-attachment-kind", "page");
  const frame = region.element().querySelector("iframe");
  expect(frame?.getAttribute("title")).toBe("Pricing chart");
  expect(frame?.getAttribute("src")).toMatch(/^data:text\/html,<p>chart<\/p>#/u);
});

it("puts Open buttons beside the card's title, each opening its target", async () => {
  const onOpen = vi.fn<(target: string) => void>();
  await using screen = await render(
    cardWith(
      null,
      <OpenButtons
        links={[
          { target: "https://dash.example.com/dns", label: "DNS records" },
          { target: "/Users/sam/notes/plan.md", label: "plan.md" },
        ]}
        onOpen={onOpen}
      />,
    ),
    { router: false },
  );
  await userEvent.click(screen.getByRole("button", { name: "Open DNS records" }));
  await userEvent.click(screen.getByRole("button", { name: "Open plan.md" }));
  expect(onOpen.mock.calls).toEqual([
    ["https://dash.example.com/dns"],
    ["/Users/sam/notes/plan.md"],
  ]);
  await expect.element(page.getByRole("region", { name: "Text" })).not.toBeInTheDocument();
});
