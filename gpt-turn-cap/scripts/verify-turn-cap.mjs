#!/usr/bin/env node
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_CONFIG,
  countRequestTurns,
  applyTurnCapToPayload,
} from './turn-cap-core.mjs';
import {
  buildUpstreamUrl,
  createTurnCapProxyServer,
} from './turn-cap-proxy.mjs';

function makeResponsesTurns(n, { includeTools = true } = {}) {
  const input = [
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'System rules' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Start task' }] },
  ];
  for (let i = 1; i <= n; i++) {
    if (includeTools && i % 3 === 0) {
      const cid = `call_${i}`;
      input.push({ type: 'reasoning', id: `rs_${i}`, encrypted_content: `enc_${i}` });
      input.push({ type: 'function_call', call_id: cid, name: 'read_file', arguments: `{"idx":${i}}` });
      input.push({ type: 'function_call_output', call_id: cid, output: `file contents ${i}` });
    } else {
      input.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `Reply ${i}` }] });
    }
  }
  return input;
}

function makeChatTurns(n) {
  const messages = [
    { role: 'system', content: 'System rules' },
    { role: 'user', content: 'Start task' },
  ];
  for (let i = 1; i <= n; i++) {
    if (i % 3 === 0) {
      const id = `tc_${i}`;
      messages.push({
        role: 'assistant',
        content: '',
        tool_calls: [{ id, type: 'function', function: { name: 'bash', arguments: `{"n":${i}}` } }],
      });
      messages.push({ role: 'tool', tool_call_id: id, content: `ok ${i}` });
    } else {
      messages.push({ role: 'assistant', content: `Reply ${i}` });
    }
  }
  return messages;
}

test('model regex filter skips non-GPT models and matches GPT models', () => {
  const input = makeResponsesTurns(110);
  assert.equal(applyTurnCapToPayload({ model: 'claude-opus-5-5', input }), null);
  assert.equal(applyTurnCapToPayload({ model: 'gemini-4-hydrogen', input }), null);
  assert.equal(applyTurnCapToPayload({ model: 'deepseek-v4.1-flash', input }), null);

  const res = applyTurnCapToPayload({ model: 'provider/gpt-6-astra', input });
  assert.ok(res);
  assert.equal(res.beforeCounted, 110);
  assert.ok(res.afterCounted <= DEFAULT_CONFIG.highWater);
});

test('responses folding preserves call_id pairing, reasoning pairing, and epoch cache stability', () => {
  const res89 = applyTurnCapToPayload({ model: 'gpt-6-astra', input: makeResponsesTurns(89) });
  const res110 = applyTurnCapToPayload({ model: 'gpt-6-astra', input: makeResponsesTurns(110) });
  assert.ok(res89 && res110);
  assert.equal(res89.chunksCreated, 1);
  assert.equal(res110.chunksCreated, 1);

  // Developer prompt + chunk #1 summary must remain byte-identical across the epoch.
  assert.deepEqual(res89.payload.input[0], res110.payload.input[0]);
  assert.deepEqual(res89.payload.input[1], res110.payload.input[1]);

  // Verify strict function_call / function_call_output pairing after 2-chunk folding (135 turns).
  const res135 = applyTurnCapToPayload({ model: 'gpt-6-astra', input: makeResponsesTurns(135) });
  assert.ok(res135);
  assert.equal(res135.chunksCreated, 2);
  assert.ok(res135.afterCounted <= 88);

  const calls = new Set();
  const outputs = new Set();
  for (const item of res135.payload.input) {
    if (item.type === 'function_call') calls.add(item.call_id);
    if (item.type === 'function_call_output') outputs.add(item.call_id);
  }
  assert.deepEqual(calls, outputs);
});

test('chat/completions folding works cleanly and preserves tool_calls pairing', () => {
  const messages = makeChatTurns(105);
  const count = countRequestTurns({ messages });
  assert.equal(count.protocol, 'chat');
  assert.equal(count.counted, 105);

  const res = applyTurnCapToPayload({ model: 'gpt-6.2-sol', messages });
  assert.ok(res);
  assert.equal(res.protocol, 'chat');
  assert.equal(res.beforeCounted, 105);
  assert.ok(res.afterCounted <= 88);

  const calls = new Set();
  const tools = new Set();
  for (const m of res.payload.messages) {
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) calls.add(tc.id);
    }
    if (m.role === 'tool') tools.add(m.tool_call_id);
  }
  assert.deepEqual(calls, tools);
});

