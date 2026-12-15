import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { SidebarProvider } from "~/components/ui/sidebar";
import type { WorkItem } from "../workItems/workItemsClient";
import { useWorkItemDetailsStore } from "../workItems/workItemsStore";
import { useWorkIndexStore } from "./workIndexStore";
import { WorkPage } from "./WorkPage";

const environmentId = EnvironmentId.make("local");
const DNS_REQUEST = "decision:item-W20-a:3";
const NEWSLETTER_REQUEST = "decision:item-W21-a:0";
const BRIEF = "/briefs/winter-newsletter/index.md";

// The owner thread's open card, as its projection would hold it; the answer is captured.
const mocks = vi.hoisted(() => ({
  respond: vi.fn(async (_input: unknown) => ({ _tag: "Success" as const, value: undefined })),
}));

vi.mock("~/state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/entities")>()),
  useQuietThreadProjection: () => ({ projection: {} }),
}));
vi.mock("@t3tools/client-runtime/state/thread-requests", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/state/thread-requests")>()),
  derivePendingThreadRequests: () => ({
    userInputs: [
      {
        requestId: DNS_REQUEST,
        questions: [
          {
            id: "decision",
            header: "W20 · Point the site at the new host",
            question: "Add the A record @ → 192.0.2.10 in Namecheap (Advanced DNS), TTL Automatic.",
            options: [
              { label: "Done", description: "Saved with its green check" },
              { label: "Not yet", description: "Ask again tomorrow" },
            ],
          },
        ],
      },
      {
        requestId: NEWSLETTER_REQUEST,
        questions: [
          {
            id: "decision",
            header: "W21 · Winter newsletter",
            question: "Read the draft and approve it or mark changes.",
            options: [{ label: "Approve", description: "Send it Friday" }],
          },
        ],
      },
    ],
  }),
}));
// The newsletter card carries its draft as markdown text and links its brief, a markdown file.
vi.mock("~/state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/environments")>()),
  useEnvironmentHttpBaseUrl: () => "http://work.test",
}));
vi.mock("../workItems/workItemsClient", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../workItems/workItemsClient")>()),
  fetchDecisionAttachment: async (_environmentId: unknown, requestId: string) =>
    requestId === NEWSLETTER_REQUEST
      ? {
          attachment: {
            title: "Draft",
            text: "## Winter at the shop\n\n- **Snow day** hours\n- Pantry drive",
            open: [{ target: BRIEF, label: "Brief" }],
          },
          fallback: "",
        }
      : { attachment: null, fallback: "" },
}));
vi.mock("~/components/files/projectFilesQueryState", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/components/files/projectFilesQueryState")>()),
  useProjectFileQuery: (_environmentId: unknown, _cwd: string, path: string | null) => ({
    data:
      path === BRIEF
        ? {
            relativePath: BRIEF,
            contents: "# Brief\n\nKeep it to **one** page.",
            byteLength: 40,
            truncated: false,
          }
        : null,
    error: null,
    isPending: false,
    readError: null,
    isNotFile: false,
    isFile: path === BRIEF,
    refresh: () => undefined,
  }),
}));
vi.mock("~/state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => mocks.respond,
}));
vi.mock("~/state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/session")>()),
  useEnvironmentScope: () => true,
}));

const item = (overrides: Partial<WorkItem> & Pick<WorkItem, "ref" | "title">): WorkItem => ({
  id: `item-${overrides.ref}-${overrides.ownerThreadId ?? "a"}`,
  ownerThreadId: "thread-a",
  requester: "william",
  status: "worker on it",
  links: {},
  updatedAt: "2026-12-10T10:00:00.000Z",
  ...overrides,
});

const card = (requestId: string, question: string, attached = false) => ({
  requestId,
  question,
  attached,
});

function seed() {
  useWorkIndexStore.setState({
    loaded: true,
    indexes: [
      {
        environmentId,
        items: [
          item({ ref: "W1", title: "Ship the login fix" }),
          item({
            ref: "W10",
            title: "Gift budget",
            note: "Kids and grandparents",
            status: "waiting on William",
            ownerThreadId: "thread-b",
            requester: "thread-a",
            links: { workerThreadId: "thread-c" },
          }),
          item({
            ref: "W20",
            title: "Point the site at the new host",
            status: "waiting on William",
            needs: "do",
            due: "2026-12-11",
            card: card(
              DNS_REQUEST,
              "Add the A record @ → 192.0.2.10 in Namecheap (Advanced DNS), TTL Automatic.",
              true,
            ),
          }),
          item({
            ref: "W21",
            title: "Winter newsletter",
            status: "waiting on William",
            needs: "review",
            updatedAt: "2026-12-09T10:00:00.000Z",
            card: card(NEWSLETTER_REQUEST, "Read the draft and approve it or mark changes.", true),
          }),
          item({ ref: "W2", title: "Old task", status: "done" }),
        ],
        threads: {
          "thread-a": { title: "Fork work", archived: false },
          "thread-b": { title: "Family", archived: false },
          "thread-c": { title: "Budget worker", archived: false },
        },
      },
    ],
  });
}

