// oxlint-disable effecttsgo/node-builtin-import -- warm stdio child processes for fast voice brain providers.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";

import {
  isRateLimitError,
  isRateLimitText,
  makeVoiceBrainBreaker,
  VOICE_BRAIN_MODEL,
  VOICE_BRAIN_PROMPT,
  type VoiceBrain,
  type VoiceBrainBreaker,
  type VoiceBrainError,
} from "./voiceBrain.ts";

/**
 * Multi-provider fast voice brain pool (W126): hedged fast dispatch with immediate error failover.
 * Primary healthy provider runs first; rate limits/timeouts trip its breaker and fail over at once,
 * while slow primaries hedge to the next healthy provider after `hedgeDelay`. Backups start lazily.
 */

export const CODEX_VOICE_BRAIN_PROVIDER = "codex";
export const CODEX_VOICE_BRAIN_MODEL = "gpt-6-luna";

export const ANTIGRAVITY_VOICE_BRAIN_PROVIDER = "antigravity";
export const ANTIGRAVITY_VOICE_BRAIN_MODEL = "gemini-4-hydrogen";

export const ANTHROPIC_API_VOICE_BRAIN_PROVIDER = "anthropic-api";
export const ANTHROPIC_API_VOICE_BRAIN_MODEL = VOICE_BRAIN_MODEL;

/** How long to wait on the primary before hedging to the next healthy provider. */
export const DEFAULT_HEDGE_DELAY = Duration.millis(900);
export const DEFAULT_SUMMARY_HEDGE_DELAY = Duration.millis(1_200);
/** Per-provider timeout before tripping the provider's breaker and failing over. */
export const DEFAULT_PROVIDER_TIMEOUT = Duration.millis(2_400);
export const DEFAULT_SUMMARY_PROVIDER_TIMEOUT = Duration.millis(3_000);
/** Reason passed to `VoiceBrainBreaker.trip` on timeout (parses to a 2-minute cooldown). */
const TIMEOUT_TRIP_REASON = "Voice brain provider timed out; retry in 2 minutes";
const WARM_UP = "The call has started. Reply with only: Ready.";

type VoiceBrainOp = "react" | "summarize";

const toErrorMessage = (error: unknown): string =>
  typeof error === "object" && error !== null && "message" in error
    ? String(error.message)
    : String(error);

interface JsonRpcMessage {
  readonly id?: number;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: unknown;
  readonly error?: { readonly message?: string; readonly code?: number };
}

/**
 * Starts a warm `codex app-server` voice track using `gpt-6-luna` at low effort on an ephemeral
 * read-only thread with plugins/connectors/apps disabled.
 */
