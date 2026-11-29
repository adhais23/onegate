# OneGate — API & architecture contract

Shared spec for the three builders. If this file and a builder brief disagree,
this file wins. All code is original, written from scratch, Node 22+,
**zero npm dependencies** for the server (built-in `http`, `fetch`, `crypto`,
`fs` only).

## Layout

```
ai-gateway/
├── server.js                 # Builder 1 — the whole server (may split into lib/ files if cleaner)
├── config/
│   ├── provider-presets.json # Builder 1
│   ├── prices.json           # Builder 1
│   └── freetier.json         # Builder 1
├── data/                     # runtime JSON files (created by server; gitignored)
│   ├── gateway-key.json
│   ├── providers.json
│   ├── settings.json
│   └── usage.jsonl
├── public/                   # Builder 2 — dashboard SPA
│   ├── index.html
│   ├── app.js
│   ├── styles.css
│   ├── manifest.json
│   └── sw.js
├── test/
│   ├── mock-provider.js      # Builder 1
│   └── verify.js             # Builder 1 (test runner used by the coordinator)
├── apps/desktop/             # Builder 3 — Electron starter
├── Dockerfile                # Builder 3
├── docker-compose.yml        # Builder 3
├── .env.example              # Builder 3
├── README.md                 # Builder 3
├── RESEARCH.md               # coordinator (done)
└── VERIFY.md                 # coordinator (after builders return)
```

## Runtime

- `node server.js`. Port from env `PORT` (default `8080`), host `0.0.0.0`.
- Data dir `./data` relative to project root, overridable by `DATA_DIR`.
- On first start: generate gateway key `og-` + 32 hex chars, save to
  `data/gateway-key.json`, print it once to the console.
- Env var `GATEWAY_KEY` overrides the stored key if set.
- Provider API keys may be literal or `env:VAR_NAME` (resolved from
  `process.env` at request time).

## Provider object (data/providers.json)

```json
{
  "id": "openrouter",
  "name": "OpenRouter",
  "type": "openai-compatible",
  "baseUrl": "https://openrouter.ai/api/v1",
  "apiKey": "env:OPENROUTER_API_KEY",
  "models": [{ "id": "nousresearch/hermes-4-405b", "context": 131072, "free": false }],
  "enabled": true,
  "priority": 2,
  "timeoutMs": 60000,
  "monthlyBudgetUsd": null,
  "discoveredAt": "2026-11-29T00:00:00.000Z",
  "lastError": null,
  "consecutiveFailures": 0,
  "cooldownUntil": null,
  "latencyEmaMs": null
}
```

- `type`: `"openai-compatible"` | `"anthropic"` | `"ollama"`.
- `models` is the provider's discovered + manually added model list.
- Presets (config/provider-presets.json) — one per provider, with fields
  `{id, name, type, baseUrl, keyEnv, docsUrl, notes}`:
  OpenAI, Anthropic, OpenRouter, Google AI Studio (Gemini),
  DeepSeek, Groq, Together, xAI, Mistral, Ollama (local),
  HuggingFace Inference. Base URLs exactly as in RESEARCH.md.

## Auth

- `GET /healthz` and static files: no auth.
- Everything under `/v1/*` and `/api/*` (except `POST /api/login`) requires
  `Authorization: Bearer <gateway-key>`; also accept `x-api-key: <key>`.
- `POST /api/login` `{key}` → `{ok: true}` or `401 {error: "invalid key"}`.
- Wrong/missing key → `401 {error: {message, type: "authentication_error", code: "invalid_api_key"}}`
  (OpenAI-style error body).

## Public HTTP API

- `GET /healthz` → `{status: "ok", version: "1.0.0", uptimeSec: N}`.
- `GET /v1/models` → OpenAI shape `{object: "list", data: [{id, object: "model", created, owned_by}]}`.
  Aggregation: one entry per distinct model id across **enabled** providers
  (first provider by routing order wins the `owned_by` label). A model id may
  be prefixed in requests as `providerId/modelId` to pin a provider.
- `POST /v1/chat/completions` → OpenAI chat completions, streaming (SSE) and
  non-streaming. Pass through temperature/top_p/max_tokens/stop/stream.
  `usage` in the response: upstream usage when present, else estimated
  (chars/4, labelled in the usage log as estimated).
