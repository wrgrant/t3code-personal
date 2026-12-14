# Qwen Local profile

T3's **Qwen Local** provider instance (`pi_qwen_local`) runs `qwen4:35b-a3b` through Pi against a
dedicated Ollama on `127.0.0.1:11435`. This folder is the source of truth for that runtime's
config; `install.sh` copies it into `~/.local/opt/ollama-0.40.21-qwen4/`, backing up whatever it
replaces under `backups/<timestamp>/`. Edit here, then run `install.sh` (add `--restart-ollama`
when `serve-offline` changed).

| File            | Installed as                | What it sets                                                       |
| --------------- | --------------------------- | ------------------------------------------------------------------ |
| `serve-offline` | `serve-offline`             | Ollama env: offline, one model, `OLLAMA_CONTEXT_LENGTH=49152`      |
| `pi-qwen`       | `pi/pi-qwen`                | Pi launcher: offline, the one provider, the slim T3 tool allowlist |
| `models.json`   | `pi/profile/models.json`    | Model: reasoning levels, output budgets, context window            |
| `settings.json` | `pi/profile/settings.json`  | Timeouts, compaction, default thinking level                       |
| `gpu-gate.ts`   | `pi/gpu-gate/gpu-gate.ts`   | Pi extension: Pi's only route to Ollama, holds the GPU queue turn  |
| `gpuq_lease.py` | `pi/gpu-gate/gpuq_lease.py` | One strict gpuq reservation, spoken as JSON lines                  |

## Effort and budgets

T3's Thinking menu comes from `thinkingLevelMap`, and Pi sends the mapped value as
`reasoning_effort`:

| T3                | Wire `reasoning_effort` | Wire `max_tokens` |
| ----------------- | ----------------------- | ----------------- |
| Off               | `none`                  | 8192              |
| Low (default)     | `low`                   | 8192              |
| Medium            | `medium`                | 8192              |
| High              | `high`                  | 8192              |
| Extra High (deep) | `high`                  | 16384             |

Extra High is the deep setting: `samplingParamsByThinkingLevel.xhigh` raises `max_tokens`.
Keep `reasoning_effort` out of `samplingParams`: Pi merges sampling params last, so a value there
overrides every level the user picks.

## Context sizing

`contextWindow` (Pi) and `OLLAMA_CONTEXT_LENGTH` (Ollama) must match. Pi compacts once context
passes `contextWindow - reserveTokens` = 49152 - 16384 = 32768, so the largest input a turn can
carry still leaves room for a 16K deep reply. `keepRecentTokens` stays well under that threshold,
or a compaction has nothing to cut. Ollama's OpenAI endpoint ignores a per-request `num_ctx`, so
the context length is server-wide.

Measured on the M5 Max Studio: VRAM 24.5 GB at 16K, 24.9 GB at 32K, 25.4 GB at 48K; a
26.5K-token prompt prefilled in about 25 s.

## GPU queue

Unattended Qwen inference takes a turn through the Studio's GPU queue (`gpuq.py` in the vault,
runbook `compute-fleet.md`, "GPU queue") so it never overlaps a podcast render.

- **Only the gate reaches Ollama.** `models.json` points `ollama-local` at
  `gpu-gate-not-loaded.invalid`; `gpu-gate.ts` re-registers the provider's base URL to a loopback
  proxy that forwards to `QWEN_OLLAMA_URL` (the launcher reads it from `serve-offline`'s
  `OLLAMA_HOST`). Without the gate, Pi has no route to the model.
- **Per run, never idle.** The first model request of a run (a T3 turn, a `-p` or `--mode json`
  run) starts `gpuq_lease.py acquire`; the reservation lasts until Pi's `agent_settled`, or for a
  request outside a run (compaction) until nothing is in flight. An idle RPC session holds nothing.
- **Interactive passes.** Pi's `tui` mode (William typing) never queues; `rpc`, `print` and
  `json` do. Light commands (`--version`, `--help`, `--list-models`) make no model request.
- **Reuse, not nesting.** A run inside a gpuq-granted job (`GPUQ_JOB`) or inside a reserved Qwen
  run (`QWEN_GPUQ_LEASE`, which the gate exports to its tool processes) reuses that grant after
  checking `jobs/<id>.json`: running, kind `llm`, held by an ancestor process.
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

| Env                        | Default              | Meaning                                 |
| -------------------------- | -------------------- | --------------------------------------- |
| `QWEN_GPUQ`                | `auto`               | `reserve` always, `off` never (says so) |
| `QWEN_GPUQ_PRIORITY`       | `2`                  | gpuq priority                           |
| `QWEN_GPUQ_KIND`           | `llm`                | gpuq kind                               |
| `QWEN_GPUQ_PEAK_GB`        | `32`                 | expected peak memory                    |
| `QWEN_GPUQ_WAIT_TIMEOUT_S` | `0` (no limit)       | give up waiting after this long         |
| `GPUQ_PY`, `GPUQ_HOME`     | vault, `~/llm/queue` | which gpuq and queue state              |

Tests: `gpu-gate.test.ts` (vitest, the decision logic and the proxy) and
`python3 -B -m unittest discover -s tests -v` (real dispatcher on a temporary `GPUQ_HOME` and
`HOME`, the real Pi against a fake Ollama; `GPUQ_PY_SOURCE` picks the gpuq under test).
