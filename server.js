// OneGate — a zero-dependency AI gateway.
// Node 22+, plain JavaScript, built-ins only (http, fetch, crypto, fs).
// Speaks OpenAI chat completions, the Anthropic Messages API and the minimal
// OpenAI Responses API on the front, and routes to any OpenAI-compatible or
// Anthropic upstream provider behind one gateway key.
//
// All code in this file is written from scratch for OneGate.
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const VERSION = '1.0.0';
const ROOT = __dirname;
const PORT = Number(process.env.PORT || 8080);
const HOST = '0.0.0.0';
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const PUBLIC_DIR = path.join(ROOT, 'public');
const CONFIG_DIR = path.join(ROOT, 'config');
const BODY_LIMIT_BYTES = 10 * 1024 * 1024; // 10 MB
const STARTED_AT = Date.now();

// ---------------------------------------------------------------------------
// Config files (read once at startup; prices/freetier are static reference)
// ---------------------------------------------------------------------------

function loadJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err && err.code !== 'ENOENT') console.error('[onegate] could not read ' + file + ': ' + err.message);
    return fallback;
  }
}

const PRICES = loadJsonFile(path.join(CONFIG_DIR, 'prices.json'), { default: null });
const FREETIER = loadJsonFile(path.join(CONFIG_DIR, 'freetier.json'), []);
const PRESETS = loadJsonFile(path.join(CONFIG_DIR, 'provider-presets.json'), []);

// ---------------------------------------------------------------------------
// Data dir + gateway key
// ---------------------------------------------------------------------------

fs.mkdirSync(DATA_DIR, { recursive: true });

const KEY_FILE = path.join(DATA_DIR, 'gateway-key.json');
const PROVIDERS_FILE = path.join(DATA_DIR, 'providers.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const USAGE_FILE = path.join(DATA_DIR, 'usage.jsonl');

let gatewayKey = process.env.GATEWAY_KEY || null;
if (!gatewayKey) {
  const stored = loadJsonFile(KEY_FILE, null);
  if (stored && typeof stored.key === 'string' && stored.key.length > 0) {
    gatewayKey = stored.key;
  } else {
    gatewayKey = 'og-' + crypto.randomBytes(16).toString('hex');
    try {
      fs.writeFileSync(KEY_FILE, JSON.stringify({ key: gatewayKey }, null, 2) + '\n');
    } catch (err) {
      console.error('[onegate] could not save gateway key: ' + err.message);
    }
    console.log('[onegate] gateway key (generated once, stored in data/gateway-key.json): ' + gatewayKey);
  }
} else {
  console.log('[onegate] gateway key taken from GATEWAY_KEY env var.');
}

// ---------------------------------------------------------------------------
// Providers + settings (persisted JSON)
// ---------------------------------------------------------------------------

const DEFAULT_SETTINGS = {
  tokenSaver: { enabled: true, maxHistoryMessages: 20 },
  aliases: { fast: [], smart: [], coding: [] },
  budgets: {},
};

let providers = loadJsonFile(PROVIDERS_FILE, []);
if (!Array.isArray(providers)) providers = [];
let settings = Object.assign({}, DEFAULT_SETTINGS, loadJsonFile(SETTINGS_FILE, {}));
settings.tokenSaver = Object.assign({}, DEFAULT_SETTINGS.tokenSaver, settings.tokenSaver || {});
settings.aliases = settings.aliases || {};
settings.budgets = settings.budgets || {};

function saveProviders() {
  try {
    fs.writeFileSync(PROVIDERS_FILE, JSON.stringify(providers, null, 2) + '\n');
  } catch (err) {
    console.error('[onegate] could not save providers: ' + err.message);
  }
}

function saveSettings() {
  try {
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2) + '\n');
  } catch (err) {
    console.error('[onegate] could not save settings: ' + err.message);
  }
}

function getProvider(id) {
  return providers.find((p) => p.id === id) || null;
}

function sortedProviders(list) {
  // Routing order: priority ascending, then latency EMA ascending (nulls last).
  return [...list].sort((a, b) => {
    if ((a.priority || 0) !== (b.priority || 0)) return (a.priority || 0) - (b.priority || 0);
    if (a.latencyEmaMs == null && b.latencyEmaMs == null) return 0;
    if (a.latencyEmaMs == null) return 1;
    if (b.latencyEmaMs == null) return -1;
    return a.latencyEmaMs - b.latencyEmaMs;
  });
}

// Resolve a provider's apiKey: literal, or "env:VAR_NAME" from process.env.
function resolveApiKey(provider) {
  const raw = provider && provider.apiKey;
  if (!raw) return '';
  if (typeof raw === 'string' && raw.startsWith('env:')) {
    return process.env[raw.slice(4)] || '';
  }
  return raw;
}

// Public (masked) view of a provider — the real apiKey NEVER leaves the server.
function maskProvider(p) {
  const key = resolveApiKey(p);
  const out = Object.assign({}, p);
  delete out.apiKey;
  out.apiKeySet = key.length > 0;
  out.apiKeyLast4 = key.length > 0 ? key.slice(-4) : null;
  return out;
}

// ---------------------------------------------------------------------------
// Pricing + usage log
// ---------------------------------------------------------------------------

function priceFor(modelId) {
  if (!modelId) return null;
  const lower = String(modelId).toLowerCase();
  for (const [pattern, price] of Object.entries(PRICES)) {
    if (pattern === '_comment' || pattern === 'default') continue;
    if (lower.includes(pattern.toLowerCase())) return price;
  }
  return null;
}

function costFor(modelId, tokensIn, tokensOut) {
  const price = priceFor(modelId);
  if (!price || price.input == null || price.output == null) return null;
  return ((tokensIn || 0) * price.input + (tokensOut || 0) * price.output) / 1e6;
}

function estimateTokens(text) {
  return Math.ceil(String(text || '').length / 4);
}

function readUsageLines() {
  try {
    const raw = fs.readFileSync(USAGE_FILE, 'utf8');
    if (!raw.trim()) return [];
    return raw.split('\n').filter(Boolean).map((line) => {
      try { return JSON.parse(line); } catch (e) { return null; }
    }).filter(Boolean);
  } catch (err) {
    return [];
  }
}

function monthToDateCostUsd(providerId) {
  const month = new Date().toISOString().slice(0, 7); // YYYY-MM (UTC)
  let sum = 0;
  for (const entry of readUsageLines()) {
    if (entry.providerId === providerId && typeof entry.ts === 'string' &&
        entry.ts.slice(0, 7) === month && typeof entry.costUsd === 'number') {
      sum += entry.costUsd;
    }
  }
  return sum;
}

function appendUsage(entry) {
  try {
    fs.appendFileSync(USAGE_FILE, JSON.stringify(entry) + '\n');
  } catch (err) {
    console.error('[onegate] could not append usage log: ' + err.message);
  }
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

function sendJson(res, status, obj, extraHeaders) {
  const body = JSON.stringify(obj);
  const headers = Object.assign(
    { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    extraHeaders || {}
  );
  res.writeHead(status, headers);
  res.end(body);
}

// OpenAI-style error body (used for /v1/* except /v1/messages, and for auth).
function openAiError(message, type, code) {
  return { error: { message, type: type || 'invalid_request_error', code: code || 'error' } };
}

// Anthropic-style error body (used for /v1/messages).
function anthropicError(message, type) {
  return { type: 'error', error: { type: type || 'invalid_request_error', message } };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooBig = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > BODY_LIMIT_BYTES) { tooBig = true; return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooBig) {
        const err = new Error('request body too large');
        err.status = 413;
        return reject(err);
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        const err = new Error('invalid JSON body');
        err.status = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function authOk(req) {
  const auth = req.headers.authorization || '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const apiKeyHeader = req.headers['x-api-key'] || '';
  return (bearer && bearer === gatewayKey) || (apiKeyHeader && apiKeyHeader === gatewayKey);
}

function newRequestId() {
  return 'req_' + crypto.randomBytes(8).toString('hex');
}

// ---------------------------------------------------------------------------
// Token saver
// Applied to chat/messages inputs before sending upstream. Estimate only:
// tokens are approximated as chars / 4 and labelled as such everywhere.
// ---------------------------------------------------------------------------

// Collapse redundant whitespace OUTSIDE ``` fenced code blocks:
// runs of spaces/tabs -> one space, 3+ newlines -> 2, trim trailing space
// on each line. Fenced code is left byte-identical.
function collapseWhitespace(text) {
  const parts = String(text).split(/(```[\s\S]*?```)/g);
  return parts.map((part, i) => {
    if (i % 2 === 1) return part; // inside a fence
    return part
      .split('\n')
      .map((line) => line.replace(/[ \t]+/g, ' ').replace(/[ \t]+$/, ''))
      .join('\n')
      .replace(/\n{3,}/g, '\n\n');
  }).join('');
}

// Plain text of a message's content (string, or array of text blocks).
function contentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b && (b.type === 'text' || b.type === 'input_text' || b.type === 'output_text'))
      .map((b) => b.text || '')
      .join('');
  }
  return '';
}

function messageChars(msg) {
  return contentText(msg && msg.content).length;
}

function isEmptyMessage(msg) {
  if (!msg || !msg.content) return true;
  if (typeof msg.content === 'string') return msg.content.trim() === '';
  if (Array.isArray(msg.content)) {
    // A message with an image (or tool block) is never "empty".
    if (msg.content.some((b) => b && b.type !== 'text' && b.type !== 'input_text')) return false;
    return contentText(msg.content).trim() === '';
  }
  return false;
}

