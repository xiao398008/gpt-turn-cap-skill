/**
 * Standalone deterministic chunked turn-cap transform.
 * Zero external dependencies; decoupled from any specific agent harness or proxy.
 *
 * Prevents stateless upstream 100-turn rejections (which count `assistant` +
 * `function_call` / `custom_tool_call` items in outbound requests) while keeping
 * prompt-cache prefixes stable within each chunk epoch and preserving tool-call pairing.
 */

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  modelPattern: '(?:^|\\/)gpt(?:$|[-\\d.])',
  highWater: 88,
  chunkSize: 44,
  minTailCounted: 8,
  maxDigestChars: 8000,
});

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

export function normalizeConfig(raw = {}) {
  const modelPattern = typeof raw.modelPattern === 'string' && raw.modelPattern.trim()
    ? raw.modelPattern.trim()
    : DEFAULT_CONFIG.modelPattern;

  const highWater = clampInt(raw.highWater, DEFAULT_CONFIG.highWater, 10, 500);
  const chunkSize = clampInt(raw.chunkSize, DEFAULT_CONFIG.chunkSize, 4, Math.max(4, highWater - 1));
  const minTailCounted = clampInt(raw.minTailCounted, DEFAULT_CONFIG.minTailCounted, 1, Math.max(1, highWater - 1));
  const maxDigestChars = clampInt(raw.maxDigestChars, DEFAULT_CONFIG.maxDigestChars, 500, 50000);

  return {
    enabled: raw.enabled !== false,
    modelPattern,
    highWater,
    chunkSize,
    minTailCounted,
    maxDigestChars,
  };
}

export function compileModelRegex(pattern) {
  const source = typeof pattern === 'string' && pattern.trim() ? pattern.trim() : DEFAULT_CONFIG.modelPattern;
  try {
    return new RegExp(source, 'i');
  } catch {
    return new RegExp(DEFAULT_CONFIG.modelPattern, 'i');
  }
}

export function isTargetModel(model, config = DEFAULT_CONFIG) {
  if (typeof model !== 'string' || !model.trim()) return false;
  return compileModelRegex(config.modelPattern).test(model.trim());
}

function extractText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const out = [];
    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      if (typeof part.text === 'string' && part.text.trim()) out.push(part.text);
      else if (typeof part.input_text === 'string' && part.input_text.trim()) out.push(part.input_text);
      else if (typeof part.output_text === 'string' && part.output_text.trim()) out.push(part.output_text);
      else if (typeof part.summary_text === 'string' && part.summary_text.trim()) out.push(part.summary_text);
      else if (part.type === 'input_image' || part.type === 'image_url') out.push('[image]');
    }
    return out.join('\n');
  }
  if (content && typeof content === 'object') {
    if (typeof content.text === 'string') return content.text;
    if (typeof content.output === 'string') return content.output;
  }
  return '';
}