export function startCodexVoiceBrain(
  options: {
    readonly executable?: string;
    readonly model?: string;
    readonly prompt?: string;
    readonly breaker?: VoiceBrainBreaker;
    readonly now?: () => number;
  } = {},
): VoiceBrain {
  const model = options.model ?? CODEX_VOICE_BRAIN_MODEL;
  const prompt = options.prompt ?? VOICE_BRAIN_PROMPT;
  const child = NodeChildProcess.spawn(
    options.executable ?? "codex",
    [
      "app-server",
      "-c",
      "features.connectors=false",
      "-c",
      "features.plugins=false",
      "-c",
      "features.apps=false",
    ],
    { stdio: ["pipe", "pipe", "ignore"], env: process.env, cwd: NodeOS.tmpdir() },
  );

  let nextId = 0;
  let dead: string | null = null;
  let buffer = "";
  let currentTurnText = "";
  let activeTurn: {
    readonly resolve: (text: string) => void;
    readonly reject: (error: VoiceBrainError) => void;
  } | null = null;
  const pending = new Map<
    number,
    {
      readonly resolve: (value: unknown) => void;
      readonly reject: (error: VoiceBrainError) => void;
    }
  >();

  const failAll = (message: string) => {
    if (dead === null) dead = message;
    for (const waiter of pending.values()) waiter.reject({ message });
    pending.clear();
    if (activeTurn !== null) {
      const turn = activeTurn;
      activeTurn = null;
      turn.reject({ message });
    }
  };

  const write = (message: Record<string, unknown>) => {
    if (dead === null && child.stdin.writable) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    }
  };

  const request = (method: string, params: Record<string, unknown>) =>
    new Promise<unknown>((resolve, reject) => {
      if (dead !== null) return reject({ message: dead });
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      write({ id, method, params });
    });

  child.on("error", (error) => failAll(`Codex voice brain didn't start: ${error.message}`));
  child.on("exit", (code, signal) =>
    failAll(`Codex voice brain exited (${signal ?? code ?? "unknown"})`),
  );
  child.stdin.on("error", () => undefined);
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
      let message: JsonRpcMessage;
      try {
        message = JSON.parse(line) as JsonRpcMessage;
      } catch {
        continue;
      }
      if (message.method === undefined && message.id !== undefined) {
        const waiter = pending.get(message.id);
        pending.delete(message.id);
        if (message.error !== undefined) {
          waiter?.reject({ message: message.error.message ?? "Codex voice brain refused request" });
        } else {
          waiter?.resolve(message.result);
        }
        continue;
      }
      if (message.method === undefined) continue;
      if (message.id !== undefined) {
        write({ id: message.id, result: { decision: "decline" } });
        continue;
      }
      const params = message.params ?? {};
      if (message.method === "item/agentMessage/delta" && typeof params.delta === "string") {
        currentTurnText += params.delta;
      } else if (message.method === "turn/completed") {
        const turn = activeTurn;
        activeTurn = null;
        const text = currentTurnText;
        currentTurnText = "";
        if (turn === null) continue;
        const info = params.turn as
          | { readonly status?: string; readonly error?: { readonly message?: string } | null }
          | undefined;
        const errMessage = info?.error?.message;
        if (errMessage !== undefined && errMessage !== "") {
          turn.reject({ message: errMessage });
        } else if (info?.status === "failed") {
          turn.reject({ message: "Codex voice brain turn failed" });
        } else {
          turn.resolve(text);
        }
      }
    }
  });

  let threadId = "";
  const ready: Promise<void> = (async () => {
    await request("initialize", {
      clientInfo: { name: "t3-personal-voice-brain", version: "1" },
      capabilities: { experimentalApi: true },
    });
    write({ method: "initialized", params: {} });
    const started = (await request("thread/start", {
      ephemeral: true,
      cwd: NodeOS.tmpdir(),
      approvalPolicy: "never",
      sandbox: "read-only",
      model,
      developerInstructions: prompt,
    })) as { readonly thread?: { readonly id?: string } };
    threadId = started.thread?.id ?? "";
    if (threadId === "") throw { message: "Codex voice brain started no thread" };
  })();

  let queue: Promise<unknown> = ready;
  const send = (text: string): Promise<string> => {
    const next = queue.then(
      async () => {
        if (dead !== null) throw { message: dead };
        currentTurnText = "";
        const completed = new Promise<string>((resolve, reject) => {
          activeTurn = { resolve, reject };
        });
        try {
          await request("turn/start", {
            threadId,
            model,
            effort: "low",
            input: [{ type: "text", text }],
          });
        } catch (error) {
          activeTurn = null;
          throw error;
        }
        return completed;
      },
      async (error) => {
        throw error;
      },
    );
    queue = next.catch(() => undefined);
    return next;
  };

  const now = options.now ?? Date.now;
  void send(WARM_UP).then(
    (text) => {
      if (isRateLimitText(text)) {
        options.breaker?.trip(CODEX_VOICE_BRAIN_PROVIDER, text, now());
      }
    },
    (error: unknown) => {
      const message = toErrorMessage(error);
      if (isRateLimitError(message)) {
        options.breaker?.trip(CODEX_VOICE_BRAIN_PROVIDER, message, now());
      }
    },
  );

  const run = (text: string) =>
    Effect.tryPromise({
      try: () => send(text),
      catch: (error): VoiceBrainError => ({ message: toErrorMessage(error) }),
    });

  return {
    provider: CODEX_VOICE_BRAIN_PROVIDER,
    react: run,
    summarize: run,
    close: () => {
      failAll("closed");
      child.stdin.end();
      child.kill();
    },
  };
}

