/**
 * Finding open work items by their words: `item_list`'s cross-thread `query`, and the items a new
 * thread's first message is about. Plain keyword overlap: item titles are short and specific
 * ("MCP servers", "Ship the login fix"), so shared words are a precise signal and need no index.
 */

const STOPWORDS = new Set(
  (
    "a an and are as at be been but by can could did do does done for from get got had has have " +
    "he her him his how i if in into is it its just let me my need needs no not now of off on " +
    "one or our out over please should so some than that the their them then there these they " +
    "this those to too up us want was we were what when where which who why will with would yes " +
    "you your yours about after again also any back before being both each few more most new " +
    "next only other same such very via thread threads item items work task tasks make made " +
    "thing things today tomorrow look see use using used go going way also"
  ).split(" "),
);

/** Lowercase words of three or more letters, stopwords dropped, a plural `s` folded. */
export function keywords(text: string): ReadonlySet<string> {
  const words = text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'-]*/gu) ?? [];
  const out = new Set<string>();
  for (const raw of words) {
    const word = raw.replace(/'s$/, "").replace(/[-']+$/, "");
    if (word.length < 3 || STOPWORDS.has(word)) continue;
    out.add(
      word.length > 4 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word,
    );
  }
  return out;
}

export interface MatchableItem {
  readonly title: string;
  readonly note: string | null;
}

/**
 * An agent's search: items sharing any query word with their title or note, ranked by how many
 * they share (title words count double).
 */
export function searchItems<T extends MatchableItem>(
  items: ReadonlyArray<T>,
  query: string,
): ReadonlyArray<T> {
  const terms = keywords(query);
  if (terms.size === 0) return [];
  return items
    .map((item) => {
      const title = keywords(item.title);
      const note = keywords(item.note ?? "");
      let score = 0;
      for (const term of terms) score += title.has(term) ? 2 : note.has(term) ? 1 : 0;
      return { item, score };
    })
    .filter((entry) => entry.score > 0)
    .toSorted((a, b) => b.score - a.score)
    .map((entry) => entry.item);
}

/** Of an item's title words, the share a message must use for the item to be its topic. */
export const TITLE_COVERAGE = 0.6;

/**
 * The items a message is about: it uses at least two of the item's title words and at least
 * `TITLE_COVERAGE` of them. A long message shares a stray word with many titles; it rarely
 * shares most of one.
 */
export function itemsAbout<T extends MatchableItem>(
  items: ReadonlyArray<T>,
  message: string,
  limit: number,
): ReadonlyArray<T> {
  const words = keywords(message);
  return items
    .map((item) => {
      const title = keywords(item.title);
      let shared = 0;
      for (const word of title) if (words.has(word)) shared += 1;
      return { item, shared, coverage: title.size === 0 ? 0 : shared / title.size };
    })
    .filter((entry) => entry.shared >= 2 && entry.coverage >= TITLE_COVERAGE)
    .toSorted((a, b) => b.coverage - a.coverage || b.shared - a.shared)
    .slice(0, limit)
    .map((entry) => entry.item);
}