// Apply the whitespace rule to one message, returning a new message object.
function collapseMessageWhitespace(msg) {
  if (typeof msg.content === 'string') {
    return Object.assign({}, msg, { content: collapseWhitespace(msg.content) });
  }
  if (Array.isArray(msg.content)) {
    return Object.assign({}, msg, {
      content: msg.content.map((b) => {
        if (b && (b.type === 'text' || b.type === 'input_text' || b.type === 'output_text') && typeof b.text === 'string') {
          return Object.assign({}, b, { text: collapseWhitespace(b.text) });
        }
        return b;
      }),
    });
  }
  return msg;
}

function applyTokenSaver(messages, saverSettings) {
  const cfg = saverSettings || { enabled: true, maxHistoryMessages: 20 };
  const stats = { charsRemoved: 0, estTokensSaved: 0, rulesApplied: [] };
  if (!cfg.enabled || !Array.isArray(messages)) {
    return { messages, stats };
  }

  const beforeChars = messages.reduce((sum, m) => sum + messageChars(m), 0);
  let out = messages.map(collapseMessageWhitespace);
  let afterChars = out.reduce((sum, m) => sum + messageChars(m), 0);
  if (afterChars < beforeChars) stats.rulesApplied.push('whitespace');

  // Merge duplicate consecutive system messages into one (joined with \n).
  const merged = [];
  for (const m of out) {
    const last = merged[merged.length - 1];
    if (m.role === 'system' && last && last.role === 'system') {
      const joined = contentText(last.content) + '\n' + contentText(m.content);
      merged[merged.length - 1] = Object.assign({}, last, { content: joined });
      if (!stats.rulesApplied.includes('dedupe-system')) stats.rulesApplied.push('dedupe-system');
    } else {
      merged.push(m);
    }
  }
  out = merged;

  // Drop empty messages — never drop the final user message.
  const lastIndex = out.length - 1;
  const lastUserIndex = (() => {
    for (let i = out.length - 1; i >= 0; i--) if (out[i].role === 'user') return i;
    return -1;
  })();
  const kept = out.filter((m, i) => {
    if (isEmptyMessage(m) && i !== lastIndex && i !== lastUserIndex) {
      if (!stats.rulesApplied.includes('strip-empty')) stats.rulesApplied.push('strip-empty');
      return false;
    }
    return true;
  });
  out = kept;

  // Prune history: keep all system + first user + last (max - kept) messages.
  const max = Math.max(1, cfg.maxHistoryMessages || 20);
  if (out.length > max) {
    const keepIdx = new Set();
    out.forEach((m, i) => { if (m.role === 'system') keepIdx.add(i); });
    const firstUser = out.findIndex((m) => m.role === 'user');
    if (firstUser >= 0) keepIdx.add(firstUser);
    const lastN = Math.max(0, max - keepIdx.size);
    for (let i = out.length - lastN; i < out.length; i++) {
      if (i >= 0) keepIdx.add(i);
    }
    keepIdx.add(out.length - 1); // never prune the final message
    out = out.filter((_, i) => keepIdx.has(i));
    if (!stats.rulesApplied.includes('prune-history')) stats.rulesApplied.push('prune-history');
  }

  afterChars = out.reduce((sum, m) => sum + messageChars(m), 0);
  stats.charsRemoved = Math.max(0, beforeChars - afterChars);
  stats.estTokensSaved = Math.round(stats.charsRemoved / 4);
  return { messages: out, stats };
}

// ---------------------------------------------------------------------------
// Content conversion: OpenAI <-> Anthropic blocks (text + base64 images)
// ---------------------------------------------------------------------------

// OpenAI content (string | [{type:'text'|'image_url', ...}]) -> Anthropic
// content blocks [{type:'text'|'image', ...}].
function openAiContentToAnthropic(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (!Array.isArray(content)) return [{ type: 'text', text: '' }];
  const blocks = [];
  for (const b of content) {
    if (!b) continue;
    if (b.type === 'text') {
      blocks.push({ type: 'text', text: b.text || '' });
    } else if (b.type === 'image_url' && b.image_url && b.image_url.url) {
      const url = b.image_url.url;
      const m = /^data:([^;]+);base64,(.+)$/.exec(url);
      if (m) {
        blocks.push({ type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } });
      } else {
        // Remote URL: Anthropic cannot fetch it; keep a readable placeholder.
        blocks.push({ type: 'text', text: '[image: ' + url + ']' });
      }
    }
  }
  return blocks.length ? blocks : [{ type: 'text', text: '' }];
}

// Anthropic content blocks -> OpenAI content (string when text-only, else array).
function anthropicContentToOpenAi(blocks) {
  if (typeof blocks === 'string') return blocks;
  if (!Array.isArray(blocks)) return '';
  const out = [];
  for (const b of blocks) {
    if (!b) continue;
    if (b.type === 'text') {
      out.push({ type: 'text', text: b.text || '' });
    } else if (b.type === 'image' && b.source && b.source.type === 'base64') {
      out.push({
        type: 'image_url',
        image_url: { url: 'data:' + (b.source.media_type || 'image/png') + ';base64,' + b.source.data },
      });
    }
  }
  if (out.length === 1 && out[0].type === 'text') return out[0].text;
  return out;
}

// OpenAI chat messages -> Anthropic {system, messages}.
function openAiMessagesToAnthropic(messages) {
  const systemParts = [];
  const anthropicMessages = [];
  for (const m of messages || []) {
    if (!m) continue;
    if (m.role === 'system') {
      systemParts.push(contentText(m.content));
      continue;
    }
    if (m.role === 'tool') {
      // Tool results belong to a user turn in Anthropic shape.
      const last = anthropicMessages[anthropicMessages.length - 1];
      const resultBlock = {
        type: 'tool_result',
        tool_use_id: m.tool_call_id || '',
        content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
      };
      if (last && last.role === 'user') last.content.push(resultBlock);
      else anthropicMessages.push({ role: 'user', content: [resultBlock] });
      continue;
    }
    const blocks = openAiContentToAnthropic(m.content);
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        let input = {};
        try { input = JSON.parse(tc.function && tc.function.arguments || '{}'); } catch (e) { input = {}; }
        blocks.push({
          type: 'tool_use',
          id: tc.id || '',
          name: (tc.function && tc.function.name) || '',
          input,
        });
      }
    }
    anthropicMessages.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: blocks });
  }
  return {
    system: systemParts.length ? systemParts.join('\n') : undefined,
    messages: anthropicMessages,
  };
}

// Anthropic messages (+ optional system) -> OpenAI chat messages.
function anthropicMessagesToOpenAi(messages, system) {
  const out = [];
  if (system) {
    out.push({ role: 'system', content: typeof system === 'string' ? system : contentText(system) });
  }
  for (const m of messages || []) {
    if (!m) continue;
    const blocks = Array.isArray(m.content) ? m.content : [{ type: 'text', text: String(m.content || '') }];
    const textBlocks = blocks.filter((b) => b.type === 'text' || b.type === 'image');
    const toolUse = blocks.filter((b) => b.type === 'tool_use');
    const toolResults = blocks.filter((b) => b.type === 'tool_result');
    if (m.role === 'assistant') {
      const msg = { role: 'assistant', content: anthropicContentToOpenAi(textBlocks) };
      if (toolUse.length) {
        msg.tool_calls = toolUse.map((t) => ({
          id: t.id,
          type: 'function',
          function: { name: t.name, arguments: JSON.stringify(t.input || {}) },
        }));
      }
      out.push(msg);
    } else {
      if (toolResults.length && !textBlocks.length) {
        for (const tr of toolResults) {
          out.push({
            role: 'tool',
            tool_call_id: tr.tool_use_id,
            content: typeof tr.content === 'string' ? tr.content : JSON.stringify(tr.content),
          });
        }
      } else {
        out.push({ role: 'user', content: anthropicContentToOpenAi(blocks) });
      }
    }
  }
  return out;
}