/**
 * Starts a warm Antigravity ACP voice track using `gemini-4-hydrogen` with `thought_level: "low"`
 * in an isolated temporary directory with all tool/permission requests rejected.
 */
export function startAntigravityVoiceBrain(options: {
  readonly executable: string;
  readonly geminiDir: string;
  readonly model?: string;
  readonly prompt?: string;
  readonly breaker?: VoiceBrainBreaker;
  readonly now?: () => number;
}): VoiceBrain {
  const model = options.model ?? ANTIGRAVITY_VOICE_BRAIN_MODEL;
  const prompt = options.prompt ?? VOICE_BRAIN_PROMPT;
  const cwd = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-voice-brain-agy-"));
  const child = NodeChildProcess.spawn(
    options.executable,
    ["acp", "--gemini-dir", options.geminiDir, "--app-data-dir", "antigravity-acp"],
    {
      stdio: ["pipe", "pipe", "ignore"],
      env: { ...process.env, GEMINI_HOME: options.geminiDir },
      cwd,
    },
  );

  let nextId = 0;
  let dead: string | null = null;
  let buffer = "";
  let turnText = "";
  let cleaned = false;
  const cleanupDir = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      NodeFS.rmSync(cwd, { recursive: true, force: true });
    } catch {
      // Best-effort temp dir cleanup.
    }
  };
  const pending = new Map<
    number,
    {
      readonly resolve: (value: unknown) => void;
      readonly reject: (error: VoiceBrainError) => void;
    }
  >();

  const failAll = (message: string) => {
    if (dead === null) dead = message;
    for (const waiter of pending.values()) waiter.reject({ message });
    pending.clear();
  };

  const write = (message: Record<string, unknown>) => {
    if (dead === null && child.stdin.writable) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    }
  };

  const request = (method: string, params: Record<string, unknown>) =>
    new Promise<unknown>((resolve, reject) => {
      if (dead !== null) return reject({ message: dead });
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      write({ id, method, params });
    });

  child.on("error", (error) => {
    failAll(`Antigravity voice brain didn't start: ${error.message}`);
    cleanupDir();
  });
  child.on("exit", (code, signal) => {
    failAll(`Antigravity voice brain exited (${signal ?? code ?? "unknown"})`);
    cleanupDir();
  });
  child.stdin.on("error", () => undefined);
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
      let message: JsonRpcMessage;
      try {
        message = JSON.parse(line) as JsonRpcMessage;
      } catch {
        continue;
      }
      if (message.method === undefined && message.id !== undefined) {
        const waiter = pending.get(message.id);
        pending.delete(message.id);
        if (message.error !== undefined) {
          waiter?.reject({
            message: message.error.message ?? "Antigravity voice brain refused request",
          });
        } else {
          waiter?.resolve(message.result);
        }
        continue;
      }
      if (message.method === "session/update") {
        const update = message.params?.update as
          | {
              readonly sessionUpdate?: string;
              readonly content?: { readonly type?: string; readonly text?: string };
            }
          | undefined;
        if (
          update?.sessionUpdate === "agent_message_chunk" &&
          update.content?.type === "text" &&
          typeof update.content.text === "string"
        ) {
          turnText += update.content.text;
        }
      } else if (message.id !== undefined) {
        write({
          id: message.id,
          error: { code: -32601, message: "Tools disabled for voice brain" },
        });
      }
    }
  });

  let sessionId = "";
  const ready: Promise<void> = (async () => {
    await request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "t3-personal-voice-brain", version: "1" },
    });
    const created = (await request("session/new", { cwd, mcpServers: [] })) as {
      readonly sessionId?: string;
    };
    sessionId = created.sessionId ?? "";
    if (sessionId === "") throw { message: "Antigravity voice brain started no session" };
    await request("session/set_model", { sessionId, modelId: model });
    await request("session/set_config_option", {
      sessionId,
      configId: "thought_level",
      value: "low",
    }).catch(() => undefined);
  })();

  let queue: Promise<unknown> = ready;
  const send = (text: string): Promise<string> => {
    const next = queue.then(
      async () => {
        if (dead !== null) throw { message: dead };
        turnText = "";
        await request("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text }],
        });
        return turnText;
      },
      async (error) => {
        throw error;
      },
    );
    queue = next.catch(() => undefined);
    return next;
  };

  const now = options.now ?? Date.now;
  void send(`${prompt}\n\n${WARM_UP}`).then(
    (text) => {
      if (isRateLimitText(text)) {
        options.breaker?.trip(ANTIGRAVITY_VOICE_BRAIN_PROVIDER, text, now());
      }
    },
    (error: unknown) => {
      const message = toErrorMessage(error);
      if (isRateLimitError(message)) {
        options.breaker?.trip(ANTIGRAVITY_VOICE_BRAIN_PROVIDER, message, now());
      }
    },
  );

  const run = (text: string) =>
    Effect.tryPromise({
      try: () => send(text),
      catch: (error): VoiceBrainError => ({ message: toErrorMessage(error) }),
    });

  return {
    provider: ANTIGRAVITY_VOICE_BRAIN_PROVIDER,
    react: run,
    summarize: run,
    close: () => {
      failAll("closed");
      child.stdin.end();
      child.kill();
      cleanupDir();
    },
  };
}

