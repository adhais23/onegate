# OneGate

**One endpoint for all your AI tools.** OneGate sits between your coding
tools and every AI provider you use — OpenAI, Anthropic, OpenRouter,
Gemini, DeepSeek, Groq, Together, xAI, Mistral, Hugging Face, and local
models via Ollama. Your tools talk to OneGate once, and OneGate routes
each request to the right provider, falls back when one fails, and keeps
a record of what you spent.

No accounts to create, no cloud service in the middle: it runs on your
own machine, and your API keys never leave it.

## Quickstart

```bash
git clone https://github.com/adhais23/onegate.git
cd onegate
node server.js
```

Then open http://localhost:8080 and log in with the gateway key printed
in the console on first start. (OneGate generates it for you and saves it
to `data/gateway-key.json` — copy it somewhere safe.)

That's it. From the dashboard you can add providers, browse models, and
see your usage.

## Adding your first provider

The cheapest way to start is **OpenRouter**: it offers free models that
cost nothing per request.

1. Create a free account at [openrouter.ai](https://openrouter.ai) and
   copy an API key from [openrouter.ai/keys](https://openrouter.ai/keys).
2. In the dashboard, open **Providers → Add provider → OpenRouter**,
   paste the key, and save.
3. Click **Discover** — OneGate lists the models OpenRouter offers,
   including the free ones (marked with a **Free** badge). Free models
   have daily request limits (around 50/day on a free account), and the
   list changes often, so check
   [openrouter.ai/models](https://openrouter.ai/models) if a model
   disappears.

Other zero-cost options: **Groq** and **Google AI Studio** both have
generous free tiers, and **Ollama** runs models entirely on your own
machine — free forever, no key needed.

## Pointing OpenCode at OneGate

In your OpenCode config (`opencode.json`), add OneGate as a custom
provider pointing at `http://localhost:8080/v1` with your gateway key.
The dashboard's **Guides** tab generates the exact snippet for you,
filled in with your gateway URL and your discovered models — copy, paste,
done.

## Pointing Claude Code at OneGate

Claude Code is configured with environment variables:

```bash
export ANTHROPIC_BASE_URL="http://localhost:8080"
export ANTHROPIC_AUTH_TOKEN="<your-gateway-key>"
export ANTHROPIC_API_KEY=""
export ANTHROPIC_MODEL="openrouter/nousresearch/hermes-4-405b"
```

Note: the base URL has **no `/v1` suffix** — Claude Code adds it itself.
Restart `claude` after changing these. Set
`CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1` to browse gateway models
from the `/model` picker. The dashboard **Guides** tab has the full
version, including per-tier model pins.

## Docker quickstart

```bash
cp .env.example .env   # fill in the provider keys you want
docker compose up
```

The dashboard is at http://localhost:8080. Your keys, providers, and
usage history live in `./data`, which is mounted into the container, so
nothing is lost when the container restarts.

## Configuration

- **Environment variables** — `PORT` (default `8080`), `GATEWAY_KEY`
  (optional override for the generated key), `DATA_DIR` (defaults to
  `./data`), and one variable per provider key (see `.env.example`).
- **`./data` files** — `gateway-key.json` (your login key),
  `providers.json` (your providers and their models),
  `settings.json` (aliases, token saver, budgets), `usage.jsonl`
  (one line per request, for the usage charts).
- **Key references** — a provider key can be a literal key, or
  `env:VAR_NAME`, which OneGate resolves from the environment at request
  time. That way keys never have to sit in a file.

## Fallback

If a provider fails with a rate limit, a server error, or a timeout,
OneGate automatically tries the next provider that offers the same
model — and if the model exists on several providers, it tries them in
priority order. After three failures in a row a provider cools down for
60 seconds. Every fallback is logged and shown in the dashboard, so you
can see exactly what happened.

## Token saver

Long conversations get expensive because the whole history is re-sent
on every turn. The token saver trims requests before they go upstream:
it collapses redundant whitespace, merges repeated system messages,
drops empty messages, and caps history length (keeping the system
prompt, the first message, and the most recent ones). It never touches
code blocks and never drops your latest message. The dashboard shows
how many tokens each request saved — the estimate is labelled
"estimate (chars ÷ 4)".

## Budgets

Set a monthly spending cap per provider in the dashboard (or in
`settings.json`). Once a provider's estimated month-to-date cost reaches
its cap, OneGate stops routing to it and marks it **Budget reached**
until next month. Costs are estimates from a built-in price list — close
enough to catch runaway spending, not a billing statement.

## Supported clients

| Client | Works with OneGate | Notes |
| --- | --- | --- |
| OpenCode | Yes | Custom OpenAI-compatible provider; full guide in the dashboard |
| Claude Code | Yes | Via env vars (Anthropic API); model discovery supported |
| Cursor | Yes | OpenAI API Key + Override OpenAI Base URL; custom models need a Pro plan |
| Codex | Yes | `~/.codex/config.toml`, `wire_api = "responses"` |
| Cline | Yes | OpenAI Compatible provider in the Cline settings |
| Generic OpenAI client | Yes | Any client that lets you set a base URL and API key |
| GitHub Copilot | Chat/Agent + CLI: yes · Inline completions: no | Copilot's BYOK mode can point Chat/Agent and the CLI at any OpenAI-compatible endpoint, but inline ghost-text completions still run on GitHub's own infra |

## Hermes models

Hermes (NousResearch) models are first-class citizens here: open weights,
strong tool calling, and a reasoning toggle on Hermes 4. You can reach
them through **OpenRouter**, **Together**, **Hugging Face**, or locally
via **Ollama** (Hermes 3 is in Ollama's official library; Hermes 4 via a
Hugging Face GGUF file). One note of honesty: availability changes —
for example, only one Hermes model was in OpenRouter's live catalogue on
29 Nov 2026. OneGate discovers models live from each provider, so the
dashboard always shows what's actually available right now; don't trust
a static list, including this one.

## Limitations

- **No cross-protocol tool translation in v1.** Tool calls pass through
  when the client and the provider speak the same protocol; mixing them
  returns a clear error instead of silently mangling your tools.
- **Text + images only.** No audio or video generation.
- **Prices are estimates.** Costs in the dashboard come from a built-in
  price list and are labelled as estimates — your provider's bill is the
  truth.
- **Free-model lists churn.** Providers add and remove free models
  without warning; use the dashboard's Discover button to see what's
  live today.
- OneGate is a local gateway, not a hosted service: it is only as
  available as the machine it runs on.

## Running it

Requires Node.js 22+. Zero npm dependencies — the server uses only
Node's built-in modules. Clone, `node server.js`, open
http://localhost:8080.
