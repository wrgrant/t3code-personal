// oxlint-disable effecttsgo/node-builtin-import -- a call-length stream-json child on stdio, like codexEngine's app-server.
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";

import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

/**
 * A local call's voice track: one warm `claude -p` (Haiku) per call, on the signed-in CLI, says one
 * short acknowledgement of a turn only when the agent's own reply is slow (`REACTION_GATE`). His
 * words still go to the agent verbatim; a failed or outcome-claiming reaction is dropped, and
 * today's "received" cue plays instead.
 */

export const VOICE_BRAIN_MODEL = "claude-haiku-5-5";
export const DEFAULT_VOICE_BRAIN_PROVIDER = "claude";
/** Default pause after a provider rate/usage limit when no reset time is given. */
export const RATE_LIMIT_COOLDOWN = Duration.minutes(15);
const MIN_RATE_LIMIT_COOLDOWN_MS = 60_000;
const MAX_RATE_LIMIT_COOLDOWN_MS = 6 * 60 * 60_000;
/**
 * How long after a turn ends the agent's reply has to start before a reaction fills the silence.
 * A reply first, or a reaction not ready by then, and no reaction is spoken.
 */
export const REACTION_GATE = Duration.millis(2_000);
/** A reaction longer than this many words is talking, not acknowledging. */
const MAX_REACTION_WORDS = 25;

export const VOICE_BRAIN_PROMPT = [
  "You are the voice on William's phone call with his coding agent. The agent does all the work",
  "and answers everything; you only react out loud to what William just said, in one short spoken",
  "sentence of at most 15 words, so he knows he was heard and understood.",
  "Reflect his actual words: name the thing he asked for or about.",
  "Never promise an outcome, a result, a time or a fix. Never say anything is done, fixed,",
  "finished, working, or will be. Never say you will report back.",
  "Never answer his question yourself, never guess a cause, never give facts about the work.",
  "Never make or confirm a decision, and never approve or deny anything.",
  "Say things like 'Got it, asking the agent about the build.' or 'I'll pass on the row height.'",
  "Plain speech only: no markdown, lists, code, file paths or quotes.",
  "Exception: when a message starts with 'Summarize this reply for speech:', follow its instructions",
  "and write a 2 to 4 sentence plain-speech summary of the agent's reply, keeping any decision or",
  "question William must answer, never inventing anything, and ending with 'The details are on screen.'",
  "where that fits.",
].join(" ");

/**
 * Turns that a deterministic path answers (stop, approvals, yes or no to an offer): no reaction,
 * so the voice never seems to decide. The received cue plays as before.
 */
const CONTROL_TURN =
  /^(stop|wait|cancel|hang on|hold on|never ?mind|yes|yeah|yep|yup|no|nope|approve[d]?|deny|denied|go ahead|do it|ok(ay)?|sure|thanks?|thank you)\b[\s\w]{0,12}[.!?]*$/i;

/** Whether a turn gets a reaction at all. */
export function shouldReact(turn: string): boolean {
  const text = turn.trim();
  if (text.split(/\s+/).filter((word) => word !== "").length < 3) return false;
  return !CONTROL_TURN.test(text);
}

