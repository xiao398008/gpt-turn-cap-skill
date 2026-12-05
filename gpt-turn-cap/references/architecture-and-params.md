# Architecture, Counting Semantics, and Cache Math

## 1. Root Cause of "100 Model Turns" Upstream Errors

Many pooled/reverse-proxied OpenAI-compatible gateways (such as NewAPI/Codex OAuth channels) enforce a hard limit like:

> `当前会话模型已回复 100 轮，达到上限` / `session_turn_limit_exceeded`

Unlike token-window limits (`max_context_tokens`), this limit counts **stateless item count in the outbound request body**:

- **`/v1/responses` (`input[]`)**:
  - Counted items: `item.role === "assistant"` + `item.type === "function_call"` + `item.type === "custom_tool_call"`
  - Not counted: `role: "user"`, `role: "developer"`, `role: "system"`, `type: "function_call_output"`, `type: "reasoning"`
- **`/v1/chat/completions` (`messages[]`)**:
  - Counted items: `msg.role === "assistant"`
  - Not counted: `role: "user"`, `role: "system"`, `role: "developer"`, `role: "tool"`

Because agentic coding sessions frequently emit 1–2 tool calls per step, a session hits **100 counted items** even when total context usage is only 15%–25% of a 1M token window—so token-based auto-compaction never fires in time.

---

## 2. Why Naive Sliding-Window Truncation Destroys Prompt Cache

If you drop the oldest 1 turn on every turn after turn 99 (`99 -> 99 -> 99`), **every single request changes the prefix starting right after the system prompt**. Prefix-cached providers (`prompt_cache_key` / automatic prefix caching) then suffer a **cache miss across the entire remaining conversation on every single turn**, multiplying latency and uncached input cost.

### How Deterministic Chunked Epoch Folding Solves This

With `highWater = 88`, `chunkSize = 44`, `minTailCounted = 8`:

| Outbound counted turns | Action taken | Prefix cache behavior |
|---|---|---|
| `1 .. 88` | Passthrough untouched | 100% prefix cache hit |
| `89` (crosses `highWater`) | Fold oldest `>= 44` counted turns into `Summary #1` (`role: "user"`), leaving `<= 45` live turns | 1 cache rebuild at chunk #1 |
| `90 .. 132` (same epoch) | `Summary #1` + live tail prefix stay **byte-identical**; new turns append only at the end | **~43 consecutive turns hit prefix cache** |
| `133` (remaining > 88 again) | Fold next `>= 44` counted turns into `Summary #2` | 1 cache rebuild at chunk #2 |

---

## 3. Safe Cut Boundaries (Tool-Call & Reasoning Integrity)

Cutting naively at item `N` causes `400 No tool output found for function call ...` or orphaned `reasoning` items. `turn-cap-core.mjs` tracks:

1. `openCalls` (`call_id` / `tool_call_id` set): never splits while any tool call awaits its output.
2. `pendingReasoning`: never splits between a `reasoning` item and the `function_call` / `assistant` item it precedes.
3. Leading `system` / `developer` instructions: always preserved verbatim at index `0..k`.

---

## 4. Parameter Reference

| Parameter | Default | Recommended Range | Effect |
|---|---|---|---|
| `enabled` | `true` | `true` / `false` | Master switch; when `false`, all requests pass through untouched |
| `modelPattern` | `(?:^\|\/)gpt(?:$\|[-\d.])` | Any JS RegExp (case-insensitive) | Only matching `payload.model` strings are rewritten; use `.*` to apply to all models |
| `highWater` | `88` | `75` – `95` | Trigger threshold; keep safely below upstream `100` limit so multi-tool bursts never cross 100 in one step |
| `chunkSize` | `44` | `30` – `55` | Turns folded per chunk; larger = fewer cache rebuilds, smaller = larger live tail |
| `minTailCounted` | `8` | `5` – `20` | Minimum live assistant/tool turns preserved at the tail |
| `maxDigestChars` | `8000` | `2000` – `16000` | Character cap per generated chunk summary message |
