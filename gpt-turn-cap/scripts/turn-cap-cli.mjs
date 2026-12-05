#!/usr/bin/env node
/**
 * Stdin/Stdout CLI helper for gpt-turn-cap.
 * Allows any harness or script to inspect counted turns or rewrite a JSON request payload
 * without running a persistent HTTP proxy.
 *
 * Usage:
 *   node turn-cap-cli.mjs --count < request.json
 *   node turn-cap-cli.mjs --transform [--high-water 88] [--chunk-size 44] < request.json > out.json
 */

import fs from 'node:fs';
import {
  DEFAULT_CONFIG,
  normalizeConfig,
  countRequestTurns,
  applyTurnCapToPayload,
} from './turn-cap-core.mjs';

function parseArgs(argv) {
  const opts = {
    mode: 'transform',
    configPath: '',
    overrides: {},
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--count') opts.mode = 'count';
    else if (a === '--transform') opts.mode = 'transform';
    else if (a === '--config') opts.configPath = argv[++i] || '';
    else if (a === '--high-water') opts.overrides.highWater = Number(argv[++i]);
    else if (a === '--chunk-size') opts.overrides.chunkSize = Number(argv[++i]);
    else if (a === '--min-tail') opts.overrides.minTailCounted = Number(argv[++i]);
    else if (a === '--max-digest-chars') opts.overrides.maxDigestChars = Number(argv[++i]);
    else if (a === '--model-pattern') opts.overrides.modelPattern = argv[++i];
    else if (a === '-h' || a === '--help') {
      console.log('Usage: node turn-cap-cli.mjs [--count | --transform] [--config path] [thresholds] < req.json');
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
const raw = fs.readFileSync(0, 'utf8');
const payload = JSON.parse(raw);

let fileCfg = {};
if (opts.configPath) {
  fileCfg = JSON.parse(fs.readFileSync(opts.configPath, 'utf8'));
}
const cfg = normalizeConfig({ ...DEFAULT_CONFIG, ...fileCfg, ...opts.overrides });

if (opts.mode === 'count') {
  const counts = countRequestTurns(payload);
  console.log(JSON.stringify({ model: payload?.model ?? null, ...counts, exceedsHighWater: counts.counted > cfg.highWater }, null, 2));
} else {
  const res = applyTurnCapToPayload(payload, cfg);
  if (res) {
    process.stdout.write(JSON.stringify(res.payload));
    console.error(`[gpt-turn-cap-cli] transformed ${res.protocol} ${res.beforeCounted}->${res.afterCounted} (${res.chunksCreated} chunk(s))`);
  } else {
    process.stdout.write(raw);
    console.error('[gpt-turn-cap-cli] passthrough (no change)');
  }
}