const renderPage = (route = "/work") =>
  render(
    <SidebarProvider>
      <WorkPage />
    </SidebarProvider>,
    { router: route },
  );

describe("Work page", () => {
  it("lists open items waiting on William first, and narrows by search and status", async () => {
    seed();
    await using screen = await renderPage();
    const rows = page.getByTestId("work-row");
    await expect.element(rows.first()).toHaveAccessibleName(/^W(10|20|21) /);
    expect(rows.all()).toHaveLength(4);
    // Narrow: the owner folds into the line under the title.
    await expect.element(page.getByText(/^Family · from Fork work/)).toBeVisible();

    await page.getByRole("searchbox", { name: "Search work items" }).fill("grandparents");
    await expect.poll(() => rows.all().length).toBe(1);
    await page.getByRole("searchbox", { name: "Search work items" }).fill("");
    await page.getByRole("button", { name: "Closed" }).click();
    await expect.element(rows.first()).toHaveAccessibleName("W2 Old task");

    // A row opens beside the list; Open thread goes to its owner with the item's details open.
    await page.getByRole("button", { name: "Open", exact: true }).click();
    await page.getByRole("option", { name: "W1 Ship the login fix" }).click();
    const detail = page.getByTestId("work-detail");
    await expect.element(detail.getByRole("heading", { name: /Ship the login fix/ })).toBeVisible();
    expect(screen.router?.state.location.pathname).toBe("/work");
    await detail.getByRole("button", { name: "Open thread" }).click();
    expect(useWorkItemDetailsStore.getState().open).toEqual({
      threadId: "thread-a",
      itemId: "item-W1-a",
    });
    expect(screen.router?.state.location.pathname).toBe(`/${environmentId}/thread-a`);
  });

  it("splits Waiting on you by kind of ask, with the next action under each title", async () => {
    seed();
    await using _screen = await renderPage("/work?status=waiting");
    const kinds = page.getByRole("group", { name: "Kind of ask" });
    await expect.element(kinds.getByRole("button", { name: "All waiting 3" })).toBeVisible();
    await expect.element(kinds.getByRole("button", { name: "Next action 1" })).toBeVisible();
    await expect.element(kinds.getByRole("button", { name: "Review 1" })).toBeVisible();
    await expect.element(kinds.getByRole("button", { name: "Input 0" })).toBeVisible();
    await expect.element(kinds.getByRole("button", { name: "Go 0" })).toBeVisible();

    // Asks by due date, then oldest; the item with no current card awaits its agent.
    const asks = page.getByRole("listbox", { name: "Work items" }).getByTestId("work-row");
    expect(asks.all().map((row) => row.element().getAttribute("aria-label"))).toEqual([
      "W20 Point the site at the new host",
      "W21 Winter newsletter",
    ]);
    const noAsk = page.getByRole("listbox", { name: "Awaiting its agent" });
    await expect.element(noAsk.getByRole("option", { name: "W10 Gift budget" })).toBeVisible();

    const dns = page.getByRole("option", { name: "W20 Point the site at the new host" });
    const nextAction = dns.getByTestId("next-action");
    await expect.element(nextAction.getByText("Next action", { exact: true })).toBeVisible();
    expect(nextAction.element().textContent).toContain(
      "Add the A record @ → 192.0.2.10 in Namecheap (Advanced DNS)",
    );
    await expect.element(dns.getByLabelText("Has an attachment")).toBeVisible();
    // The kind tag: a "do" ask reads "Next action", like the label before its question.
    await expect.element(dns.getByText("Next action", { exact: true }).last()).toBeVisible();

    await kinds.getByRole("button", { name: "Review 1" }).click();
    await expect.poll(() => asks.all().length).toBe(1);
    await expect.element(noAsk).not.toBeInTheDocument();
  });

  it("moves with j and k, opens with Enter and closes with Esc", async () => {
    seed();
    await using _screen = await renderPage("/work?status=waiting");
    const list = page.getByRole("listbox", { name: "Work items" });
    (list.element() as HTMLElement).focus();
    await expect
      .element(page.getByRole("option", { name: "W20 Point the site at the new host" }))
      .toHaveFocus();
    await userEvent.keyboard("j");
    await expect.element(page.getByRole("option", { name: "W21 Winter newsletter" })).toHaveFocus();
    await userEvent.keyboard("k");
    await userEvent.keyboard("{Enter}");
    const detail = page.getByTestId("work-detail");
    await expect.element(detail.getByRole("heading", { name: /new host/ })).toBeVisible();
    // Esc clears the selection and puts the cursor back on its row.
    await userEvent.keyboard("{Escape}");
    await expect.element(detail).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("option", { name: "W20 Point the site at the new host" }))
      .toHaveFocus();
  });

  it("shows the selected item's card beside the list and answers it there", async () => {
    seed();
    mocks.respond.mockClear();
    await using _screen = await renderPage("/work?status=waiting");
    await page.getByRole("option", { name: "W20 Point the site at the new host" }).click();
    const cardRegion = page
      .getByTestId("work-detail")
      .getByRole("region", { name: "W20 · Point the site at the new host" });
    await expect.element(cardRegion.getByText("Next action")).toBeVisible();
    await expect.element(cardRegion.getByText(/Namecheap \(Advanced DNS\)/)).toBeVisible();

    await cardRegion.getByRole("button", { name: "Done" }).click();
    expect(mocks.respond).toHaveBeenCalledWith({
      environmentId,
      input: {
        threadId: "thread-a",
        requestId: DNS_REQUEST,
        answers: { decision: "Done", choice: "0" },
      },
    });
    // The pile moves on: the next ask opens, with the answer just given noted above it.
    const detail = page.getByTestId("work-detail");
    await expect.element(detail.getByRole("heading", { name: /Winter newsletter/ })).toBeVisible();
    await expect.element(detail.getByText("Answered W20: Done")).toBeVisible();
  });

  it("sends a not-done answer as given, and opening a card's link sends nothing", async () => {
    seed();
    mocks.respond.mockClear();
    await using _screen = await renderPage("/work?status=waiting");
    // "Not yet" on a do card goes to the server as his words; the server keeps the item waiting.
    await page.getByRole("option", { name: "W20 Point the site at the new host" }).click();
    const detail = page.getByTestId("work-detail");
    await detail.getByRole("button", { name: "Not yet" }).click();
    expect(mocks.respond).toHaveBeenCalledWith({
      environmentId,
      input: {
        threadId: "thread-a",
        requestId: DNS_REQUEST,
        answers: { decision: "Not yet", choice: "1" },
      },
    });

    // The next ask opens. Looking at what its card links answers nothing.
    mocks.respond.mockClear();
    await expect.element(detail.getByRole("heading", { name: /Winter newsletter/ })).toBeVisible();
    await detail.getByRole("button", { name: "Open Brief" }).click();
    await expect.element(page.getByTestId("rendered-markdown")).toBeVisible();
    expect(mocks.respond).not.toHaveBeenCalled();
    await expect.element(detail.getByRole("button", { name: "Approve" })).toBeEnabled();
  });

  it("keeps the answer in the pane when no other ask is left", async () => {
    seed();
    await using _screen = await renderPage("/work?status=waiting&needs=do");
    await page.getByRole("option", { name: "W20 Point the site at the new host" }).click();
    const detail = page.getByTestId("work-detail");
    await detail.getByRole("button", { name: "Done" }).click();
    await expect.element(detail.getByText("Answered: Done")).toBeVisible();
    await expect.element(detail.getByRole("heading", { name: /new host/ })).toBeVisible();
  });

  it("shows a markdown attachment and a markdown brief rendered, with their source a click away", async () => {
    seed();
    await using _screen = await renderPage("/work?status=waiting");
    await page.getByRole("option", { name: "W21 Winter newsletter" }).click();
    const draft = page.getByTestId("work-detail").getByRole("region", { name: "Draft" });
    await expect.element(draft.getByRole("heading", { name: "Winter at the shop" })).toBeVisible();
    await expect
      .element(draft.getByText("Snow day", { exact: true }))
      .toHaveProperty("tagName", "STRONG");
    await draft.getByRole("button", { name: "Source" }).click();
    await expect.element(draft.getByText(/## Winter at the shop/)).toBeVisible();

    // The brief the card links opens below it, rendered.
    const brief = page.getByTestId("rendered-markdown");
    await expect.element(brief.getByRole("heading", { name: "Brief" })).toBeVisible();
    await expect
      .element(brief.getByText("one", { exact: true }))
      .toHaveProperty("tagName", "STRONG");
  });
});