// Does a request (either protocol) carry tool definitions or tool blocks?
function requestHasTools(body, messages) {
  if (body && Array.isArray(body.tools) && body.tools.length > 0) return true;
  if (body && body.tool_choice) return true;
  for (const m of messages || []) {
    if (!m || !Array.isArray(m.content)) continue;
    if (m.content.some((b) => b && (b.type === 'tool_use' || b.type === 'tool_result'))) return true;
    if (m.tool_calls && m.tool_calls.length) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Routing, fallback, circuit breaker, budgets
// ---------------------------------------------------------------------------

// Model resolution order (API-CONTRACT.md):
//   1. settings.aliases[model] chain
//   2. providerId/rest prefix
//   3. enabled providers offering the exact model id (priority, then latency)
//   4. none -> 404 model_not_found
function resolveCandidates(modelInput) {
  // 1. Alias chain.
  const aliasChain = settings.aliases && settings.aliases[modelInput];
  if (Array.isArray(aliasChain) && aliasChain.length > 0) {
    const cands = [];
    for (const entry of aliasChain) {
      const p = entry && getProvider(entry.providerId);
      if (p && p.enabled && entry.model) {
        cands.push({ providerId: p.id, model: entry.model, provider: p });
      }
    }
    return { candidates: cands, alias: modelInput };
  }
  // 2. providerId/rest prefix.
  const slash = String(modelInput).indexOf('/');
  if (slash > 0) {
    const p = getProvider(modelInput.slice(0, slash));
    if (p && p.enabled) {
      return { candidates: [{ providerId: p.id, model: modelInput.slice(slash + 1), provider: p }], alias: null };
    }
  }
  // 3. Exact model across enabled providers, routing order.
  const offering = sortedProviders(
    providers.filter((p) => p.enabled && Array.isArray(p.models) && p.models.some((m) => m.id === modelInput))
  );
  return {
    candidates: offering.map((p) => ({ providerId: p.id, model: modelInput, provider: p })),
    alias: null,
  };
}

function providerBudgetCap(provider) {
  if (provider.monthlyBudgetUsd != null) return provider.monthlyBudgetUsd;
  if (settings.budgets && settings.budgets[provider.id] != null) return settings.budgets[provider.id];
  return null;
}

// Drop candidates that are cooling down or over their monthly budget.
// Returns {usable, skipped} and logs every skip.
function filterCandidates(candidates) {
  const usable = [];
  const skipped = [];
  const now = Date.now();
  for (const cand of candidates) {
    const p = cand.provider;
    if (p.cooldownUntil && new Date(p.cooldownUntil).getTime() > now) {
      console.log('[onegate] provider ' + p.id + ' skipped: cooling down until ' + p.cooldownUntil);
      skipped.push({ providerId: p.id, reason: 'cooling' });
      continue;
    }
    const cap = providerBudgetCap(p);
    if (cap != null && monthToDateCostUsd(p.id) >= cap) {
      console.log('[onegate] provider ' + p.id + ' skipped: monthly budget cap reached');
      skipped.push({ providerId: p.id, reason: 'budget' });
      continue;
    }
    usable.push(cand);
  }
  return { usable, skipped };
}

function recordSuccess(provider, latencyMs) {
  provider.consecutiveFailures = 0;
  provider.cooldownUntil = null;
  provider.lastError = null;
  provider.latencyEmaMs = provider.latencyEmaMs == null
    ? latencyMs
    : Math.round(provider.latencyEmaMs * 0.5 + latencyMs * 0.5);
  saveProviders();
}

function recordFailure(provider, latencyMs, message) {
  provider.consecutiveFailures = (provider.consecutiveFailures || 0) + 1;
  provider.lastError = message || 'upstream error';
  if (provider.latencyEmaMs == null) provider.latencyEmaMs = latencyMs;
  else provider.latencyEmaMs = Math.round(provider.latencyEmaMs * 0.5 + latencyMs * 0.5);
  if (provider.consecutiveFailures >= 3) {
    provider.cooldownUntil = new Date(Date.now() + 60 * 1000).toISOString();
    console.log('[onegate] circuit breaker: provider ' + provider.id + ' cooling down until ' + provider.cooldownUntil);
  }
  saveProviders();
}

function isRetryableStatus(status) {
  return status === 429 || (status >= 500 && status <= 599);
}

// ---------------------------------------------------------------------------
// Upstream calls
// ---------------------------------------------------------------------------

function upstreamHeaders(provider) {
  const headers = { 'content-type': 'application/json' };
  const key = resolveApiKey(provider);
  if (provider.type === 'anthropic') {
    if (key) headers['x-api-key'] = key;
    headers['anthropic-version'] = '2023-06-01';
  } else if (key) {
    headers.authorization = 'Bearer ' + key;
  }
  return headers;
}

function joinUrl(baseUrl, suffix) {
  return String(baseUrl).replace(/\/+$/, '') + suffix;
}

// Parse an upstream error body into a plain message (never throws).
async function parseUpstreamError(res) {
  const text = await res.text().catch(() => '');
  if (!text) return 'upstream error ' + res.status;
  try {
    const json = JSON.parse(text);
    if (json && json.error) {
      if (typeof json.error === 'string') return json.error;
      return json.error.message || JSON.stringify(json.error);
    }
    if (json && json.message) return json.message;
  } catch (e) { /* not JSON — fall through */ }
  return text.slice(0, 500);
}

// POST JSON to an upstream endpoint. Returns a small result object; transport
// errors throw {retryable, message} so the attempt loop can decide.
async function postUpstream(provider, urlPath, body) {
  const timeoutMs = provider.timeoutMs || 60000;
  let res;
  try {
    res = await fetch(joinUrl(provider.baseUrl, urlPath), {
      method: 'POST',
      headers: upstreamHeaders(provider),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const timeout = err && err.name === 'TimeoutError';
    const e = new Error(timeout ? 'upstream timeout after ' + timeoutMs + 'ms' : 'upstream network error: ' + (err && err.message || err));
    e.retryable = true;
    e.code = timeout ? 'timeout' : 'network_error';
    throw e;
  }
  if (!res.ok) {
    const message = await parseUpstreamError(res);
    return {
      ok: false,
      status: res.status,
      retryable: isRetryableStatus(res.status),
      error: { message, code: res.status === 429 ? 'rate_limit_exceeded' : 'upstream_error', status: res.status },
    };
  }
  let json = null;
  try {
    json = await res.json();
  } catch (e) {
    return {
      ok: false,
      status: 502,
      retryable: false,
      error: { message: 'upstream returned invalid JSON', code: 'bad_upstream_response', status: 502 },
    };
  }
  return { ok: true, status: res.status, value: json };
}

// Like postUpstream, but for streaming: returns the raw Response on success
// so the caller can relay the SSE body live.
async function postUpstreamStream(provider, urlPath, body) {
  const timeoutMs = provider.timeoutMs || 60000;
  let res;
  try {
    res = await fetch(joinUrl(provider.baseUrl, urlPath), {
      method: 'POST',
      headers: upstreamHeaders(provider),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const timeout = err && err.name === 'TimeoutError';
    const e = new Error(timeout ? 'upstream timeout after ' + timeoutMs + 'ms' : 'upstream network error: ' + (err && err.message || err));
    e.retryable = true;
    e.code = timeout ? 'timeout' : 'network_error';
    throw e;
  }
  if (!res.ok) {
    const message = await parseUpstreamError(res);
    return {
      ok: false,
      status: res.status,
      retryable: isRetryableStatus(res.status),
      error: { message, code: res.status === 429 ? 'rate_limit_exceeded' : 'upstream_error', status: res.status },
    };
  }
  return { ok: true, status: res.status, value: res };
}

// Try candidates in order. fn(provider, model) -> {ok, status, value|error, retryable}.
// Returns {ok, value, status, attempts} on success, or {ok:false, error, status, attempts}.
async function attemptLoop(candidates, fn) {
  const attempts = [];
  let lastError = null;
  let lastStatus = 502;
  for (const cand of candidates) {
    const t0 = Date.now();
    try {
      const r = await fn(cand.provider, cand.model);
      const latencyMs = Date.now() - t0;
      attempts.push({
        providerId: cand.providerId,
        model: cand.model,
        status: r.status || (r.ok ? 200 : 0),
        latencyMs,
        ...(r.ok ? {} : { error: r.error && r.error.message }),
      });
      if (r.ok) {
        recordSuccess(cand.provider, latencyMs);
        return { ok: true, value: r.value, status: r.status || 200, attempts, latencyMs };
      }
      recordFailure(cand.provider, latencyMs, r.error && r.error.message);
      lastError = r.error;
      lastStatus = r.status || 502;
      if (r.retryable) {
        console.log('[onegate] fallback: ' + cand.providerId + ' failed (' + r.status + ') for ' + cand.model + ', trying next provider');
        continue;
      }
      return { ok: false, error: r.error, status: r.status || 502, attempts, terminal: true };
    } catch (err) {
      const latencyMs = Date.now() - t0;
      attempts.push({
        providerId: cand.providerId,
        model: cand.model,
        status: 0,
        latencyMs,
        error: err && err.message || String(err),
      });
      recordFailure(cand.provider, latencyMs, err && err.message);
      if (err && err.retryable) {
        lastError = { message: err.message, code: err.code || 'network_error' };
        lastStatus = 502;
        console.log('[onegate] fallback: ' + cand.providerId + ' error (' + err.message + '), trying next provider');
        continue;
      }
      return {
        ok: false,
        error: { message: (err && err.message) || String(err), code: (err && err.code) || 'upstream_error' },
        status: (err && err.status) || 502,
        attempts,
        terminal: true,
      };
    }
  }
  return {
    ok: false,
    error: lastError || { message: 'all providers failed', code: 'all_providers_failed' },
    status: lastStatus,
    attempts,
    exhausted: true,
  };
}

// Async generator yielding parsed SSE events {event, data} from a fetch Response.
async function* sseEvents(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const flush = function* () {
    let idx;
    while ((idx = buf.indexOf('\n\n')) !== -1) {
      const rawEvent = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const lines = rawEvent.split('\n');
      const eventLine = lines.find((l) => l.startsWith('event:'));
      const eventType = eventLine ? eventLine.slice(6).trim() : null;
      for (const line of lines) {
        if (line.startsWith('data:')) {
          yield { event: eventType, data: line.slice(5).replace(/^ /, '') };
        }
      }
    }
  };
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    yield* flush();
  }
  buf += decoder.decode();
  yield* flush();
}

function writeSse(res, obj) {
  res.write('data: ' + JSON.stringify(obj) + '\n\n');
}

// ---------------------------------------------------------------------------
// Usage-log writer (one entry per request, errors included)
// ---------------------------------------------------------------------------

function writeUsageLog(fields) {
  const tokensIn = fields.tokensIn || 0;
  const tokensOut = fields.tokensOut || 0;
  const costUsd = (tokensIn + tokensOut) > 0
    ? costFor(fields.model, tokensIn, tokensOut)
    : null;
  const entry = {
    ts: new Date().toISOString(),
    id: fields.id || newRequestId(),
    client: fields.client,
    providerId: fields.providerId || null,
    providerName: fields.providerName || null,
    model: fields.model,
    alias: fields.alias || null,
    tokensIn,
    tokensOut,
    tokensSaved: fields.tokensSaved || 0,
    tokensEstimated: !!fields.tokensEstimated,
    latencyMs: fields.latencyMs || 0,
    costUsd,
    status: fields.status || 'ok',
    error: fields.error || null,
    fallbackUsed: !!(fields.attempts && fields.attempts.length > 1),
    attempts: fields.attempts || [],
  };
  appendUsage(entry);
  return entry;
}

// ---------------------------------------------------------------------------
// Normalised upstream results (non-streaming)
// ---------------------------------------------------------------------------

// Anthropic message JSON -> {text, toolUse, usage}
function normalizeAnthropicMessage(json) {
  const content = Array.isArray(json.content) ? json.content : [];
  const text = content.filter((b) => b.type === 'text').map((b) => b.text || '').join('');
  const toolUse = content.filter((b) => b.type === 'tool_use');
  return {
    text,
    toolUse,
    usage: {
      in: (json.usage && json.usage.input_tokens) || 0,
      out: (json.usage && json.usage.output_tokens) || 0,
    },
    stopReason: json.stop_reason || 'end_turn',
  };
}

// OpenAI chat completion JSON -> {text, toolCalls, usage, finishReason}
function normalizeOpenAiCompletion(json) {
  const choice = (json.choices && json.choices[0]) || {};
  const msg = choice.message || {};
  const text = typeof msg.content === 'string' ? msg.content : contentText(msg.content);
  return {
    text,
    toolCalls: msg.tool_calls || null,
    usage: {
      in: (json.usage && json.usage.prompt_tokens) || 0,
      out: (json.usage && json.usage.completion_tokens) || 0,
    },
    finishReason: choice.finish_reason || 'stop',
  };
}

// Yield {text} deltas (and a final {usage} when the upstream reports one)
// from either an OpenAI or an Anthropic SSE stream. If the upstream ignored
// stream:true and returned a single JSON body instead, yield its text once
// rather than failing — never crash on a surprising upstream response.
async function* upstreamTextStream(response, upstreamType) {
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (!contentType.includes('text/event-stream')) {
    let json = null;
    try { json = JSON.parse(await response.text()); } catch (e) { return; }
    if (upstreamType === 'anthropic') {
      const norm = normalizeAnthropicMessage(json || {});
      if (norm.text) yield { text: norm.text };
      if (norm.usage.in || norm.usage.out) yield { usage: norm.usage };
    } else {
      const norm = normalizeOpenAiCompletion(json || {});
      if (norm.text) yield { text: norm.text };
      if (norm.usage.in || norm.usage.out) yield { usage: norm.usage };
    }
    return;
  }
  if (upstreamType === 'anthropic') {
    let inTok = 0;
    let outTok = 0;
    for await (const ev of sseEvents(response)) {
      if (ev.data === '[DONE]') continue;
      let json;
      try { json = JSON.parse(ev.data); } catch (e) { continue; }
      if (ev.event === 'message_start' && json.message && json.message.usage) {
        inTok = json.message.usage.input_tokens || 0;
      } else if (ev.event === 'content_block_delta' && json.delta && json.delta.type === 'text_delta') {
        if (json.delta.text) yield { text: json.delta.text };
      } else if (ev.event === 'message_delta' && json.usage) {
        outTok = json.usage.output_tokens || 0;
      } else if (ev.event === 'message_stop') {
        if (inTok || outTok) yield { usage: { in: inTok, out: outTok } };
      }
    }
  } else {
    for await (const ev of sseEvents(response)) {
      if (ev.data === '[DONE]') continue;
      let json;
      try { json = JSON.parse(ev.data); } catch (e) { continue; }
      const delta = json.choices && json.choices[0] && json.choices[0].delta;
      if (delta && delta.content) yield { text: delta.content };
      if (json.usage) {
        yield { usage: { in: json.usage.prompt_tokens || 0, out: json.usage.completion_tokens || 0 } };
      }
    }
  }
}

// One provider call with OpenAI-style messages. Handles both upstream types.
// opts: {stream, temperature, top_p, maxTokens, stop, tools, toolChoice}
// Non-stream -> {ok, status, value:{text, usage, ...}, error, retryable}
// Stream     -> {ok, status, value: Response, error, retryable}
async function callProviderChat(provider, model, messages, opts) {
  const stream = !!opts.stream;
  if (provider.type === 'anthropic') {
    const converted = openAiMessagesToAnthropic(messages);
    const body = {
      model,
      messages: converted.messages,
      max_tokens: opts.maxTokens || 4096,
      stream,
    };
    if (converted.system) body.system = converted.system;
    if (opts.temperature !== undefined) body.temperature = opts.temperature;
    if (opts.top_p !== undefined) body.top_p = opts.top_p;
    if (opts.stop) body.stop_sequences = Array.isArray(opts.stop) ? opts.stop : [opts.stop];
    // Tools are never sent cross-protocol; the caller filters candidates.
    if (stream) {
      const r = await postUpstreamStream(provider, '/messages', body);
      return r;
    }
    const r = await postUpstream(provider, '/messages', body);
    if (!r.ok) return r;
    const norm = normalizeAnthropicMessage(r.value || {});
    return { ok: true, status: r.status, value: norm };
  }
  const body = { model, messages, stream };
  if (opts.temperature !== undefined) body.temperature = opts.temperature;
  if (opts.top_p !== undefined) body.top_p = opts.top_p;
  if (opts.maxTokens !== undefined) body.max_tokens = opts.maxTokens;
  if (opts.stop !== undefined) body.stop = opts.stop;
  if (opts.tools) body.tools = opts.tools;
  if (opts.toolChoice) body.tool_choice = opts.toolChoice;
  if (stream) {
    return postUpstreamStream(provider, '/chat/completions', body);
  }
  const r = await postUpstream(provider, '/chat/completions', body);
  if (!r.ok) return r;
  const norm = normalizeOpenAiCompletion(r.value || {});
  return { ok: true, status: r.status, value: norm };
}

// Shared pre-flight for /v1/* routes: resolve + filter candidates.
// Returns {candidates, alias} or sends the error response and returns null.
function prepareRoute(res, modelInput, clientProtocol, hasTools, errorShape) {
  const resolved = resolveCandidates(modelInput);
  if (!resolved.candidates.length) {
    if (errorShape === 'anthropic') {
      sendJson(res, 404, anthropicError('model not found: ' + modelInput, 'not_found_error'));
    } else {
      sendJson(res, 404, openAiError('model not found: ' + modelInput, 'invalid_request_error', 'model_not_found'));
    }
    writeUsageLog({
      client: clientProtocol, model: modelInput, alias: resolved.alias || null,
      status: 'error', error: 'model_not_found', attempts: [],
    });
    return null;
  }
  let candidates = resolved.candidates;
  // Cross-protocol tool translation is not supported in v1.
  if (hasTools) {
    const matching = candidates.filter((c) => {
      if (clientProtocol === 'openai' || clientProtocol === 'responses') {
        return c.provider.type === 'openai-compatible' || c.provider.type === 'ollama';
      }
      return c.provider.type === 'anthropic';
    });
    if (!matching.length) {
      const msg = 'Tool calls cannot be translated between OpenAI and Anthropic protocols in v1. Use a provider whose native protocol matches the client.';
      if (errorShape === 'anthropic') sendJson(res, 400, anthropicError(msg, 'invalid_request_error'));
      else sendJson(res, 400, openAiError(msg, 'invalid_request_error', 'tool_translation_unsupported'));
      writeUsageLog({
        client: clientProtocol, model: modelInput, alias: resolved.alias || null,
        status: 'error', error: 'tool_translation_unsupported', attempts: [],
      });
      return null;
    }
    candidates = matching;
  }
  const filtered = filterCandidates(candidates);
  if (!filtered.usable.length) {
    if (errorShape === 'anthropic') {
      sendJson(res, 503, anthropicError('all providers for this model are unavailable (cooling down or over budget)', 'overloaded_error'));
    } else {
      sendJson(res, 503, openAiError('all providers for this model are unavailable (cooling down or over budget)', 'server_error', 'all_providers_unavailable'));
    }
    writeUsageLog({
      client: clientProtocol, model: modelInput, alias: resolved.alias || null,
      status: 'error', error: 'all_providers_unavailable', attempts: [],
    });
    return null;
  }
  return { candidates: filtered.usable, alias: resolved.alias };
}

// ---------------------------------------------------------------------------
// POST /v1/chat/completions
// ---------------------------------------------------------------------------

async function handleChatCompletions(req, res, body) {
  const requestId = newRequestId();
  const t0 = Date.now();
  const modelInput = body.model;
  if (!modelInput || typeof modelInput !== 'string') {
    sendJson(res, 400, openAiError('model is required', 'invalid_request_error', 'missing_model'));
    return;
  }
  const hasTools = requestHasTools(body, body.messages);
  const route = prepareRoute(res, modelInput, 'openai', hasTools, 'openai');
  if (!route) return;

  const saver = applyTokenSaver(body.messages || [], settings.tokenSaver);
  const messages = saver.messages;
  const tokensSaved = saver.stats.estTokensSaved;
  const savedHeader = { 'x-onegate-tokens-saved': String(tokensSaved) };

  const opts = {
    stream: !!body.stream,
    temperature: body.temperature,
    top_p: body.top_p,
    maxTokens: body.max_tokens,
    stop: body.stop,
    tools: body.tools,
    toolChoice: body.tool_choice,
  };
  const estIn = estimateTokens(JSON.stringify(messages));

  if (!opts.stream) {
    const result = await attemptLoop(route.candidates, (provider, model) =>
      callProviderChat(provider, model, messages, opts));
    const latencyMs = Date.now() - t0;
    if (!result.ok) {
      sendJson(res, result.status || 502, openAiError(
        (result.error && result.error.message) || 'upstream error',
        'server_error', (result.error && result.error.code) || 'upstream_error'));
      writeUsageLog({
        id: requestId, client: 'openai', model: modelInput, alias: route.alias,
        tokensIn: estIn, tokensOut: 0, tokensSaved, tokensEstimated: true,
        latencyMs, status: 'error', error: result.error && result.error.message,
        attempts: result.attempts,
      });
      return;
    }
    const value = result.value;
    const usedUpstreamUsage = value.usage && (value.usage.in > 0 || value.usage.out > 0);
    const tokensIn = usedUpstreamUsage ? value.usage.in : estIn;
    const tokensOut = usedUpstreamUsage ? value.usage.out : estimateTokens(value.text || '');
    const usedProvider = providers.find((p) => p.id === result.attempts[result.attempts.length - 1].providerId);
    const completion = {
      id: 'chatcmpl-' + crypto.randomBytes(12).toString('hex'),
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: modelInput,
      choices: [{
        index: 0,
        message: Object.assign(
          { role: 'assistant', content: value.text || '' },
          value.toolCalls ? { tool_calls: value.toolCalls } : {}
        ),
        finish_reason: value.toolCalls ? 'tool_calls'
          : value.finishReason === 'end_turn' ? 'stop'
          : value.finishReason === 'max_tokens' ? 'length'
          : value.finishReason || 'stop',
      }],
      usage: { prompt_tokens: tokensIn, completion_tokens: tokensOut, total_tokens: tokensIn + tokensOut },
    };
    sendJson(res, 200, completion, savedHeader);
    writeUsageLog({
      id: requestId, client: 'openai', model: modelInput, alias: route.alias,
      providerId: usedProvider && usedProvider.id, providerName: usedProvider && usedProvider.name,
      tokensIn, tokensOut, tokensSaved, tokensEstimated: !usedUpstreamUsage,
      latencyMs, status: 'ok', attempts: result.attempts,
    });
    return;
  }

  // Streaming.
  const result = await attemptLoop(route.candidates, (provider, model) =>
    callProviderChat(provider, model, messages, opts));
  if (!result.ok) {
    sendJson(res, result.status || 502, openAiError(
      (result.error && result.error.message) || 'upstream error',
      'server_error', (result.error && result.error.code) || 'upstream_error'));
    writeUsageLog({
      id: requestId, client: 'openai', model: modelInput, alias: route.alias,
      tokensIn: estIn, tokensOut: 0, tokensSaved, tokensEstimated: true,
      latencyMs: Date.now() - t0, status: 'error', error: result.error && result.error.message,
      attempts: result.attempts,
    });
    return;
  }
  const usedAttempt = result.attempts[result.attempts.length - 1];
  const usedProvider = getProvider(usedAttempt.providerId);
  const upstreamType = usedProvider ? usedProvider.type : 'openai-compatible';
  const completionId = 'chatcmpl-' + crypto.randomBytes(12).toString('hex');
  const created = Math.floor(Date.now() / 1000);
  res.writeHead(200, Object.assign({
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  }, savedHeader));
  let fullText = '';
  let streamUsage = null;
  try {
    for await (const item of upstreamTextStream(result.value, upstreamType)) {
      if (item.text) {
        fullText += item.text;
        writeSse(res, {
          id: completionId, object: 'chat.completion.chunk', created, model: modelInput,
          choices: [{ index: 0, delta: { role: 'assistant', content: item.text }, finish_reason: null }],
        });
      } else if (item.usage) {
        streamUsage = item.usage;
      }
    }
  } catch (err) {
    console.error('[onegate] stream relay error: ' + err.message);
  }
  const tokensIn = streamUsage && streamUsage.in > 0 ? streamUsage.in : estIn;
  const tokensOut = streamUsage && streamUsage.out > 0 ? streamUsage.out : estimateTokens(fullText);
  writeSse(res, {
    id: completionId, object: 'chat.completion.chunk', created, model: modelInput,
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    usage: { prompt_tokens: tokensIn, completion_tokens: tokensOut, total_tokens: tokensIn + tokensOut },
  });
  res.write('data: [DONE]\n\n');
  res.end();
  writeUsageLog({
    id: requestId, client: 'openai', model: modelInput, alias: route.alias,
    providerId: usedProvider && usedProvider.id, providerName: usedProvider && usedProvider.name,
    tokensIn, tokensOut, tokensSaved, tokensEstimated: !streamUsage,
    latencyMs: Date.now() - t0, status: 'ok', attempts: result.attempts,
  });
}

// ---------------------------------------------------------------------------
// POST /v1/messages (Anthropic shape in and out)
// ---------------------------------------------------------------------------

async function handleMessages(req, res, body) {
  const requestId = newRequestId();
  const t0 = Date.now();
  const modelInput = body.model;
  if (!modelInput || typeof modelInput !== 'string') {
    sendJson(res, 400, anthropicError('model is required', 'invalid_request_error'));
    return;
  }
  const hasTools = requestHasTools(body, body.messages);
  const route = prepareRoute(res, modelInput, 'anthropic', hasTools, 'anthropic');
  if (!route) return;

  // Token saver runs on the OpenAI-shaped view, then converts back.
  const openAiView = anthropicMessagesToOpenAi(body.messages || [], body.system);
  const saver = applyTokenSaver(openAiView, settings.tokenSaver);
  const tokensSaved = saver.stats.estTokensSaved;
  const savedHeader = { 'x-onegate-tokens-saved': String(tokensSaved) };
  const converted = openAiMessagesToAnthropic(saver.messages);
  const messages = converted.messages;
  const system = converted.system;
  const maxTokens = body.max_tokens || 4096;
  const estIn = estimateTokens(JSON.stringify(messages) + String(system || ''));

  const opts = {
    stream: !!body.stream,
    temperature: body.temperature,
    top_p: body.top_p,
    maxTokens,
    stop: body.stop_sequences,
    tools: body.tools,
    toolChoice: body.tool_choice,
  };

  if (!opts.stream) {
    const result = await attemptLoop(route.candidates, async (provider, model) => {
      if (provider.type === 'anthropic') {
        const upstreamBody = {
          model, messages, max_tokens: maxTokens, stream: false,
        };
        if (system) upstreamBody.system = system;
        if (opts.temperature !== undefined) upstreamBody.temperature = opts.temperature;
        if (opts.top_p !== undefined) upstreamBody.top_p = opts.top_p;
        if (opts.stop) upstreamBody.stop_sequences = Array.isArray(opts.stop) ? opts.stop : [opts.stop];
        if (opts.tools) upstreamBody.tools = opts.tools;
        if (opts.toolChoice) upstreamBody.tool_choice = opts.toolChoice;
        const r = await postUpstream(provider, '/messages', upstreamBody);
        if (!r.ok) return r;
        return { ok: true, status: r.status, value: normalizeAnthropicMessage(r.value || {}) };
      }
      const r = await callProviderChat(provider, model, saver.messages, opts);
      return r;
    });
    const latencyMs = Date.now() - t0;
    if (!result.ok) {
      sendJson(res, result.status || 502, anthropicError(
        (result.error && result.error.message) || 'upstream error', 'api_error'));
      writeUsageLog({
        id: requestId, client: 'anthropic', model: modelInput, alias: route.alias,
        tokensIn: estIn, tokensOut: 0, tokensSaved, tokensEstimated: true,
        latencyMs, status: 'error', error: result.error && result.error.message,
        attempts: result.attempts,
      });
      return;
    }
    const value = result.value;
    const usedUpstreamUsage = value.usage && (value.usage.in > 0 || value.usage.out > 0);
    const tokensIn = usedUpstreamUsage ? value.usage.in : estIn;
    const tokensOut = usedUpstreamUsage ? value.usage.out : estimateTokens(value.text || '');
    const usedProvider = providers.find((p) => p.id === result.attempts[result.attempts.length - 1].providerId);
    const content = [{ type: 'text', text: value.text || '' }];
    if (value.toolUse && value.toolUse.length) content.push(...value.toolUse);
    if (value.toolCalls && value.toolCalls.length) {
      for (const tc of value.toolCalls) {
        let input = {};
        try { input = JSON.parse(tc.function && tc.function.arguments || '{}'); } catch (e) { input = {}; }
        content.push({ type: 'tool_use', id: tc.id, name: tc.function && tc.function.name, input });
      }
    }
    const stopReason = value.toolUse && value.toolUse.length ? 'tool_use'
      : value.toolCalls && value.toolCalls.length ? 'tool_use'
      : value.stopReason === 'max_tokens' || value.finishReason === 'length' ? 'max_tokens'
      : 'end_turn';
    sendJson(res, 200, {
      id: 'msg_' + crypto.randomBytes(12).toString('hex'),
      type: 'message',
      role: 'assistant',
      model: modelInput,
      content,
      stop_reason: stopReason,
      stop_sequence: null,
      usage: { input_tokens: tokensIn, output_tokens: tokensOut },
    }, savedHeader);
    writeUsageLog({
      id: requestId, client: 'anthropic', model: modelInput, alias: route.alias,
      providerId: usedProvider && usedProvider.id, providerName: usedProvider && usedProvider.name,
      tokensIn, tokensOut, tokensSaved, tokensEstimated: !usedUpstreamUsage,
      latencyMs, status: 'ok', attempts: result.attempts,
    });
    return;
  }

  // Streaming: synthesise Anthropic SSE events from either upstream type.
  const result = await attemptLoop(route.candidates, async (provider, model) => {
    if (provider.type === 'anthropic') {
      const upstreamBody = {
        model, messages, max_tokens: maxTokens, stream: true,
      };
      if (system) upstreamBody.system = system;
      if (opts.temperature !== undefined) upstreamBody.temperature = opts.temperature;
      if (opts.top_p !== undefined) upstreamBody.top_p = opts.top_p;
      if (opts.stop) upstreamBody.stop_sequences = Array.isArray(opts.stop) ? opts.stop : [opts.stop];
      if (opts.tools) upstreamBody.tools = opts.tools;
      if (opts.toolChoice) upstreamBody.tool_choice = opts.toolChoice;
      return postUpstreamStream(provider, '/messages', upstreamBody);
    }
    return callProviderChat(provider, model, saver.messages, opts);
  });
  if (!result.ok) {
    sendJson(res, result.status || 502, anthropicError(
      (result.error && result.error.message) || 'upstream error', 'api_error'));
    writeUsageLog({
      id: requestId, client: 'anthropic', model: modelInput, alias: route.alias,
      tokensIn: estIn, tokensOut: 0, tokensSaved, tokensEstimated: true,
      latencyMs: Date.now() - t0, status: 'error', error: result.error && result.error.message,
      attempts: result.attempts,
    });
    return;
  }
  const usedAttempt = result.attempts[result.attempts.length - 1];
  const usedProvider = getProvider(usedAttempt.providerId);
  const upstreamType = usedProvider ? usedProvider.type : 'openai-compatible';
  const messageId = 'msg_' + crypto.randomBytes(12).toString('hex');
  res.writeHead(200, Object.assign({
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  }, savedHeader));
  res.write('event: message_start\ndata: ' + JSON.stringify({
    type: 'message_start',
    message: {
      id: messageId, type: 'message', role: 'assistant', model: modelInput,
      content: [], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: estIn, output_tokens: 0 },
    },
  }) + '\n\n');
  res.write('event: content_block_start\ndata: ' + JSON.stringify({
    type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' },
  }) + '\n\n');
  let fullText = '';
  let streamUsage = null;
  try {
    for await (const item of upstreamTextStream(result.value, upstreamType)) {
      if (item.text) {
        fullText += item.text;
        res.write('event: content_block_delta\ndata: ' + JSON.stringify({
          type: 'content_block_delta', index: 0,
          delta: { type: 'text_delta', text: item.text },
        }) + '\n\n');
      } else if (item.usage) {
        streamUsage = item.usage;
      }
    }
  } catch (err) {
    console.error('[onegate] stream relay error: ' + err.message);
  }
  const tokensIn = streamUsage && streamUsage.in > 0 ? streamUsage.in : estIn;
  const tokensOut = streamUsage && streamUsage.out > 0 ? streamUsage.out : estimateTokens(fullText);
  res.write('event: content_block_stop\ndata: ' + JSON.stringify({ type: 'content_block_stop', index: 0 }) + '\n\n');
  res.write('event: message_delta\ndata: ' + JSON.stringify({
    type: 'message_delta',
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: { output_tokens: tokensOut },
  }) + '\n\n');
  res.write('event: message_stop\ndata: ' + JSON.stringify({ type: 'message_stop' }) + '\n\n');
  res.end();
  writeUsageLog({
    id: requestId, client: 'anthropic', model: modelInput, alias: route.alias,
    providerId: usedProvider && usedProvider.id, providerName: usedProvider && usedProvider.name,
    tokensIn, tokensOut, tokensSaved, tokensEstimated: !streamUsage,
    latencyMs: Date.now() - t0, status: 'ok', attempts: result.attempts,
  });
}

// ---------------------------------------------------------------------------
// POST /v1/responses (minimal text-only Responses API, for Codex)
// ---------------------------------------------------------------------------

// Normalise the Responses `input` into OpenAI-style chat messages.
function responsesInputToMessages(input) {
  if (typeof input === 'string') return [{ role: 'user', content: input }];
  if (!Array.isArray(input)) return [];
  const messages = [];
  for (const item of input) {
    if (!item) continue;
    if (item.type === 'message' && item.role) {
      messages.push({ role: item.role, content: anthropicContentToOpenAi(item.content) });
    } else if (item.role) {
      const content = Array.isArray(item.content)
        ? item.content.map((b) => {
          if (b && (b.type === 'input_text' || b.type === 'output_text')) return { type: 'text', text: b.text || '' };
          return b;
        })
        : item.content;
      messages.push({ role: item.role, content });
    }
  }
  return messages;
}

async function handleResponses(req, res, body) {
  const requestId = newRequestId();
  const t0 = Date.now();
  const modelInput = body.model;
  if (!modelInput || typeof modelInput !== 'string') {
    sendJson(res, 400, openAiError('model is required', 'invalid_request_error', 'missing_model'));
    return;
  }
  const messages = responsesInputToMessages(body.input);
  const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
  const route = prepareRoute(res, modelInput, 'responses', hasTools, 'openai');
  if (!route) return;

  const saver = applyTokenSaver(messages, settings.tokenSaver);
  const tokensSaved = saver.stats.estTokensSaved;
  const savedHeader = { 'x-onegate-tokens-saved': String(tokensSaved) };
  const estIn = estimateTokens(JSON.stringify(saver.messages));
  const opts = {
    stream: !!body.stream,
    maxTokens: body.max_output_tokens,
    temperature: body.temperature,
    top_p: body.top_p,
  };

  if (!opts.stream) {
    const result = await attemptLoop(route.candidates, (provider, model) =>
      callProviderChat(provider, model, saver.messages, opts));
    const latencyMs = Date.now() - t0;
    if (!result.ok) {
      sendJson(res, result.status || 502, openAiError(
        (result.error && result.error.message) || 'upstream error',
        'server_error', (result.error && result.error.code) || 'upstream_error'));
      writeUsageLog({
        id: requestId, client: 'responses', model: modelInput, alias: route.alias,
        tokensIn: estIn, tokensOut: 0, tokensSaved, tokensEstimated: true,
        latencyMs, status: 'error', error: result.error && result.error.message,
        attempts: result.attempts,
      });
      return;
    }
    const value = result.value;
    const usedUpstreamUsage = value.usage && (value.usage.in > 0 || value.usage.out > 0);
    const tokensIn = usedUpstreamUsage ? value.usage.in : estIn;
    const tokensOut = usedUpstreamUsage ? value.usage.out : estimateTokens(value.text || '');
    const usedProvider = providers.find((p) => p.id === result.attempts[result.attempts.length - 1].providerId);
    sendJson(res, 200, {
      id: 'resp_' + crypto.randomBytes(12).toString('hex'),
      object: 'response',
      status: 'completed',
      model: modelInput,
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: value.text || '' }] }],
      usage: { input_tokens: tokensIn, output_tokens: tokensOut, total_tokens: tokensIn + tokensOut },
    }, savedHeader);
    writeUsageLog({
      id: requestId, client: 'responses', model: modelInput, alias: route.alias,
      providerId: usedProvider && usedProvider.id, providerName: usedProvider && usedProvider.name,
      tokensIn, tokensOut, tokensSaved, tokensEstimated: !usedUpstreamUsage,
      latencyMs, status: 'ok', attempts: result.attempts,
    });
    return;
  }

  // Streaming Responses events.
  const result = await attemptLoop(route.candidates, (provider, model) =>
    callProviderChat(provider, model, saver.messages, opts));
  if (!result.ok) {
    sendJson(res, result.status || 502, openAiError(
      (result.error && result.error.message) || 'upstream error',
      'server_error', (result.error && result.error.code) || 'upstream_error'));
    writeUsageLog({
      id: requestId, client: 'responses', model: modelInput, alias: route.alias,
      tokensIn: estIn, tokensOut: 0, tokensSaved, tokensEstimated: true,
      latencyMs: Date.now() - t0, status: 'error', error: result.error && result.error.message,
      attempts: result.attempts,
    });
    return;
  }
  const usedAttempt = result.attempts[result.attempts.length - 1];
  const usedProvider = getProvider(usedAttempt.providerId);
  const upstreamType = usedProvider ? usedProvider.type : 'openai-compatible';
  const responseId = 'resp_' + crypto.randomBytes(12).toString('hex');
  res.writeHead(200, Object.assign({
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  }, savedHeader));
  writeSse(res, {
    type: 'response.created',
    response: { id: responseId, object: 'response', status: 'in_progress', model: modelInput, output: [] },
  });
  let fullText = '';
  let streamUsage = null;
  try {
    for await (const item of upstreamTextStream(result.value, upstreamType)) {
      if (item.text) {
        fullText += item.text;
        writeSse(res, { type: 'response.output_text.delta', delta: item.text });
      } else if (item.usage) {
        streamUsage = item.usage;
      }
    }
  } catch (err) {
    console.error('[onegate] stream relay error: ' + err.message);
  }
  const tokensIn = streamUsage && streamUsage.in > 0 ? streamUsage.in : estIn;
  const tokensOut = streamUsage && streamUsage.out > 0 ? streamUsage.out : estimateTokens(fullText);
  const fullResponse = {
    id: responseId,
    object: 'response',
    status: 'completed',
    model: modelInput,
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: fullText }] }],
    usage: { input_tokens: tokensIn, output_tokens: tokensOut, total_tokens: tokensIn + tokensOut },
  };
  writeSse(res, { type: 'response.completed', response: fullResponse });
  res.write('data: [DONE]\n\n');
  res.end();
  writeUsageLog({
    id: requestId, client: 'responses', model: modelInput, alias: route.alias,
    providerId: usedProvider && usedProvider.id, providerName: usedProvider && usedProvider.name,
    tokensIn, tokensOut, tokensSaved, tokensEstimated: !streamUsage,
    latencyMs: Date.now() - t0, status: 'ok', attempts: result.attempts,
  });
}

