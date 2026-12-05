#!/usr/bin/env node
/**
 * Standalone zero-dependency HTTP/SSE reverse proxy applying deterministic
 * chunked turn-cap folding before forwarding requests to an OpenAI-compatible upstream.
 *
 * Works with any agent harness (Hermes, Codex, OpenCode, Claude Code, DSH, curl)
 * simply by pointing the harness provider base URL to this local proxy.
 */

import http from 'node:http';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import {
  DEFAULT_CONFIG,
  normalizeConfig,
  applyTurnCapToPayload,
} from './turn-cap-core.mjs';

const HOP_BY_HOP_REQ_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'content-length',
]);

const HOP_BY_HOP_RES_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'content-encoding',
]);

function printHelp() {
  console.log(`gpt-turn-cap standalone proxy (zero dependencies, Node >= 18)

Usage:
  node turn-cap-proxy.mjs --upstream https://api.example.com [options]

Options:
  --upstream <url>          Default upstream base URL (e.g. https://api.example.com or https://api.example.com/v1)
  --allowed-origins <list>  Comma-separated origins allowed for /proxy/<origin>/... routing
  --config <path>           JSON config file (auto hot-reloaded on mtime change)
  --host <ip>               Bind host (default: 127.0.0.1)
  --port <num>              Bind port (default: 18799)
  --high-water <num>        Trigger folding above this assistant+tool-call count (default: 88)
  --chunk-size <num>        Counted turns folded per chunk (default: 44)
  --min-tail <num>          Minimum recent counted turns kept unfolded (default: 8)
  --max-digest-chars <num>  Max chars per folded summary chunk (default: 8000)
  --model-pattern <regex>   Case-insensitive model regex (default: (?:^|\\/)gpt(?:$|[-\\d.]))
  --quiet                   Suppress per-request transform logs
  -h, --help                Show help

Environment variables:
  TURN_CAP_UPSTREAM, TURN_CAP_ALLOWED_ORIGINS, TURN_CAP_CONFIG,
  TURN_CAP_HOST, TURN_CAP_PORT, TURN_CAP_HIGH_WATER, TURN_CAP_CHUNK_SIZE,
  TURN_CAP_MIN_TAIL, TURN_CAP_MAX_DIGEST_CHARS, TURN_CAP_MODEL_PATTERN
`);
}