/** Words that claim an outcome, a cause, a time or a decision the voice can't know or make. */
const OUTCOME =
  /\b(fixed|done|finished|solved|resolved|completed?|works? now|working now|will (be|work|fix|have)|should (be|work|fix)|it'?s because|because of|caused by|the (cause|problem|issue) is|let you know|get back to you|report back|in a (minute|moment|sec(ond)?|few)|right away|shortly|soon|approved?|denied|deny|go with|decided)\b/i;

/** Whether a reaction claims an outcome (and is dropped). */
export function promisesOutcome(reaction: string): boolean {
  return OUTCOME.test(reaction);
}

/** Output text that is itself a provider rate/usage-limit message and must never be spoken. */
const RATE_LIMIT_TEXT = [
  /you'?ve\s+(?:hit|reached)\s+your\s+(?:\d+[- ]?hour\s+)?(?:usage\s+|rate\s+)?limit/i,
  /\bclaude(?:\s+ai)?\s+usage\s+limit/i,
  /\b(?:usage|session|weekly|5[- ]?hour)\s+limit\s+(?:reached|exceeded|hit)\b/i,
  /\b5[- ]?hour\s+limit\b.*\bresets?\b/i,
  /\b(?:rate[-_ ]?limit(?:_error)?|quota)\s+(?:exceeded|reached)\b/i,
  /\b(?:rate_limit_error|overloaded_error|insufficient_quota)\b/i,
  /\btoo\s+many\s+requests\b/i,
  /\b(?:http|status(?:\s+code)?|api\s+error:?|error:?)\s*(?:429|529)\b/i,
  /\b(?:api|service|server|claude)\s+(?:is\s+)?(?:temporarily\s+)?overloaded\b/i,
  /\b(?:credit\s+balance\s+is\s+too\s+low|out\s+of\s+(?:extra\s+)?usage|exceeded\s+your\s+(?:current\s+)?(?:usage|quota|rate\s+limit))\b/i,
];

/** Broader patterns for error-channel messages (non-success results, HTTP/CLI errors). */
const RATE_LIMIT_ERROR = [
  ...RATE_LIMIT_TEXT,
  /\b(?:429|529)\b/,
  /\brate[-_ ]?limit(?:ed|ing)?\b/i,
  /\boverloaded\b/i,
  /\bquota\b/i,
  /\busage\s+limit\b/i,
  /\b5[- ]?hour\s+limit\b/i,
  /\blimit\s+(?:reached|exceeded)\b/i,
];

/** Whether model output text is a provider rate/usage-limit message rather than a reaction. */
export function isRateLimitText(text: string): boolean {
  return RATE_LIMIT_TEXT.some((pattern) => pattern.test(text));
}

/** Whether a provider error message indicates a rate limit, usage cap, overload, or quota error. */
export function isRateLimitError(message: string): boolean {
  return RATE_LIMIT_ERROR.some((pattern) => pattern.test(message));
}

const clampCooldown = (ms: number) =>
  Math.min(MAX_RATE_LIMIT_COOLDOWN_MS, Math.max(MIN_RATE_LIMIT_COOLDOWN_MS, Math.round(ms)));

const timePartsInZone = (nowMs: number, timeZone?: string) => {
  const format = (zone?: string) => {
    const formatter = new Intl.DateTimeFormat("en-US", {
      ...(zone === undefined ? {} : { timeZone: zone }),
      hourCycle: "h23",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    const parts = formatter.formatToParts(nowMs);
    const read = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? "0");
    return { hour: read("hour") % 24, minute: read("minute"), second: read("second") };
  };
  try {
    return format(timeZone);
  } catch {
    return format();
  }
};

/**
 * Extracts a cooldown duration in milliseconds from a rate-limit message when a reset time or
 * retry delay is present (e.g. "resets 8pm (America/Chicago)", "try again in 10 minutes",
 * "retry-after: 120"). Returns null when no reset hint is present.
 */
export function parseRateLimitCooldownMs(message: string, nowMs: number): number | null {
  const retryAfter = message.match(/\bretry[- ]after\s*[:=]\s*(\d+)\b/i);
  if (retryAfter !== null) {
    const seconds = Number(retryAfter[1]);
    if (Number.isFinite(seconds) && seconds > 0) return clampCooldown(seconds * 1_000);
  }

  const relative = message.match(
    /\b(?:resets?|try\s+again|retry)\s+(?:in|after)\s+(?:(\d+)\s*h(?:ours?|rs?)?\s*)?(?:(\d+)\s*m(?:in(?:ute)?s?)?\s*)?(?:(\d+)\s*s(?:ec(?:ond)?s?)?)?/i,
  );
  if (
    relative !== null &&
    (relative[1] !== undefined || relative[2] !== undefined || relative[3] !== undefined)
  ) {
    const hours = Number(relative[1] ?? "0");
    const minutes = Number(relative[2] ?? "0");
    const seconds = Number(relative[3] ?? "0");
    const totalMs = (hours * 3_600 + minutes * 60 + seconds) * 1_000;
    if (totalMs > 0) return clampCooldown(totalMs);
  }

  const clock = message.match(
    /\bresets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([A-Za-z_+-]+(?:\/[A-Za-z_+-]+)*)\))?/i,
  );
  if (clock !== null && (clock[2] !== undefined || clock[3] !== undefined)) {
    let hour = Number(clock[1]);
    const minute = Number(clock[2] ?? "0");
    const meridiem = clock[3]?.toLowerCase();
    if (meridiem === "am") {
      if (hour < 1 || hour > 12) return null;
      hour = hour === 12 ? 0 : hour;
    } else if (meridiem === "pm") {
      if (hour < 1 || hour > 12) return null;
      hour = hour === 12 ? 12 : hour + 12;
    } else if (hour > 23) {
      return null;
    }
    if (minute > 59) return null;
    const now = timePartsInZone(nowMs, clock[4]);
    const nowSec = now.hour * 3_600 + now.minute * 60 + now.second;
    const targetSec = hour * 3_600 + minute * 60;
    let deltaSec = targetSec - nowSec;
    if (deltaSec <= 0) deltaSec += 24 * 3_600;
    return clampCooldown(deltaSec * 1_000);
  }

  return null;
}

