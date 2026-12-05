# Integrating `gpt-turn-cap` with Hermes & Other Harnesses

## 1. Install the Skill into Hermes

Copy the `gpt-turn-cap/` folder into Hermes's skills directory (directly or under a category folder):

```bash
mkdir -p ~/.hermes/skills
cp -r /path/to/gpt-turn-cap ~/.hermes/skills/gpt-turn-cap
```

Verify inside Hermes with `/gpt-turn-cap` (or describe a task involving 100-turn upstream errors so Hermes loads `SKILL.md` automatically).

---

## 2. Start the Standalone Local Proxy

No `npm install`, no `billion-context`, and no DSH required (requires only **Node.js >= 18**):

### Option A: Quick CLI start (single upstream)

```bash
node ~/.hermes/skills/gpt-turn-cap/scripts/turn-cap-proxy.mjs \
  --upstream https://your-upstream.example.com \
  --host 127.0.0.1 \
  --port 18799
```

### Option B: With hot-reloading JSON config

```bash
mkdir -p ~/.config/gpt-turn-cap
cp ~/.hermes/skills/gpt-turn-cap/templates/turn-cap.config.example.json ~/.config/gpt-turn-cap/config.json
# Edit ~/.config/gpt-turn-cap/config.json to set "upstream"
node ~/.hermes/skills/gpt-turn-cap/scripts/turn-cap-proxy.mjs \
  --config ~/.config/gpt-turn-cap/config.json \
  --host 127.0.0.1 \
  --port 18799
```

Check health at any time:

```bash
curl -s http://127.0.0.1:18799/status
```

---

## 3. Point Hermes (or Any OpenAI-Compatible Harness) to the Proxy

### Hermes / Python / OpenAI SDK environment variables

If your provider expects `/v1/responses` or `/v1/chat/completions`:

```bash
export OPENAI_BASE_URL="http://127.0.0.1:18799/v1"
# Keep your real upstream API key unchanged; the proxy forwards Authorization headers verbatim:
export OPENAI_API_KEY="sk-your-upstream-key"
```

In YAML-based provider configs (Hermes `config.yaml` / custom OpenAI provider entry):

```yaml
model:
  provider: custom   # or your OpenAI-compatible provider block
  base_url: http://127.0.0.1:18799/v1
  api_key: ${OPENAI_API_KEY}
```

### Multi-upstream routing mode (optional)

If your harness switches between multiple upstream origins dynamically, list them in `allowedOrigins` (or `--allowed-origins https://a.example.com,https://b.example.com`) and point `base_url` to:

```text
http://127.0.0.1:18799/proxy/https://your-upstream.example.com/v1
```

Requests to origins outside `allowedOrigins` are rejected with HTTP `403` to prevent SSRF.

---

## 4. Inline Library / Pipe Mode (Without Running a Proxy)

If you are modifying a Python/Node harness directly and want to transform payloads in-process or via subprocess before calling the upstream API:

- **Node.js ESM**:
  ```js
  import { applyTurnCapToPayload } from './scripts/turn-cap-core.mjs';
  const result = applyTurnCapToPayload(requestBody, { highWater: 88, chunkSize: 44 });
  const finalBody = result ? result.payload : requestBody;
  ```
- **Subprocess CLI (from Python or shell)**:
  ```bash
  node ~/.hermes/skills/gpt-turn-cap/scripts/turn-cap-cli.mjs --transform < request.json > rewritten.json
  ```