- `POST /v1/messages` → Anthropic Messages API shape in and out, streaming
  SSE (Anthropic events) and non-streaming. `max_tokens` is required by
  Anthropic — default to 4096 when the client omits it.
- `POST /v1/responses` → OpenAI Responses API, minimal text-only (needed by
  Codex, `wire_api = "responses"`). Accepts `model`, `input` (string, or
  `[{role, content}]`, or `[{type: "message", role, content}]`), `stream`,
  `max_output_tokens`. Non-streaming response:
  `{id: "resp_…", object: "response", status: "completed", model,
  output: [{type: "message", role: "assistant", content: [{type: "output_text", text}]}],
  usage: {input_tokens, output_tokens, total_tokens}}`.
  Streaming: SSE events `response.created`, `response.output_text.delta`
  (`{delta}`), `response.completed` (`{response: <full object>}`).
- Tool calls: pass through unchanged when the request protocol matches the
  upstream type (OpenAI tools → openai-compatible upstream; Anthropic
  tool_use/tool_result → anthropic upstream). Cross-protocol tool translation
  is NOT in v1: return `400 {error: {code: "tool_translation_unsupported",
  message: "…"}}`. Images (base64 data URLs): support text + images in both
  directions (OpenAI `image_url` ↔ Anthropic `image` blocks).
- All `/v1/*` errors use the OpenAI error body shape; `/v1/messages` errors
  use the Anthropic shape `{type: "error", error: {type, message}}`.

## Routing, fallback, circuit breaker, budgets

- Model resolution order:
  1. Alias: if `model` matches a key in `settings.aliases`, the alias chain
     `[{providerId, model}, …]` is the candidate list, in order.
  2. `providerId/rest` prefix: that provider first, model = `rest`.
  3. Otherwise: all enabled providers offering the exact model id, ordered by
     `priority` ascending, then `latencyEmaMs` ascending (nulls last).
  4. If no provider offers the model: `404 model_not_found` (OpenAI shape).
- Try candidates in order. Retry only on: 429, 5xx, timeout
  (`AbortSignal.timeout(provider.timeoutMs, default 60000)`), network error.
  Do NOT retry on 400/401/403/404 — return the error immediately.
- Circuit breaker: `consecutiveFailures >= 3` → `cooldownUntil = now + 60s`;
  skip the provider while cooling; log it. A success resets the counter.
- Monthly budget: month-to-date estimated cost per provider from the usage
  log (current calendar month). If `monthlyBudgetUsd` is set and reached,
  skip the provider and log `provider <id> skipped: monthly budget cap reached`.
- Every attempt is recorded in the usage-log entry
  (`attempts: [{providerId, model, status, latencyMs, error?}]`) and
  `fallbackUsed: true` when more than one attempt happened. Log a line to
  stdout for every fallback decision.

## Token saver (settings.tokenSaver: {enabled: true, maxHistoryMessages: 20})

Applied to chat/messages inputs before sending upstream. Rules, in order:
1. Collapse redundant whitespace outside ``` fenced code blocks (runs of
   spaces/tabs → one space; 3+ newlines → 2; trim each line's trailing space).
2. Merge duplicate consecutive `system` messages into one (joined with `\n`).
3. Drop empty messages (blank/whitespace-only content) — never drop the
   final user message.
4. Prune history: if `messages.length > maxHistoryMessages`, keep all
   `system` messages + the first user message + the last
   `(maxHistoryMessages - kept)` messages. Never prune the final message.
- Stats: `{charsRemoved, estTokensSaved: round(charsRemoved / 4),
  rulesApplied: ["whitespace", "dedupe-system", "prune-history", "strip-empty"]}`.
  Expose via response header `X-OneGate-Tokens-Saved` and in the usage log.
  The dashboard explains exactly what was trimmed; the estimate is labelled
  "estimate (chars ÷ 4)".

## Usage log (data/usage.jsonl, one JSON object per line)

```json
{"ts": "…", "id": "req_…", "client": "openai|anthropic|responses",
 "providerId": "openrouter", "providerName": "OpenRouter",
 "model": "nousresearch/hermes-4-405b", "alias": null,
 "tokensIn": 120, "tokensOut": 80, "tokensSaved": 15,
 "tokensEstimated": false, "latencyMs": 842, "costUsd": 0.00036,
 "status": "ok", "error": null, "fallbackUsed": false,
 "attempts": [{"providerId": "openrouter", "model": "…", "status": 200, "latencyMs": 842}]}
