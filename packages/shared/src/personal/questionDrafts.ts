/**
 * Mirrors a client's in-memory question drafts (keyed by request) into storage so typed answers
 * survive a reload, restart or failed send. The client still decides when a draft goes.
 */

/** Where a client keeps the map: localStorage on the web, a file on the phone. */
export interface QuestionDraftStorage {
  read(): string | null;
  write(text: string | null): void;
}

/** The client's in-memory draft map. */
export interface QuestionDraftMap<T> {
  get(): Readonly<Record<string, T>>;
  set(next: Record<string, T>): void;
  subscribe(listener: () => void): () => void;
}

/** Writes wait this long after the last keystroke. */
export const QUESTION_DRAFT_WRITE_DELAY_MS = 250;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The stored map, or an empty one when there is none or it can't be read. */
export function parseQuestionDrafts<T>(text: string | null): Record<string, T> {
  if (text === null || text === "") return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? (parsed as Record<string, T>) : {};
  } catch {
    return {};
  }
}

/** The text to store for `drafts`, or null to remove the entry once nothing is left. */
export function serializeQuestionDrafts<T>(drafts: Readonly<Record<string, T>>): string | null {
  return Object.keys(drafts).length === 0 ? null : JSON.stringify(drafts);
}

/**
 * Loads stored drafts into `map` (anything already in memory wins), then writes the map back to
 * `storage` shortly after each change. Returns a function that stops it and writes once more.
 */
export function keepQuestionDrafts<T>(
  map: QuestionDraftMap<T>,
  storage: QuestionDraftStorage,
  delayMs = QUESTION_DRAFT_WRITE_DELAY_MS,
): () => void {
  let stored: Record<string, T> = {};
  try {
    stored = parseQuestionDrafts<T>(storage.read());
  } catch {}
  if (Object.keys(stored).length > 0) map.set({ ...stored, ...map.get() });

  let timer: ReturnType<typeof setTimeout> | null = null;
  const flush = () => {
    timer = null;
    try {
      storage.write(serializeQuestionDrafts(map.get()));
    } catch {}
  };
  const unsubscribe = map.subscribe(() => {
    if (timer !== null) clearTimeout(timer);
    // oxlint-disable-next-line effecttsgo/global-timers -- Debounces a store listener on plain React clients, outside any fiber.
    timer = setTimeout(flush, delayMs);
  });
  return () => {
    unsubscribe();
    if (timer !== null) {
      clearTimeout(timer);
      flush();
    }
  };
}
