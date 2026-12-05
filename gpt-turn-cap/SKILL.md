---
name: gpt-turn-cap
description: Standalone, zero-dependency turn-cap proxy and transform for OpenAI-compatible /v1/responses and /v1/chat/completions harnesses (Hermes, Codex, OpenCode, etc.) that prevents upstream 100-assistant-turn errors via deterministic chunked folding while preserving prompt cache and tool-call pairing.
version: 1.0.0
license: MIT
platforms: [linux, macos, windows]
metadata:
  hermes:
    tags: [LLM, Proxy, Turn-Limit, OpenAI-Responses, Prompt-Cache]
---

# GPT Turn-Cap (Standalone Turn-Limit Middleware)

A self-contained, **zero-dependency** (`Node.js >= 18` built-ins only) turn-count controller for any AI agent harness (such as **Hermes**, **Codex**, **OpenCode**, **Claude Code**, or custom Python/Node pipelines). It is completely decoupled from `billion-context` and DSH and performs **only** outbound turn-count control.

## When to use this skill

- An OpenAI-compatible upstream gateway (`/v1/responses` or `/v1/chat/completions`) rejects long coding sessions with a 100-turn cap error such as:
  - `当前会话模型已回复 100 轮，达到上限`
  - `session_turn_limit_exceeded`
  - `get_channel_failed` / `400` / `500` once assistant + tool-call items reach 100 in a single request
- Your harness uses token-based compaction (or no compaction), so a session with many small tool calls still hits 100 assistant/tool-call items while token usage is low.
- You want a drop-in local reverse proxy or payload filter that **does not destroy prefix prompt caching** and **never breaks `function_call` / `function_call_output` or `reasoning` pairing**.

## How it works (in brief)

1. **Accurate counting**: Counts `role === "assistant"` + `type === "function_call"` / `"custom_tool_call"` in `/v1/responses` (`input[]`), or `role === "assistant"` in `/v1/chat/completions` (`messages[]`). (`user`, `system`, `developer`, `function_call_output`, and `reasoning` items are not counted against the 100-turn cap.)
2. **Deterministic chunked folding (cache-friendly)**:
   - Below or at `highWater` (`88` by default): requests pass through untouched (`100%` original prefix).
   - Above `highWater`: folds oldest `>= chunkSize` (`44` by default) counted turns into a deterministic `role: "user"` summary block.
   - Across an entire epoch (e.g., turns `89..132`), the folded prefix stays **byte-identical**, so upstream prefix caching hits for ~43 consecutive turns and only rebuilds once per chunk—unlike sliding-window truncation, which misses cache every single turn.
3. **Safe cut boundaries**: Splits only where `openCalls.size === 0` and no `reasoning` block is separated from its paired `function_call` / `assistant` item.
4. **Model scoping**: Only rewrites requests whose `model` matches `modelPattern` (default `(?:^|\/)gpt(?:$|[-\d.])`, case-insensitive). Non-GPT models pass through unchanged.

> For path notes: inside Hermes, `${HERMES_SKILL_DIR}` resolves to this skill's directory. In other harnesses, substitute the actual path to this `gpt-turn-cap/` folder.

---

## Quick Start (Recommended: Local Reverse Proxy)

### 1. Run self-tests first

```bash
node --test "${HERMES_SKILL_DIR:-.}/scripts/verify-turn-cap.mjs"
```

Expected: all 5 tests pass (`unit` + live mock HTTP/SSE proxy end-to-end).

### 2. Start the standalone HTTP/SSE proxy

Single-upstream mode (simplest):

```bash
node "${HERMES_SKILL_DIR:-.}/scripts/turn-cap-proxy.mjs" \
  --upstream https://your-upstream.example.com \
  --host 127.0.0.1 \
  --port 18799
```

Config-file mode (supports live hot-reload whenever the JSON file is edited):

```bash
mkdir -p ~/.config/gpt-turn-cap
cp "${HERMES_SKILL_DIR:-.}/templates/turn-cap.config.example.json" ~/.config/gpt-turn-cap/config.json
# Edit ~/.config/gpt-turn-cap/config.json and set "upstream"
node "${HERMES_SKILL_DIR:-.}/scripts/turn-cap-proxy.mjs" \
  --config ~/.config/gpt-turn-cap/config.json \
  --host 127.0.0.1 \
  --port 18799
```