```

- `costUsd`: from config/prices.json (first pattern that is a substring of the
  model id, case-insensitive; `{input, output}` per 1M tokens). Unknown model
  → `costUsd: null`.
- Settings (data/settings.json):
  `{tokenSaver: {enabled, maxHistoryMessages},
    aliases: {"fast": [{providerId, model}], "smart": […], "coding": […]},
    budgets: {"providerId": monthlyCapUsd}}`.
  Budgets may live on the provider object (`monthlyBudgetUsd`) — the server
  treats either source as authoritative (provider field wins).

## Dashboard REST API (all under /api/, auth required except /api/login)

- `GET /api/status` → `{version, gatewayUrl, uptimeSec,
  providers: {total, enabled, healthy}, requestsToday, tokensToday,
  costTodayUsd, tokensSavedToday}`
- `GET /api/providers` → `{providers: [...]}` — `apiKey` NEVER returned;
  return `apiKeySet: boolean` and `apiKeyLast4: string|null` instead.
- `POST /api/providers` `{name, type, baseUrl, apiKey, priority, timeoutMs, monthlyBudgetUsd}` → `201` provider (masked as above).
- `PUT /api/providers/:id` → updated provider. `DELETE /api/providers/:id` → `{ok: true}`.
- `POST /api/providers/:id/test` → `{ok, latencyMs, modelCount, error?}`.
  Calls `GET {baseUrl}/models` with the key; for type `anthropic` the
  models endpoint does not exist — test with a minimal `POST /v1/messages`
  is wrong; instead test Anthropic by `GET {baseUrl}/models` and treat 404 as
  "endpoint reachable, no model list" → `{ok: true, latencyMs, modelCount: 0,
  note: "Anthropic has no /models endpoint; add models manually"}`.
  For Ollama, `GET {baseUrl}/models` works (Ollama serves OpenAI-compat
  `/v1/models`).
- `POST /api/providers/:id/discover` → `{ok, models: [...], count}` — fetch
  `/models`, store on the provider (replace discovered ones, keep manual ones:
  model objects carry `source: "discovered"|"manual"`).
- `GET /api/models` → `{models: [{id, providerId, providerName, type, free, context}]}`.
  `free` = id ends with `:free`, or provider type is `ollama`, or price is 0.
- `GET /api/usage?range=today|7d|30d` → `{range,
  totals: {requests, tokensIn, tokensOut, costUsd, tokensSaved},
  byProvider: [{providerId, name, requests, tokens, costUsd}],
  byModel: [{model, providerId, requests, tokens, costUsd}],
  daily: [{date, requests, tokens, costUsd}]}` (daily = per-day buckets
  covering the range, zero-filled).
- `GET /api/usage/log?limit=100&offset=0` → `{entries: […], total}` newest first.
- `GET /api/settings` / `PUT /api/settings` → settings object.
- `GET /api/freetier` → `{options: [...]}` from config/freetier.json.

## Dashboard (public/)

- SPA, hash routing: `#/overview #/providers #/models #/usage #/freetier #/settings #/guides`.
- Login overlay: asks for the gateway key, stores it in `localStorage`
  (`onegate-key`), sends `Authorization: Bearer` on every API call; on 401
  show the login overlay again.
- Pages: Overview (status cards, recent requests, fallback events),
  Providers (list + add/edit modal with preset picker + Test connection +
  enable toggle + priority + budget cap + per-provider model list),
  Models (search/filter, provider badge, free badge, Hermes filter chip,
  copy-model-id button), Usage (range selector, stat cards, canvas bar chart
  of daily requests, per-provider + per-model tables, recent-requests table
  with fallback badge + tokens-saved column), Free Tier (cards from
  `/api/freetier`), Settings (token saver toggle + history window, alias
  editor, budget inputs, gateway key display + copy, fallback order
  up/down buttons = provider priority), Guides (tabs per client).
