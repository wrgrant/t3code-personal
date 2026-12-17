/**
 * Raising a routine agent note to now when its work item becomes urgent: an open item whose
 * deadline (or card due date) has come, or that waits on William. The rule, and which item a note
 * is about, are in the web README's agentDelivery entry. Trusted item fields only, never the text.
 */
import type { AgentNote, WorkItem } from "./WorkItemStore.ts";
import { isOpenStatus, WAITING } from "./WorkItemStore.ts";

export const isUrgent = (item: WorkItem, now: number): boolean => {
  if (!isOpenStatus(item.status)) return false;
  if (item.status === WAITING) return true;
  const deadline = item.deadline ?? item.due;
  if (deadline === null) return false;
  const at = Date.parse(deadline);
  return Number.isFinite(at) && at <= now;
};

/** Whether `item` is the work between `note`'s sender and its recipient. */
export const noteConcerns = (item: WorkItem, note: AgentNote): boolean => {
  const sender = note.senderThreadId;
  if (sender === null) return false;
  const worker = item.links.workerThreadId;
  if (item.ownerThreadId === note.threadId) return item.requester === sender || worker === sender;
  if (item.requester === note.threadId) return item.ownerThreadId === sender || worker === sender;
  return false;
};

/** The first urgent item `note` is about, if any. */
export const urgentItemFor = (
  items: Iterable<WorkItem>,
  note: AgentNote,
  now: number,
): WorkItem | undefined => {
  for (const item of items) if (noteConcerns(item, note) && isUrgent(item, now)) return item;
  return undefined;
};