/** The reaction as it will be spoken, or null when it must not be. */
export function cleanReaction(raw: string): string | null {
  if (isRateLimitText(raw)) return null;
  const text = raw
    .replace(/\[\[[^\]]*\]\]/g, "")
    .replace(/[*_`#>"“”]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (text === "") return null;
  if (isRateLimitText(text)) return null;
  if (text.split(" ").length > MAX_REACTION_WORDS) return null;
  if (promisesOutcome(text)) return null;
  return text;
}

export interface VoiceBrainError {
  readonly message: string;
}

/** One call's voice track. */
export interface VoiceBrain {
  /** Which provider backs this voice track (default: "claude"). */
  readonly provider?: string;
  /** True when backed by a multi-provider pool that manages per-provider circuit breaking itself. */
  readonly isPool?: boolean;
  /** Whether at least one backing provider is currently healthy (not cooling down). */
  readonly hasHealthyProvider?: (nowMs: number) => boolean;
  /** The model's raw reaction to one turn, as soon as it has finished it. */
  readonly react: (turn: string) => Effect.Effect<string, VoiceBrainError>;
  /** A 2–4 sentence spoken summary of a long agent reply, on the same warm process. */
  readonly summarize?: (prompt: string) => Effect.Effect<string, VoiceBrainError>;
  /** Ends the model process; safe to call twice. */
  readonly close: () => void;
}

export interface VoiceBrainTrip {
  /** True only on the transition into cooldown, so callers log once instead of every turn. */
  readonly trippedNow: boolean;
  readonly untilMs: number;
  readonly cooldownMs: number;
}

/** Temporary per-provider circuit breaker that pauses rate-limited or timed-out providers. */
export interface VoiceBrainBreaker {
  /** Whether `provider` is currently cooling down. */
  readonly isOpen: (provider: string, nowMs: number) => boolean;
  /** Enters cooldown for `provider`, honoring a parsed reset time when present. */
  readonly trip: (provider: string, reason: string, nowMs: number) => VoiceBrainTrip;
  /** Clears any cooldown for `provider` after a healthy reaction. */
  readonly recordSuccess: (provider: string) => void;
  /** Clears cooldown state for one provider or all providers. */
  readonly reset: (provider?: string) => void;
  /** Epoch ms when `provider`'s cooldown expires, or null when not cooling down. */
  readonly cooldownUntil: (provider: string, nowMs: number) => number | null;
}

export function makeVoiceBrainBreaker(
  options: { readonly defaultCooldown?: Duration.Input } = {},
): VoiceBrainBreaker {
  const defaultCooldownMs = Duration.toMillis(
    Duration.fromInputUnsafe(options.defaultCooldown ?? RATE_LIMIT_COOLDOWN),
  );
  const tripped = new Map<string, { untilMs: number; reason: string }>();

  const readEntry = (provider: string, nowMs: number) => {
    const entry = tripped.get(provider);
    if (entry === undefined) return null;
    if (nowMs >= entry.untilMs) {
      tripped.delete(provider);
      return null;
    }
    return entry;
  };

  return {
    isOpen: (provider, nowMs) => readEntry(provider, nowMs) !== null,
    cooldownUntil: (provider, nowMs) => readEntry(provider, nowMs)?.untilMs ?? null,
    trip: (provider, reason, nowMs) => {
      const existing = tripped.get(provider);
      const alreadyOpen = existing !== undefined && nowMs < existing.untilMs;
      const cooldownMs = parseRateLimitCooldownMs(reason, nowMs) ?? defaultCooldownMs;
      const untilMs = nowMs + cooldownMs;
      tripped.set(provider, { untilMs, reason });
      return { trippedNow: !alreadyOpen, untilMs, cooldownMs };
    },
    recordSuccess: (provider) => {
      tripped.delete(provider);
    },
    reset: (provider) => {
      if (provider === undefined) {
        tripped.clear();
      } else {
        tripped.delete(provider);
      }
    },
  };
}

/** Shared server-wide breaker so rate-limited calls don't keep hammering Claude across calls. */
export const sharedVoiceBrainBreaker = makeVoiceBrainBreaker();

/**
 * A reaction to say, or null: no reaction wanted, a rate-limited/cooling-down provider, a failed
 * model, or a reaction that claims an outcome. Never fails; how long to wait for it is the
 * caller's gate.
 */
export const reactTo: (
  brain: VoiceBrain,
  turn: string,
  breaker?: VoiceBrainBreaker,
) => Effect.Effect<string | null> = Effect.fn("VoiceBrain.reactTo")(function* (
  brain: VoiceBrain,
  turn: string,
  breaker?: VoiceBrainBreaker,
) {
  if (!shouldReact(turn)) return null;
  if (brain.isPool === true) {
    return yield* brain.react(turn).pipe(
      Effect.map((raw) => (isRateLimitText(raw) ? null : cleanReaction(raw))),
      Effect.catchCause(() => Effect.succeed(null)),
    );
  }
  const provider = brain.provider ?? DEFAULT_VOICE_BRAIN_PROVIDER;
  if (breaker !== undefined && breaker.isOpen(provider, yield* Clock.currentTimeMillis)) {
    return null;
  }
  const tripAndDrop = Effect.fn("VoiceBrain.tripAndDrop")(function* (reason: string) {
    if (breaker !== undefined) {
      const tripped = breaker.trip(provider, reason, yield* Clock.currentTimeMillis);
      if (tripped.trippedNow) {
        yield* Effect.logWarning("Voice reactions paused: provider rate-limited", {
          provider,
          cooldownMs: tripped.cooldownMs,
          reason: reason.slice(0, 200),
        });
      }
    }
    return null;
  });
  return yield* brain.react(turn).pipe(
    Effect.flatMap((raw) => {
      if (isRateLimitText(raw)) return tripAndDrop(raw);
      breaker?.recordSuccess(provider);
      return Effect.succeed(cleanReaction(raw));
    }),
    Effect.catch((error) =>
      isRateLimitError(error.message) ? tripAndDrop(error.message) : Effect.succeed(null),
    ),
    Effect.catchCause(() => Effect.succeed(null)),
  );
});

/** The CLI's arguments: no tools, no settings, MCP or skills, nothing saved, low effort. */
export function voiceBrainArgs(prompt = VOICE_BRAIN_PROMPT): ReadonlyArray<string> {
  return [
    "-p",
    "--model",
    VOICE_BRAIN_MODEL,
    "--effort",
    "low",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--include-partial-messages",
    "--verbose",
    "--tools",
    "",
    "--setting-sources",
    "",
    "--strict-mcp-config",
    "--no-session-persistence",
    "--disable-slash-commands",
    "--system-prompt",
    prompt,
  ];
}

/** The first message, sent at ring time so the first real turn finds the model warm. */
const WARM_UP = "The call has started. Reply with only: Ready.";

interface Turn {
  text: string;
  readonly resolve: (text: string) => void;
  readonly reject: (error: VoiceBrainError) => void;
}

/** Parses the CLI's stream-json lines into turn text and turn ends. */
export function makeStreamParser(handlers: {
  readonly onText: (delta: string) => void;
  readonly onTurnEnd: (error: string | null) => void;
}) {
  let buffer = "";
  let assistantError: string | null = null;
  return (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
      let message: {
        type?: string;
        subtype?: string;
        is_error?: boolean;
        error?: unknown;
        result?: unknown;
        event?: { delta?: { type?: string; text?: string } };
      };
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      const delta = message.event?.delta;
      if (message.type === "stream_event" && delta?.type === "text_delta") {
        handlers.onText(delta.text ?? "");
      } else if (
        message.type === "assistant" &&
        typeof message.error === "string" &&
        message.error !== ""
      ) {
        assistantError = message.error;
      } else if (message.type === "result") {
        const priorError = assistantError;
        assistantError = null;
        if (message.is_error === true || message.subtype !== "success") {
          handlers.onTurnEnd(String(message.result ?? priorError ?? message.subtype ?? "error"));
        } else if (priorError !== null) {
          handlers.onTurnEnd(priorError);
        } else if (typeof message.result === "string" && isRateLimitText(message.result)) {
          handlers.onTurnEnd(message.result);
        } else {
          handlers.onTurnEnd(null);
        }
      }
    }
  };
}

/**
 * Starts a call's voice track on the `claude` CLI. Turns go in order on one process; a turn
 * abandoned by its caller still takes its reply off the stream, so the next turn gets its own.
 */
export function startClaudeVoiceBrain(
  options: {
    readonly executable?: string;
    readonly prompt?: string;
    readonly breaker?: VoiceBrainBreaker;
    readonly now?: () => number;
  } = {},
): VoiceBrain {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // The plan's sign-in, never a key; and not seen as a Claude Code session nested in another.
  delete env.ANTHROPIC_API_KEY;
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  const child = NodeChildProcess.spawn(
    options.executable ?? "claude",
    voiceBrainArgs(options.prompt),
    { stdio: ["pipe", "pipe", "ignore"], env, cwd: NodeOS.tmpdir() },
  );
  const turns: Array<Turn> = [];
  let dead: string | null = null;
  const fail = (message: string) => {
    if (dead === null) dead = message;
    for (const turn of turns.splice(0)) turn.reject({ message });
  };
  child.on("error", (error) => fail(`Voice brain didn't start: ${error.message}`));
  child.on("exit", (code, signal) => fail(`Voice brain exited (${signal ?? code ?? "unknown"})`));
  child.stdin.on("error", () => undefined);
  child.stdout.setEncoding("utf8");
  child.stdout.on(
    "data",
    makeStreamParser({
      onText: (delta) => {
        const turn = turns[0];
        if (turn !== undefined) turn.text += delta;
      },
      onTurnEnd: (error) => {
        const turn = turns.shift();
        if (turn === undefined) return;
        if (error === null) turn.resolve(turn.text);
        else turn.reject({ message: error });
      },
    }),
  );
  const send = (text: string) =>
    new Promise<string>((resolve, reject) => {
      if (dead !== null) return reject({ message: dead });
      turns.push({ text: "", resolve, reject });
      child.stdin.write(
        `${JSON.stringify({ type: "user", message: { role: "user", content: text } })}\n`,
      );
    });
  const now = options.now ?? Date.now;
  void send(WARM_UP).then(
    (text) => {
      if (isRateLimitText(text)) {
        options.breaker?.trip(DEFAULT_VOICE_BRAIN_PROVIDER, text, now());
      }
    },
    (error: unknown) => {
      const message =
        typeof error === "object" && error !== null && "message" in error
          ? String(error.message)
          : String(error);
      if (isRateLimitError(message)) {
        options.breaker?.trip(DEFAULT_VOICE_BRAIN_PROVIDER, message, now());
      }
    },
  );
  const run = (text: string) =>
    Effect.tryPromise({
      try: () => send(text),
      catch: (error) =>
        typeof error === "object" && error !== null && "message" in error
          ? { message: String(error.message) }
          : { message: String(error) },
    });
  return {
    provider: DEFAULT_VOICE_BRAIN_PROVIDER,
    react: run,
    summarize: run,
    close: () => {
      if (dead === null) dead = "closed";
      child.stdin.end();
      child.kill();
    },
  };
}
