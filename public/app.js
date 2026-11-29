/* OneGate dashboard — vanilla JS, no framework, no external assets.
   All API paths and shapes follow API-CONTRACT.md exactly. */
"use strict";

const STORAGE_KEY = "onegate-key";
const $ = (sel, root) => (root || document).querySelector(sel);
const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

/* ------------------------------------------------------------------ */
/* Provider presets — base URLs exactly as verified in RESEARCH.md.    */
/* ------------------------------------------------------------------ */
const PRESETS = [
  { id: "openai", name: "OpenAI", type: "openai-compatible", baseUrl: "https://api.openai.com/v1", keyEnv: "OPENAI_API_KEY", docsUrl: "https://platform.openai.com/docs", notes: "" },
  { id: "anthropic", name: "Anthropic", type: "anthropic", baseUrl: "https://api.anthropic.com/v1", keyEnv: "ANTHROPIC_API_KEY", docsUrl: "https://docs.anthropic.com/", notes: "Anthropic has no /models endpoint — add models manually." },
  { id: "openrouter", name: "OpenRouter", type: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1", keyEnv: "OPENROUTER_API_KEY", docsUrl: "https://openrouter.ai/docs", notes: "Free models end in :free; 20 req/min, 50–1,000 req/day." },
  { id: "gemini", name: "Google AI Studio (Gemini)", type: "openai-compatible", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/", keyEnv: "GEMINI_API_KEY", docsUrl: "https://aistudio.google.com/", notes: "OpenAI-compatible layer is beta; model discovery may need manual entry." },
  { id: "deepseek", name: "DeepSeek", type: "openai-compatible", baseUrl: "https://api.deepseek.com/v1", keyEnv: "DEEPSEEK_API_KEY", docsUrl: "https://platform.deepseek.com/", notes: "Very low cost; off-peak discounts exist." },
  { id: "groq", name: "Groq", type: "openai-compatible", baseUrl: "https://api.groq.com/openai/v1", keyEnv: "GROQ_API_KEY", docsUrl: "https://console.groq.com/docs", notes: "Generous free tier; very fast inference." },
  { id: "together", name: "Together", type: "openai-compatible", baseUrl: "https://api.together.xyz/v1", keyEnv: "TOGETHER_API_KEY", docsUrl: "https://docs.together.ai/", notes: "" },
  { id: "xai", name: "xAI", type: "openai-compatible", baseUrl: "https://api.x.ai/v1", keyEnv: "XAI_API_KEY", docsUrl: "https://docs.x.ai/", notes: "" },
  { id: "mistral", name: "Mistral", type: "openai-compatible", baseUrl: "https://api.mistral.ai/v1", keyEnv: "MISTRAL_API_KEY", docsUrl: "https://docs.mistral.ai/", notes: "" },
  { id: "ollama", name: "Ollama (local)", type: "ollama", baseUrl: "http://localhost:11434/v1", keyEnv: "", docsUrl: "https://ollama.com/", notes: "Free forever, runs on your own hardware. No key needed." },
  { id: "huggingface", name: "Hugging Face Inference", type: "openai-compatible", baseUrl: "https://router.huggingface.co/v1", keyEnv: "HF_TOKEN", docsUrl: "https://huggingface.co/docs/inference-providers", notes: "Free credits for new accounts; HF token needs Inference Providers permission." },
];

const state = {
  key: localStorage.getItem(STORAGE_KEY) || "",
  status: null,       // GET /api/status
  providers: [],      // GET /api/providers
  models: [],         // GET /api/models
  settings: null,     // GET /api/settings
  freetier: [],       // GET /api/freetier
  usage30d: null,     // GET /api/usage?range=30d (for budget pill)
};

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */
function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function fmtNum(n) {
  if (n == null) return "—";
  return Number(n).toLocaleString("en-US");
}
function fmtMoney(n) {
  if (n == null) return "—";
  return "$" + Number(n).toFixed(4);
}
function fmtDate(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  return isNaN(d) ? esc(iso) : d.toLocaleString();
}
function fmtDay(dateStr) {
  const d = new Date(dateStr + "T12:00:00");
  return isNaN(d) ? dateStr : d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
function toast(msg, kind) {
  const area = $("#toast-area");
  const el = document.createElement("div");
  el.className = "toast" + (kind ? " " + kind : "");
  el.textContent = msg;
  area.appendChild(el);
  setTimeout(() => el.remove(), 4000);
}
async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    toast((label || "Copied") + " to clipboard.", "success");
  } catch (e) {
    // Fallback for non-secure contexts.
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); toast((label || "Copied") + " to clipboard.", "success"); }
    catch (err) { toast("Copy failed — select the text manually.", "error"); }
    ta.remove();
  }
}
function gatewayUrl() {
  return (state.status && state.status.gatewayUrl) || location.origin;
}

/* ------------------------------------------------------------------ */
/* API client — Authorization: Bearer on every call; 401 → login.      */
/* ------------------------------------------------------------------ */
async function api(path, options) {
  const opts = Object.assign({ headers: {} }, options || {});
  opts.headers["Authorization"] = "Bearer " + state.key;
  if (opts.body && typeof opts.body === "object") {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(opts.body);
  }
  let res;
  try {
    res = await fetch(path, opts);
  } catch (e) {
    throw new Error("Could not reach the gateway (" + e.message + "). Is the server running?");
  }
  if (res.status === 401) {
    showLogin();
    throw new Error("Signed out — please sign in again.");
  }
  let data = null;
  const text = await res.text();
  if (text) {
    try { data = JSON.parse(text); } catch (e) { data = { raw: text }; }
  }
  if (!res.ok) {
    const msg = (data && data.error && data.error.message) || (data && data.error) || ("Request failed (" + res.status + ")");
    throw new Error(msg);
  }
  return data;
}

/* ------------------------------------------------------------------ */
/* Login                                                               */
/* ------------------------------------------------------------------ */
function showLogin() {
  $("#app").hidden = true;
  $("#login-overlay").hidden = false;
  const input = $("#login-key");
  if (input) input.focus();
}
function showApp() {
  $("#login-overlay").hidden = true;
  $("#app").hidden = false;
}

async function tryLogin(key) {
  state.key = key;
  const res = await fetch("/api/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key }),
  });
  if (!res.ok) throw new Error("invalid key");
  localStorage.setItem(STORAGE_KEY, key);
  return true;
}

async function init() {
  $("#login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const key = $("#login-key").value.trim();
    if (!key) return;
    const btn = e.target.querySelector("button[type=submit]");
    btn.disabled = true;
    try {
      await tryLogin(key);
      $("#login-error").hidden = true;
      showApp();
      await loadShared();
      render();
    } catch (err) {
      $("#login-error").hidden = false;
    } finally {
      btn.disabled = false;
    }
  });
  $("#logout-btn").addEventListener("click", () => {
    localStorage.removeItem(STORAGE_KEY);
    state.key = "";
    state.status = null;
    showLogin();
  });
  $("#menu-btn").addEventListener("click", () => $("#sidebar").classList.toggle("open"));
  $$(".nav-link").forEach((a) => a.addEventListener("click", () => $("#sidebar").classList.remove("open")));

  // Modal wiring (provider form).
  $("#provider-modal-close").addEventListener("click", closeProviderModal);
  $("#pf-cancel").addEventListener("click", closeProviderModal);
  $("#provider-modal").addEventListener("click", (e) => { if (e.target.id === "provider-modal") closeProviderModal(); });
  $("#pf-preset").addEventListener("change", applyPreset);
  $("#provider-form").addEventListener("submit", saveProvider);
  $("#pf-test").addEventListener("click", testProviderForm);

  // Service worker (PWA shell cache).
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }

  window.addEventListener("hashchange", render);

  if (!state.key) { showLogin(); return; }
  try {
    await loadShared();
    showApp();
    render();
  } catch (err) {
    // 401 already re-shows the login overlay via api(); other errors too.
    if (err.message.indexOf("Signed out") === -1) toast(err.message, "error");
    showLogin();
  }
}

