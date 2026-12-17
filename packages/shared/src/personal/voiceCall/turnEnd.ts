/**
 * Dynamic end of turn: how long the call waits after William stops, judged from his words. A short
 * finished answer goes fast; a long turn is him thinking out loud, and trailing words wait longest.
 * The server's call judges each finished utterance; the local loop judges what it hears at a pause.
 */

/** How the words so far end: a finished thought, a trailing one, or no clear sign either way. */
export type TurnEnding = "complete" | "unsure" | "unfinished";

/** The wait after a short finished answer. Shorter than any engine's own pause finding is pointless. */
export const DYNAMIC_COMPLETE_MS = 500;
/** The wait after a short turn whose words give no clear sign (no punctuation, an ordinary last word). */
export const DYNAMIC_UNSURE_MS = 1_000;
/** A turn of more than this many words is him thinking out loud, not a quick answer. */
export const SHORT_TURN_WORDS = 12;
/** The least a long turn waits after a sentence end: mid-thought, he pauses longer than 0.5 s. */
export const DYNAMIC_LONG_TURN_MS = 2_000;
/**
 * The least trailing words wait ("and then", "or are we", a fragment): he is mid-sentence and
 * thinking. On a real call he paused past 1.5 s after "and then" and went on.
 */
export const DYNAMIC_UNFINISHED_MS = 3_000;
/**
 * The local loop sends what it heard at this much silence, so the words are transcribed and judged
 * while he is still quiet; the turn ends when the silence reaches the judged wait.
 */
export const DYNAMIC_PAUSE_MS = 300;

/** Fillers that mean he's still thinking. */
const FILLERS = new Set(["um", "umm", "uh", "uhh", "uhm", "er", "erm", "ah", "eh", "hmm", "mm"]);

/**
 * Last words that leave a clause open: conjunctions, articles and possessives, prepositions that
 * need an object, auxiliaries and pronouns that need a verb. Words that often end a sentence
 * ("in", "on", "up", "that", "then", "though", "her") are left out.
 */
const OPEN_WORDS = new Set([
  "and",
  "but",
  "or",
  "nor",
  "because",
  "cause",
  "cuz",
  "if",
  "when",
  "while",
  "although",
  "unless",
  "until",
  "since",
  "whether",
  "than",
  "a",
  "an",
  "the",
  "my",
  "your",
  "our",
  "their",
  "its",
  "every",
  "some",
  "to",
  "of",
  "for",
  "with",
  "at",
  "from",
  "into",
  "onto",
  "about",
  "by",
  "like",
  "between",
  "through",
  "without",
  "versus",
  "via",
  "plus",
  "which",
  "whereas",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "will",
  "would",
  "should",
  "could",
  "can",
  "might",
  "must",
  "shall",
  "i",
  "we",
  "i'm",
  "we're",
  "you're",
  "it's",
  "there's",
  "i'll",
  "we'll",
  "let's",
  "gonna",
  "wanna",
]);

/** A trailing "so", "like" or "is" closes the sentence after these ("I think so", "it is"). */
const CLOSES_AFTER: Readonly<Record<string, ReadonlySet<string>>> = {
  so: new Set(["think", "hope", "guess", "believe", "suppose", "said", "do", "not", "and"]),
  like: new Set(["would", "you'd", "i'd", "we'd", "you", "looks", "look", "feel", "feels"]),
  is: new Set(["it", "that", "this", "there", "here", "what", "who", "where", "how"]),
  are: new Set(["they", "we", "you", "there", "here", "what", "who", "where", "how"]),
  was: new Set(["it", "that", "this", "there", "what", "who", "where", "how"]),
  were: new Set(["they", "we", "you", "there", "what", "who", "where", "how"]),
  can: new Set(["i", "you", "we", "they", "he", "she", "it"]),
  will: new Set(["i", "you", "we", "they", "he", "she", "it"]),
  would: new Set(["i", "you", "we", "they", "he", "she", "it"]),
  should: new Set(["i", "you", "we", "they", "he", "she", "it"]),
  could: new Set(["i", "you", "we", "they", "he", "she", "it"]),
};

