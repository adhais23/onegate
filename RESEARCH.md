# OneGate — Research notes

Researched and verified 29 Nov 2026. Live sources checked the same day; model
catalogues churn fast — the gateway discovers models live from each provider
and never treats this file as a fixed catalogue.

## OpenCode (first-class client)

Official docs: https://dev.opencode.ai/docs/providers/ (fetched 29 Nov 2026).

- Config file: `~/.config/opencode/opencode.json` (global) or `opencode.json`
  in the project root (merged on top of global).
- Current (V2) format — a custom OpenAI-compatible provider:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "providers": {
    "onegate": {
      "name": "OneGate",
      "env": ["ONEGATE_API_KEY"],
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "http://localhost:8080/v1"
      },
      "models": {
        "nousresearch/hermes-4-405b": { "name": "Hermes 4 405B" }
      }
    }
  },
  "model": "onegate/nousresearch/hermes-4-405b"
}
```

- `providers` is keyed by provider ID; model references are `provider/model`.
- `settings.baseURL` can also override a catalog provider (e.g. point the
  built-in `anthropic` provider at a proxy).
- Per-model fields available: `name`, `modelID` (ID actually sent),
  `limit` (context/output), `cost` (per-million-token pricing),
  `capabilities`, `variants`, `disabled`.
- Provider timeouts: `settings.headerTimeout` / `settings.chunkTimeout`
  (ms, or `false` to disable); HTTP requests wait up to 5 min for headers,
  15 min between streamed chunks by default.
- `settings.encoding`: `"zstd"` / `"gzip"` / `"none"` — most gateways reject
  compressed bodies; default to plain JSON (`"none"`).
- Legacy V1 format (still seen in older guides): singular `"provider"` key,
  `"npm": "@ai-sdk/openai-compatible"`, `"options": { "baseURL", "apiKey" }`.
  The dashboard guide uses the current V2 format and notes the V1 difference.
- In-app flow: `/connect` to add credentials, `/models` to pick a model.
- OpenCode reads model metadata from models.dev; unknown models fall back to
  generic defaults, so the guide should declare `limit.context` /
  `limit.output` per model when known.

## Claude Code

- Talks the Anthropic Messages API. No `--base-url` flag; everything is env vars.
- `ANTHROPIC_BASE_URL` — gateway root URL, **no `/v1` suffix** (Claude Code
  appends `/v1/messages` itself). Example: `http://localhost:8080`.
- `ANTHROPIC_AUTH_TOKEN` — sent as `Authorization: Bearer …` (what gateways
  expect). `ANTHROPIC_API_KEY` — sent as `x-api-key`. If both are set, the
  token wins; several gateway guides set `ANTHROPIC_API_KEY=""` explicitly.
- `ANTHROPIC_MODEL` — force one model. Tier pins:
  `ANTHROPIC_DEFAULT_OPUS_MODEL`, `ANTHROPIC_DEFAULT_SONNET_MODEL`,
  `ANTHROPIC_DEFAULT_HAIKU_MODEL`.
- `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1` — the native `/model`
  picker lists gateway models from `/v1/models`.
- Env vars are read once at startup; restart `claude` after changing them.
- Persistent alternative to shell exports: the `env` block in
  `~/.claude/settings.json` (overrides shell exports).
- Sources: https://markshust.com/2026/05/19/pointing-claude-code-at-a-local-model/,
  https://www.zyte.com/blog/how-to-run-any-model-inside-claude-code/,
  https://nirmata.com/2026/10/25/how-to-route-claude-code-through-an-ai-gateway/,
  https://docs.merge.dev/merge-gateway/coding-agents/claude-code

## Cursor

- Settings → Models → API Keys: enable **OpenAI API Key**, paste the gateway
  key, turn on **Override OpenAI Base URL** = `http://localhost:8080/v1`,
  then **Add Custom Model** with the exact model ID, **Verify**, and pick it
  in the chat model picker with Auto off.
- Note: custom API keys in Agent/Ask require a Pro plan or higher; free/Hobby
  accounts cannot use this (per gateway docs, Nov 2026).

## Codex (Muse)

- Config: `~/.codex/config.toml`, `[model_providers.<id>]` table:
  `base_url = "http://localhost:8080/v1"`, `env_key = "ONEGATE_API_KEY"`
  (name of the env var holding the key, not the key itself),
  `wire_api = "responses"` (the only supported value; Codex speaks the
  OpenAI **Responses API**, appending `/responses` to the base URL).