function oneLine(text, maxLen = 220) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 1)}…`;
}

// ---- /v1/responses helpers ----

function isCountedResponseItem(item) {
  if (!item || typeof item !== 'object') return false;
  if (item.role === 'assistant') return true;
  return item.type === 'function_call' || item.type === 'custom_tool_call';
}

function computeResponseSafeBoundaries(input) {
  const openCalls = new Set();
  const pendingReasoning = new Set();
  const safeAfter = new Array(input.length).fill(false);

  for (let i = 0; i < input.length; i++) {
    const item = input[i];
    if (!item || typeof item !== 'object') {
      safeAfter[i] = openCalls.size === 0 && pendingReasoning.size === 0;
      continue;
    }

    if (item.type === 'reasoning') {
      pendingReasoning.add(i);
    } else if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      pendingReasoning.clear();
      if (typeof item.call_id === 'string' && item.call_id) {
        openCalls.add(item.call_id);
      }
    } else if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
      if (typeof item.call_id === 'string' && item.call_id) {
        openCalls.delete(item.call_id);
      }
    } else if (item.role === 'assistant') {
      pendingReasoning.clear();
    } else if (item.role === 'user') {
      pendingReasoning.clear();
    }

    // Never split between an assistant/tool item and an immediately following reasoning item.
    const next = input[i + 1];
    const nextIsOrphanTrigger = next && typeof next === 'object' &&
      (next.type === 'function_call' || next.type === 'custom_tool_call') &&
      pendingReasoning.size > 0;

    safeAfter[i] = openCalls.size === 0 && pendingReasoning.size === 0 && !nextIsOrphanTrigger;
  }
  return safeAfter;
}

function summarizeResponseChunk(items, chunkIndex, maxDigestChars) {
  const lines = [];
  let counted = 0;
  let toolCalls = 0;
  let userTurns = 0;

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (isCountedResponseItem(item)) counted++;

    if (item.role === 'user') {
      userTurns++;
      const txt = oneLine(extractText(item.content), 320);
      if (txt) lines.push(`- User: ${txt}`);
    } else if (item.role === 'assistant') {
      const txt = oneLine(extractText(item.content), 280);
      if (txt) lines.push(`- Assistant: ${txt}`);
    } else if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      toolCalls++;
      const name = item.name || item.tool_name || 'tool';
      const args = oneLine(item.arguments ?? item.input ?? '', 140);
      lines.push(`- Tool ${name}(${args})`);
    } else if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
      const out = oneLine(extractText(item.output), 160);
      if (out) lines.push(`  -> Result: ${out}`);
    }
  }

  const header = `[Turn-Cap Summary #${chunkIndex}: ${items.length} items, ${counted} assistant/tool turns, ${userTurns} user msgs, ${toolCalls} tool calls]`;
  const body = [];
  let budget = maxDigestChars - header.length - 64;

  // Keep head & tail lines when chunk exceeds digest budget.
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (budget - (line.length + 1) >= 0) {
      body.push(line);
      budget -= line.length + 1;
    } else {
      const remaining = lines.length - i;
      body.push(`- ... (${remaining} earlier/middle entries omitted for brevity)`);
      break;
    }
  }

  return {
    type: 'message',
    role: 'user',
    content: [{ type: 'input_text', text: `${header}\n${body.join('\n')}` }],
  };
}

function transformResponses(payload, cfg) {
  const input = payload?.input;
  if (!Array.isArray(input) || input.length === 0) return null;

  const prefixCounted = new Array(input.length + 1).fill(0);
  for (let i = 0; i < input.length; i++) {
    prefixCounted[i + 1] = prefixCounted[i] + (isCountedResponseItem(input[i]) ? 1 : 0);
  }
  const totalCounted = prefixCounted[input.length];
  if (totalCounted <= cfg.highWater) return null;

  const safeAfter = computeResponseSafeBoundaries(input);

  // Preserve leading system/developer instructions outside folding.
  let startIdx = 0;
  while (
    startIdx < input.length &&
    input[startIdx] &&
    typeof input[startIdx] === 'object' &&
    (input[startIdx].role === 'developer' || input[startIdx].role === 'system')
  ) {
    startIdx++;
  }

  const preservedHead = input.slice(0, startIdx);
  const foldedHead = [];
  let cursor = startIdx;
  let chunkIndex = 1;

  while (totalCounted - prefixCounted[cursor] > cfg.highWater) {
    const remainingCounted = totalCounted - prefixCounted[cursor];
    const minCutCounted = prefixCounted[cursor] + cfg.chunkSize;
    const maxAllowedCutCounted = totalCounted - cfg.minTailCounted;

    let cutEnd = -1;
    // Pick the earliest safe boundary that reaches chunkSize while keeping minTailCounted.
    for (let i = cursor; i < input.length - 1; i++) {
      const c = prefixCounted[i + 1];
      if (!safeAfter[i]) continue;
      if (c >= minCutCounted && c <= maxAllowedCutCounted) {
        cutEnd = i + 1;
        break;
      }
    }

    // Fallback: if remaining > highWater and chunkSize overshot, take the latest safe boundary keeping minTailCounted.
    if (cutEnd === -1 && remainingCounted > cfg.highWater) {
      for (let i = input.length - 2; i >= cursor; i--) {
        if (!safeAfter[i]) continue;
        const c = prefixCounted[i + 1];
        if (c > prefixCounted[cursor] && c <= maxAllowedCutCounted) {
          cutEnd = i + 1;
          break;
        }
      }
    }

    if (cutEnd === -1 || cutEnd <= cursor) break;

    foldedHead.push(summarizeResponseChunk(input.slice(cursor, cutEnd), chunkIndex++, cfg.maxDigestChars));
    cursor = cutEnd;
  }

  if (foldedHead.length === 0) return null;

  const nextInput = [...preservedHead, ...foldedHead, ...input.slice(cursor)];
  const afterCounted = nextInput.reduce((acc, item) => acc + (isCountedResponseItem(item) ? 1 : 0), 0);

  return {
    payload: { ...payload, input: nextInput },
    beforeCounted: totalCounted,
    afterCounted,
    chunksCreated: foldedHead.length,
    protocol: 'responses',
  };
}