// ---------------------------------------------------------------------------
// GET /v1/models — one entry per distinct model id across enabled providers
// ---------------------------------------------------------------------------

function handleListModels(req, res) {
  const seen = new Map();
  for (const p of sortedProviders(providers.filter((x) => x.enabled))) {
    for (const m of p.models || []) {
      if (!seen.has(m.id)) {
        seen.set(m.id, {
          id: m.id,
          object: 'model',
          created: Math.floor(Date.now() / 1000),
          owned_by: p.name || p.id,
        });
      }
    }
  }
  sendJson(res, 200, { object: 'list', data: [...seen.values()] });
}

// ---------------------------------------------------------------------------
// Dashboard REST API (/api/*, auth required except POST /api/login)
// ---------------------------------------------------------------------------

function isCooling(provider) {
  return !!(provider.cooldownUntil && new Date(provider.cooldownUntil).getTime() > Date.now());
}

function dayKey(ts) {
  return new Date(ts).toISOString().slice(0, 10); // YYYY-MM-DD (UTC)
}

function handleApiStatus(req, res) {
  const today = dayKey(Date.now());
  let requestsToday = 0;
  let tokensToday = 0;
  let costTodayUsd = 0;
  let tokensSavedToday = 0;
  for (const e of readUsageLines()) {
    if (e.ts && dayKey(e.ts) === today) {
      requestsToday++;
      tokensToday += (e.tokensIn || 0) + (e.tokensOut || 0);
      if (typeof e.costUsd === 'number') costTodayUsd += e.costUsd;
      tokensSavedToday += e.tokensSaved || 0;
    }
  }
  const enabled = providers.filter((p) => p.enabled);
  sendJson(res, 200, {
    version: VERSION,
    gatewayUrl: 'http://' + (req.headers.host || ('localhost:' + PORT)),
    uptimeSec: Math.floor((Date.now() - STARTED_AT) / 1000),
    providers: {
      total: providers.length,
      enabled: enabled.length,
      healthy: enabled.filter((p) => !isCooling(p)).length,
    },
    requestsToday,
    tokensToday,
    costTodayUsd: Math.round(costTodayUsd * 1e6) / 1e6,
    tokensSavedToday,
  });
}

