# OneGate — Verification report

Verified by the coordinator (independent re-run, not the builders' own claims)
on 29 Nov 2026, Node v24.22.1. **No real API keys were used anywhere** — all
live tests ran against local mock providers.

## Automated test suite: 24/24 PASS

`node test/verify.js` — re-run by the coordinator, exit 0:

| # | Check | Result |
|---|---|---|
| 1 | server starts and /healthz returns ok | PASS |
| 2 | mock providers start | PASS |
| 3 | create provider mock1 (201) | PASS |
| 4 | create provider mock2 (201) | PASS |
| 5 | discover mock1 models | PASS |
| 6 | discover mock2 models | PASS |
| 7 | /v1/models lists mock models | PASS |
| 8 | chat completions non-stream echoes | PASS |
| 9 | chat non-stream returns usage | PASS |
| 10 | chat completions stream echoes and ends with [DONE] | PASS |
| 11 | /v1/messages returns Anthropic shape echo | PASS |
| 12 | /v1/messages stream emits Anthropic events | PASS |
| 13 | /v1/responses works | PASS |
| 14 | fallback: mock1 429 → mock2 succeeds | PASS |
| 15 | usage log records fallbackUsed with 2 attempts | PASS |
| 16 | token saver reports saved tokens via header | PASS |
| 17 | token saver trims the echoed prompt | PASS |
| 18 | dashboard routes return 200 | PASS |
| 19 | wrong gateway key → 401 | PASS |
| 20 | CRUD: create returns 201, masks apiKey | PASS |
| 21 | CRUD: created provider appears in list | PASS |
| 22 | CRUD: update changes priority/enabled | PASS |
| 23 | CRUD: delete removes provider | PASS |
| 24 | unknown model → 404 model_not_found | PASS |

## Live integration smoke test (coordinator, scratch DATA_DIR, port 18090)

Server started with `PORT=18090 DATA_DIR=/tmp/onegate-smoke/data`:

- Gateway key generated on first start and printed once to console
  (`og-39c4…`, stored in the scratch `data/gateway-key.json`).
- `GET /healthz` → 200 `{"status":"ok","version":"1.0.0",...}`.
- Static routes all 200: `/`, `/app.js`, `/styles.css`, `/manifest.json`,
  `/sw.js`, `/icon.svg`.
- `POST /api/login` with wrong key → 401; with the generated key → 200.
- `GET /api/status` → correct shape (providers counts, today totals).
- `GET /api/freetier` → 6 options (OpenRouter :free, Groq, Google AI Studio,
  Ollama, Hugging Face free credits, DeepSeek low cost).
- Provider create → 201, `apiKey` NOT present in the response
  (`apiKeySet: true` instead).
- **Dashboard manual-model-add path confirmed:** `PUT /api/providers/:id`
  with a `models` array (a Hermes model, `source: "manual"`) is accepted and
  the model then appears in `GET /api/models`.
- `GET /api/settings` → token saver on by default (`enabled: true`,
  `maxHistoryMessages: 20`), aliases `fast`/`smart`/`coding` present.
- Unauthenticated `GET /v1/models` → 401.
- Real `~/workspace/ai-gateway/data/` is still empty — all test runs used
  scratch directories, so the first real run will generate a fresh key.

## Static checks

- `node --check` passes on: `server.js`, `test/mock-provider.js`,
  `test/verify.js`, `public/app.js`, `public/sw.js`, `apps/desktop/main.js`.
- Config JSON parses: 11 provider presets, 43 price patterns
  (incl. `nousresearch/hermes-4-405b` $1 in / $3 out), 6 free-tier entries.
- `docker-compose.yml` parses (PyYAML): service `onegate`, build `.`,
  ports `8080:8080`, volume `./data:/app/data`, env_file `.env`,
  restart `unless-stopped`. `Dockerfile` matches the contract
  (node:22-alpine, no npm install step).
- `apps/desktop/package.json` parses (onegate-desktop 1.0.0, main.js).
- No external CDN/font assets referenced by the dashboard (only data strings
  such as preset base URLs and the opencode.ai `$schema` URL).

## Not verified (needs a machine with the missing piece)

- `docker compose config` / `docker build` — **Docker is not installed in
  this VM** (`docker: command not found`). Compose was validated by YAML
  parse only; run `docker compose config` on first use.
- Electron desktop app — Electron was deliberately not installed here; the
  starter can only be exercised on a desktop after `npm install`.
- Real providers — no real API keys exist for this project, so no live call
  to OpenAI/Anthropic/OpenRouter/etc. was made. The first real call should be
  a "Test connection" from the dashboard with the user's own key.
- Dashboard against a live server — the SPA was statically verified (all
  fetch URLs match contract endpoints); the coordinator's smoke test covered
  the API routes it calls, but nobody has clicked through the UI in a
  browser yet.

## Known limitations (by design, v1)

- No cross-protocol tool translation: a request with tools is routed only to
  same-protocol upstreams; if none remain it returns 400
  `tool_translation_unsupported`.
- Text + base64-image blocks only; no audio/embeddings endpoints.
- Prices are estimates; unknown models log `costUsd: null` and are not
  counted against budget caps.
- Free-model lists churn (OpenRouter had 10 `:free` models on 29 Nov 2026,
  down from 16 in Oct 2026) — discovery, not this file, is the source of truth.
