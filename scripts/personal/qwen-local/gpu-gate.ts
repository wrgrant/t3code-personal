// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- a Pi extension loaded by jiti inside the pi-qwen runtime, which has no Effect.
/**
 * gpu-gate: Pi's only route to Ollama. An unattended run (rpc, print, json) holds a GPU queue
 * reservation only while it talks to the model: from a model request until the next tool call or
 * agent_settled. Live TUI use passes straight through. Design, overrides and tests: README.md,
 * "GPU queue".
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

export type GateMode = "auto" | "reserve" | "off";

export interface GateConfig {
  readonly mode: GateMode;
  readonly kind: string;
  readonly priority: number;
  readonly peakGb: number;
  readonly timeoutS: number;
  readonly upstream: URL;
  readonly python: string;
  readonly leaseScript: string;
  /** gpuq's state dir, where the gate confirms a released job is no longer running. */
  readonly queueHome: string;
  readonly releaseConfirmS: number;
}

export const STATUS_KEY = "gpu-queue";

const numberFrom = (value: string | undefined, fallback: number) => {
  const parsed = value === undefined || value.trim() === "" ? Number.NaN : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

export function readGateConfig(env: NodeJS.ProcessEnv, here: string): GateConfig {
  const rawMode = (env["QWEN_GPUQ"] ?? "auto").trim().toLowerCase();
  const mode: GateMode = rawMode === "reserve" || rawMode === "off" ? rawMode : "auto";
  const priority = Math.trunc(numberFrom(env["QWEN_GPUQ_PRIORITY"], 2));
  return {
    mode,
    kind: env["QWEN_GPUQ_KIND"]?.trim() || "llm",
    priority: priority >= 0 && priority <= 2 ? priority : 2,
    peakGb: numberFrom(env["QWEN_GPUQ_PEAK_GB"], 32),
    timeoutS: Math.max(0, numberFrom(env["QWEN_GPUQ_WAIT_TIMEOUT_S"], 0)),
    upstream: new URL(env["QWEN_OLLAMA_URL"]?.trim() || "http://127.0.0.1:11435"),
    python: env["GPUQ_PYTHON"]?.trim() || "python3",
    leaseScript: env["QWEN_GPUQ_LEASE_SCRIPT"]?.trim() || NodePath.join(here, "gpuq_lease.py"),
    queueHome: env["GPUQ_HOME"]?.trim() || NodePath.join(NodeOS.homedir(), "llm", "queue"),
    releaseConfirmS: Math.max(0, numberFrom(env["QWEN_GPUQ_RELEASE_CONFIRM_S"], 5)),
  };
}

/** Whether a run in this Pi mode must hold a GPU reservation. Unknown modes reserve. */
export function needsReservation(mode: GateMode, piMode: string | undefined): boolean {
  if (mode === "reserve") return true;
  if (mode === "off") return false;
  return piMode !== "tui";
}

const INFERENCE_PATHS = [
  /\/chat\/completions$/,
  /\/v1\/completions$/,
  /\/v1\/responses$/,
  /\/v1\/embeddings$/,
  /\/api\/(chat|generate|embed|embeddings)$/,
];

/** Requests that make Ollama load or run the model; model listing and health checks pass. */
export function isInferenceRequest(method: string | undefined, url: string | undefined): boolean {
  if (method !== "POST" || url === undefined) return false;
  const pathname = url.split("?")[0] ?? "";
  return INFERENCE_PATHS.some((pattern) => pattern.test(pathname));
}

/** The value gpuq reads from GPUQ_OLLAMA_TARGET: the Ollama port and the model name `/api/ps` shows. */
export function ollamaTarget(upstream: URL, model: string | undefined): string | undefined {
  if (model === undefined || model.trim() === "") return undefined;
  const port = upstream.port || (upstream.protocol === "https:" ? "443" : "80");
  return `${port}/${model.trim()}`;
}

export const waitStatusText = (reason: string) => `Waiting for GPU: ${reason}`;

export const gateErrorMessage = (reason: string) => `GPU queue: ${reason}`;

/** An SSE frame the OpenAI client turns into an APIError carrying the message. */
export const sseErrorFrame = (message: string) =>
  `data: ${JSON.stringify({ error: { message, type: "gpu_queue", code: "gpu_queue" } })}\n\n`;

export type LeaseEvent =
  | { readonly event: "reuse"; readonly id: string }
  | { readonly event: "submitted"; readonly id: string; readonly target?: string | null }
  | { readonly event: "waiting"; readonly id?: string; readonly reason: string }
  | { readonly event: "granted"; readonly id: string; readonly waited_s?: number }
  | { readonly event: "revoked"; readonly id: string; readonly status: string }
  | { readonly event: "error"; readonly reason: string };

export function parseLeaseEvent(line: string): LeaseEvent | null {
  try {
    const value = JSON.parse(line) as { event?: unknown };
    return typeof value === "object" && value !== null && typeof value.event === "string"
      ? (value as LeaseEvent)
      : null;
  } catch {
    return null;
  }
}

type LeaseResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/**
 * Who may end a grant. `gate`: this gate's own lease helper acquired it, so the gate releases it
 * before every tool call and acquires again for the next model request. `caller`: inherited from
 * whoever started Pi (`GPUQ_JOB` from `gpuq.py run` or a script's `gpuq.hold()`,
 * `QWEN_GPUQ_LEASE`) and validated; it is the caller's to end, so the gate never releases it.
 */
export type GrantOwner = "gate" | "caller";

interface Lease {
  readonly proc: NodeChildProcess.ChildProcess | null;
  id: string | null;
  owner: GrantOwner;
  state: "waiting" | "granted" | "reused" | "failed" | "ended";
  readonly ready: Promise<LeaseResult>;
  /** Resolves when the helper process has exited (its job is finished or withdrawn by then). */
  readonly exited: Promise<void>;
}

interface StatusUi {
  setStatus(key: string, text: string | undefined): void;
}

export interface GateHooks {
  /** Called with the wait text, or undefined when the wait ends. */
  readonly onStatus?: (text: string | undefined) => void;
  /** Called with a line for a human when there is no UI (stderr in print mode). */
  readonly onNotice?: (line: string) => void;
}

/** The proxy and lease lifecycle, separate from Pi so tests can drive it directly. */
export class GpuGate {
  private lease: Lease | null = null;
  private runActive = false;
  private inflight = 0;
  private idleTimer: NodeJS.Timeout | null = null;
  private readonly upstreamRequests = new Set<NodeHttp.ClientRequest>();
  private readonly waitingResponses = new Set<NodeHttp.ServerResponse>();
  private server: NodeHttp.Server | null = null;
  private idleWaiters: Array<() => void> = [];
  /** A hard reservation failure in this run: Pi's retries fail fast instead of re-queueing. */
  private runFailure: string | null = null;
  piMode: string | undefined;

  readonly config: GateConfig;
  private readonly hooks: GateHooks;
  private readonly env: NodeJS.ProcessEnv;

  constructor(config: GateConfig, hooks: GateHooks = {}, env: NodeJS.ProcessEnv = process.env) {
    this.config = config;
    this.hooks = hooks;
    this.env = env;
  }

  get holding(): { id: string | null; state: Lease["state"]; owner: GrantOwner } | null {
    return this.lease === null
      ? null
      : { id: this.lease.id, state: this.lease.state, owner: this.lease.owner };
  }

  async listen(): Promise<number> {
    const server = NodeHttp.createServer((req, res) => void this.handle(req, res));
    this.server = server;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("gpu-gate: no port");
    return address.port;
  }

  async close(): Promise<void> {
    void this.release();
    const server = this.server;
    this.server = null;
    if (server !== null) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  /** A prompt starts a run; `fresh` (before_agent_start) forgets the last run's failure. */
  runStarted(fresh = false) {
    this.runActive = true;
    if (fresh) this.runFailure = null;
    this.clearIdleTimer();
  }

  /** The run is over (finished or aborted): its reservation ends with it. */
  runSettled() {
    this.runActive = false;
    this.runFailure = null;
    void this.release();
  }

  /**
   * Before a tool runs, a gate-owned grant goes back to the queue, confirmed in
   * `$GPUQ_HOME/jobs`, so what the tool waits on gets its own turn. A caller-owned grant stays.
   * Returns the reason when the release can't be confirmed; the tool is then refused.
   */
  async beforeTool(): Promise<string | null> {
    await this.whenIdle();
    const lease = this.lease;
    if (lease === null || lease.owner === "caller") return null;
    const id = lease.id;
    await this.release();
    if (id === null) return null;
    for (let waited = 0; this.jobActive(id); waited += 50) {
      if (waited >= this.config.releaseConfirmS * 1_000)
        return `reservation ${id} still shows in the queue after release; tool refused so it can't wait on this run`;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return null;
  }

  private whenIdle(): Promise<void> {
    return this.inflight === 0
      ? Promise.resolve()
      : new Promise<void>((resolve) => this.idleWaiters.push(resolve));
  }

  private jobActive(id: string): boolean {
    try {
      const job = JSON.parse(
        NodeFS.readFileSync(NodePath.join(this.config.queueHome, "jobs", `${id}.json`), "utf8"),
      ) as { status?: unknown };
      return job.status === "running" || job.status === "queued";
    } catch {
      return false;
    }
  }

  /**
   * Ends a gate-owned lease: a waiting reservation is withdrawn, a granted one is finished.
   * Resolves when the helper has exited. A caller-owned grant is only forgotten, never ended.
   */
  release(): Promise<void> {
    this.clearIdleTimer();
    const lease = this.lease;
    this.lease = null;
    this.hooks.onStatus?.(undefined);
    if (lease === null || lease.proc === null || lease.owner === "caller") return Promise.resolve();
    const proc = lease.proc;
    lease.state = "ended";
    if (proc.exitCode !== null || proc.signalCode !== null) return lease.exited;
    try {
      proc.stdin?.end("release\n");
    } catch {
      // The helper already exited.
    }
    const grantedId = lease.id;
    const timer = setTimeout(() => {
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      // The dispatcher may have SIGSTOPped the helper (input yield); finish from outside, then kill.
      if (grantedId !== null && proc.pid !== undefined) {
        NodeChildProcess.spawnSync(
          this.config.python,
          [this.config.leaseScript, "finish", grantedId, "--client", String(proc.pid)],
          {
            env: this.env,
            stdio: "ignore",
            timeout: 10_000,
          },
        );
      }
      proc.kill("SIGKILL");
    }, 2_000);
    timer.unref();
    return lease.exited;
  }

  /** Kill the helper without waiting; for process exit. Its closed stdin also ends the job. */
  releaseSync() {
    const proc = this.lease?.proc;
    this.lease = null;
    if (proc && proc.exitCode === null) proc.kill("SIGTERM");
  }

  private clearIdleTimer() {
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private ensureLease(model: string | undefined): Promise<LeaseResult> {
    if (this.runFailure !== null) return Promise.resolve({ ok: false, reason: this.runFailure });
    const current = this.lease;
    if (current !== null && current.state !== "failed" && current.state !== "ended")
      return current.ready;
    const owner = `qwen@${process.pid}`;
    const args = [
      this.config.leaseScript,
      "acquire",
      "--kind",
      this.config.kind,
      "--priority",
      String(this.config.priority),
      "--peak",
      String(this.config.peakGb),
      "--owner",
      owner,
      "--timeout",
      String(this.config.timeoutS),
      // Re-acquiring after every tool call: notice the grant soon after the dispatcher writes it.
      "--poll",
      "0.25",
    ];
    const target = ollamaTarget(this.config.upstream, model);
    const env: NodeJS.ProcessEnv = {
      ...this.env,
      ...(target === undefined ? {} : { GPUQ_OLLAMA_TARGET: target }),
    };
    let proc: NodeChildProcess.ChildProcess;
    try {
      proc = NodeChildProcess.spawn(this.config.python, args, {
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      return Promise.resolve({
        ok: false,
        reason: `could not start the lease helper (${String(error)})`,
      });
    }
    // The helper exits on its own after a reuse or an error; a late write must not crash Pi.
    proc.stdin?.on("error", () => {});
    let settle: (result: LeaseResult) => void = () => {};
    const ready = new Promise<LeaseResult>((resolve) => (settle = resolve));
    const exited = new Promise<void>((resolve) => proc.once("exit", () => resolve()));
    const lease: Lease = { proc, id: null, owner: "gate", state: "waiting", ready, exited };
    this.lease = lease;
    let settled = false;
    let stderr = "";
    const finish = (result: LeaseResult) => {
      if (settled) return;
      settled = true;
      if (!result.ok && lease.state !== "ended") lease.state = "failed";
      settle(result);
    };
    proc.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2_000);
    });
    proc.on("error", (error) =>
      finish({ ok: false, reason: `lease helper failed (${error.message})` }),
    );
    const lines = NodeReadline.createInterface({ input: proc.stdout! });
    lines.on("line", (line) => {
      const event = parseLeaseEvent(line);
      if (event === null) return;
      switch (event.event) {
        case "submitted":
          lease.id = event.id;
          break;
        case "waiting":
          if (lease.state === "waiting") {
            this.hooks.onStatus?.(waitStatusText(event.reason));
            this.hooks.onNotice?.(`gpu-queue: ${waitStatusText(event.reason)}`);
          }
          break;
        case "granted":
          lease.id = event.id;
          if (lease.state === "waiting") {
            lease.state = "granted";
            this.hooks.onStatus?.(undefined);
            if ((event.waited_s ?? 0) > 0)
              this.hooks.onNotice?.(`gpu-queue: granted ${event.id} after ${event.waited_s} s`);
          }
          finish({ ok: true });
          break;
        case "reuse":
          lease.id = event.id;
          lease.owner = "caller";
          lease.state = "reused";
          finish({ ok: true });
          break;
        case "revoked":
          if (this.lease === lease) this.lease = null;
          lease.state = "ended";
          this.abortInflight(
            `the queue ended reservation ${event.id} (${event.status}); inference stopped`,
          );
          break;
        case "error":
          finish({ ok: false, reason: event.reason });
          break;
      }
    });
    proc.on("exit", (code, signal) => {
      lines.close();
      if (lease.state === "reused") return;
      if (!settled) {
        const detail = stderr.trim().split("\n").at(-1) ?? "";
        finish({
          ok: false,
          reason: `lease helper exited (${signal ?? code})${detail ? `: ${detail}` : ""}`,
        });
      }
      if (lease.state === "granted") {
        lease.state = "ended";
        if (this.lease === lease) this.lease = null;
        this.abortInflight(`reservation ${lease.id ?? ""} ended unexpectedly; inference stopped`);
      }
    });
    return ready;
  }

  private abortInflight(reason: string) {
    const message = gateErrorMessage(reason);
    this.hooks.onNotice?.(message);
    for (const request of this.upstreamRequests) request.destroy(new Error(message));
  }

  private passThrough(
    req: NodeHttp.IncomingMessage,
    res: NodeHttp.ServerResponse,
    body: Buffer | null,
  ) {
    const upstream = NodeHttp.request(
      {
        protocol: this.config.upstream.protocol,
        hostname: this.config.upstream.hostname,
        port: this.config.upstream.port,
        method: req.method,
        path: req.url,
        headers: { ...req.headers, host: this.config.upstream.host },
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    upstream.on("error", (error) => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `Ollama unreachable: ${error.message}` } }));
    });
    if (body === null) req.pipe(upstream);
    else upstream.end(body);
  }

  private async handle(req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse) {
    if (
      !isInferenceRequest(req.method, req.url) ||
      !needsReservation(this.config.mode, this.piMode)
    ) {
      this.passThrough(req, res, null);
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    let parsed: { model?: unknown; stream?: unknown } = {};
    try {
      parsed = JSON.parse(body.toString("utf8")) as typeof parsed;
    } catch {
      // Ollama will reject it; still gate it.
    }
    const model = typeof parsed.model === "string" ? parsed.model : undefined;
    const streaming = parsed.stream === true;
    this.inflight += 1;
    this.clearIdleTimer();
    let clientGone = false;
    let onGone: () => void = () => {};
    const gone = new Promise<null>((resolve) => (onGone = () => resolve(null)));
    res.on("close", () => {
      clientGone = true;
      onGone();
    });
    let keepalive: NodeJS.Timeout | null = null;
    try {
      const lease = this.ensureLease(model);
      const immediate = await Promise.race([
        lease,
        new Promise<null>((r) => setTimeout(() => r(null), 50)),
      ]);
      if (immediate === null && streaming && !res.headersSent) {
        // Commit to an SSE response so the client's header timeout can't fire during a long wait.
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(": waiting for the GPU queue\n\n");
        this.waitingResponses.add(res);
        keepalive = setInterval(() => res.write(": waiting\n\n"), 10_000);
      }
      // An aborted request stops waiting; the run's end (agent_settled) withdraws the reservation.
      const result = immediate ?? (await Promise.race([lease, gone]));
      if (result === null) return;
      if (keepalive !== null) clearInterval(keepalive);
      this.waitingResponses.delete(res);
      if (clientGone) return;
      if (!result.ok) {
        if (this.runActive) this.runFailure = result.reason;
        const message = gateErrorMessage(`${result.reason}; inference blocked`);
        this.hooks.onNotice?.(message);
        if (res.headersSent) res.end(sseErrorFrame(message));
        else {
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message, type: "gpu_queue", code: "gpu_queue" } }));
        }
        return;
      }
      await this.forward(req, res, body);
    } finally {
      if (keepalive !== null) clearInterval(keepalive);
      this.waitingResponses.delete(res);
      this.inflight -= 1;
      if (this.inflight === 0) for (const resolve of this.idleWaiters.splice(0)) resolve();
      if (this.inflight === 0 && !this.runActive && this.lease !== null) {
        // A request outside a run (compaction, a title): release once nothing follows it.
        this.idleTimer = setTimeout(() => void this.release(), 1_500);
        this.idleTimer.unref();
      }
    }
  }

  private forward(
    req: NodeHttp.IncomingMessage,
    res: NodeHttp.ServerResponse,
    body: Buffer,
  ): Promise<void> {
    return new Promise<void>((resolve) => {
      const committed = res.headersSent;
      const upstream = NodeHttp.request(
        {
          protocol: this.config.upstream.protocol,
          hostname: this.config.upstream.hostname,
          port: this.config.upstream.port,
          method: req.method,
          path: req.url,
          headers: {
            ...req.headers,
            host: this.config.upstream.host,
            "content-length": String(body.length),
          },
        },
        (upstreamRes) => {
          const status = upstreamRes.statusCode ?? 502;
          if (committed && status !== 200) {
            let text = "";
            upstreamRes.on("data", (chunk: Buffer) => (text += chunk.toString()));
            upstreamRes.on("end", () => {
              res.end(sseErrorFrame(`Ollama ${status}: ${text.slice(0, 500)}`));
              resolve();
            });
            return;
          }
          if (!committed) res.writeHead(status, upstreamRes.headers);
          upstreamRes.pipe(res);
          upstreamRes.on("end", resolve);
          upstreamRes.on("error", () => resolve());
        },
      );
      this.upstreamRequests.add(upstream);
      res.on("close", () => {
        upstream.destroy();
        resolve();
      });
      upstream.on("close", () => this.upstreamRequests.delete(upstream));
      upstream.on("error", (error) => {
        if (!res.writableEnded) {
          if (res.headersSent) res.end(sseErrorFrame(error.message));
          else {
            res.writeHead(502, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: error.message } }));
          }
        }
        resolve();
      });
      upstream.end(body);
    });
  }
}