export function parseCliArgs(argv, env = process.env) {
  const opts = {
    host: env.TURN_CAP_HOST || '127.0.0.1',
    port: Number(env.TURN_CAP_PORT || 18799),
    upstream: env.TURN_CAP_UPSTREAM || '',
    allowedOrigins: env.TURN_CAP_ALLOWED_ORIGINS
      ? env.TURN_CAP_ALLOWED_ORIGINS.split(',').map(s => s.trim()).filter(Boolean)
      : [],
    configPath: env.TURN_CAP_CONFIG || '',
    quiet: false,
    overrides: {},
  };

  if (env.TURN_CAP_HIGH_WATER) opts.overrides.highWater = Number(env.TURN_CAP_HIGH_WATER);
  if (env.TURN_CAP_CHUNK_SIZE) opts.overrides.chunkSize = Number(env.TURN_CAP_CHUNK_SIZE);
  if (env.TURN_CAP_MIN_TAIL) opts.overrides.minTailCounted = Number(env.TURN_CAP_MIN_TAIL);
  if (env.TURN_CAP_MAX_DIGEST_CHARS) opts.overrides.maxDigestChars = Number(env.TURN_CAP_MAX_DIGEST_CHARS);
  if (env.TURN_CAP_MODEL_PATTERN) opts.overrides.modelPattern = env.TURN_CAP_MODEL_PATTERN;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[++i];
    };
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--quiet') {
      opts.quiet = true;
    } else if (arg === '--host') {
      opts.host = next();
    } else if (arg === '--port') {
      opts.port = Number(next());
    } else if (arg === '--upstream') {
      opts.upstream = next();
    } else if (arg === '--allowed-origins') {
      opts.allowedOrigins = next().split(',').map(s => s.trim()).filter(Boolean);
    } else if (arg === '--config') {
      opts.configPath = next();
    } else if (arg === '--high-water') {
      opts.overrides.highWater = Number(next());
    } else if (arg === '--chunk-size') {
      opts.overrides.chunkSize = Number(next());
    } else if (arg === '--min-tail') {
      opts.overrides.minTailCounted = Number(next());
    } else if (arg === '--max-digest-chars') {
      opts.overrides.maxDigestChars = Number(next());
    } else if (arg === '--model-pattern') {
      opts.overrides.modelPattern = next();
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

function normalizeOrigin(urlStr) {
  const u = new URL(urlStr);
  return u.origin.toLowerCase();
}

export function buildUpstreamUrl(reqUrl, defaultUpstream, allowedOriginsSet) {
  const reqPathAndQuery = reqUrl || '/';

  // Dynamic prefix routing: /proxy/https://api.example.com/v1/responses
  if (reqPathAndQuery.startsWith('/proxy/')) {
    const rest = reqPathAndQuery.slice('/proxy/'.length);
    let parsedTarget;
    try {
      parsedTarget = new URL(rest);
    } catch {
      return { error: 'Invalid /proxy/<url> target', status: 400 };
    }
    if (parsedTarget.protocol !== 'https:' && parsedTarget.protocol !== 'http:') {
      return { error: 'Only http/https upstream schemes are supported', status: 400 };
    }
    if (!allowedOriginsSet.has(parsedTarget.origin.toLowerCase())) {
      return { error: `Origin ${parsedTarget.origin} is not in allowedOrigins`, status: 403 };
    }
    return { url: parsedTarget.toString() };
  }

  if (!defaultUpstream) {
    return { error: 'No default --upstream configured and request did not use /proxy/<url>', status: 502 };
  }

  const base = new URL(defaultUpstream);
  const basePath = base.pathname.replace(/\/+$/, '');
  const reqParsed = new URL(reqPathAndQuery, 'http://localhost');
  let relPath = reqParsed.pathname;

  // Avoid doubling /v1 when upstream already ends with /v1 and client sends /v1/...
  if (basePath && (relPath === basePath || relPath.startsWith(`${basePath}/`))) {
    relPath = relPath.slice(basePath.length) || '/';
  }

  const joined = `${base.origin}${basePath}${relPath.startsWith('/') ? relPath : `/${relPath}`}${reqParsed.search}`;
  return { url: joined };
}

function createConfigLoader(opts) {
  let cachedMtime = -1;
  let cachedFileCfg = {};

  return function getRuntimeState() {
    if (opts.configPath) {
      try {
        const st = fs.statSync(opts.configPath);
        if (st.mtimeMs !== cachedMtime) {
          cachedFileCfg = JSON.parse(fs.readFileSync(opts.configPath, 'utf8'));
          cachedMtime = st.mtimeMs;
        }
      } catch (err) {
        if (cachedMtime === -1) {
          throw new Error(`Failed to read config ${opts.configPath}: ${err.message}`);
        }
      }
    }

    const merged = {
      ...DEFAULT_CONFIG,
      ...cachedFileCfg,
      ...opts.overrides,
    };
    const upstream = opts.upstream || cachedFileCfg.upstream || '';
    const allowedOriginsRaw = opts.allowedOrigins.length > 0
      ? opts.allowedOrigins
      : (Array.isArray(cachedFileCfg.allowedOrigins) ? cachedFileCfg.allowedOrigins : []);

    const allowedSet = new Set();
    if (upstream) {
      try { allowedSet.add(normalizeOrigin(upstream)); } catch {}
    }
    for (const o of allowedOriginsRaw) {
      try { allowedSet.add(normalizeOrigin(o)); } catch {}
    }

    return {
      config: normalizeConfig(merged),
      upstream,
      allowedOriginsSet: allowedSet,
    };
  };
}

function readRequestBody(req, maxBytes = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error(`Request body exceeded ${maxBytes} bytes`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

export function createTurnCapProxyServer(opts) {
  const loadState = createConfigLoader(opts);
  // Validate initial state early
  loadState();

  const stats = {
    startedAt: new Date().toISOString(),
    totalRequests: 0,
    transformedRequests: 0,
    passthroughRequests: 0,
    upstreamErrors: 0,
    lastTransform: null,
  };

  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url || '/', 'http://localhost').pathname;

    if (req.method === 'GET' && (pathname === '/health' || pathname === '/status')) {
      const state = loadState();
      sendJson(res, 200, {
        ok: true,
        config: state.config,
        upstream: state.upstream ? normalizeOrigin(state.upstream) : null,
        allowedOrigins: Array.from(state.allowedOriginsSet),
        stats,
      });
      return;
    }

    stats.totalRequests++;
    let state;
    try {
      state = loadState();
    } catch (err) {
      sendJson(res, 500, { error: { message: err.message, type: 'config_error' } });
      return;
    }

    const target = buildUpstreamUrl(req.url, state.upstream, state.allowedOriginsSet);
    if (target.error) {
      sendJson(res, target.status, { error: { message: target.error, type: 'proxy_routing_error' } });
      return;
    }

    let rawBody;
    try {
      rawBody = await readRequestBody(req);
    } catch (err) {
      sendJson(res, 413, { error: { message: err.message, type: 'payload_too_large' } });
      return;
    }

    let outboundBody = rawBody;
    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    const method = (req.method || 'GET').toUpperCase();

    if (method === 'POST' && rawBody.length > 0 && contentType.includes('application/json')) {
      try {
        const parsed = JSON.parse(rawBody.toString('utf8'));
        const resTurn = applyTurnCapToPayload(parsed, state.config);
        if (resTurn) {
          outboundBody = Buffer.from(JSON.stringify(resTurn.payload), 'utf8');
          stats.transformedRequests++;
          stats.lastTransform = {
            at: new Date().toISOString(),
            protocol: resTurn.protocol,
            model: parsed.model || '',
            beforeCounted: resTurn.beforeCounted,
            afterCounted: resTurn.afterCounted,
            chunksCreated: resTurn.chunksCreated,
            inBytes: rawBody.length,
            outBytes: outboundBody.length,
          };
          if (!opts.quiet) {
            console.error(
              `[gpt-turn-cap] ${resTurn.protocol} model=${parsed.model} turns ${resTurn.beforeCounted}->${resTurn.afterCounted} (${resTurn.chunksCreated} chunk(s), ${rawBody.length}B->${outboundBody.length}B)`,
            );
          }
        } else {
          stats.passthroughRequests++;
        }
      } catch {
        // Non-JSON or malformed payload: fail-open passthrough
        stats.passthroughRequests++;
      }
    } else {
      stats.passthroughRequests++;
    }

    const outHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lower = k.toLowerCase();
      if (HOP_BY_HOP_REQ_HEADERS.has(lower)) continue;
      if (v !== undefined) outHeaders[k] = v;
    }
    // Request uncompressed response so streaming passthrough never mismatches content-encoding.
    outHeaders['accept-encoding'] = 'identity';

    const abortCtrl = new AbortController();
    const onClientClose = () => {
      if (!res.writableEnded) abortCtrl.abort();
    };
    req.on('close', onClientClose);

    try {
      const fetchInit = {
        method,
        headers: outHeaders,
        signal: abortCtrl.signal,
      };
      if (method !== 'GET' && method !== 'HEAD') {
        fetchInit.body = outboundBody;
      }

      const upstreamResp = await fetch(target.url, fetchInit);
      const resHeaders = {};
      upstreamResp.headers.forEach((value, key) => {
        if (!HOP_BY_HOP_RES_HEADERS.has(key.toLowerCase())) {
          resHeaders[key] = value;
        }
      });

      res.writeHead(upstreamResp.status, resHeaders);
      if (upstreamResp.body) {
        const nodeStream = Readable.fromWeb(upstreamResp.body);
        nodeStream.on('error', () => {
          if (!res.writableEnded) res.end();
        });
        nodeStream.pipe(res);
      } else {
        res.end();
      }
    } catch (err) {
      if (abortCtrl.signal.aborted) return;
      stats.upstreamErrors++;
      if (!res.headersSent) {
        sendJson(res, 502, {
          error: {
            message: `Upstream request failed: ${err instanceof Error ? err.message : String(err)}`,
            type: 'upstream_error',
          },
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    } finally {
      req.off('close', onClientClose);
    }
  });

  return { server, stats, loadState };
}

// Run as CLI when executed directly
const isMain = import.meta.url === `file://${process.argv[1]}` ||
  process.argv[1]?.endsWith('turn-cap-proxy.mjs');

if (isMain) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      printHelp();
      process.exit(0);
    }
    const { server, loadState } = createTurnCapProxyServer(opts);
    const initial = loadState();
    server.listen(opts.port, opts.host, () => {
      console.error(
        `[gpt-turn-cap] listening on http://${opts.host}:${opts.port}` +
        ` upstream=${initial.upstream || '(dynamic /proxy/<origin>)'}` +
        ` highWater=${initial.config.highWater} chunkSize=${initial.config.chunkSize}` +
        ` modelPattern=${initial.config.modelPattern}`,
      );
    });
  } catch (err) {
    console.error(`[gpt-turn-cap] startup error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