- Guides must include copy-paste snippets filled with the real gateway URL
  (from `/api/status.gatewayUrl` or `location.origin`) and key:
  OpenCode (`opencode.json`, current V2 format, provider id `onegate`, with
  2–3 discovered models as examples + `limit.context` when known),
  Claude Code (env exports, incl. `ANTHROPIC_API_KEY=""` and tier vars),
  Cursor (steps + Override OpenAI Base URL), Codex (`~/.codex/config.toml`,
  `wire_api = "responses"`), Cline (OpenAI Compatible steps),
  Generic OpenAI (base URL + key + curl example),
  Copilot (honest BYOK note: Chat/Agent + CLI yes, inline completions no;
  env vars + VS Code steps).
- Design: clean, modern, responsive, plain language, status pills
  (Healthy / Degraded / Cooling down / Budget reached / Disabled).
  Light theme, indigo accent. No framework, no external CDN assets
  (must work offline / self-hosted).
- PWA: `manifest.json` + `sw.js` (cache-first for the static shell only;
  `/api/*` and `/v1/*` are network-only, never cached).

## Prices (config/prices.json)

Approximate per-1M-token USD prices, labelled "estimates" in the UI.
Include at least: OpenAI gpt-5/gpt-4o families, Anthropic claude-*
families, DeepSeek deepseek-chat/deepseek-reasoner, Groq llama-3.3-70b,
Google gemini-*, xAI grok-*, Mistral mistral-*, OpenRouter
nousresearch/hermes-4-405b ($1 in / $3 out), Together open-weight
defaults, Hugging Face router defaults. Unknown → null.

## Free tier (config/freetier.json)

Curated honest list, each `{name, provider, url, models: [..], limits, notes}`:
OpenRouter :free models, Groq free tier, Google AI Studio free tier,
Ollama local, Hugging Face Inference Providers free credits, DeepSeek low cost.
Every entry notes "limits change — check the provider page".

## Docker / self-host (Builder 3)

- `Dockerfile`: `FROM node:22-alpine`, `WORKDIR /app`, copy server.js,
  config/, public/; `EXPOSE 8080`; `ENV PORT=8080`;
  `HEALTHCHECK CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1`;
  `CMD ["node", "server.js"]`.
- `docker-compose.yml`: service `onegate`, `build: .`, `ports: ["8080:8080"]`,
  `volumes: ["./data:/app/data"]`, `env_file: [.env]`, `restart: unless-stopped`.
- `.env.example`: `PORT=8080`, `GATEWAY_KEY=` (optional override),
  `OPENAI_API_KEY=`, `ANTHROPIC_API_KEY=`, `OPENROUTER_API_KEY=`,
  `GEMINI_API_KEY=`, `DEEPSEEK_API_KEY=`, `GROQ_API_KEY=`,
  `TOGETHER_API_KEY=`, `XAI_API_KEY=`, `MISTRAL_API_KEY=`,
  `HF_TOKEN=`, `OLLAMA_HOST=http://localhost:11434`.
- `apps/desktop/`: `package.json` (electron app, `main: main.js`),
  `main.js` (BrowserWindow 1280×860 loading `http://localhost:8080`,
  graceful message if the server is not reachable), `README.md`
  ("run `npm install` on your desktop; start the OneGate server first;
  Electron is NOT installed in this repo").

## Test mock provider (test/mock-provider.js)

- Zero-dep Node server. `GET /v1/models` → two models (`mock-echo`,
  `mock-echo-2`). `POST /v1/chat/completions` → replies
  `"Echo: <last user message>"`, supports `stream: true` (SSE chunks) and
  non-streaming, returns `usage` (chars/4). `POST /v1/messages` → Anthropic
  shape echo. `POST /v1/responses` → minimal Responses echo.
- Modes via env `MOCK_MODE=ok|fail429|fail500|slow` (slow = 3s delay) and
  runtime switch `POST /__control {mode}`. Port from env `MOCK_PORT`.
- `test/verify.js` runs the coordinator's checklist against a server on a
  scratch port + scratch `DATA_DIR`: models list, chat non-stream + stream,
  messages shape, responses shape, fallback (mock1=429 → mock2 ok, log
  records fallback), token saver trims + reports saved estimate, dashboard
  routes 200, provider CRUD end-to-end. Prints `PASS`/`FAIL` per check,
  exits non-zero on any failure.