// ---- /v1/chat/completions helpers ----

function isCountedChatMessage(msg) {
  return Boolean(msg && typeof msg === 'object' && msg.role === 'assistant');
}

function computeChatSafeBoundaries(messages) {
  const openCalls = new Set();
  const safeAfter = new Array(messages.length).fill(false);

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg || typeof msg !== 'object') {
      safeAfter[i] = openCalls.size === 0;
      continue;
    }

    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        if (tc && typeof tc.id === 'string' && tc.id) openCalls.add(tc.id);
      }
    } else if (msg.role === 'tool' && typeof msg.tool_call_id === 'string' && msg.tool_call_id) {
      openCalls.delete(msg.tool_call_id);
    }

    safeAfter[i] = openCalls.size === 0;
  }
  return safeAfter;
}

function summarizeChatChunk(messages, chunkIndex, maxDigestChars) {
  const lines = [];
  let assistantTurns = 0;
  let userTurns = 0;
  let toolCalls = 0;

  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    if (msg.role === 'user') {
      userTurns++;
      const txt = oneLine(extractText(msg.content), 320);
      if (txt) lines.push(`- User: ${txt}`);
    } else if (msg.role === 'assistant') {
      assistantTurns++;
      const txt = oneLine(extractText(msg.content), 280);
      if (txt) lines.push(`- Assistant: ${txt}`);
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          toolCalls++;
          const fn = tc?.function?.name || 'tool';
          const args = oneLine(tc?.function?.arguments ?? '', 140);
          lines.push(`- Tool ${fn}(${args})`);
        }
      }
    } else if (msg.role === 'tool') {
      const out = oneLine(extractText(msg.content), 160);
      if (out) lines.push(`  -> Result: ${out}`);
    }
  }

  const header = `[Turn-Cap Summary #${chunkIndex}: ${messages.length} msgs, ${assistantTurns} assistant turns, ${userTurns} user msgs, ${toolCalls} tool calls]`;
  const body = [];
  let budget = maxDigestChars - header.length - 64;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (budget - (line.length + 1) >= 0) {
      body.push(line);
      budget -= line.length + 1;
    } else {
      body.push(`- ... (${lines.length - i} earlier/middle entries omitted for brevity)`);
      break;
    }
  }

  return {
    role: 'user',
    content: `${header}\n${body.join('\n')}`,
  };
}

