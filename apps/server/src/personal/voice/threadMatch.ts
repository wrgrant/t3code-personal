/**
 * Fuzzy thread name resolution for `voice_call_switch_thread`: resolves spoken requests like
 * "David", "Walt", "Software Factory", or "back" against active threads, agent soul slugs, and
 * project names. Pure and unit-tested.
 */

export interface SwitchCandidate {
  readonly threadId: string;
  readonly title: string;
  readonly projectTitle?: string | undefined;
  readonly soulSlug?: string | undefined;
  readonly isAgent?: boolean | undefined;
  readonly archived?: boolean | undefined;
  readonly updatedAt?: number | undefined;
}

export type SwitchMatchResult =
  | { readonly kind: "match"; readonly candidate: SwitchCandidate }
  | { readonly kind: "archived"; readonly candidate: SwitchCandidate }
  | { readonly kind: "ambiguous"; readonly candidates: ReadonlyArray<SwitchCandidate> }
  | { readonly kind: "none" };

const BACK_PATTERN =
  /^(?:go\s+)?(?:back|previous|last)(?:\s+(?:thread|agent|one|chat))?$|^switch\s+back$|^take\s+me\s+back$/;

const LEADING_FILLER =
  /^(?:please\s+)?(?:(?:take\s+me|switch|move|go)(?:\s+over)?\s+to|let'?s\s+talk\s+to|talk\s+to|open)\s+/i;

const TRAILING_FILLER = /\s+(?:thread|agent|chat)$/i;

/** Normalizes text for fuzzy comparison: lowercase, punctuation collapsed to single spaces. */
export function normalizeTarget(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Strips conversational framing ("take me over to David" -> "david"). */
export function cleanTargetQuery(raw: string): string {
  let cleaned = raw.trim().replace(LEADING_FILLER, "").trim();
  const withoutTrailing = cleaned.replace(TRAILING_FILLER, "").trim();
  if (withoutTrailing !== "") cleaned = withoutTrailing;
  return normalizeTarget(cleaned);
}

/** Whether the query asks to return to the previous thread in the call's switch history. */
export function isBackRequest(raw: string): boolean {
  return BACK_PATTERN.test(normalizeTarget(raw));
}

/** Bounded Levenshtein edit distance for short spoken-word typos ("dave"/"david", "wall"/"walt"). */
function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  const prev = Array.from({ length: b.length + 1 }, (_, index) => index);
  const curr = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j]!;
  }
  return prev[b.length]!;
}

function tokenClose(queryToken: string, candidateToken: string): boolean {
  if (queryToken === candidateToken) return true;
  if (queryToken.length >= 3 && candidateToken.startsWith(queryToken)) return true;
  const maxEdits = queryToken.length >= 7 ? 2 : queryToken.length >= 4 ? 1 : 0;
  if (maxEdits === 0) return false;
  return editDistance(queryToken, candidateToken) <= maxEdits;
}

const SCORE_EXACT_SOUL = 1_000;
const SCORE_EXACT_TITLE = 950;
const SCORE_EXACT_PROJECT = 850;
const SCORE_PREFIX_SOUL = 780;
const SCORE_PREFIX_TITLE = 750;
const SCORE_WORD_TITLE = 700;
const SCORE_ALL_TOKENS = 650;
const SCORE_SUBSTRING = 550;
const SCORE_FUZZY = 450;
const MIN_SCORE = 400;
const AMBIGUITY_MARGIN = 50;

interface ScoredCandidate {
  readonly candidate: SwitchCandidate;
  readonly score: number;
  readonly viaProjectExact: boolean;
}