async function loadShared() {
  state.status = await api("/api/status");
  state.providers = (await api("/api/providers")).providers || [];
  state.models = (await api("/api/models")).models || [];
  state.settings = await api("/api/settings");
  state.freetier = (await api("/api/freetier")).options || [];
  try { state.usage30d = await api("/api/usage?range=30d"); } catch (e) { state.usage30d = null; }
  $("#version-label").textContent = "AI gateway · v" + (state.status.version || "?");
  $("#footer-version").textContent = "v" + (state.status.version || "?");
  $("#gateway-url-label").textContent = gatewayUrl();
}

/* ------------------------------------------------------------------ */
/* Routing                                                              */
/* ------------------------------------------------------------------ */
const TITLES = {
  overview: "Overview", providers: "Providers", models: "Models",
  usage: "Usage", freetier: "Free Tier", settings: "Settings", guides: "Guides",
};
function currentRoute() {
  const h = location.hash.replace(/^#\/?/, "");
  return TITLES[h] ? h : "overview";
}
function render() {
  const route = currentRoute();
  $$(".nav-link").forEach((a) => a.classList.toggle("active", a.dataset.route === route));
  $("#page-title").textContent = TITLES[route];
  const content = $("#content");
  const pages = {
    overview: renderOverview, providers: renderProviders, models: renderModels,
    usage: renderUsage, freetier: renderFreeTier, settings: renderSettings, guides: renderGuides,
  };
  content.innerHTML = "";
  pages[route](content).catch((err) => {
    content.innerHTML = '<div class="card"><h2>Something went wrong</h2><p class="error-text">' +
      esc(err.message) + '</p><p class="muted">Try refreshing the page.</p></div>';
  });
  updateHealthDot();
}
function updateHealthDot() {
  const dot = $("#health-dot"), text = $("#health-text");
  if (!state.status) { dot.className = "health-dot warn"; text.textContent = "Not connected"; return; }
  const p = state.status.providers || {};
  if (p.healthy === 0 && p.enabled > 0) { dot.className = "health-dot down"; text.textContent = "No healthy providers"; }
  else if (p.healthy < p.enabled) { dot.className = "health-dot warn"; text.textContent = "Some providers down"; }
  else { dot.className = "health-dot"; text.textContent = "Gateway up"; }
}
function moneyOrDash(v) { return v == null ? "—" : fmtMoney(v); }

/* ------------------------------------------------------------------ */
/* Provider status                                                     */
/* ------------------------------------------------------------------ */
function providerStatus(p) {
  if (!p.enabled) return { label: "Disabled", cls: "pill-disabled" };
  if (p.cooldownUntil && new Date(p.cooldownUntil) > new Date()) return { label: "Cooling down", cls: "pill-cooling" };
  if (p.monthlyBudgetUsd != null && state.usage30d) {
    const row = (state.usage30d.byProvider || []).find((b) => b.providerId === p.id);
    if (row && row.costUsd != null && row.costUsd >= p.monthlyBudgetUsd) return { label: "Budget reached", cls: "pill-budget" };
  }
  if ((p.consecutiveFailures || 0) > 0 || p.lastError) return { label: "Degraded", cls: "pill-degraded" };
  return { label: "Healthy", cls: "pill-healthy" };
}
function typeLabel(t) {
  return t === "anthropic" ? "Anthropic" : t === "ollama" ? "Ollama (local)" : "OpenAI-compatible";
}

/* ------------------------------------------------------------------ */
/* Overview                                                            */
/* ------------------------------------------------------------------ */
async function renderOverview(content) {
  const s = state.status;
  const log = await api("/api/usage/log?limit=10&offset=0");
  const entries = log.entries || [];
  const fallbacks = entries.filter((e) => e.fallbackUsed);

  content.innerHTML =
    '<div class="grid grid-cards">' +
      statCard("Providers healthy", (s.providers.healthy || 0) + " / " + (s.providers.total || 0), (s.providers.enabled || 0) + " enabled") +
      statCard("Requests today", fmtNum(s.requestsToday), "all clients") +
      statCard("Tokens today", fmtNum(s.tokensToday), "in + out") +
      statCard("Est. cost today", moneyOrDash(s.costTodayUsd), "prices are estimates") +
      statCard("Tokens saved today", fmtNum(s.tokensSavedToday), "by the token saver · estimate (chars ÷ 4)") +
    "</div>" +

    '<div class="section"><div class="section-head"><h2>Recent requests</h2>' +
    '<a class="btn btn-small" href="#/usage">See all usage</a></div>' +
    '<div class="card"><div class="table-wrap">' + requestsTable(entries) + "</div></div></div>" +

    '<div class="section"><h2>Fallback events</h2>' +
    '<div class="card">' +
    (fallbacks.length === 0
      ? '<p class="muted">No fallbacks in the recent requests — every request was served by the first provider tried.</p>'
      : '<p class="muted">A fallback means the first provider failed (rate limit, error or timeout) and the gateway retried with the next one.</p><div class="table-wrap">' + requestsTable(fallbacks) + "</div>") +
    "</div></div>" +

    '<div class="section"><div class="card"><h3>How OneGate works</h3>' +
    '<p class="muted">Clients talk to this gateway with one key and one address. The gateway picks the best provider for each model, retries the next provider if one fails, and trims wasted prompt tokens before sending anything upstream. Add providers on the <a href="#/providers">Providers</a> page, then copy a ready-made setup from <a href="#/guides">Guides</a>.</p></div></div>';
}

function statCard(label, value, sub) {
  return '<div class="card"><div class="stat-label">' + esc(label) + '</div>' +
    '<div class="stat-value">' + esc(value) + '</div>' +
    '<div class="stat-sub">' + esc(sub || "") + "</div></div>";
}

function requestsTable(entries) {
  if (!entries.length) return '<p class="empty">No requests yet.</p>';
  let rows = entries.map((e) => {
    const cost = e.costUsd == null ? "—" : fmtMoney(e.costUsd);
    const toks = fmtNum((e.tokensIn || 0) + (e.tokensOut || 0));
    const saved = e.tokensSaved ? fmtNum(e.tokensSaved) : "—";
    const fb = e.fallbackUsed ? ' <span class="pill pill-fallback">Fallback</span>' : "";
    const status = e.status === "ok"
      ? '<span class="pill pill-healthy">OK</span>'
      : '<span class="pill pill-budget">' + esc(e.status || "error") + "</span>";
    return "<tr><td>" + fmtDate(e.ts) + "</td><td class=\"mono\">" + esc(e.model || "") + "</td>" +
      "<td>" + esc(e.providerName || e.providerId || "") + "</td>" +
      "<td class=\"num\">" + toks + "</td><td class=\"num\">" + saved + "</td>" +
      "<td class=\"num\">" + cost + "</td><td>" + status + fb + "</td></tr>";
  }).join("");
  return '<table><thead><tr><th>Time</th><th>Model</th><th>Provider</th>' +
    '<th class="num">Tokens</th><th class="num">Tokens saved</th><th class="num">Cost</th><th>Status</th></tr></thead><tbody>' +
    rows + "</tbody></table>";
}

/* ------------------------------------------------------------------ */
/* Providers                                                           */
/* ------------------------------------------------------------------ */
async function renderProviders(content) {
  // Refresh provider list + 30d usage (for the budget pill).
  state.providers = (await api("/api/providers")).providers || [];
  try { state.usage30d = await api("/api/usage?range=30d"); } catch (e) { /* keep previous */ }

  const cards = state.providers.length === 0
    ? '<div class="card"><p class="muted">No providers yet. Add your first one — OpenRouter is a good start because it has free models.</p></div>'
    : state.providers.slice().sort((a, b) => (a.priority || 99) - (b.priority || 99)).map(providerCard).join("");

  content.innerHTML =
    '<div class="section-head"><p class="muted" style="margin:0">Providers are tried in priority order (lowest number first). A provider that fails 3 times in a row cools down for 60 seconds.</p>' +
    '<button class="btn btn-primary" id="add-provider-btn" type="button">+ Add provider</button></div>' +
    '<div class="grid grid-2">' + cards + "</div>";

  $("#add-provider-btn").addEventListener("click", () => openProviderModal(null));
  $$("[data-edit-provider]").forEach((b) => b.addEventListener("click", () => {
    const p = state.providers.find((x) => x.id === b.dataset.editProvider);
    if (p) openProviderModal(p);
  }));
  $$("[data-delete-provider]").forEach((b) => b.addEventListener("click", async () => {
    const p = state.providers.find((x) => x.id === b.dataset.deleteProvider);
    if (!p || !confirm("Remove provider \"" + p.name + "\"? Its models and settings go with it.")) return;
    try { await api("/api/providers/" + encodeURIComponent(p.id), { method: "DELETE" }); toast("Provider removed.", "success"); render(); }
    catch (e) { toast(e.message, "error"); }
  }));
  $$("[data-toggle-provider]").forEach((b) => b.addEventListener("click", async () => {
    const p = state.providers.find((x) => x.id === b.dataset.toggleProvider);
    if (!p) return;
    try {
      await api("/api/providers/" + encodeURIComponent(p.id), { method: "PUT", body: { enabled: !p.enabled } });
      toast(p.name + (p.enabled ? " disabled." : " enabled."), "success");
      render();
    } catch (e) { toast(e.message, "error"); }
  }));
  $$("[data-discover-provider]").forEach((b) => b.addEventListener("click", async () => {
    const p = state.providers.find((x) => x.id === b.dataset.discoverProvider);
    if (!p) return;
    b.disabled = true; b.textContent = "Discovering…";
    try {
      const res = await api("/api/providers/" + encodeURIComponent(p.id) + "/discover", { method: "POST" });
      toast("Found " + (res.count != null ? res.count : (res.models || []).length) + " models from " + p.name + ".", "success");
      state.models = (await api("/api/models")).models || [];
      render();
    } catch (e) { toast(e.message, "error"); b.disabled = false; b.textContent = "Discover models"; }
  }));
  $$("[data-test-provider]").forEach((b) => b.addEventListener("click", async () => {
    const p = state.providers.find((x) => x.id === b.dataset.testProvider);
    if (!p) return;
    b.disabled = true;
    try {
      const res = await api("/api/providers/" + encodeURIComponent(p.id) + "/test", { method: "POST" });
      toast(res.ok ? ("Connection OK — " + res.latencyMs + " ms, " + (res.modelCount || 0) + " models listed.") : ("Test failed: " + (res.error || "unknown error")), res.ok ? "success" : "error");
    } catch (e) { toast(e.message, "error"); }
    b.disabled = false;
  }));
  $$("[data-add-model]").forEach((b) => b.addEventListener("click", () => {
    const wrap = $("#manual-model-" + b.dataset.addModel);
    if (wrap) wrap.hidden = !wrap.hidden;
  }));
  $$("[data-save-model]").forEach((b) => b.addEventListener("click", async () => {
    const p = state.providers.find((x) => x.id === b.dataset.saveModel);
    const input = $("#manual-model-input-" + p.id);
    const ctxInput = $("#manual-model-context-" + p.id);
    const modelId = input.value.trim();
    if (!p || !modelId) { toast("Enter a model ID first.", "error"); return; }
    const models = (p.models || []).slice();
    if (models.some((m) => m.id === modelId)) { toast("That model is already on this provider.", "error"); return; }
    models.push({ id: modelId, context: ctxInput.value ? parseInt(ctxInput.value, 10) : null, source: "manual" });
    try {
      await api("/api/providers/" + encodeURIComponent(p.id), { method: "PUT", body: { models } });
      toast("Model added to " + p.name + ".", "success");
      state.models = (await api("/api/models")).models || [];
      render();
    } catch (e) { toast(e.message, "error"); }
  }));
}

function providerCard(p) {
  const st = providerStatus(p);
  const models = p.models || [];
  const modelChips = models.length === 0
    ? '<p class="muted">No models yet — use “Discover models” or add one manually below.</p>'
    : '<div class="model-chip-list">' + models.map((m) =>
        '<span class="model-chip"><span class="mono">' + esc(m.id) + "</span>" +
        (m.free ? '<span class="pill pill-free">Free</span>' : "") +
        '<span class="pill ' + (m.source === "manual" ? "pill-manual" : "pill-discovered") + '">' +
        (m.source === "manual" ? "Manual" : "Discovered") + "</span></span>").join("") + "</div>";
  const keyInfo = p.apiKeySet
    ? "Key saved" + (p.apiKeyLast4 ? " (…​" + esc(p.apiKeyLast4) + ")" : "")
    : "No key saved";
  return '<div class="card">' +
    '<div class="provider-head"><div><div class="provider-name">' + esc(p.name) + '</div>' +
    '<div class="provider-meta">' + esc(typeLabel(p.type)) + " · " + esc(p.baseUrl || "") + "<br>" +
    "Priority " + (p.priority != null ? p.priority : "—") + " · Timeout " + fmtNum(p.timeoutMs || 60000) + " ms · " +
    "Budget " + (p.monthlyBudgetUsd != null ? fmtMoney(p.monthlyBudgetUsd) + "/mo" : "no cap") + " · " + esc(keyInfo) + "</div></div>" +
    '<span class="pill ' + st.cls + '">' + st.label + "</span></div>" +
    (p.lastError ? '<p class="error-text">Last error: ' + esc(p.lastError) + "</p>" : "") +
    (p.cooldownUntil && new Date(p.cooldownUntil) > new Date()
      ? '<p class="hint">Cooling down until ' + fmtDate(p.cooldownUntil) + " — skipped for now.</p>" : "") +
    '<div class="section-head" style="margin-top:12px"><h3 style="margin:0">Models (' + models.length + ')</h3>' +
    '<span class="btn-row"><button class="btn btn-small" type="button" data-discover-provider="' + esc(p.id) + '">Discover models</button>' +
    '<button class="btn btn-small" type="button" data-add-model="' + esc(p.id) + '">+ Add model</button></span></div>' +
    modelChips +
    '<div id="manual-model-' + esc(p.id) + '" hidden style="margin-top:10px">' +
    '<div class="form-row"><div><label>Model ID</label><input type="text" id="manual-model-input-' + esc(p.id) + '" placeholder="e.g. nousresearch/hermes-4-405b"></div>' +
    '<div><label>Context window (tokens, optional)</label><input type="number" id="manual-model-context-' + esc(p.id) + '" min="0" placeholder="131072"></div></div>' +
    '<div class="btn-row" style="margin-top:8px"><button class="btn btn-secondary btn-small" type="button" data-save-model="' + esc(p.id) + '">Save model</button></div>' +
    '<p class="hint">Use this when a provider has no model list (Anthropic, Gemini) or a model was not discovered.</p></div>' +
    '<div class="btn-row" style="margin-top:14px">' +
    '<button class="btn btn-small" type="button" data-test-provider="' + esc(p.id) + '">Test connection</button>' +
    '<button class="btn btn-small" type="button" data-edit-provider="' + esc(p.id) + '">Edit</button>' +
    '<button class="btn btn-small" type="button" data-toggle-provider="' + esc(p.id) + '">' + (p.enabled ? "Disable" : "Enable") + "</button>" +
    '<button class="btn btn-small btn-danger" type="button" data-delete-provider="' + esc(p.id) + '">Remove</button>' +
    "</div></div>";
}

/* --- Provider add/edit modal --- */
function fillPresetSelect() {
  const sel = $("#pf-preset");
  sel.innerHTML = '<option value="">Custom provider…</option>' +
    PRESETS.map((pr) => '<option value="' + esc(pr.id) + '">' + esc(pr.name) + "</option>").join("");
}
function applyPreset() {
  const pr = PRESETS.find((x) => x.id === $("#pf-preset").value);
  if (!pr) return;
  $("#pf-name").value = pr.name;
  $("#pf-type").value = pr.type;
  $("#pf-baseurl").value = pr.baseUrl;
}
function openProviderModal(p) {
  fillPresetSelect();
  $("#provider-form-error").hidden = true;
  $("#pf-test-result").hidden = true;
  if (p) {
    $("#provider-modal-title").textContent = "Edit provider — " + p.name;
    $("#pf-id").value = p.id;
    $("#pf-preset").value = "";
    $("#pf-name").value = p.name;
    $("#pf-type").value = p.type;
    $("#pf-baseurl").value = p.baseUrl || "";
    $("#pf-apikey").value = "";
    $("#pf-apikey").placeholder = p.apiKeySet ? "Leave blank to keep the saved key" : "Provider API key";
    $("#pf-priority").value = p.priority != null ? p.priority : 10;
    $("#pf-timeout").value = p.timeoutMs || 60000;
    $("#pf-budget").value = p.monthlyBudgetUsd != null ? p.monthlyBudgetUsd : "";
  } else {
    $("#provider-modal-title").textContent = "Add provider";
    $("#pf-id").value = "";
    $("#pf-preset").value = "openrouter";
    applyPreset();
    $("#pf-apikey").value = "";
    $("#pf-apikey").placeholder = "Provider API key";
    $("#pf-priority").value = 10;
    $("#pf-timeout").value = 60000;
    $("#pf-budget").value = "";
  }
  $("#provider-modal").hidden = false;
  $("#pf-name").focus();
}
function closeProviderModal() { $("#provider-modal").hidden = true; }
function providerFormBody() {
  const budget = $("#pf-budget").value === "" ? null : parseFloat($("#pf-budget").value);
  const body = {
    name: $("#pf-name").value.trim(),
    type: $("#pf-type").value,
    baseUrl: $("#pf-baseurl").value.trim(),
    priority: parseInt($("#pf-priority").value, 10) || 10,
    timeoutMs: parseInt($("#pf-timeout").value, 10) || 60000,
    monthlyBudgetUsd: isNaN(budget) ? null : budget,
  };
  const key = $("#pf-apikey").value.trim();
  if (key) body.apiKey = key;
  return body;
}
async function saveProvider(e) {
  e.preventDefault();
  const id = $("#pf-id").value;
  const errEl = $("#provider-form-error");
  errEl.hidden = true;
  const btn = $("#pf-save");
  btn.disabled = true;
  try {
    if (id) {
      await api("/api/providers/" + encodeURIComponent(id), { method: "PUT", body: providerFormBody() });
      toast("Provider saved.", "success");
    } else {
      await api("/api/providers", { method: "POST", body: providerFormBody() });
      toast("Provider added.", "success");
    }
    closeProviderModal();
    state.providers = (await api("/api/providers")).providers || [];
    state.models = (await api("/api/models")).models || [];
    render();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.hidden = false;
  } finally { btn.disabled = false; }
}
async function testProviderForm() {
  const id = $("#pf-id").value;
  const resEl = $("#pf-test-result");
  resEl.hidden = false;
  resEl.className = "hint";
  resEl.textContent = "Testing…";
  try {
    let res;
    if (id) {
      res = await api("/api/providers/" + encodeURIComponent(id) + "/test", { method: "POST" });
    } else {
      // No saved provider yet: create it first, then test.
      const created = await api("/api/providers", { method: "POST", body: providerFormBody() });
      $("#pf-id").value = created.id;
      state.providers = (await api("/api/providers")).providers || [];
      res = await api("/api/providers/" + encodeURIComponent(created.id) + "/test", { method: "POST" });
    }
    resEl.className = res.ok ? "success-text" : "error-text";
    resEl.textContent = res.ok
      ? "Connection OK — " + res.latencyMs + " ms, " + (res.modelCount || 0) + " models listed." + (res.note ? " " + res.note : "")
      : "Test failed: " + (res.error || "unknown error");
  } catch (err) {
    resEl.className = "error-text";
    resEl.textContent = "Test failed: " + err.message;
  }
}

/* ------------------------------------------------------------------ */
/* Models                                                              */
/* ------------------------------------------------------------------ */
async function renderModels(content) {
  state.models = (await api("/api/models")).models || [];
  const providers = [...new Set(state.models.map((m) => m.providerName || m.providerId))].sort();
  content.innerHTML =
    '<div class="toolbar">' +
    '<input type="text" id="model-search" placeholder="Search models…" aria-label="Search models">' +
    '<select id="model-provider-filter" aria-label="Filter by provider"><option value="">All providers</option>' +
    providers.map((p) => '<option value="' + esc(p) + '">' + esc(p) + "</option>").join("") + "</select>" +
    '<button class="chip" id="model-hermes-chip" type="button" aria-pressed="false">Hermes only</button>' +
    '<button class="chip" id="model-free-chip" type="button" aria-pressed="false">Free only</button>' +
    "</div>" +
    '<p class="muted" id="model-count"></p>' +
    '<div class="card"><div class="table-wrap"><table><thead><tr><th>Model</th><th>Provider</th><th>Context</th><th></th><th></th></tr></thead>' +
    '<tbody id="model-rows"></tbody></table></div></div>' +
    '<p class="hint">Models come from each provider’s discovery plus models you added manually. “Hermes” matches model IDs containing “hermes” (NousResearch open-weight models — strong tool calling and structured output).</p>';

  const applyFilter = () => {
    const q = $("#model-search").value.trim().toLowerCase();
    const prov = $("#model-provider-filter").value;
    const hermesOnly = $("#model-hermes-chip").classList.contains("active");
    const freeOnly = $("#model-free-chip").classList.contains("active");
    const rows = state.models.filter((m) => {
      if (q && m.id.toLowerCase().indexOf(q) === -1) return false;
      if (prov && (m.providerName || m.providerId) !== prov) return false;
      if (hermesOnly && m.id.toLowerCase().indexOf("hermes") === -1) return false;
      if (freeOnly && !m.free) return false;
      return true;
    });
    $("#model-count").textContent = rows.length + " of " + state.models.length + " models";
    $("#model-rows").innerHTML = rows.length === 0
      ? '<tr><td colspan="5" class="empty">No models match. Try clearing a filter, or discover models on the Providers page.</td></tr>'
      : rows.map((m) => {
          const isHermes = m.id.toLowerCase().indexOf("hermes") !== -1;
          return "<tr><td class=\"mono\">" + esc(m.id) + "</td>" +
            "<td>" + esc(m.providerName || m.providerId || "") + "</td>" +
            "<td class=\"num\">" + (m.context ? fmtNum(m.context) : "—") + "</td>" +
            "<td>" + (m.free ? '<span class="pill pill-free">Free</span>' : "") +
            (isHermes ? ' <span class="pill pill-hermes">Hermes</span>' : "") + "</td>" +
            '<td><button class="btn btn-small" type="button" data-copy-model="' + esc(m.id) + '">Copy ID</button></td></tr>';
        }).join("");
    $$("[data-copy-model]").forEach((b) => b.addEventListener("click", () => copyText(b.dataset.copyModel, "Model ID")));
  };
  $("#model-search").addEventListener("input", applyFilter);
  $("#model-provider-filter").addEventListener("change", applyFilter);
  $("#model-hermes-chip").addEventListener("click", (e) => {
    e.currentTarget.classList.toggle("active");
    e.currentTarget.setAttribute("aria-pressed", e.currentTarget.classList.contains("active"));
    applyFilter();
  });
  $("#model-free-chip").addEventListener("click", (e) => {
    e.currentTarget.classList.toggle("active");
    e.currentTarget.setAttribute("aria-pressed", e.currentTarget.classList.contains("active"));
    applyFilter();
  });
  applyFilter();
}

/* ------------------------------------------------------------------ */
/* Usage                                                               */
/* ------------------------------------------------------------------ */
async function renderUsage(content) {
  const range = new URLSearchParams(location.hash.split("?")[1] || "").get("range") || "7d";
  const data = await api("/api/usage?range=" + encodeURIComponent(range));
  const log = await api("/api/usage/log?limit=50&offset=0");
  const t = data.totals || {};

  content.innerHTML =
    '<div class="toolbar"><span class="muted">Range:</span>' +
    '<div class="segmented" role="group" aria-label="Usage range">' +
    ["today", "7d", "30d"].map((r) =>
      '<button type="button" data-range="' + r + '" class="' + (r === range ? "active" : "") + '">' +
      (r === "today" ? "Today" : r === "7d" ? "Last 7 days" : "Last 30 days") + "</button>").join("") +
    "</div></div>" +
    '<div class="grid grid-cards">' +
    statCard("Requests", fmtNum(t.requests), rangeLabel(range)) +
    statCard("Tokens in", fmtNum(t.tokensIn), "") +
    statCard("Tokens out", fmtNum(t.tokensOut), "") +
    statCard("Est. cost", moneyOrDash(t.costUsd), "prices are estimates") +
    statCard("Tokens saved", fmtNum(t.tokensSaved), "by the token saver · estimate (chars ÷ 4)") +
    "</div>" +

    '<div class="section"><div class="card"><h3>Requests per day</h3>' +
    '<canvas id="usage-chart" width="900" height="260" style="width:100%;height:auto" role="img" aria-label="Bar chart of requests per day"></canvas>' +
    '<p class="hint" id="chart-note"></p></div></div>' +

    '<div class="section"><div class="grid grid-2">' +
    '<div class="card"><h3>By provider</h3>' + byProviderTable(data.byProvider || []) + "</div>" +
    '<div class="card"><h3>By model</h3>' + byModelTable(data.byModel || []) + "</div>" +
    "</div></div>" +

    '<div class="section"><h2>Recent requests</h2>' +
    '<div class="card"><div class="table-wrap">' + requestsTable(log.entries || []) + "</div></div></div>";

  $$("[data-range]").forEach((b) => b.addEventListener("click", () => {
    location.hash = "#/usage?range=" + b.dataset.range;
    render();
  }));
  drawBarChart($("#usage-chart"), data.daily || [], $("#chart-note"));
}

function rangeLabel(range) {
  return range === "today" ? "today" : range === "7d" ? "last 7 days" : "last 30 days";
}
function byProviderTable(rows) {
  if (!rows.length) return '<p class="empty">No usage yet in this range.</p>';
  return '<table><thead><tr><th>Provider</th><th class="num">Requests</th><th class="num">Tokens</th><th class="num">Cost</th></tr></thead><tbody>' +
    rows.map((r) => "<tr><td>" + esc(r.name || r.providerId || "") + "</td><td class=\"num\">" + fmtNum(r.requests) +
      '</td><td class="num">' + fmtNum(r.tokens) + '</td><td class="num">' + moneyOrDash(r.costUsd) + "</td></tr>").join("") +
    "</tbody></table>";
}
function byModelTable(rows) {
  if (!rows.length) return '<p class="empty">No usage yet in this range.</p>';
  return '<table><thead><tr><th>Model</th><th class="num">Requests</th><th class="num">Tokens</th><th class="num">Cost</th></tr></thead><tbody>' +
    rows.map((r) => "<tr><td class=\"mono\">" + esc(r.model || "") + "</td><td class=\"num\">" + fmtNum(r.requests) +
      '</td><td class="num">' + fmtNum(r.tokens) + '</td><td class="num">' + moneyOrDash(r.costUsd) + "</td></tr>").join("") +
    "</tbody></table>";
}
function drawBarChart(canvas, daily, noteEl) {
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  const W = canvas.width, H = canvas.height;
  ctx.clearRect(0, 0, W, H);
  if (!daily.length) { noteEl.textContent = "No daily data yet."; return; }
  const max = Math.max.apply(null, daily.map((d) => d.requests || 0).concat([1]));
  const padL = 44, padB = 28, padT = 12, padR = 8;
  const chartW = W - padL - padR, chartH = H - padT - padB;
  const n = daily.length, gap = 6;
  const barW = Math.max(2, (chartW - gap * (n - 1)) / n);
  ctx.font = "12px system-ui, sans-serif";
  ctx.fillStyle = "#6b7280";
  ctx.textAlign = "right";
  // Y gridlines + labels.
  const steps = 4;
  for (let i = 0; i <= steps; i++) {
    const v = Math.round((max * i) / steps);
    const y = padT + chartH - (chartH * i) / steps;
    ctx.strokeStyle = "#e3e6ee";
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(W - padR, y); ctx.stroke();
    ctx.fillText(String(v), padL - 6, y + 4);
  }
  // Bars + x labels.
  ctx.textAlign = "center";
  daily.forEach((d, i) => {
    const h = Math.max(0, (chartH * (d.requests || 0)) / max);
    const x = padL + i * (barW + gap);
    const y = padT + chartH - h;
    ctx.fillStyle = "#4f46e5";
    ctx.fillRect(x, y, barW, h);
    if (n <= 14 || i % Math.ceil(n / 14) === 0) {
      ctx.fillStyle = "#6b7280";
      ctx.fillText(fmtDay(d.date), x + barW / 2, H - 8);
    }
  });
  const total = daily.reduce((a, d) => a + (d.requests || 0), 0);
  noteEl.textContent = total + " requests across " + daily.length + " day(s) in this range.";
}

/* ------------------------------------------------------------------ */
/* Free Tier                                                           */
/* ------------------------------------------------------------------ */
async function renderFreeTier(content) {
  const options = state.freetier.length ? state.freetier : (await api("/api/freetier")).options || [];
  content.innerHTML =
    '<p class="muted">Free and low-cost ways to use AI through OneGate. <strong>Limits change — check the provider page</strong> before relying on any of these.</p>' +
    (options.length === 0
      ? '<div class="card"><p class="muted">No free-tier options are configured on this gateway.</p></div>'
      : '<div class="grid grid-2">' + options.map((o) =>
          '<div class="card"><h3>' + esc(o.name || "") + "</h3>" +
          '<p class="muted">Provider: ' + esc(o.provider || "") + "</p>" +
          (o.models && o.models.length ? "<p><strong>Models:</strong> " + o.models.map((m) => '<span class="mono">' + esc(m) + "</span>").join(", ") + "</p>" : "") +
          (o.limits ? "<p><strong>Limits:</strong> " + esc(o.limits) + "</p>" : "") +
          (o.notes ? '<p class="muted">' + esc(o.notes) + "</p>" : "") +
          (o.url ? '<p><a href="' + esc(o.url) + '" target="_blank" rel="noopener">Check the provider page ↗</a></p>' : "") +
          "</div>").join("") + "</div>");
}

/* ------------------------------------------------------------------ */
/* Settings                                                            */
/* ------------------------------------------------------------------ */
async function renderSettings(content) {
  const settings = await api("/api/settings");
  state.settings = settings;
  const ts = settings.tokenSaver || { enabled: true, maxHistoryMessages: 20 };
  const aliases = settings.aliases || {};
  const budgets = settings.budgets || {};
  const providers = state.providers.slice().sort((a, b) => (a.priority || 99) - (b.priority || 99));

  content.innerHTML =
    '<div class="card"><h2>Token saver</h2>' +
    '<p class="muted">Before sending a request upstream, OneGate trims wasted prompt tokens: it collapses repeated spaces, merges duplicate system messages, drops empty messages, and prunes old history. The saving is an estimate (characters removed ÷ 4) and is reported per request.</p>' +
    '<div class="check-row"><input type="checkbox" id="ts-enabled" ' + (ts.enabled ? "checked" : "") + '>' +
    '<label for="ts-enabled">Enable token saver</label></div>' +
    '<label for="ts-max-history">Max history messages kept</label>' +
    '<input type="number" id="ts-max-history" min="1" max="200" value="' + (ts.maxHistoryMessages || 20) + '">' +
    '<p class="hint">When a conversation is longer than this, the oldest messages are dropped (system messages and the first user message are always kept, and the final message is never dropped).</p>' +
    '<button class="btn btn-primary" id="ts-save" type="button">Save token saver settings</button></div>' +

    '<div class="section"><div class="card"><h2>Model aliases</h2>' +
    '<p class="muted">An alias is a short name for a chain of provider + model pairs. Send a request with model <code>fast</code> and the gateway tries the first pair, falling back to the next if it fails. Default aliases: <code>fast</code>, <code>smart</code>, <code>coding</code>.</p>' +
    '<div id="alias-list"></div>' +
    '<div class="btn-row"><button class="btn btn-secondary" id="alias-add" type="button">+ Add alias</button>' +
    '<button class="btn btn-primary" id="alias-save" type="button">Save aliases</button></div>' +
    "</div></div>" +

    '<div class="section"><div class="card"><h2>Monthly budgets</h2>' +
    '<p class="muted">When a provider reaches its monthly cap, it is skipped for the rest of the month. Leave blank for no cap.</p>' +
    '<div id="budget-list">' +
    (providers.length === 0 ? '<p class="muted">No providers yet.</p>' : providers.map((p) =>
      '<label for="budget-' + esc(p.id) + '">' + esc(p.name) + " (USD / month)</label>" +
      '<input type="number" id="budget-' + esc(p.id) + '" data-budget-provider="' + esc(p.id) + '" min="0" step="0.01" placeholder="No cap" value="' +
      (p.monthlyBudgetUsd != null ? p.monthlyBudgetUsd : (budgets[p.id] != null ? budgets[p.id] : "")) + '">').join("")) +
    "</div>" +
    '<div class="btn-row" style="margin-top:12px"><button class="btn btn-primary" id="budget-save" type="button">Save budgets</button></div></div></div>' +

    '<div class="section"><div class="card"><h2>Fallback order</h2>' +
    '<p class="muted">The order providers are tried in. Use the arrows to move a provider up or down — this sets its priority.</p>' +
    '<ol class="order-list" id="fallback-order">' +
    providers.map((p) =>
      '<li data-provider-id="' + esc(p.id) + '"><span class="order-name">' + esc(p.name) +
      ' <span class="muted">(priority ' + (p.priority != null ? p.priority : "—") + ")</span></span>" +
      '<button class="btn btn-small" type="button" data-move="up" data-id="' + esc(p.id) + '" aria-label="Move up">↑</button>' +
      '<button class="btn btn-small" type="button" data-move="down" data-id="' + esc(p.id) + '" aria-label="Move down">↓</button></li>').join("") +
    "</ol></div></div>" +

    '<div class="section"><div class="card"><h2>Gateway key</h2>' +
    '<p class="muted">This is the key your apps and coding tools use to talk to OneGate. Anyone with it can use your providers, so keep it private.</p>' +
    '<div class="key-box"><code id="gateway-key-display">' + esc(state.key) + '</code>' +
    '<button class="btn btn-secondary" id="copy-key-btn" type="button">Copy</button></div>' +
    '<p class="hint">To change the key, set the <code>GATEWAY_KEY</code> environment variable and restart the server, or edit <code>data/gateway-key.json</code>.</p>' +
    "</div></div>";

  // Token saver save.
  $("#ts-save").addEventListener("click", async () => {
    try {
      state.settings = await api("/api/settings", { method: "PUT", body: {
        tokenSaver: { enabled: $("#ts-enabled").checked, maxHistoryMessages: parseInt($("#ts-max-history").value, 10) || 20 },
      } });
      toast("Token saver settings saved.", "success");
    } catch (e) { toast(e.message, "error"); }
  });

  // Alias editor (local working copy; saved on button click).
  let aliasData = JSON.parse(JSON.stringify(aliases));
  if (!Object.keys(aliasData).length) {
    aliasData = { fast: [], smart: [], coding: [] };
  }
  const aliasList = $("#alias-list");
  function providerOptions(selected) {
    return '<option value="">— pick a provider —</option>' + providers.map((p) =>
      '<option value="' + esc(p.id) + '"' + (p.id === selected ? " selected" : "") + ">" + esc(p.name) + "</option>").join("");
  }
  function renderAliases() {
    aliasList.innerHTML = Object.keys(aliasData).map((name) => {
      const rows = aliasData[name];
      const rowsHtml = rows.map((row, i) =>
        '<div class="alias-row"><div><label>Provider</label><select data-alias="' + esc(name) + '" data-row="' + i + '" data-field="providerId">' + providerOptions(row.providerId) + "</select></div>" +
        '<div><label>Model</label><input type="text" data-alias="' + esc(name) + '" data-row="' + i + '" data-field="model" value="' + esc(row.model || "") + '" placeholder="model id"></div>' +
        '<button class="btn btn-small btn-danger" type="button" data-alias-remove-row="' + esc(name) + '" data-row="' + i + '">Remove</button></div>').join("");
      return '<div class="alias-block"><div class="section-head"><h3 style="margin:0">Alias: <code>' + esc(name) + '</code></h3>' +
        '<button class="btn btn-small btn-danger" type="button" data-alias-remove="' + esc(name) + '">Remove alias</button></div>' +
        rowsHtml +
        '<button class="btn btn-small btn-secondary" type="button" data-alias-add-row="' + esc(name) + '">+ Add provider/model</button></div>';
    }).join("");
    $$("[data-alias-remove-row]").forEach((b) => b.addEventListener("click", () => {
      aliasData[b.dataset.aliasRemoveRow].splice(parseInt(b.dataset.row, 10), 1);
      renderAliases();
    }));
    $$("[data-alias-add-row]").forEach((b) => b.addEventListener("click", () => {
      aliasData[b.dataset.aliasAddRow].push({ providerId: providers[0] ? providers[0].id : "", model: "" });
      renderAliases();
    }));
    $$("[data-alias-remove]").forEach((b) => b.addEventListener("click", () => {
      if (!confirm('Remove alias "' + b.dataset.aliasRemove + '"?')) return;
      delete aliasData[b.dataset.aliasRemove];
      renderAliases();
    }));
    $$("[data-alias][data-field]").forEach((el) => el.addEventListener("change", () => {
      aliasData[el.dataset.alias][parseInt(el.dataset.row, 10)][el.dataset.field] = el.value;
    }));
  }
  renderAliases();
  $("#alias-add").addEventListener("click", () => {
    const name = prompt("New alias name (letters, numbers, dashes):", "custom");
    if (!name || !/^[A-Za-z0-9_-]+$/.test(name)) { if (name) toast("Alias names can only use letters, numbers, dashes and underscores.", "error"); return; }
    if (aliasData[name]) { toast("That alias already exists.", "error"); return; }
    aliasData[name] = [{ providerId: providers[0] ? providers[0].id : "", model: "" }];
    renderAliases();
  });
  $("#alias-save").addEventListener("click", async () => {
    const clean = {};
    Object.keys(aliasData).forEach((name) => {
      const rows = aliasData[name].filter((r) => r.providerId && r.model && r.model.trim());
      if (rows.length) clean[name] = rows;
    });
    try {
      state.settings = await api("/api/settings", { method: "PUT", body: { aliases: clean } });
      toast("Aliases saved.", "success");
    } catch (e) { toast(e.message, "error"); }
  });

  // Budgets save (per-provider monthlyBudgetUsd; provider field wins per contract).
  $("#budget-save").addEventListener("click", async () => {
    try {
      for (const input of $$("[data-budget-provider]")) {
        const v = input.value === "" ? null : parseFloat(input.value);
        await api("/api/providers/" + encodeURIComponent(input.dataset.budgetProvider), { method: "PUT", body: { monthlyBudgetUsd: isNaN(v) ? null : v } });
      }
      state.providers = (await api("/api/providers")).providers || [];
      toast("Budgets saved.", "success");
      render();
    } catch (e) { toast(e.message, "error"); }
  });

  // Fallback order: up/down swaps priorities with the neighbour.
  $$("[data-move]").forEach((b) => b.addEventListener("click", async () => {
    const ordered = providers.slice().sort((a, b2) => (a.priority || 99) - (b2.priority || 99));
    const idx = ordered.findIndex((p) => p.id === b.dataset.id);
    const other = b.dataset.move === "up" ? ordered[idx - 1] : ordered[idx + 1];
    if (!other) return;
    const selfP = ordered[idx];
    try {
      await api("/api/providers/" + encodeURIComponent(selfP.id), { method: "PUT", body: { priority: other.priority } });
      await api("/api/providers/" + encodeURIComponent(other.id), { method: "PUT", body: { priority: selfP.priority } });
      state.providers = (await api("/api/providers")).providers || [];
      toast("Fallback order updated.", "success");
      render();
    } catch (e) { toast(e.message, "error"); }
  }));

  $("#copy-key-btn").addEventListener("click", () => copyText(state.key, "Gateway key"));
}

/* ------------------------------------------------------------------ */
/* Guides                                                              */
/* ------------------------------------------------------------------ */
const GUIDE_TABS = [
  { id: "opencode", label: "OpenCode" },
  { id: "claudecode", label: "Claude Code" },
  { id: "cursor", label: "Cursor" },
  { id: "codex", label: "Codex" },
  { id: "cline", label: "Cline" },
  { id: "generic", label: "Generic OpenAI" },
  { id: "copilot", label: "Copilot" },
];

function exampleModels() {
  // 2–3 discovered models for the OpenCode example; prefer Hermes first.
  const all = state.models.slice();
  const hermes = all.filter((m) => m.id.toLowerCase().indexOf("hermes") !== -1);
  const rest = all.filter((m) => m.id.toLowerCase().indexOf("hermes") === -1);
  return hermes.concat(rest).slice(0, 3);
}
function snippetBlock(title, text, id) {
  return '<div class="snippet-head"><span>' + esc(title) + '</span>' +
    '<button class="btn btn-small" type="button" data-copy-snippet="' + id + '">Copy</button></div>' +
    "<pre><code>" + esc(text) + "</code></pre>";
}
function guideContent(tab) {
  const url = gatewayUrl();
  const v1 = url.replace(/\/$/, "") + "/v1";
  const key = state.key;
  const models = exampleModels();
  const defaultModel = models.length ? models[0].id : "nousresearch/hermes-4-405b";

  if (tab === "opencode") {
    const modelEntries = models.length ? models : [{ id: "nousresearch/hermes-4-405b", context: 131072 }];
    const modelsJson = modelEntries.map((m) => {
      const ctx = m.context ? ',\n        "limit": { "context": ' + m.context + " }" : "";
      return '      "' + m.id + '": {\n        "name": "' + m.id.split("/").pop() + '"' + ctx + "\n      }";
    }).join(",\n");
    const snippet = "{\n" +
      '  "$schema": "https://opencode.ai/config.json",\n' +
      '  "providers": {\n' +
      '    "onegate": {\n' +
      '      "name": "OneGate",\n' +
      '      "env": ["ONEGATE_API_KEY"],\n' +
      '      "package": "@opencode/ai/providers/openai-compatible",\n' +
      '      "settings": {\n' +
      '        "baseURL": "' + v1 + '"\n' +
      "      },\n" +
      '      "models": {\n' + modelsJson + "\n      }\n" +
      "    }\n" +
      "  },\n" +
      '  "model": "onegate/' + modelEntries[0].id + '"\n' +
      "}";
    return "<h3>OpenCode</h3>" +
      '<p class="muted">OpenCode is a first-class client for OneGate. This uses the current V2 config format (older guides show a V1 format with a singular <code>provider</code> key and <code>options.baseURL</code> — that format is outdated).</p>' +
      "<ol class=\"steps\"><li>Save the snippet below as <code>opencode.json</code> in your project, or as <code>~/.config/opencode/opencode.json</code> for all projects.</li>" +
      "<li>Set the key: <code>export ONEGATE_API_KEY=\"" + esc(key) + "\"</code> (or add it to your shell profile).</li>" +
      "<li>Run <code>opencode</code>, then <code>/models</code> to pick a model, or <code>/connect</code> to add credentials in-app.</li></ol>" +
      "<p class=\"hint\">The example models below come from your gateway's live discovery" + (models.length ? "" : " (none discovered yet — the Hermes 4 405B placeholder is shown instead)") + ". Add more models to the <code>models</code> object and declare <code>limit.context</code> when you know it, so OpenCode sizes its context correctly.</p>" +
      snippetBlock("opencode.json", snippet, "opencode");
  }

  if (tab === "claudecode") {
    const snippet = "export ANTHROPIC_BASE_URL=\"" + url.replace(/\/$/, "") + "\"\n" +
      "export ANTHROPIC_AUTH_TOKEN=\"" + key + "\"\n" +
      "export ANTHROPIC_API_KEY=\"\"\n" +
      "export ANTHROPIC_MODEL=\"" + defaultModel + "\"\n" +
      "export ANTHROPIC_DEFAULT_OPUS_MODEL=\"" + defaultModel + "\"\n" +
      "export ANTHROPIC_DEFAULT_SONNET_MODEL=\"" + defaultModel + "\"\n" +
      "export ANTHROPIC_DEFAULT_HAIKU_MODEL=\"" + defaultModel + "\"\n" +
      "export CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1";
    return "<h3>Claude Code</h3>" +
      '<p class="muted">Claude Code has no <code>--base-url</code> flag — everything is environment variables, read once at startup. Restart <code>claude</code> after changing them.</p>' +
      "<ol class=\"steps\"><li>Run the exports below in your shell (or put them in the <code>env</code> block of <code>~/.claude/settings.json</code> to make them persistent).</li>" +
      "<li>Note: <code>ANTHROPIC_BASE_URL</code> is the gateway root <strong>without</strong> <code>/v1</code> — Claude Code appends <code>/v1/messages</code> itself.</li>" +
      "<li><code>ANTHROPIC_API_KEY=\"\"</code> is set empty on purpose: when both are set, the auth token wins, and this avoids sending a second credential.</li>" +
      "<li>Start <code>claude</code> and use <code>/model</code> to pick from your gateway's models (model discovery is enabled by the last variable).</li></ol>" +
      snippetBlock("Shell exports", snippet, "claudecode");
  }

  if (tab === "cursor") {
    return "<h3>Cursor</h3>" +
      "<ol class=\"steps\"><li>Open Cursor → Settings → Models → API Keys.</li>" +
      "<li>Enable <strong>OpenAI API Key</strong> and paste your gateway key: <code>" + esc(key) + "</code>.</li>" +
      "<li>Turn on <strong>Override OpenAI Base URL</strong> and enter <code>" + esc(v1) + "</code>.</li>" +
      "<li>Click <strong>Add Custom Model</strong>, enter the exact model ID (e.g. <code>" + esc(defaultModel) + "</code>), then <strong>Verify</strong>.</li>" +
      "<li>Pick the model in the chat model picker with Auto off.</li></ol>" +
      '<div class="callout warn"><strong>Heads up:</strong> custom API keys in Cursor Agent/Ask require a Pro plan or higher — free/Hobby accounts cannot use this.</div>' +
      snippetBlock("Settings to enter", "Base URL: " + v1 + "\nAPI key: " + key + "\nModel: " + defaultModel, "cursor");
  }

  if (tab === "codex") {
    const snippet = "[model_providers.onegate]\n" +
      'base_url = "' + v1 + '"\n' +
      'env_key = "ONEGATE_API_KEY"\n' +
      'wire_api = "responses"\n\n' +
      "[model]\n" +
      'model = "' + defaultModel + '"\n' +
      'model_provider = "onegate"';
    return "<h3>Codex (Muse)</h3>" +
      '<p class="muted">Codex speaks the OpenAI <strong>Responses API</strong> (<code>wire_api = "responses"</code> is the only supported value) — OneGate implements <code>POST /v1/responses</code> for it.</p>' +
      "<ol class=\"steps\"><li>Set the key: <code>export ONEGATE_API_KEY=\"" + esc(key) + "\"</code>.</li>" +
      "<li>Add the snippet below to <code>~/.codex/config.toml</code> (<code>env_key</code> is the <em>name</em> of the environment variable, not the key itself).</li>" +
      "<li>Run <code>codex</code> — it will use OneGate as its model provider.</li></ol>" +
      snippetBlock("~/.codex/config.toml", snippet, "codex");
  }

  if (tab === "cline") {
    return "<h3>Cline (VS Code extension)</h3>" +
      "<ol class=\"steps\"><li>Open the Cline panel → settings.</li>" +
      "<li>Set <strong>API Provider</strong> to <strong>OpenAI Compatible</strong>.</li>" +
      "<li>Set <strong>Base URL</strong> to <code>" + esc(v1) + "</code> and <strong>API Key</strong> to your gateway key: <code>" + esc(key) + "</code>.</li>" +
      "<li>Set <strong>Model ID</strong> to the exact model ID, e.g. <code>" + esc(defaultModel) + "</code>. Cline can fetch the model list from the endpoint.</li>" +
      "<li>Fill in Model Configuration: context window size and max output tokens (and optional input/output prices — those only affect the cost display).</li></ol>" +
      snippetBlock("Settings to enter", "Base URL: " + v1 + "\nAPI key: " + key + "\nModel ID: " + defaultModel, "cline");
  }

  if (tab === "generic") {
    const snippet = "curl " + v1 + "/chat/completions \\\n" +
      '  -H "Content-Type: application/json" \\\n' +
      '  -H "Authorization: Bearer ' + key + '" \\\n' +
      "  -d '{\n" +
      '    "model": "' + defaultModel + '",\n' +
      '    "messages": [{ "role": "user", "content": "Hello from OneGate!" }]\n' +
      "  }'";
    return "<h3>Generic OpenAI client</h3>" +
      "<p class=\"muted\">Any tool that speaks the OpenAI API works with OneGate — just point it at the gateway's <code>/v1</code> address with your gateway key.</p>" +
      "<ol class=\"steps\"><li>Base URL: <code>" + esc(v1) + "</code></li>" +
      "<li>API key: <code>" + esc(key) + "</code></li>" +
      "<li>Model: any model ID from the <a href=\"#/models\">Models</a> page, an alias like <code>fast</code>, or <code>providerId/modelId</code> to pin a provider.</li></ol>" +
      snippetBlock("curl example", snippet, "generic");
  }

  // Copilot.
  const snippet = "export COPILOT_PROVIDER_BASE_URL=\"" + v1 + "\"\n" +
    "export COPILOT_PROVIDER_API_KEY=\"" + key + "\"\n" +
    "export COPILOT_MODEL=\"" + defaultModel + "\"\n" +
    "export COPILOT_PROVIDER_TYPE=openai\n" +
    "export COPILOT_PROVIDER_WIRE_API=completions";
  return "<h3>GitHub Copilot</h3>" +
    '<div class="callout"><strong>Honest answer:</strong> Copilot <strong>Chat / Agent mode: yes</strong> · <strong>Copilot CLI: yes</strong> · <strong>Inline completions (ghost text) and PR summaries / code review: no</strong> — those still run on GitHub’s own infrastructure and cannot be redirected.</div>' +
    "<p class=\"muted\">GitHub shipped BYOK (bring your own key) for Copilot Chat/Agent mode and Copilot CLI. The model must support <strong>tool calling and streaming</strong>, or Copilot errors.</p>" +
    "<ol class=\"steps\"><li><strong>VS Code:</strong> Command Palette → <strong>Chat: Manage Language Models</strong> → provider <strong>OpenAI Compatible</strong> → base URL <code>" + esc(v1) + "</code>, key <code>" + esc(key) + "</code>, model ID <code>" + esc(defaultModel) + "</code>.</li>" +
    "<li><strong>Copilot CLI:</strong> run the exports below, then <code>copilot</code>. <code>~/.copilot/providers.json</code> (or <code>COPILOT_PROVIDERS_CONFIG</code>) takes precedence over these env vars if it declares providers/models.</li></ol>" +
    snippetBlock("Copilot CLI environment", snippet, "copilot");
}

async function renderGuides(content) {
  // Ensure models are loaded for the OpenCode example.
  if (!state.models.length) {
    try { state.models = (await api("/api/models")).models || []; } catch (e) { /* keep empty */ }
  }
  let active = "opencode";
  content.innerHTML =
    '<p class="muted">Copy-paste setups for your coding tools. Every snippet is already filled in with this gateway’s real URL and your key.</p>' +
    '<div class="tabs" role="tablist">' +
    GUIDE_TABS.map((t) => '<button class="tab-btn' + (t.id === active ? " active" : "") + '" type="button" role="tab" data-guide="' + t.id + '">' + t.label + "</button>").join("") +
    '</div><div class="card" id="guide-panel"></div>';

  const panel = $("#guide-panel");
  const snippets = {};
  function show(tab) {
    active = tab;
    $$("[data-guide]").forEach((b) => b.classList.toggle("active", b.dataset.guide === tab));
    const html = guideContent(tab);
    panel.innerHTML = html;
    // Capture snippet text for copy buttons (pre content, unescaped).
    $$("[data-copy-snippet]", panel).forEach((b) => {
      const pre = b.closest(".snippet-head").nextElementSibling;
      snippets[b.dataset.copySnippet] = pre ? pre.textContent : "";
      b.addEventListener("click", () => copyText(snippets[b.dataset.copySnippet] || "", "Snippet"));
    });
  }
  $$("[data-guide]").forEach((b) => b.addEventListener("click", () => show(b.dataset.guide)));
  show(active);
}

document.addEventListener("DOMContentLoaded", init);
