/**
 * Fork-only: threads found through their messages list newest first, by their latest matching
 * message, in the sidebar and the command palette. Upstream's ranking still breaks ties.
 */

import { rankMessageMatches } from "../paletteSearch.ts";

interface DatedMatch {
  readonly messageCreatedAt?: string | null;
}

/** Newest matching message first. Missing or invalid timestamps follow dated matches. */
export function compareMessageMatchRecency(left: DatedMatch, right: DatedMatch): number {
  const leftAt = Date.parse(left.messageCreatedAt ?? "");
  const rightAt = Date.parse(right.messageCreatedAt ?? "");
  if (Number.isFinite(leftAt) && Number.isFinite(rightAt)) return rightAt - leftAt;
  return Number(!Number.isFinite(leftAt)) - Number(!Number.isFinite(rightAt));
}

/** Reorders ranked message matches newest first, keeping the given order among equals. */
export function newestMessageMatchesFirst<T extends DatedMatch>(ranked: ReadonlyArray<T>): T[] {
  return [...ranked].sort(compareMessageMatchRecency);
}

/** `rankMessageMatches`, then newest first: what the sidebar and command palette list. */
export const rankMessageMatchesNewestFirst: typeof rankMessageMatches = (...args) =>
  newestMessageMatchesFirst(rankMessageMatches(...args));
