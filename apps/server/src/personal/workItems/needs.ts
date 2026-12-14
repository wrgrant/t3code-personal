/**
 * What a waiting item needs from William (a decision, a look, a yes to ship, a step he takes),
 * set by the card that asks him. No imports: the bare-node CLI and the early-loaded tool schemas
 * both read it.
 */
export const WORK_ITEM_NEEDS = ["input", "review", "go", "do"] as const;
export type WorkItemNeeds = (typeof WORK_ITEM_NEEDS)[number];

/**
 * What clicking an option on a `review` or `go` card means, declared by the agent that raised it:
 * `approve` closes the item on that option's scope, `decline` closes it unchanged, `changes` is
 * feedback (the item stays waiting), `later` puts the ask off. Only a click carries it; typed
 * words are read as words, even when they match a label.
 */
export const OPTION_INTENTS = ["approve", "decline", "changes", "later"] as const;
export type OptionIntent = (typeof OPTION_INTENTS)[number];