Verify the proxy is running:

```bash
curl -s http://127.0.0.1:18799/status
```

### 3. Point your harness to the proxy

Configure your harness provider's base URL to `http://127.0.0.1:18799/v1` while keeping your real `OPENAI_API_KEY` (the proxy forwards `Authorization` and custom headers verbatim and streams SSE responses directly):

```bash
export OPENAI_BASE_URL="http://127.0.0.1:18799/v1"
export OPENAI_API_KEY="sk-your-real-key"
```

- For **Hermes** (`config.yaml` / custom provider), **systemd user service**, and **multi-upstream `/proxy/<origin>/...` routing**, see [templates/hermes-integration.md](templates/hermes-integration.md).
- For **systemd**, copy [templates/gpt-turn-cap-proxy.service](templates/gpt-turn-cap-proxy.service) to `~/.config/systemd/user/`.

---

## Alternative Integration Modes (No Background Proxy)

### Option A: Stdin/Stdout CLI filter

Useful for scripts, custom hooks, or debugging a captured request payload:

```bash
# Count turns in a request JSON
node "${HERMES_SKILL_DIR:-.}/scripts/turn-cap-cli.mjs" --count < request.json

# Transform a request JSON on stdout
node "${HERMES_SKILL_DIR:-.}/scripts/turn-cap-cli.mjs" --transform < request.json > rewritten.json
```

### Option B: Direct Node.js ESM import

```js
import { applyTurnCapToPayload, countRequestTurns } from './scripts/turn-cap-core.mjs';

const res = applyTurnCapToPayload(requestBody, {
  highWater: 88,
  chunkSize: 44,
  minTailCounted: 8,
  maxDigestChars: 8000,
  modelPattern: '(?:^|\\/)gpt(?:$|[-\\d.])',
});

const outboundBody = res ? res.payload : requestBody;
```

---

## Configuration Options

| Option / JSON Key | CLI Flag | Env Var | Default | Description |
|---|---|---|---|---|
| `enabled` | — | — | `true` | Master toggle (`false` passes all requests untouched) |
| `upstream` | `--upstream` | `TURN_CAP_UPSTREAM` | `""` | Default target base URL (automatically avoids doubling `/v1`) |
| `allowedOrigins` | `--allowed-origins` | `TURN_CAP_ALLOWED_ORIGINS` | `[]` | Allowlist for `/proxy/https://origin/...` multi-upstream mode (SSRF guard) |
| `modelPattern` | `--model-pattern` | `TURN_CAP_MODEL_PATTERN` | `(?:^\|\/)gpt(?:$\|[-\d.])` | Case-insensitive regex matched against `payload.model`; use `.*` for all models |
| `highWater` | `--high-water` | `TURN_CAP_HIGH_WATER` | `88` | Fold when counted `assistant + function_call` items exceed this value |
| `chunkSize` | `--chunk-size` | `TURN_CAP_CHUNK_SIZE` | `44` | Target counted turns per folded summary chunk |
| `minTailCounted` | `--min-tail` | `TURN_CAP_MIN_TAIL` | `8` | Minimum live counted turns always kept at the tail |
| `maxDigestChars` | `--max-digest-chars` | `TURN_CAP_MAX_DIGEST_CHARS` | `8000` | Max characters per generated summary block |

For deep details on counting rules, cache economics, and tuning, read [references/architecture-and-params.md](references/architecture-and-params.md).

---

## Gotchas & Troubleshooting

- **Do not lower `highWater` too close to `100` (e.g. `99`)**: a single agent step with parallel tool calls can add 2–5 counted items at once. Keep `highWater` around `85–90`.
- **`/v1` path doubling**: if your upstream URL already ends in `/v1` (e.g. `https://api.example.com/v1`) and the client sends `/v1/responses`, `turn-cap-proxy.mjs` automatically deduplicates `/v1` so upstream receives `/v1/responses` (not `/v1/v1/responses`).
- **Dynamic `/proxy/<origin>/...` returns HTTP `403`**: by design, dynamic routing blocks any origin not listed in `allowedOrigins` (`--allowed-origins`) to prevent SSRF.
- **No private state or session mutation**: the proxy is stateless per request—the harness keeps its full local conversation history untouched; only outbound payloads sent to the upstream API are folded when above `highWater`.
