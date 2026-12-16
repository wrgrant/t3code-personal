import { describe, expect, it } from "vite-plus/test";

import {
  NAVIGATION_TAB_LABELS,
  NAVIGATION_TAB_ORDER,
  enabledNavigationTabs,
  overflowNavigationTabs,
  toggleNavigationTabVisibility,
  visibleNavigationTabs,
} from "../../features/layout/workspace/navigation-tab-order";
import { OPTIONAL_NAVIGATION_ENTRIES } from "./tab";
import { openThreadItems, waitingCount, workTabRows } from "./work.logic";

const item = (
  ref: string,
  status: "worker on it" | "waiting on William" | "done",
  title = ref,
) => ({
  id: ref,
  ref,
  ownerThreadId: "t",
  requester: "william",
  title,
  status,
  links: {},
  updatedAt: "2026-12-16T10:00:00Z",
  environmentId: "env",
});

describe("the Work tab", () => {
  it("is one of upstream's navigation tabs, listed in Settings, and hides and shows like them", () => {
    expect(NAVIGATION_TAB_ORDER).toContain("work");
    expect(NAVIGATION_TAB_LABELS.work).toBeDefined();
    expect(OPTIONAL_NAVIGATION_ENTRIES).toEqual(["pullRequests", "issues", "usage", "work"]);
    const hidden = toggleNavigationTabVisibility([], "work");
    expect(hidden).toEqual(["work"]);
    expect(enabledNavigationTabs(undefined, hidden)).not.toContain("work");
    expect(
      enabledNavigationTabs(undefined, toggleNavigationTabVisibility(hidden, "work")),
    ).toContain("work");
  });

  it("opens from the top of Settings, since the native iPhone dock draws only upstream's ids", () => {
    expect(visibleNavigationTabs(undefined, [])).not.toContain("work");
    expect(overflowNavigationTabs(undefined, [])).toContain("work");
    expect(overflowNavigationTabs(undefined, ["work"])).not.toContain("work");
  });

  it("searches and filters, waiting on William first", () => {
    const items = [
      item("W1", "worker on it", "Check the export"),
      item("W2", "waiting on William", "Pick a logo"),
      item("W3", "done"),
    ];
    expect(workTabRows(items, "", "open").map((row) => row.ref)).toEqual(["W2", "W1"]);
    expect(workTabRows(items, "export", "open").map((row) => row.ref)).toEqual(["W1"]);
    expect(workTabRows(items, "", "closed").map((row) => row.ref)).toEqual(["W3"]);
    expect(openThreadItems(items).map((row) => row.ref)).toEqual(["W2", "W1"]);
    expect(waitingCount(items)).toBe(1);
  });
});
