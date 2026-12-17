// oxlint-disable effecttsgo/node-builtin-import -- a call-length stream-json child on stdio, like codexEngine's app-server.
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";

import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

/**
 * A local call's voice track: one warm `claude -p` (Haiku) per call, on the signed-in CLI, says one
 * short acknowledgement of a turn only when the agent's own reply is slow (`REACTION_GATE`). His
 * words still go to the agent verbatim; a failed or outcome-claiming reaction is dropped, and
 * today's "received" cue plays instead.
 */

export const VOICE_BRAIN_MODEL = "claude-haiku-5-5";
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

/** The reaction as it will be spoken, or null when it must not be. */
export function cleanReaction(raw: string): string | null {
  const text = raw
    .replace(/\[\[[^\]]*\]\]/g, "")
    .replace(/[*_`#>"“”]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (text === "") return null;
  if (text.split(" ").length > MAX_REACTION_WORDS) return null;
  if (promisesOutcome(text)) return null;
  return text;
}

export interface VoiceBrainError {
  readonly message: string;
}

/** One call's voice track. */
export interface VoiceBrain {
  /** The model's raw reaction to one turn, as soon as it has finished it. */
  readonly react: (turn: string) => Effect.Effect<string, VoiceBrainError>;
  /** A 2–4 sentence spoken summary of a long agent reply, on the same warm process. */
  readonly summarize?: (prompt: string) => Effect.Effect<string, VoiceBrainError>;
  /** Ends the model process; safe to call twice. */
  readonly close: () => void;
}

/**
 * A reaction to say, or null: no reaction wanted, a failed model, or a reaction that claims an
 * outcome. Never fails; how long to wait for it is the caller's gate.
 */
export const reactTo = (brain: VoiceBrain, turn: string): Effect.Effect<string | null> =>
  shouldReact(turn)
    ? brain.react(turn).pipe(
        Effect.map(cleanReaction),
        Effect.catchCause(() => Effect.succeed(null)),
      )
    : Effect.succeed(null);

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
        result?: unknown;
        event?: { delta?: { type?: string; text?: string } };
      };
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      const delta = message.event?.delta;
      if (message.type === "stream_event" && delta?.type === "text_delta")
        handlers.onText(delta.text ?? "");
      else if (message.type === "result")
        handlers.onTurnEnd(
          message.is_error === true || message.subtype !== "success"
            ? String(message.result ?? message.subtype ?? "error")
            : null,
        );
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
  void send(WARM_UP).catch(() => undefined);
  const run = (text: string) =>
    Effect.tryPromise({
      try: () => send(text),
      catch: (error) =>
        typeof error === "object" && error !== null && "message" in error
          ? { message: String(error.message) }
          : { message: String(error) },
    });
  return {
    react: run,
    summarize: run,
    close: () => {
      if (dead === null) dead = "closed";
      child.stdin.end();
      child.kill();
    },
  };
}
