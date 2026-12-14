# Qwen Local profile

T3's **Qwen Local** provider instance (`pi_qwen_local`) runs `qwen4:35b-a3b` through Pi against a
dedicated Ollama on `127.0.0.1:11435`. This folder is the source of truth for that runtime's
config; `install.sh` copies it into `~/.local/opt/ollama-0.40.21-qwen4/`, backing up whatever it
replaces under `backups/<timestamp>/`. Edit here, then run `install.sh` (add `--restart-ollama`
when `serve-offline` changed). `install.sh --dry-run` writes nothing and shows what an install
would change, with a diff per file (JSON compared by value); `tests/test_install.py` fails if that
is anything beyond the gate wiring. Tune the model here, never in the installed copy.

| File            | Installed as                | What it sets                                                       |
| --------------- | --------------------------- | ------------------------------------------------------------------ |
| `serve-offline` | `serve-offline`             | Ollama env: offline, one model, `OLLAMA_CONTEXT_LENGTH=262144`     |
| `pi-qwen`       | `pi/pi-qwen`                | Pi launcher: offline, the one provider, the slim T3 tool allowlist |
| `models.json`   | `pi/profile/models.json`    | Model: reasoning levels, output budgets, context window            |
| `settings.json` | `pi/profile/settings.json`  | Timeouts, compaction, default thinking level                       |
| `gpu-gate.ts`   | `pi/gpu-gate/gpu-gate.ts`   | Pi extension: Pi's only route to Ollama, holds the GPU queue turn  |
| `gpuq_lease.py` | `pi/gpu-gate/gpuq_lease.py` | One strict gpuq reservation, spoken as JSON lines                  |

## Effort and budgets

T3's Thinking menu comes from `thinkingLevelMap`, and Pi sends the mapped value as
`reasoning_effort`. Every level gets `maxTokens` (32768) as `max_tokens`; the server accepts
`low`, `medium`, `high`, `xhigh` and `max`.

| T3            | Wire `reasoning_effort` |
| ------------- | ----------------------- |
| Off           | `none`                  |
| Low (default) | `low`                   |
| Medium        | `medium`                |
| High          | `high`                  |
| Extra High    | `xhigh`                 |
| Max           | `max`                   |

Keep `reasoning_effort` out of `samplingParams`: Pi merges sampling params last, so a value there
overrides every level the user picks. `keep_alive` 30m keeps the weights resident between turns.

## Context sizing

`contextWindow` (Pi) and `OLLAMA_CONTEXT_LENGTH` (Ollama) must match: 262144 on the 64 GB M5 Max
Studio. Pi compacts once context passes `contextWindow - reserveTokens` = 262144 - 65536 = 196608,
leaving room for a full 32K reply; `keepRecentTokens` 48000 stays well under that, or a
compaction has nothing to cut. Pi also caps compaction summaries at `maxTokens`. Ollama's OpenAI
endpoint ignores a per-request `num_ctx`, so the context length is server-wide.

Measured on the Studio (vault note "Local Qwen4 benchmark - v9b panel (2026-12-10)"): weights about
24 GB, KV about 0.8 GB per 32K tokens (about 6.5 GB at 262K), decode 77 to 90 tok/s, and a 250K
needle test retrieved every marker at about 46 GiB peak runner footprint.

## GPU queue

Unattended Qwen inference takes a turn through the Studio's GPU queue (`gpuq.py` in the vault,
runbook `compute-fleet.md`, "GPU queue") so it never overlaps a podcast render.

- **Only the gate reaches Ollama.** `models.json` points `ollama-local` at
  `gpu-gate-not-loaded.invalid`; `gpu-gate.ts` re-registers the provider's base URL to a loopback
  proxy that forwards to `QWEN_OLLAMA_URL` (the launcher reads it from `serve-offline`'s
  `OLLAMA_HOST`). Without the gate, Pi has no route to the model.
