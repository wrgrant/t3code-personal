# Qwen Local profile

T3's **Qwen Local** provider instance (`pi_qwen_local`) runs `qwen4:35b-a3b` through Pi against a
dedicated Ollama on `127.0.0.1:11435`. This folder is the source of truth for that runtime's
config; `install.sh` copies it into `~/.local/opt/ollama-0.40.21-qwen4/`, backing up whatever it
replaces under `backups/<timestamp>/`. Edit here, then run `install.sh` (add `--restart-ollama`
when `serve-offline` changed).

| File            | Installed as               | What it sets                                                       |
| --------------- | -------------------------- | ------------------------------------------------------------------ |
| `serve-offline` | `serve-offline`            | Ollama env: offline, one model, `OLLAMA_CONTEXT_LENGTH=49152`      |
| `pi-qwen`       | `pi/pi-qwen`               | Pi launcher: offline, the one provider, the slim T3 tool allowlist |
| `models.json`   | `pi/profile/models.json`   | Model: reasoning levels, output budgets, context window            |
| `settings.json` | `pi/profile/settings.json` | Timeouts, compaction, default thinking level                       |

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