interface PiContext {
  readonly mode?: string;
  readonly hasUI?: boolean;
  readonly ui?: StatusUi;
}

interface PiApi {
  registerProvider(name: string, config: { baseUrl: string }): void;
  on(event: string, handler: (event: unknown, ctx: PiContext) => unknown): void;
}

export default async function gpuGateExtension(pi: PiApi) {
  const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
  const config = readGateConfig(process.env, here);
  let ctx: PiContext | undefined;
  let lastNotice = "";
  const gate = new GpuGate(config, {
    onStatus: (text) => {
      if (ctx?.hasUI) ctx.ui?.setStatus(STATUS_KEY, text);
    },
    onNotice: (line) => {
      if (ctx?.hasUI || line === lastNotice) return;
      lastNotice = line;
      process.stderr.write(`${line}\n`);
    },
  });
  const port = await gate.listen();
  pi.registerProvider(process.env["QWEN_PI_PROVIDER"]?.trim() || "ollama-local", {
    baseUrl: `http://127.0.0.1:${port}/v1`,
  });
  const remember = (_event: unknown, next: PiContext) => {
    ctx = next;
    gate.piMode = next.mode;
  };
  pi.on("session_start", (event, next) => {
    remember(event, next);
    if (config.mode === "off" && !next.hasUI)
      process.stderr.write("gpu-queue: QWEN_GPUQ=off, running without a GPU reservation\n");
  });
  pi.on("before_agent_start", (event, next) => {
    remember(event, next);
    gate.runStarted(true);
  });
  pi.on("agent_start", (event, next) => {
    remember(event, next);
    gate.runStarted();
  });
  // Pi awaits tool_call before the tool executes, and a returned block refuses the call.
  pi.on("tool_call", async (event, next) => {
    remember(event, next);
    const refused = await gate.beforeTool();
    return refused === null ? undefined : { block: true, reason: gateErrorMessage(refused) };
  });
  pi.on("agent_settled", (event, next) => {
    remember(event, next);
    gate.runSettled();
  });
  pi.on("session_shutdown", () => {
    void gate.close();
  });
  process.once("exit", () => gate.releaseSync());
}