function slugify(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'provider';
}

function normalizeModelInput(m) {
  if (typeof m === 'string') return { id: m, context: null, free: false, source: 'manual' };
  if (m && typeof m.id === 'string') {
    return {
      id: m.id,
      context: typeof m.context === 'number' ? m.context : null,
      free: !!m.free,
      source: m.source === 'discovered' ? 'discovered' : 'manual',
    };
  }
  return null;
}

function createProvider(body) {
  if (!body || typeof body.name !== 'string' || !body.name.trim()) {
    return { error: 'name is required' };
  }
  const type = body.type || 'openai-compatible';
  if (!['openai-compatible', 'anthropic', 'ollama'].includes(type)) {
    return { error: 'type must be openai-compatible, anthropic or ollama' };
  }
  if (!body.baseUrl || typeof body.baseUrl !== 'string') {
    return { error: 'baseUrl is required' };
  }
  let id = slugify(body.name);
  if (getProvider(id)) id = id + '-' + crypto.randomBytes(3).toString('hex');
  const provider = {
    id,
    name: body.name.trim(),
    type,
    baseUrl: body.baseUrl.replace(/\/+$/, ''),
    apiKey: typeof body.apiKey === 'string' ? body.apiKey : '',
    models: Array.isArray(body.models) ? body.models.map(normalizeModelInput).filter(Boolean) : [],
    enabled: body.enabled !== false,
    priority: typeof body.priority === 'number' ? body.priority : 99,
    timeoutMs: typeof body.timeoutMs === 'number' ? body.timeoutMs : 60000,
    monthlyBudgetUsd: body.monthlyBudgetUsd != null ? body.monthlyBudgetUsd : null,
    discoveredAt: null,
    lastError: null,
    consecutiveFailures: 0,
    cooldownUntil: null,
    latencyEmaMs: null,
  };
  providers.push(provider);
  saveProviders();
  return { provider };
}