function scoreCandidate(query: string, candidate: SwitchCandidate): ScoredCandidate {
  const soul = candidate.soulSlug ? normalizeTarget(candidate.soulSlug) : "";
  const title = normalizeTarget(candidate.title);
  const project = candidate.projectTitle ? normalizeTarget(candidate.projectTitle) : "";
  const agentBoost = candidate.isAgent ? 15 : 0;

  if (soul !== "" && soul === query) {
    return { candidate, score: SCORE_EXACT_SOUL, viaProjectExact: false };
  }
  if (title !== "" && title === query) {
    return { candidate, score: SCORE_EXACT_TITLE + agentBoost, viaProjectExact: false };
  }
  if (project !== "" && project === query) {
    return { candidate, score: SCORE_EXACT_PROJECT, viaProjectExact: true };
  }
  if (soul !== "" && soul.startsWith(query)) {
    return { candidate, score: SCORE_PREFIX_SOUL, viaProjectExact: false };
  }
  if (title !== "" && title.startsWith(query)) {
    return { candidate, score: SCORE_PREFIX_TITLE + agentBoost, viaProjectExact: false };
  }

  const queryTokens = query.split(" ").filter((token) => token !== "");
  const titleTokens = title.split(" ").filter((token) => token !== "");
  const soulTokens = soul.split(" ").filter((token) => token !== "");
  const projectTokens = project.split(" ").filter((token) => token !== "");
  const allTokens = [...soulTokens, ...titleTokens, ...projectTokens];

  if (queryTokens.length === 1 && titleTokens.includes(queryTokens[0]!)) {
    return { candidate, score: SCORE_WORD_TITLE + agentBoost, viaProjectExact: false };
  }
  if (
    queryTokens.length > 0 &&
    queryTokens.every((token) => allTokens.some((entry) => entry === token))
  ) {
    return { candidate, score: SCORE_ALL_TOKENS + agentBoost, viaProjectExact: false };
  }
  if (
    (title !== "" && title.includes(query)) ||
    (project !== "" && project.includes(query)) ||
    (soul !== "" && soul.includes(query))
  ) {
    return { candidate, score: SCORE_SUBSTRING + agentBoost, viaProjectExact: false };
  }
  if (
    queryTokens.length > 0 &&
    queryTokens.every((token) => allTokens.some((entry) => tokenClose(token, entry)))
  ) {
    return { candidate, score: SCORE_FUZZY + agentBoost, viaProjectExact: false };
  }
  return { candidate, score: 0, viaProjectExact: false };
}

/**
 * Resolves a spoken target name or thread ID against candidate threads.
 * Returns `"archived"` if the only good match is archived, `"ambiguous"` when multiple active
 * threads match closely without a clear winner, or `"match"` for a single winner.
 */
export function resolveSwitchTarget(
  rawQuery: string,
  candidates: ReadonlyArray<SwitchCandidate>,
): SwitchMatchResult {
  const trimmed = rawQuery.trim();
  if (trimmed === "") return { kind: "none" };

  // Exact thread ID always wins immediately.
  const byId = candidates.find((candidate) => candidate.threadId === trimmed);
  if (byId !== undefined) {
    return byId.archived
      ? { kind: "archived", candidate: byId }
      : { kind: "match", candidate: byId };
  }

  const query = cleanTargetQuery(trimmed);
  if (query === "") return { kind: "none" };

  const scored = candidates
    .map((candidate) => scoreCandidate(query, candidate))
    .filter((entry) => entry.score >= MIN_SCORE)
    .toSorted((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const aAgent = a.candidate.isAgent ? 1 : 0;
      const bAgent = b.candidate.isAgent ? 1 : 0;
      if (bAgent !== aAgent) return bAgent - aAgent;
      return (b.candidate.updatedAt ?? 0) - (a.candidate.updatedAt ?? 0);
    });

  const active = scored.filter((entry) => !entry.candidate.archived);
  if (active.length === 0) {
    const archived = scored.find((entry) => entry.candidate.archived);
    return archived === undefined
      ? { kind: "none" }
      : { kind: "archived", candidate: archived.candidate };
  }

  const top = active[0]!;
  const second = active[1];
  if (second === undefined) return { kind: "match", candidate: top.candidate };

  // Exact soul/title match beats a lower-scoring runner-up.
  if (top.score >= SCORE_EXACT_TITLE && top.score > second.score) {
    return { kind: "match", candidate: top.candidate };
  }

  // Naming a project ("Software Factory") picks its most recently updated thread.
  if (
    top.viaProjectExact &&
    second.viaProjectExact &&
    normalizeTarget(top.candidate.projectTitle ?? "") ===
      normalizeTarget(second.candidate.projectTitle ?? "")
  ) {
    return { kind: "match", candidate: top.candidate };
  }

  if (top.score - second.score <= AMBIGUITY_MARGIN) {
    const close = active
      .filter((entry) => top.score - entry.score <= AMBIGUITY_MARGIN)
      .slice(0, 4)
      .map((entry) => entry.candidate);
    return { kind: "ambiguous", candidates: close };
  }

  return { kind: "match", candidate: top.candidate };
}