/**
 * Optional direct Anthropic Messages API voice brain when `ANTHROPIC_API_KEY` is configured.
 */
export function startAnthropicApiVoiceBrain(options: {
  readonly apiKey: string;
  readonly model?: string;
  readonly prompt?: string;
  readonly baseUrl?: string;
  readonly fetch?: typeof globalThis.fetch;
}): VoiceBrain {
  const model = options.model ?? ANTHROPIC_API_VOICE_BRAIN_MODEL;
  const prompt = options.prompt ?? VOICE_BRAIN_PROMPT;
  const url = `${(options.baseUrl ?? "https://api.anthropic.com").replace(/\/$/, "")}/v1/messages`;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  let closed = false;

  const send = async (text: string): Promise<string> => {
    if (closed) throw new Error("closed");
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": options.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model,
        max_tokens: 160,
        system: prompt,
        messages: [{ role: "user", content: text }],
      }),
    });
    if (!response.ok) {
      const retryAfter = response.headers.get("retry-after");
      const body = await response.text().catch(() => "");
      const retryHint = retryAfter !== null ? ` Retry-After: ${retryAfter}` : "";
      throw new Error(`HTTP ${response.status}${retryHint} ${body}`.trim());
    }
    const json = (await response.json()) as {
      readonly content?: ReadonlyArray<{ readonly type?: string; readonly text?: string }>;
    };
    return (
      json.content
        ?.filter((block) => block.type === "text" && typeof block.text === "string")
        .map((block) => block.text ?? "")
        .join("") ?? ""
    );
  };

  const run = (text: string): Effect.Effect<string, VoiceBrainError> =>
    Effect.tryPromise({
      try: () => send(text),
      catch: (error): VoiceBrainError => ({ message: toErrorMessage(error) }),
    });

  return {
    provider: ANTHROPIC_API_VOICE_BRAIN_PROVIDER,
    react: run,
    summarize: run,
    close: () => {
      closed = true;
    },
  };
}

export interface VoiceBrainPoolEntry {
  readonly provider: string;
  readonly start: () => VoiceBrain;
}