/** Endings that mean he's holding the floor to think. */
const HOLDING_PHRASES = [
  "you know",
  "i mean",
  "kind of",
  "sort of",
  "let me think",
  "let me see",
  "let's see",
  "hold on",
  "hang on",
  "one sec",
  "one second",
  "wait",
  "and then",
  "and also",
  "and so",
  "but then",
  "so then",
  "or maybe",
  "or is it",
  "or are we",
  "or do we",
  "or should we",
  "what else",
  "the thing is",
  "the question is",
  "the problem is",
  "can you",
  "could you",
  "i think that",
];

/** Short replies that are a whole turn by themselves, punctuated or not. */
const WHOLE_REPLIES = new Set([
  "yes",
  "yeah",
  "yep",
  "no",
  "nope",
  "stop",
  "cancel",
  "cancel that",
  "okay",
  "ok",
  "thanks",
  "thank you",
  "go ahead",
  "do it",
  "sure",
  "never mind",
  "that's it",
  "that's all",
  "done",
]);

const wordsOf = (text: string) =>
  text
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/[^\p{L}\p{N}'\s]+/gu, " ")
    .split(/\s+/)
    .map((word) => word.replace(/^'+|'+$/g, ""))
    .filter((word) => word !== "");

/** Judges how the words heard so far end. Only the tail matters. */
export function judgeTurnEnding(text: string): TurnEnding {
  const trimmed = text.trim();
  if (trimmed === "") return "unsure";
  const words = wordsOf(trimmed);
  if (words.length === 0) return "unsure";
  const whole = words.join(" ");
  if (WHOLE_REPLIES.has(whole)) return "complete";
  // Trailing off on the page: an ellipsis, a dash, a comma, a colon.
  if (/(\.\.\.|…|[,;:\-–—])$/.test(trimmed)) return "unfinished";
  const last = words.at(-1)!;
  const before = words.at(-2) ?? "";
  if (FILLERS.has(last)) return "unfinished";
  const tail = ` ${whole}`;
  if (HOLDING_PHRASES.some((phrase) => tail.endsWith(` ${phrase}`))) return "unfinished";
  // A question is finished even when it ends on a preposition ("What's it for?").
  if (/\?["')\]]*$/.test(trimmed)) return "complete";
  if (OPEN_WORDS.has(last) || last === "so") {
    const closes = CLOSES_AFTER[last];
    // "I think so", "that's what it is": a closing pair, judged by its punctuation below.
    if (closes === undefined || !closes.has(before)) return "unfinished";
  }
  if (/[.!]["')\]]*$/.test(trimmed)) return "complete";
  return "unsure";
}

/**
 * How long William must stay quiet before his turn ends, given his words so far and the pause he
 * set. A short answer waits less than his pause: 0.5 s when finished, 1 s when unsure. A long
 * turn waits at least his pause and 2 s, and a trailing thought at least his pause and 3 s; in a
 * long turn, words that end without punctuation are a trailing fragment ("…that we are. Factoring").
 */
export function turnWaitMs(text: string, pauseMs: number): number {
  if (trailsOff(text)) return Math.max(pauseMs, DYNAMIC_UNFINISHED_MS);
  if (isLongTurn(text)) return Math.max(pauseMs, DYNAMIC_LONG_TURN_MS);
  const ending = judgeTurnEnding(text);
  return Math.min(pauseMs, ending === "complete" ? DYNAMIC_COMPLETE_MS : DYNAMIC_UNSURE_MS);
}

const isLongTurn = (text: string) => wordsOf(text).length > SHORT_TURN_WORDS;

/** Whether the turn stops mid-thought: trailing words, or a long turn's unpunctuated fragment. */
export function trailsOff(text: string): boolean {
  const ending = judgeTurnEnding(text);
  return ending === "unfinished" || (ending === "unsure" && isLongTurn(text));
}