function transformChatCompletions(payload, cfg) {
  const messages = payload?.messages;
  if (!Array.isArray(messages) || messages.length === 0) return null;

  const prefixCounted = new Array(messages.length + 1).fill(0);
  for (let i = 0; i < messages.length; i++) {
    prefixCounted[i + 1] = prefixCounted[i] + (isCountedChatMessage(messages[i]) ? 1 : 0);
  }
  const totalCounted = prefixCounted[messages.length];
  if (totalCounted <= cfg.highWater) return null;

  const safeAfter = computeChatSafeBoundaries(messages);

  let startIdx = 0;
  while (
    startIdx < messages.length &&
    messages[startIdx] &&
    typeof messages[startIdx] === 'object' &&
    (messages[startIdx].role === 'system' || messages[startIdx].role === 'developer')
  ) {
    startIdx++;
  }

  const preservedHead = messages.slice(0, startIdx);
  const foldedHead = [];
  let cursor = startIdx;
  let chunkIndex = 1;

  while (totalCounted - prefixCounted[cursor] > cfg.highWater) {
    const remainingCounted = totalCounted - prefixCounted[cursor];
    const minCutCounted = prefixCounted[cursor] + cfg.chunkSize;
    const maxAllowedCutCounted = totalCounted - cfg.minTailCounted;

    let cutEnd = -1;
    for (let i = cursor; i < messages.length - 1; i++) {
      if (!safeAfter[i]) continue;
      const c = prefixCounted[i + 1];
      if (c >= minCutCounted && c <= maxAllowedCutCounted) {
        cutEnd = i + 1;
        break;
      }
    }

    if (cutEnd === -1 && remainingCounted > cfg.highWater) {
      for (let i = messages.length - 2; i >= cursor; i--) {
        if (!safeAfter[i]) continue;
        const c = prefixCounted[i + 1];
        if (c > prefixCounted[cursor] && c <= maxAllowedCutCounted) {
          cutEnd = i + 1;
          break;
        }
      }
    }

    if (cutEnd === -1 || cutEnd <= cursor) break;

    foldedHead.push(summarizeChatChunk(messages.slice(cursor, cutEnd), chunkIndex++, cfg.maxDigestChars));
    cursor = cutEnd;
  }

  if (foldedHead.length === 0) return null;

  const nextMessages = [...preservedHead, ...foldedHead, ...messages.slice(cursor)];
  const afterCounted = nextMessages.reduce((acc, m) => acc + (isCountedChatMessage(m) ? 1 : 0), 0);

  return {
    payload: { ...payload, messages: nextMessages },
    beforeCounted: totalCounted,
    afterCounted,
    chunksCreated: foldedHead.length,
    protocol: 'chat',
  };
}

/**
 * Inspects a request payload and returns the counted assistant/tool-call items.
 */
export function countRequestTurns(payload) {
  if (!payload || typeof payload !== 'object') {
    return { protocol: 'unknown', counted: 0, totalItems: 0 };
  }
  if (Array.isArray(payload.input)) {
    const counted = payload.input.reduce((acc, item) => acc + (isCountedResponseItem(item) ? 1 : 0), 0);
    return { protocol: 'responses', counted, totalItems: payload.input.length };
  }
  if (Array.isArray(payload.messages)) {
    const counted = payload.messages.reduce((acc, m) => acc + (isCountedChatMessage(m) ? 1 : 0), 0);
    return { protocol: 'chat', counted, totalItems: payload.messages.length };
  }
  return { protocol: 'unknown', counted: 0, totalItems: 0 };
}

/**
 * Applies deterministic chunked turn-cap folding when enabled, model matches,
 * and counted turns exceed highWater. Returns null if no change is needed.
 */
export function applyTurnCapToPayload(payload, rawConfig = DEFAULT_CONFIG) {
  const cfg = normalizeConfig(rawConfig);
  if (!cfg.enabled) return null;
  if (!payload || typeof payload !== 'object') return null;
  if (!isTargetModel(payload.model, cfg)) return null;

  if (Array.isArray(payload.input)) {
    return transformResponses(payload, cfg);
  }
  if (Array.isArray(payload.messages)) {
    return transformChatCompletions(payload, cfg);
  }
  return null;
}
