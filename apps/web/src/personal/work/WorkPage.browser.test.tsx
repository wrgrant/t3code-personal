import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { SidebarProvider } from "~/components/ui/sidebar";
import type { WorkItem } from "../workItems/workItemsClient";
import { useWorkItemDetailsStore } from "../workItems/workItemsStore";
import { useWorkIndexStore } from "./workIndexStore";
import { WorkPage } from "./WorkPage";

const environmentId = EnvironmentId.make("local");
const item = (overrides: Partial<WorkItem> & Pick<WorkItem, "ref" | "title">): WorkItem => ({
  id: `item-${overrides.ref}-${overrides.ownerThreadId ?? "a"}`,
  ownerThreadId: "thread-a",
  requester: "william",
  status: "worker on it",
  links: {},
  updatedAt: "2026-12-10T10:00:00.000Z",
  ...overrides,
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

describe("Work page", () => {
  it("lists open items waiting on William first, and narrows by search and status", async () => {
    seed();
    await using screen = await render(
      <SidebarProvider>
        <WorkPage />
      </SidebarProvider>,
      { router: "/work" },
    );
    const rows = page.getByTestId("work-row");
    await expect.element(rows.first()).toHaveAccessibleName("W10 Gift budget");
    expect(rows.all()).toHaveLength(2);
    // Narrow: the owner folds into the line under the title.
    await expect.element(rows.first().getByText(/^Family · from Fork work/)).toBeVisible();

    await page.getByRole("searchbox", { name: "Search work items" }).fill("grandparents");
    await expect.poll(() => rows.all().length).toBe(1);
    await page.getByRole("searchbox", { name: "Search work items" }).fill("");
    await page.getByRole("button", { name: "Closed" }).click();
    await expect.element(rows.first()).toHaveAccessibleName("W2 Old task");

    // A row opens its owner thread with the item's details open.
    await page.getByRole("button", { name: "Open" }).click();
    await page.getByRole("link", { name: "W1 Ship the login fix" }).click();
    expect(useWorkItemDetailsStore.getState().open).toEqual({
      threadId: "thread-a",
      itemId: "item-W1-a",
    });
    expect(screen.router?.state.location.pathname).toBe(`/${environmentId}/thread-a`);
  });
});