function updateProvider(provider, body) {
  if (typeof body.name === 'string' && body.name.trim()) provider.name = body.name.trim();
  if (body.type && ['openai-compatible', 'anthropic', 'ollama'].includes(body.type)) provider.type = body.type;
  if (typeof body.baseUrl === 'string' && body.baseUrl.trim()) provider.baseUrl = body.baseUrl.replace(/\/+$/, '');
  if (typeof body.apiKey === 'string') provider.apiKey = body.apiKey;
  if (typeof body.enabled === 'boolean') provider.enabled = body.enabled;
  if (typeof body.priority === 'number') provider.priority = body.priority;
  if (typeof body.timeoutMs === 'number') provider.timeoutMs = body.timeoutMs;
  if ('monthlyBudgetUsd' in body) provider.monthlyBudgetUsd = body.monthlyBudgetUsd;
  if (Array.isArray(body.models)) {
    provider.models = body.models.map(normalizeModelInput).filter(Boolean);
  }
  saveProviders();
  return provider;
}

// GET {baseUrl}/models with the provider key; returns {ok, models, error, status}.
async function fetchUpstreamModels(provider) {
  const timeoutMs = Math.min(provider.timeoutMs || 60000, 30000);
  let res;
  try {
    res = await fetch(joinUrl(provider.baseUrl, '/models'), {
      method: 'GET',
      headers: upstreamHeaders(provider),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    return { ok: false, error: 'network error: ' + (err && err.message || err) };
  }
  if (!res.ok) {
    return { ok: false, status: res.status, error: 'upstream returned HTTP ' + res.status };
  }
  let json;
  try {
    json = await res.json();
  } catch (e) {
    return { ok: false, error: 'upstream returned invalid JSON' };
  }
  const data = Array.isArray(json) ? json : json.data;
  if (!Array.isArray(data)) return { ok: false, error: 'unexpected /models response shape' };
  return {
    ok: true,
    models: data
      .filter((m) => m && typeof m.id === 'string')
      .map((m) => ({
        id: m.id,
        context: typeof m.context_length === 'number' ? m.context_length
          : typeof m.context === 'number' ? m.context : null,
        free: typeof m.id === 'string' && m.id.endsWith(':free'),
        source: 'discovered',
      })),
  };
}

async function handleApiProvidersTest(req, res, provider) {
  const t0 = Date.now();
  const fetched = await fetchUpstreamModels(provider);
  const latencyMs = Date.now() - t0;
  if (fetched.ok) {
    sendJson(res, 200, { ok: true, latencyMs, modelCount: fetched.models.length });
    return;
  }
  // Anthropic has no /models endpoint: a 404 means the endpoint is reachable.
  if (provider.type === 'anthropic' && fetched.status === 404) {
    sendJson(res, 200, {
      ok: true,
      latencyMs,
      modelCount: 0,
      note: 'Anthropic has no /models endpoint; add models manually',
    });
    return;
  }
  sendJson(res, 200, { ok: false, latencyMs, modelCount: 0, error: fetched.error });
}

async function handleApiProvidersDiscover(req, res, provider) {
  const fetched = await fetchUpstreamModels(provider);
  if (!fetched.ok) {
    if (provider.type === 'anthropic' && fetched.status === 404) {
      sendJson(res, 200, {
        ok: false,
        models: [],
        count: 0,
        error: 'Anthropic has no /models endpoint; add models manually',
      });
      return;
    }
    sendJson(res, 200, { ok: false, models: [], count: 0, error: fetched.error });
    return;
  }
  const manual = (provider.models || []).filter((m) => m.source === 'manual');
  provider.models = [...manual, ...fetched.models];
  provider.discoveredAt = new Date().toISOString();
  saveProviders();
  sendJson(res, 200, { ok: true, models: provider.models, count: fetched.models.length });
}

function handleApiModels(req, res) {
  const out = [];
  for (const p of sortedProviders(providers.filter((x) => x.enabled))) {
    for (const m of p.models || []) {
      const price = priceFor(m.id);
      const free = m.id.endsWith(':free') || p.type === 'ollama' ||
        (price != null && price.input === 0 && price.output === 0);
      out.push({
        id: m.id,
        providerId: p.id,
        providerName: p.name,
        type: p.type,
        free: !!free,
        context: m.context != null ? m.context : null,
      });
    }
  }
  sendJson(res, 200, { models: out });
}

function rangeDays(range) {
  if (range === '7d') return 7;
  if (range === '30d') return 30;
  return 1; // today
}

function handleApiUsage(req, res, query) {
  const range = ['today', '7d', '30d'].includes(query.get('range')) ? query.get('range') : 'today';
  const days = rangeDays(range);
  const now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (days - 1)));
  const startKey = start.toISOString().slice(0, 10);

  const entries = readUsageLines().filter((e) => e.ts && dayKey(e.ts) >= startKey);
  const totals = { requests: 0, tokensIn: 0, tokensOut: 0, costUsd: 0, tokensSaved: 0 };
  const byProviderMap = new Map();
  const byModelMap = new Map();
  const dailyMap = new Map();
  for (let i = 0; i < days; i++) {
    const d = new Date(start.getTime() + i * 86400000).toISOString().slice(0, 10);
    dailyMap.set(d, { date: d, requests: 0, tokens: 0, costUsd: 0 });
  }
  for (const e of entries) {
    totals.requests++;
    totals.tokensIn += e.tokensIn || 0;
    totals.tokensOut += e.tokensOut || 0;
    if (typeof e.costUsd === 'number') totals.costUsd += e.costUsd;
    totals.tokensSaved += e.tokensSaved || 0;
    const pKey = e.providerId || 'unknown';
    const pAgg = byProviderMap.get(pKey) || {
      providerId: pKey, name: e.providerName || pKey, requests: 0, tokens: 0, costUsd: 0,
    };
    pAgg.requests++;
    pAgg.tokens += (e.tokensIn || 0) + (e.tokensOut || 0);
    if (typeof e.costUsd === 'number') pAgg.costUsd += e.costUsd;
    byProviderMap.set(pKey, pAgg);
    const mKey = (e.providerId || 'unknown') + '\n' + (e.model || 'unknown');
    const mAgg = byModelMap.get(mKey) || {
      model: e.model || 'unknown', providerId: e.providerId || 'unknown', requests: 0, tokens: 0, costUsd: 0,
    };
    mAgg.requests++;
    mAgg.tokens += (e.tokensIn || 0) + (e.tokensOut || 0);
    if (typeof e.costUsd === 'number') mAgg.costUsd += e.costUsd;
    byModelMap.set(mKey, mAgg);
    const day = dailyMap.get(dayKey(e.ts));
    if (day) {
      day.requests++;
      day.tokens += (e.tokensIn || 0) + (e.tokensOut || 0);
      if (typeof e.costUsd === 'number') day.costUsd += e.costUsd;
    }
  }
  const roundCost = (n) => Math.round(n * 1e6) / 1e6;
  totals.costUsd = roundCost(totals.costUsd);
  const byProvider = [...byProviderMap.values()].map((x) => Object.assign({}, x, { costUsd: roundCost(x.costUsd) }));
  const byModel = [...byModelMap.values()].map((x) => Object.assign({}, x, { costUsd: roundCost(x.costUsd) }));
  const daily = [...dailyMap.values()].map((x) => Object.assign({}, x, { costUsd: roundCost(x.costUsd) }));
  sendJson(res, 200, { range, totals, byProvider, byModel, daily });
}