- Default model via `model` + `model_provider` settings.
- Consequence for OneGate: the gateway **must implement POST /v1/responses**
  (minimal, text-only) or Codex cannot use it.
- Source: https://docs.omniakey.com/en/coding, https://www.ccsub.net/en/tools/config-generator

## Cline (VS Code extension)

- Cline panel → settings → **API Provider: OpenAI Compatible**,
  **Base URL:** `http://localhost:8080/v1`, **API Key:** gateway key,
  **Model ID:** exact model ID. Cline can fetch the model list from the
  endpoint. Fill in Model Configuration: context window size, max output
  tokens, image support, optional input/output prices (cost display only).

## GitHub Copilot — CORRECTION to the original brief

The brief expected "cannot be repointed". That was true in 2025 but is
**outdated**: GitHub shipped BYOK (bring your own key) for Copilot Chat /
Agent mode and Copilot CLI (announced Oct 2025, GA confirmed in the Apr 2026
GitHub changelog). Verified 29 Nov 2026:

- **Works:** VS Code Copilot Chat / Agent mode and Copilot CLI can point at
  any OpenAI-compatible endpoint.
  - VS Code: Command Palette → **Chat: Manage Language Models** → provider
    **OpenAI Compatible** → base URL + key + model ID.
  - Copilot CLI: `COPILOT_PROVIDER_BASE_URL=http://localhost:8080/v1`,
    `COPILOT_PROVIDER_API_KEY=<key>`, `COPILOT_MODEL=<model-id>`,
    `COPILOT_PROVIDER_TYPE=openai` (default), `COPILOT_PROVIDER_WIRE_API`
    (`completions` default; `responses` also supported).
  - `~/.copilot/providers.json` (or `COPILOT_PROVIDERS_CONFIG`) takes
    precedence over the env vars if it declares providers/models.
  - The model must support **tool calling and streaming**, or Copilot errors.
- **Does NOT work:** inline code completions (ghost text) and PR summaries /
  code review still run on GitHub's own infra and cannot be redirected.
- The dashboard must present this honestly: "Chat & Agent: yes · CLI: yes ·
  Inline completions: no".
- Sources: https://dev.to/owen_fox/how-to-use-any-oai-compatible-api-with-github-copilot-custom-model-setup-guide-4h13,
  https://api.kunavo.com/docs/integrations/copilot-cli,
  https://langfuse.com/integrations/developer-tools/github-copilot-gateway

## OpenRouter — live API snapshot (fetched 29 Nov 2026)

`GET https://openrouter.ai/api/v1/models` (no key needed) returned
**475 models, 10 ending in `:free`** (all pricing prompt/completion `0`):

| Model | Context |
|---|---|
| baidu/ernie-5.5-flash-preview:free | 1,024,000 |
| liquid/lfm-3-1.7b:free | 262,144 |
| particle-ai/particle-1:free | 1,048,576 |
| recursive/flint-v1.0:free | 262,144 |
| nvidia/nemotron-3.5-super-vl:free | 1,000,000 |
| nvidia/nemotron-3.5-lightning:free | 1,000,000 |
| nvidia/nemotron-3-ultra-550b-a55b:free | 1,000,000 |
| nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free | 256,000 |
| google/gemma-4-26b-a4b-it:free | 262,144 |
| google/gemma-4-31b-it:free | 262,144 |

- Free-model limits (OpenRouter docs): 20 req/min; **50 req/day** if lifetime
  credit purchases < $10, **1,000 req/day** once ≥ $10 purchased.
  Check live quota: `GET https://openrouter.ai/api/v1/key` (returns
  `free_model_daily_requests: {used, limit, remaining}`).
- `openrouter/free` is a router that picks a free model at random per request.
- Free models churn constantly (16 free chat models in Oct 2026 → 10 on
  29 Nov 2026). The dashboard must say "verify on openrouter.ai/models —
  the list changes often" and the gateway discovers them live.
- Discovery: `GET /v1/models` returns `{data: [{id, context_length,
  pricing: {prompt, completion, ...}, ...}]}`. Free = id ends `:free` or
  both prices are `0`.

## Hermes (NousResearch) — model IDs

- Hugging Face repos (verified via model cards / guides):
  `NousResearch/Hermes-4-14B` (Qwen3-14B, Apache-2.0),
  `NousResearch/Hermes-4-70B`, `NousResearch/Hermes-4-405B` (Llama-3.1),
  `NousResearch/Hermes-4.3-36B` (ByteDance Seed, up to ~512K context),
  `NousResearch/Hermes-3-Llama-3.1-8B/70B/405B` (128K context),
  `NousResearch/DeepHermes-3-Mistral-24B-Preview`.