export interface VoiceBrainPoolOptions {
  readonly entries: ReadonlyArray<VoiceBrainPoolEntry>;
  readonly breaker?: VoiceBrainBreaker;
  readonly hedgeDelay?: Duration.Input;
  readonly summaryHedgeDelay?: Duration.Input;
  readonly providerTimeout?: Duration.Input;
  readonly summaryProviderTimeout?: Duration.Input;
  /** Eagerly warms the first healthy provider at pool creation; backups start lazily. Default true. */
  readonly eagerWarm?: boolean;
  readonly now?: () => number;
}

/**
 * Multi-provider fast voice brain pool with per-provider circuit breaking, immediate error
 * failover, and hedged dispatch when the primary is slow.
 */
export function makeVoiceBrainPool(options: VoiceBrainPoolOptions): VoiceBrain {
  const breaker = options.breaker ?? makeVoiceBrainBreaker();
  const hedgeDelay = Duration.fromInputUnsafe(options.hedgeDelay ?? DEFAULT_HEDGE_DELAY);
  const summaryHedgeDelay = Duration.fromInputUnsafe(
    options.summaryHedgeDelay ?? DEFAULT_SUMMARY_HEDGE_DELAY,
  );
  const providerTimeout = Duration.fromInputUnsafe(
    options.providerTimeout ?? DEFAULT_PROVIDER_TIMEOUT,
  );
  const summaryProviderTimeout = Duration.fromInputUnsafe(
    options.summaryProviderTimeout ?? DEFAULT_SUMMARY_PROVIDER_TIMEOUT,
  );
  const instances = new Map<string, VoiceBrain>();
  let closed = false;

  const getOrStart = (entry: VoiceBrainPoolEntry): VoiceBrain | null => {
    if (closed) return null;
    const existing = instances.get(entry.provider);
    if (existing !== undefined) return existing;
    try {
      const started = entry.start();
      instances.set(entry.provider, started);
      return started;
    } catch {
      return null;
    }
  };

  const dropInstance = (provider: string) => {
    const existing = instances.get(provider);
    if (existing === undefined) return;
    instances.delete(provider);
    try {
      existing.close();
    } catch {
      // Ignore close errors on failed instances.
    }
  };

  if (options.eagerWarm !== false) {
    const nowMs = (options.now ?? Date.now)();
    const firstHealthy = options.entries.find((entry) => !breaker.isOpen(entry.provider, nowMs));
    if (firstHealthy !== undefined) getOrStart(firstHealthy);
  }

  const tripProvider = Effect.fn("VoiceBrainPool.tripProvider")(function* (
    provider: string,
    reason: string,
  ) {
    const tripped = breaker.trip(provider, reason, yield* Clock.currentTimeMillis);
    if (tripped.trippedNow) {
      yield* Effect.logWarning("Voice brain provider tripped circuit breaker", {
        provider,
        cooldownMs: tripped.cooldownMs,
        reason: reason.slice(0, 200),
      });
    }
  });

  const attemptProvider = Effect.fn("VoiceBrainPool.attemptProvider")(function* (
    entry: VoiceBrainPoolEntry,
    op: VoiceBrainOp,
    input: string,
    timeout: Duration.Duration,
  ) {
    const startedAt = yield* Clock.currentTimeMillis;
    const brain = getOrStart(entry);
    if (brain === null) {
      return yield* Effect.fail<VoiceBrainError>({
        message: `Voice brain provider ${entry.provider} unavailable`,
      });
    }
    const call = op === "summarize" ? (brain.summarize ?? brain.react)(input) : brain.react(input);

    const outcome = yield* call.pipe(Effect.timeoutOption(timeout), Effect.result);

    if (outcome._tag === "Failure") {
      const error = outcome.failure;
      if (isRateLimitError(error.message)) {
        yield* tripProvider(entry.provider, error.message);
      } else if (/exited|didn't start|closed/i.test(error.message)) {
        dropInstance(entry.provider);
      }
      return yield* Effect.fail(error);
    }

    if (Option.isNone(outcome.success)) {
      yield* tripProvider(entry.provider, TIMEOUT_TRIP_REASON);
      return yield* Effect.fail<VoiceBrainError>({
        message: `Voice brain provider ${entry.provider} timed out`,
      });
    }

    const raw = outcome.success.value;
    if (isRateLimitText(raw)) {
      yield* tripProvider(entry.provider, raw);
      return yield* Effect.fail<VoiceBrainError>({ message: raw });
    }

    breaker.recordSuccess(entry.provider);
    const ms = (yield* Clock.currentTimeMillis) - startedAt;
    yield* Effect.logInfo("Voice brain answered", { provider: entry.provider, op, ms });
    return raw;
  });

  const dispatch = Effect.fn("VoiceBrainPool.dispatch")(function* (
    op: VoiceBrainOp,
    input: string,
  ) {
    if (closed) return yield* Effect.fail<VoiceBrainError>({ message: "closed" });
    const nowMs = yield* Clock.currentTimeMillis;
    const healthy = options.entries.filter((entry) => !breaker.isOpen(entry.provider, nowMs));
    if (healthy.length === 0) {
      return yield* Effect.fail<VoiceBrainError>({
        message: "No healthy voice brain provider available",
      });
    }

    const timeout = op === "summarize" ? summaryProviderTimeout : providerTimeout;
    const hedge = op === "summarize" ? summaryHedgeDelay : hedgeDelay;
    const winner = yield* Deferred.make<string, VoiceBrainError>();
    const fibers: Array<Fiber.Fiber<void, never>> = [];
    let nextIndex = 0;
    let inFlight = 0;
    let lastError: VoiceBrainError = { message: "All voice brain providers failed" };

    const handleAttemptFailure = Effect.fn("VoiceBrainPool.handleAttemptFailure")(function* (
      error?: VoiceBrainError,
    ) {
      if (error !== undefined) lastError = error;
      inFlight--;
      if (Deferred.isDoneUnsafe(winner)) return;
      if (nextIndex < healthy.length) {
        yield* launchNext();
      } else if (inFlight === 0) {
        Deferred.doneUnsafe(winner, Effect.fail(lastError));
      }
    });

    const launchNext: () => Effect.Effect<void> = Effect.fn("VoiceBrainPool.launchNext")(
      function* () {
        if (Deferred.isDoneUnsafe(winner) || nextIndex >= healthy.length) return;
        const entry = healthy[nextIndex++]!;
        inFlight++;
        const fiber = yield* attemptProvider(entry, op, input, timeout).pipe(
          Effect.matchEffect({
            onSuccess: (text) =>
              Effect.sync(() => {
                inFlight--;
                Deferred.doneUnsafe(winner, Effect.succeed(text));
              }),
            onFailure: handleAttemptFailure,
          }),
          Effect.catchCause(() => handleAttemptFailure()),
          Effect.forkDetach,
        );
        fibers.push(fiber);
      },
    );

    return yield* Effect.gen(function* () {
      yield* launchNext();
      if (healthy.length > 1) {
        const hedgeFiber = yield* Effect.gen(function* () {
          while (!Deferred.isDoneUnsafe(winner) && nextIndex < healthy.length) {
            yield* Effect.sleep(hedge);
            if (!Deferred.isDoneUnsafe(winner) && nextIndex < healthy.length) {
              yield* launchNext();
            }
          }
        }).pipe(Effect.forkDetach);
        fibers.push(hedgeFiber);
      }
      return yield* Deferred.await(winner);
    }).pipe(
      Effect.ensuring(Effect.forEach(fibers, (fiber) => Fiber.interrupt(fiber), { discard: true })),
    );
  });

  return {
    provider: "pool",
    isPool: true,
    hasHealthyProvider: (nowMs: number) =>
      !closed && options.entries.some((entry) => !breaker.isOpen(entry.provider, nowMs)),
    react: (turn) => dispatch("react", turn),
    summarize: (prompt) => dispatch("summarize", prompt),
    close: () => {
      if (closed) return;
      closed = true;
      for (const brain of instances.values()) {
        try {
          brain.close();
        } catch {
          // Ignore close errors.
        }
      }
      instances.clear();
    },
  };
}