function handleApiUsageLog(req, res, query) {
  const limit = Math.max(1, Math.min(500, Number(query.get('limit') || 100) || 100));
  const offset = Math.max(0, Number(query.get('offset') || 0) || 0);
  const entries = readUsageLines().reverse(); // newest first
  sendJson(res, 200, { entries: entries.slice(offset, offset + limit), total: entries.length });
}

async function handleApi(req, res, pathname, query, method) {
  // POST /api/login is the only unauthenticated /api route.
  if (pathname === '/api/login') {
    if (method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' });
      return;
    }
    const body = await readJsonBody(req);
    if (body && body.key && body.key === gatewayKey) {
      sendJson(res, 200, { ok: true });
    } else {
      sendJson(res, 401, { error: 'invalid key' });
    }
    return;
  }

  if (!authOk(req)) {
    sendJson(res, 401, openAiError('invalid gateway key', 'authentication_error', 'invalid_api_key'));
    return;
  }

  if (pathname === '/api/status' && method === 'GET') return handleApiStatus(req, res);
  if (pathname === '/api/freetier' && method === 'GET') return sendJson(res, 200, { options: FREETIER });

  if (pathname === '/api/providers') {
    if (method === 'GET') return sendJson(res, 200, { providers: providers.map(maskProvider) });
    if (method === 'POST') {
      const body = await readJsonBody(req);
      const created = createProvider(body);
      if (created.error) {
        sendJson(res, 400, openAiError(created.error, 'invalid_request_error', 'invalid_provider'));
        return;
      }
      sendJson(res, 201, maskProvider(created.provider));
      return;
    }
  }

  const providerMatch = pathname.match(/^\/api\/providers\/([^/]+)(?:\/(test|discover))?$/);
  if (providerMatch) {
    const provider = getProvider(decodeURIComponent(providerMatch[1]));
    if (!provider) {
      sendJson(res, 404, openAiError('provider not found', 'invalid_request_error', 'provider_not_found'));
      return;
    }
    const action = providerMatch[2];
    if (action === 'test' && method === 'POST') return handleApiProvidersTest(req, res, provider);
    if (action === 'discover' && method === 'POST') return handleApiProvidersDiscover(req, res, provider);
    if (!action && method === 'PUT') {
      const body = await readJsonBody(req);
      sendJson(res, 200, maskProvider(updateProvider(provider, body)));
      return;
    }
    if (!action && method === 'DELETE') {
      providers = providers.filter((p) => p.id !== provider.id);
      saveProviders();
      sendJson(res, 200, { ok: true });
      return;
    }
    sendJson(res, 405, openAiError('method not allowed', 'invalid_request_error', 'method_not_allowed'));
    return;
  }

  if (pathname === '/api/models' && method === 'GET') return handleApiModels(req, res);
  if (pathname === '/api/usage' && method === 'GET') return handleApiUsage(req, res, query);
  if (pathname === '/api/usage/log' && method === 'GET') return handleApiUsageLog(req, res, query);

  if (pathname === '/api/settings') {
    if (method === 'GET') return sendJson(res, 200, settings);
    if (method === 'PUT') {
      const body = await readJsonBody(req);
      if (body.tokenSaver) {
        settings.tokenSaver = Object.assign({}, settings.tokenSaver, body.tokenSaver);
      }
      if (body.aliases) settings.aliases = body.aliases;
      if (body.budgets) settings.budgets = body.budgets;
      saveSettings();
      sendJson(res, 200, settings);
      return;
    }
  }

  sendJson(res, 404, openAiError('not found', 'invalid_request_error', 'not_found'));
}

