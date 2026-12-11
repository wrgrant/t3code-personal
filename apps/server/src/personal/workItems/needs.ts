/**
 * What a waiting item needs from William (a decision, a look, a yes to ship, a step he takes),
 * set by the card that asks him. No imports: the bare-node CLI and the early-loaded tool schemas
 * both read it.
 */
export const WORK_ITEM_NEEDS = ["input", "review", "go", "do"] as const;
export type WorkItemNeeds = (typeof WORK_ITEM_NEEDS)[number];