- **OpenRouter live (29 Nov 2026): only ONE Hermes model in the catalog:
  `nousresearch/hermes-4-405b`** — $1/M input, $3/M output, 131,072 context.
  `nousresearch/hermes-4-70b` appears in many 2025/2026 guides but is **not**
  in the live catalog today. Do not hardcode it as available; discovery decides.
- Together: Hermes models are served under `NousResearch/Hermes-4-70B` style
  IDs (not individually re-verified live on 29 Nov — confirm via the
  gateway's model discovery; Together's catalogue is large and changes).
- Hugging Face Inference Providers: model IDs are the repo IDs
  (`NousResearch/Hermes-4-70B`), optionally suffixed `:provider`
  (`:groq`, `:fireworks`, `:cheapest`, `:fastest`).
- Ollama (official library, https://registry.ollama.com/library/hermes3/tags):
  **only Hermes 3** — tags `hermes3:3b`, `hermes3:8b` (4.7 GB, 128K ctx),
  `hermes3:70b`, `hermes3:405b`. Hermes 4 is NOT in the official Ollama
  library; pull it via HF GGUF, e.g.
  `ollama pull hf.co/NousResearch/Hermes-4-14B-GGUF:Q5_K_M`.
- Hermes traits worth surfacing in the dashboard: open weights, strong
  tool/function calling, structured output, low refusal, Hermes 4 hybrid
  `<think>` reasoning toggle.

## Provider base URLs (verified)

| Provider | Type | Base URL | Auth |
|---|---|---|---|
| OpenAI | openai-compatible | https://api.openai.com/v1 | Bearer |
| Anthropic | anthropic | https://api.anthropic.com/v1 | `x-api-key` + `anthropic-version: 2023-06-01` |
| OpenRouter | openai-compatible | https://openrouter.ai/api/v1 | Bearer |
| Google AI Studio (Gemini) | openai-compatible | https://generativelanguage.googleapis.com/v1beta/openai/ | Bearer (Gemini API key); OpenAI-compat layer is beta |
| DeepSeek | openai-compatible | https://api.deepseek.com/v1 | Bearer |
| Groq | openai-compatible | https://api.groq.com/openai/v1 | Bearer |
| Together | openai-compatible | https://api.together.xyz/v1 | Bearer (some newer docs list https://api.together.ai/v1 — the xyz endpoint is the long-standing one; the dashboard lets you edit the URL) |
| xAI | openai-compatible | https://api.x.ai/v1 | Bearer |
| Mistral | openai-compatible | https://api.mistral.ai/v1 | Bearer |
| Ollama (local) | ollama | http://localhost:11434/v1 | none / optional Bearer |
| Hugging Face Inference | openai-compatible | https://router.huggingface.co/v1 | Bearer (HF token with Inference Providers permission) |

Notes:
- Gemini's OpenAI-compatible endpoint is beta; `/models` lives at the native
  `/v1beta/models` path, so Gemini model discovery may need manual model
  entry — the dashboard's "add model manually" covers this.
- HF legacy `https://api-inference.huggingface.co` is decommissioned (404);
  use the router.
- Ollama ≥ v0.14 also speaks the Anthropic Messages API natively
  (useful context; the gateway still routes through its own `/v1/messages`).

## Free / low-cost tier overview (honest, check-the-provider-page)

- **OpenRouter `:free` models** — $0/token, but 20 req/min and 50–1,000
  req/day (see above); some free hosts may train on prompts (check each
  model's data policy on openrouter.ai).
- **Groq free tier** — generous free tier for rate-limited use; limits change,
  check groq.com. Very fast inference.
- **Google AI Studio free tier** — free quota for Gemini API keys; limits per
  model, check aistudio.google.com.
- **Ollama (local)** — free forever, runs on your own hardware; cost is
  electricity + VRAM. Hermes 3 8B needs ~5 GB.
- **Hugging Face Inference Providers** — free credits for new accounts;
  usage beyond that is pay-per-token, check huggingface.co.
- **DeepSeek** — very low cost (among the cheapest hosted APIs); off-peak
  discounts exist; check platform.deepseek.com.
- Every free-tier entry in the dashboard carries the note: "limits change —
  check the provider page".

## What this gateway deliberately does NOT copy

OneAPI, LiteLLM, 9router and similar projects were used only as
API-compatibility references (what a `/v1/models`, `/v1/chat/completions`,
`/v1/messages` and `/v1/responses` endpoint should look like). All OneGate
code is written from scratch for this project.