// ---------------------------------------------------------------------------
// Static files (public/, no auth) + main router
// ---------------------------------------------------------------------------

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  rel = decodeURIComponent(rel);
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep) && file !== PUBLIC_DIR) {
    sendJson(res, 403, openAiError('forbidden', 'invalid_request_error', 'forbidden'));
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      sendJson(res, 404, openAiError('not found', 'invalid_request_error', 'not_found'));
      return;
    }
    res.writeHead(200, {
      'content-type': CONTENT_TYPES[path.extname(file)] || 'application/octet-stream',
      'content-length': data.length,
    });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;
    const method = req.method;

    if (pathname === '/healthz' && method === 'GET') {
      sendJson(res, 200, {
        status: 'ok',
        version: VERSION,
        uptimeSec: Math.floor((Date.now() - STARTED_AT) / 1000),
      });
      return;
    }

    if (pathname.startsWith('/api/')) {
      await handleApi(req, res, pathname, url.searchParams, method);
      return;
    }

    if (pathname.startsWith('/v1/')) {
      if (!authOk(req)) {
        sendJson(res, 401, openAiError('invalid gateway key', 'authentication_error', 'invalid_api_key'));
        return;
      }
      if (pathname === '/v1/models' && method === 'GET') return handleListModels(req, res);
      if (pathname === '/v1/chat/completions' && method === 'POST') {
        const body = await readJsonBody(req);
        return handleChatCompletions(req, res, body);
      }
      if (pathname === '/v1/messages' && method === 'POST') {
        const body = await readJsonBody(req);
        return handleMessages(req, res, body);
      }
      if (pathname === '/v1/responses' && method === 'POST') {
        const body = await readJsonBody(req);
        return handleResponses(req, res, body);
      }
      sendJson(res, 404, openAiError('not found', 'invalid_request_error', 'not_found'));
      return;
    }

    if (method === 'GET') return serveStatic(req, res, pathname);
    sendJson(res, 404, openAiError('not found', 'invalid_request_error', 'not_found'));
  } catch (err) {
    console.error('[onegate] request error: ' + (err && err.stack || err));
    if (!res.headersSent) {
      const status = (err && err.status) || 500;
      sendJson(res, status, openAiError(
        (err && err.message) || 'internal server error',
        'server_error', status === 400 ? 'invalid_request_error' : 'internal_error'));
    } else {
      res.end();
    }
  }
});

server.listen(PORT, HOST, () => {
  console.log('[onegate] OneGate v' + VERSION + ' listening on http://' + HOST + ':' + PORT);
  console.log('[onegate] data dir: ' + DATA_DIR);
});
