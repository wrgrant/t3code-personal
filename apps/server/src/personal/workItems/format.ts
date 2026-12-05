import type { WorkItem } from "./WorkItemStore.ts";

const linkParts = (item: WorkItem): string[] => [
  ...(item.links.prUrl ? [`PR ${item.links.prUrl}`] : []),
  ...(item.links.workerThreadId ? [`worker thread ${item.links.workerThreadId}`] : []),
  ...(item.links.urls ?? []),
];

/** `W2 [blocked] Ship the login fix · PR https://…` */
const formatItemLine = (item: WorkItem): string =>
  [`${item.ref} [${item.status}] ${item.title}`, ...linkParts(item)].join(" · ");

const MAX_EXTRA_CHARS = 2_000;

/**
 * The state of play added to every turn: open items, what waits on William, and what closed since
 * the last turn. `undefined` when there is nothing to say.
 */
export const formatTurnBlock = (input: {
  readonly open: ReadonlyArray<WorkItem>;
  readonly closed: ReadonlyArray<WorkItem>;
  readonly extra?: string | undefined;
}): string | undefined => {
  const extra = input.extra?.trim().slice(0, MAX_EXTRA_CHARS) ?? "";
  if (input.open.length === 0 && input.closed.length === 0 && extra === "") return undefined;
  const lines: string[] = [];
  if (input.open.length > 0 || input.closed.length > 0) {
    lines.push("Work items (yours to keep current with item_add / item_update):");
    for (const item of input.open) lines.push(`- ${formatItemLine(item)}`);
    const waiting = input.open.filter((item) => item.status === "waiting on William");
    if (waiting.length > 0) {
      lines.push(`Waiting on William: ${waiting.map((item) => item.ref).join(", ")}`);
    }
    if (input.closed.length > 0) {
      lines.push(
        `Closed since last turn: ${input.closed.map((item) => `${item.ref} ${item.status}`).join(", ")}`,
      );
    }
  }
  if (extra !== "") lines.push(extra);
  return `<state-of-play>\n${lines.join("\n")}\n</state-of-play>`;
};

const details = (item: WorkItem): string =>
  [formatItemLine(item), ...(item.note ? [`Note: ${item.note}`] : []), `Item id: ${item.id}`].join(
    "\n",
  );

export type WakeReason =
  | { readonly kind: "assigned"; readonly from: string }
  | { readonly kind: "due" }
  | { readonly kind: "done"; readonly ownerThreadId: string };

/** The message a woken thread receives. */
export const formatWake = (item: WorkItem, reason: WakeReason): string => {
  switch (reason.kind) {
    case "assigned":
      return `[work item] ${reason.from === "william" ? "William" : `Thread ${reason.from}`} assigned you ${item.ref}. It is on your list; mark it done with item_update when finished, and the requester is told.\n${details(item)}`;
    case "due":
      return `[work item] ${item.ref} is due for a check.\n${details(item)}`;
    case "done":
      return `[work item] ${item.ref} you requested from thread ${reason.ownerThreadId} is done.\n${details(item)}`;
  }
};
