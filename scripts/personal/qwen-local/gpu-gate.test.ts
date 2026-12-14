// oxlint-disable effecttsgo/node-builtin-import -- drives the gate's real proxy and lease process against a loopback server.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  type GateMode,
  GpuGate,
  isInferenceRequest,
  needsReservation,
  ollamaTarget,
  parseLeaseEvent,
  readGateConfig,
  sseErrorFrame,
  waitStatusText,
} from "./gpu-gate.ts";

describe("readGateConfig", () => {
  it("defaults to an llm experiment with a 32 GB peak", () => {
    const config = readGateConfig({}, "/gate");
    expect(config).toMatchObject({
      mode: "auto",
      kind: "llm",
      priority: 2,
      peakGb: 32,
      timeoutS: 0,
    });
    expect(config.upstream.href).toBe("http://127.0.0.1:11435/");
    expect(config.leaseScript).toBe("/gate/gpuq_lease.py");
  });

  it("takes overrides from the environment and ignores invalid ones", () => {
    const config = readGateConfig(
      {
        QWEN_GPUQ: "Reserve",
        QWEN_GPUQ_KIND: "llm-batch",
        QWEN_GPUQ_PRIORITY: "1",
        QWEN_GPUQ_PEAK_GB: "40",
        QWEN_GPUQ_WAIT_TIMEOUT_S: "600",
        QWEN_OLLAMA_URL: "http://127.0.0.1:11999",
      },
      "/gate",
    );
    expect(config).toMatchObject({
      mode: "reserve",
      kind: "llm-batch",
      priority: 1,
      peakGb: 40,
      timeoutS: 600,
    });
    expect(config.upstream.port).toBe("11999");
    const bad = readGateConfig(
      { QWEN_GPUQ: "sometimes", QWEN_GPUQ_PRIORITY: "7", QWEN_GPUQ_PEAK_GB: "lots" },
      "/gate",
    );
    expect(bad).toMatchObject({ mode: "auto", priority: 2, peakGb: 32 });
  });
});

describe("needsReservation", () => {
  it.each([
    ["auto", "tui", false],
    ["auto", "rpc", true],
    ["auto", "print", true],
    ["auto", "json", true],
    ["auto", undefined, true],
    ["reserve", "tui", true],
    ["off", "rpc", false],
  ] as const)(
    "%s in %s mode reserves: %s",
    (mode: GateMode, piMode: string | undefined, expected: boolean) => {
      expect(needsReservation(mode, piMode)).toBe(expected);
    },
  );
});

describe("request classification", () => {
  it("gates only requests that run the model", () => {
    expect(isInferenceRequest("POST", "/v1/chat/completions")).toBe(true);
    expect(isInferenceRequest("POST", "/api/generate")).toBe(true);
    expect(isInferenceRequest("GET", "/v1/models")).toBe(false);
    expect(isInferenceRequest("GET", "/api/version")).toBe(false);
    expect(isInferenceRequest("POST", "/api/show")).toBe(false);
  });

  it("names the Ollama port and model for gpuq", () => {
    expect(ollamaTarget(new URL("http://127.0.0.1:11435"), "qwen4:35b-a3b")).toBe(
      "11435/qwen4:35b-a3b",
    );
    expect(ollamaTarget(new URL("http://127.0.0.1:11435"), undefined)).toBeUndefined();
  });

  it("parses lease events and formats the wait and errors", () => {
    expect(parseLeaseEvent('{"event":"granted","id":"j1"}')).toEqual({
      event: "granted",
      id: "j1",
    });
    expect(parseLeaseEvent("not json")).toBeNull();
    expect(waitStatusText("podcast render (p0) running")).toBe(
      "Waiting for GPU: podcast render (p0) running",
    );
    expect(sseErrorFrame("GPU queue: x")).toContain('"message":"GPU queue: x"');
  });
});