test('buildUpstreamUrl deduplicates /v1 and enforces allowedOrigins on /proxy/', () => {
  const allowed = new Set(['https://api.example.com']);
  assert.equal(
    buildUpstreamUrl('/v1/responses', 'https://api.example.com/v1', allowed).url,
    'https://api.example.com/v1/responses',
  );
  assert.equal(
    buildUpstreamUrl('/proxy/https://api.example.com/v1/responses', '', allowed).url,
    'https://api.example.com/v1/responses',
  );
  const blocked = buildUpstreamUrl('/proxy/https://evil.example.com/v1/responses', '', allowed);
  assert.equal(blocked.status, 403);
});

test('end-to-end proxy transforms >88 turns, streams SSE intact, and hot-reloads config', async () => {
  let lastSeenUpstream = null;

  const mockUpstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const parsed = JSON.parse(bodyStr);
      const { counted } = countRequestTurns(parsed);
      lastSeenUpstream = { url: req.url, counted, auth: req.headers.authorization, cacheKey: parsed.prompt_cache_key };

      if (counted >= 100) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'turn_limit_exceeded', counted } }));
        return;
      }

      if (parsed.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write(`data: ${JSON.stringify({ type: 'response.created', counted })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: 'response.completed' })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'resp_ok', counted }));
      }
    });
  });

  await new Promise(resolve => mockUpstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = mockUpstream.address().port;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-turn-cap-skill-'));
  const cfgPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ highWater: 88, chunkSize: 44 }));

  const { server: proxy } = createTurnCapProxyServer({
    host: '127.0.0.1',
    port: 0,
    upstream: `http://127.0.0.1:${upstreamPort}/v1`,
    allowedOrigins: [],
    configPath: cfgPath,
    quiet: true,
    overrides: {},
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const proxyPort = proxy.address().port;

  try {
    // 1. 105-turn GPT SSE streaming request -> rewritten to 61 (<100) -> 200 SSE stream
    const sseResp = await fetch(`http://127.0.0.1:${proxyPort}/v1/responses`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer test-key',
      },
      body: JSON.stringify({
        model: 'gpt-6-astra',
        stream: true,
        prompt_cache_key: 'session-abc',
        input: makeResponsesTurns(105),
      }),
    });
    assert.equal(sseResp.status, 200);
    const sseText = await sseResp.text();
    assert.match(sseText, /response\.created/);
    assert.match(sseText, /"counted":61/);
    assert.match(sseText, /\[DONE\]/);
    assert.equal(lastSeenUpstream.url, '/v1/responses');
    assert.equal(lastSeenUpstream.auth, 'Bearer test-key');
    assert.equal(lastSeenUpstream.cacheKey, 'session-abc');

    // 2. Non-GPT model passes through untouched (triggers mock 400 at 105 turns as proof of passthrough)
    const nonGptResp = await fetch(`http://127.0.0.1:${proxyPort}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-opus-5-5', input: makeResponsesTurns(105) }),
    });
    assert.equal(nonGptResp.status, 400);
    assert.equal(lastSeenUpstream.counted, 105);

    // 3. Hot-reload config highWater=50, chunkSize=25 (touch mtime +1s to ensure stat change)
    const now = Date.now() + 2000;
    fs.writeFileSync(cfgPath, JSON.stringify({ highWater: 50, chunkSize: 25 }));
    fs.utimesSync(cfgPath, now / 1000, now / 1000);

    const statusResp = await fetch(`http://127.0.0.1:${proxyPort}/status`);
    const statusJson = await statusResp.json();
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.config.highWater, 50);
    assert.equal(statusJson.config.chunkSize, 25);
    assert.equal(statusJson.stats.transformedRequests, 1);
  } finally {
    await new Promise(resolve => proxy.close(resolve));
    await new Promise(resolve => mockUpstream.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
