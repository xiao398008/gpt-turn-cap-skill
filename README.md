# gpt-turn-cap (Agent Skill)

A standalone, **zero-dependency** (`Node.js >= 18` built-ins only) turn-count controller packaged as an [AgentSkills](https://agentskills.io)-compatible skill (including **Hermes Agent**, Codex, OpenCode, Claude Code, and custom harnesses).

It solves upstream **100-assistant-turn limits** (e.g., `当前会话模型已回复 100 轮，达到上限` / `session_turn_limit_exceeded` on OpenAI `/v1/responses` or `/v1/chat/completions` gateways) using **deterministic chunked folding**—keeping prefix prompt caches intact across epochs and never breaking `function_call` / `function_call_output` or `reasoning` pairing.

> Completely decoupled from `billion-context` and DSH: does **only** outbound turn-count control.

---

## Install into Hermes (or Other Harnesses)

### Option 1: From GitHub Release (recommended)

Download `gpt-turn-cap-skill-v1.0.0.zip` from [Releases](../../releases) and unzip into your skills directory:

```bash
mkdir -p ~/.hermes/skills
unzip gpt-turn-cap-skill-v1.0.0.zip -d ~/.hermes/skills/
```

### Option 2: Clone repository

```bash
git clone https://github.com/xiao398008/gpt-turn-cap-skill.git
mkdir -p ~/.hermes/skills
cp -r gpt-turn-cap-skill/gpt-turn-cap ~/.hermes/skills/gpt-turn-cap
```

---

## Quick Start

1. **Run self-tests** (`Node.js >= 18`, zero `npm install`):
   ```bash
   node --test ~/.hermes/skills/gpt-turn-cap/scripts/verify-turn-cap.mjs
   ```
2. **Start the standalone HTTP/SSE reverse proxy**:
   ```bash
   node ~/.hermes/skills/gpt-turn-cap/scripts/turn-cap-proxy.mjs \
     --upstream https://your-upstream.example.com \
     --host 127.0.0.1 \
     --port 18799
   ```
3. **Point your harness provider base URL** to `http://127.0.0.1:18799/v1` (keep your real `OPENAI_API_KEY` unchanged; headers and SSE streams pass through verbatim).

Full instructions, hot-reloading JSON config, CLI pipe mode, Hermes config examples, and cache tuning are in [`gpt-turn-cap/SKILL.md`](gpt-turn-cap/SKILL.md).

## License

MIT