- **Only while talking to the model.** A model request in an unattended run (a T3 turn, a `-p` or
  `--mode json` run) starts `gpuq_lease.py acquire`. Before each tool call (Pi's `tool_call`,
  which Pi awaits), the gate waits for in-flight requests to end, releases the grant and confirms
  `$GPUQ_HOME/jobs/<id>.json` no longer shows it queued or running; if it can't confirm within
  `QWEN_GPUQ_RELEASE_CONFIRM_S`, it refuses the tool with a `GPU queue:` reason. The next model
  request queues again. So a tool that waits on a Qwen child thread or takes a heavy gpuq job never
  waits on its own parent: each gets its normal turn. `agent_settled` releases too, and a request
  outside a run (compaction) holds the grant only while in flight. An idle RPC session holds nothing.
- **Tools get a clean environment.** The gate never puts `QWEN_GPUQ_LEASE`, `GPUQ_JOB` or
  `GPUQ_OLLAMA_TARGET` into Pi's environment (only the lease helper gets the target), so a tool's
  own gpuq call asks for its own kind, priority and peak and queues normally. `GPUQ_HOME` passes
  through.
- **Interactive passes.** Pi's `tui` mode (William typing) never queues; `rpc`, `print` and
  `json` do. Light commands (`--version`, `--help`, `--list-models`) make no model request.
- **Gate-owned and caller-owned grants.** A grant the gate's helper acquired is gate-owned: the
  gate releases and re-acquires it as above. A grant inherited from whoever started Pi
  (`GPUQ_JOB` from `gpuq.py run --kind llm` or a script's `gpuq.hold(kind="llm")`, or
  `QWEN_GPUQ_LEASE`) is caller-owned: it is reused after checking `jobs/<id>.json` (running, kind
  `llm`, held by an ancestor process) and never released by the gate. Under a caller-owned grant,
  heavy work a tool starts can't get its own turn until the caller ends: use a detached
  `gpuq.py add`, which returns a job id at once. gpuq b316a2fc and later refuse an attached heavy
  wait there with a `gpuq:` error; vault main lets it run unqueued. A Qwen child thread waited on
  under a caller-owned grant is not detected and is unsupported (T3 never starts Pi that way).
- **Fails closed, visibly.** A missing or dead dispatcher, an unloadable gpuq, a refused, dropped
  or invalid grant, or `QWEN_GPUQ_WAIT_TIMEOUT_S` running out fails the request with
  `GPU queue: <reason>; inference blocked` (a T3 turn error, stderr in `-p`). Later retries in the
  same run fail fast instead of queueing again.
- **The wait shows.** `ctx.ui.setStatus("gpu-queue", "Waiting for GPU: <kind> (p<n>) running")`
  becomes T3's Pi status banner; with no UI it goes to stderr.
- **Cancelling cleans up.** An aborted T3 turn or Ctrl-C ends the lease process; its closed stdin
  withdraws a queued job or finishes a running one, and gpuq reaps it if the process dies outright.
- **Ollama target.** Each new reservation carries `GPUQ_OLLAMA_TARGET=<port>/<model>`, the model
  name from the request, for gpuq's resident-model accounting.

| Env                           | Default              | Meaning                                 |
| ----------------------------- | -------------------- | --------------------------------------- |
| `QWEN_GPUQ`                   | `auto`               | `reserve` always, `off` never (says so) |
| `QWEN_GPUQ_PRIORITY`          | `2`                  | gpuq priority                           |
| `QWEN_GPUQ_KIND`              | `llm`                | gpuq kind                               |
| `QWEN_GPUQ_PEAK_GB`           | `32`                 | expected peak memory                    |
| `QWEN_GPUQ_WAIT_TIMEOUT_S`    | `0` (no limit)       | give up waiting after this long         |
| `QWEN_GPUQ_RELEASE_CONFIRM_S` | `5`                  | confirm a release before a tool runs    |
| `GPUQ_PY`, `GPUQ_HOME`        | vault, `~/llm/queue` | which gpuq and queue state              |

Tests: `gpu-gate.test.ts` (vitest, the decision logic and the proxy) and
`python3 -B -m unittest discover -s tests -v` (real dispatcher on a temporary `GPUQ_HOME` and
`HOME`, the real Pi against a fake Ollama that can script bash tool calls; `GPUQ_PY_SOURCE` picks
the gpuq under test, `QWEN_RACE_ITERATIONS` the tool calls in the release race, default 50).
`tests/test_install.py` checks `install.sh --dry-run` and reads the installed runtime only.