describe("GpuGate", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function setup(leaseBody: string, piMode = "print", extraEnv: Record<string, string> = {}) {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "gpu-gate-"));
    cleanups.push(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
    const leaseScript = NodePath.join(dir, "lease.py");
    NodeFS.writeFileSync(
      leaseScript,
      `import json, os, sys, time\nopen(${JSON.stringify(NodePath.join(dir, "spawned"))}, "a").write(os.environ.get("GPUQ_OLLAMA_TARGET", "") + "\\n")\nGRANTED = ${JSON.stringify(NodePath.join(dir, "granted"))}\nJOB = ${JSON.stringify(NodePath.join(dir, "jobs", "j1.json"))}\nos.makedirs(os.path.dirname(JOB), exist_ok=True)\ndef emit(**e):\n    print(json.dumps(e), flush=True)\n${leaseBody}\n`,
    );
    // Each hit records whether the fake lease had already granted, so order needs no clock.
    const upstreamHits: boolean[] = [];
    const grantedMarker = NodePath.join(dir, "granted");
    const upstream = NodeHttp.createServer((req, res) => {
      upstreamHits.push(NodeFS.existsSync(grantedMarker));
      req.resume();
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end('data: {"choices":[]}\n\ndata: [DONE]\n\n');
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
    const port = (upstream.address() as { port: number }).port;
    const statuses: Array<string | undefined> = [];
    const gate = new GpuGate(
      readGateConfig(
        {
          QWEN_OLLAMA_URL: `http://127.0.0.1:${port}`,
          QWEN_GPUQ_LEASE_SCRIPT: leaseScript,
          GPUQ_HOME: dir,
          ...extraEnv,
        },
        dir,
      ),
      { onStatus: (text) => statuses.push(text) },
      { PATH: process.env["PATH"] },
    );
    gate.piMode = piMode;
    const gatePort = await gate.listen();
    cleanups.push(() => gate.close());
    const ask = () =>
      new Promise<string>((resolve, reject) => {
        const request = NodeHttp.request(
          {
            host: "127.0.0.1",
            port: gatePort,
            method: "POST",
            path: "/v1/chat/completions",
            headers: { "content-type": "application/json" },
          },
          (response) => {
            let text = "";
            response.on("data", (chunk: Buffer) => (text += chunk.toString()));
            response.on("end", () => resolve(text));
          },
        );
        request.on("error", reject);
        request.end(JSON.stringify({ model: "qwen4:35b-a3b", stream: true, messages: [] }));
      });
    const spawned = () =>
      NodeFS.existsSync(NodePath.join(dir, "spawned"))
        ? NodeFS.readFileSync(NodePath.join(dir, "spawned"), "utf8").trim().split("\n")
        : [];
    const jobFile = NodePath.join(dir, "jobs", "j1.json");
    return { gate, ask, upstreamHits, statuses, spawned, upstreamPort: port, jobFile };
  }

  // A granted helper that records its job like gpuq does and finishes it on "release".
  const grantThenFinish = (finishes: boolean) =>
    [
      `emit(event="submitted", id="j1")`,
      `json.dump({"id": "j1", "status": "running", "kind": "llm"}, open(JOB, "w"))`,
      `emit(event="granted", id="j1")`,
      `sys.stdin.readline()`,
      finishes ? `os.remove(JOB)` : `pass`,
    ].join("\n");

  it("gives a gate-owned grant back before a tool, confirmed in the queue, and asks again after", async () => {
    const { gate, ask, spawned, jobFile } = await setup(grantThenFinish(true));
    gate.runStarted(true);
    await ask();
    expect(gate.holding).toEqual({ id: "j1", state: "granted", owner: "gate" });
    expect(await gate.beforeTool()).toBeNull();
    expect(NodeFS.existsSync(jobFile)).toBe(false);
    expect(gate.holding).toBeNull();
    await ask();
    expect(spawned()).toHaveLength(2);
    gate.runSettled();
  });

  it("refuses the tool when the queue still shows the grant after release", async () => {
    const { gate, ask } = await setup(grantThenFinish(false), "print", {
      QWEN_GPUQ_RELEASE_CONFIRM_S: "0.5",
    });
    gate.runStarted(true);
    await ask();
    expect(await gate.beforeTool()).toContain(
      "reservation j1 still shows in the queue after release",
    );
    gate.runSettled();
  });

  it("keeps a caller-owned grant across tools and never ends it", async () => {
    const { gate, ask, spawned } = await setup(`emit(event="reuse", id="outer")\nsys.exit(0)`);
    gate.runStarted(true);
    await ask();
    expect(await gate.beforeTool()).toBeNull();
    expect(gate.holding).toEqual({ id: "outer", state: "reused", owner: "caller" });
    await ask();
    expect(spawned()).toHaveLength(1);
    gate.runSettled();
  });

  it("never reaches Ollama when the lease fails", async () => {
    const { ask, upstreamHits } = await setup(
      `emit(event="error", reason="dispatcher is not running")\nsys.exit(3)`,
    );
    const text = await ask();
    expect(text).toContain("GPU queue: dispatcher is not running; inference blocked");
    expect(upstreamHits).toEqual([]);
  });

  it("holds the request until the grant, shows the wait, and passes the Ollama target", async () => {
    const { gate, ask, upstreamHits, statuses, spawned, upstreamPort } = await setup(
      [
        `emit(event="submitted", id="j1", target=os.environ.get("GPUQ_OLLAMA_TARGET"))`,
        `emit(event="waiting", id="j1", reason="podcast render (p0) running")`,
        `time.sleep(0.6)`,
        `open(GRANTED, "w").close()`,
        `emit(event="granted", id="j1", waited_s=1)`,
        `sys.stdin.read()`,
      ].join("\n"),
    );
    gate.runStarted(true);
    expect(await ask()).toContain("[DONE]");
    expect(upstreamHits).toEqual([true]);
    expect(statuses).toContain("Waiting for GPU: podcast render (p0) running");
    expect(statuses.at(-1)).toBeUndefined();
    expect(spawned()).toEqual([`${upstreamPort}/qwen4:35b-a3b`]);
    expect(gate.holding).toEqual({ id: "j1", state: "granted", owner: "gate" });
    gate.runSettled();
    expect(gate.holding).toBeNull();
  });

  it("fails the rest of a run fast after a hard failure, so retries don't re-queue", async () => {
    const { gate, ask, spawned } = await setup(
      `emit(event="error", reason="dispatcher is not running")\nsys.exit(3)`,
    );
    gate.runStarted(true);
    await ask();
    await ask();
    expect(spawned()).toHaveLength(1);
    gate.runSettled();
    gate.runStarted(true);
    await ask();
    expect(spawned()).toHaveLength(2);
  });

  it("lets live TUI use straight through without a lease", async () => {
    const { ask, upstreamHits, spawned } = await setup(
      `emit(event="error", reason="should not run")`,
      "tui",
    );
    expect(await ask()).toContain("[DONE]");
    expect(upstreamHits).toHaveLength(1);
    expect(spawned()).toEqual([]);
  });
});
