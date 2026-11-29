// OneGate verify runner — coordinator checklist, run from the project root:
//   node test/verify.js
// Starts the real server on a scratch port with a scratch DATA_DIR, starts two
// mock providers, and checks models, chat (stream + non-stream), messages,
// responses, fallback, token saver, dashboard routes and provider CRUD.
// Prints PASS/FAIL per check, exits non-zero on any failure, and cleans up
// its processes and temp dir.
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const GATEWAY_KEY = 'test-gateway-key-verify';
const SERVER_PORT = 18090;
const MOCK1_PORT = 18091;
const MOCK2_PORT = 18092;

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onegate-verify-'));
const children = [];
let failures = 0;
let passes = 0;

function log(...args) {
  console.log(...args);
}

function check(name, ok, detail) {
  if (ok) {
    passes++;
    log('PASS  ' + name);
  } else {
    failures++;
    log('FAIL  ' + name + (detail ? ' — ' + detail : ''));
  }
}

function spawnNode(script, env) {
  const child = spawn(process.execPath, [script], {
    cwd: ROOT,
    env: Object.assign({}, process.env, env),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  child._log = () => out;
  return child;
}

async function waitFor(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return true;
    } catch (e) { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

function api(pathname, opts) {
  return fetch('http://127.0.0.1:' + SERVER_PORT + pathname, Object.assign({
    headers: { authorization: 'Bearer ' + GATEWAY_KEY, 'content-type': 'application/json' },
  }, opts || {}));
}

async function apiJson(pathname, opts) {
  const res = await api(pathname, opts);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* leave null */ }
  return { res, json, text };
}

async function mockControl(port, mode) {
  const res = await fetch('http://127.0.0.1:' + port + '/__control', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode }),
  });
  return res.ok;
}

async function cleanup() {
  for (const child of children) {
    try { child.kill('SIGTERM'); } catch (e) { /* already dead */ }
  }
  await new Promise((r) => setTimeout(r, 500));
  for (const child of children) {
    try { if (!child.killed) child.kill('SIGKILL'); } catch (e) { /* ignore */ }
  }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
}

async function main() {
  const server = spawnNode(path.join(ROOT, 'server.js'), {
    PORT: String(SERVER_PORT),
    DATA_DIR: tmpDir,
    GATEWAY_KEY,
  });
  const mock1 = spawnNode(path.join(ROOT, 'test', 'mock-provider.js'), {
    MOCK_PORT: String(MOCK1_PORT), MOCK_MODE: 'ok',
  });
  const mock2 = spawnNode(path.join(ROOT, 'test', 'mock-provider.js'), {
    MOCK_PORT: String(MOCK2_PORT), MOCK_MODE: 'ok',
  });

  const serverUp = await waitFor('http://127.0.0.1:' + SERVER_PORT + '/healthz', 10000);
  check('server starts and /healthz returns ok', serverUp,
    serverUp ? '' : 'server output: ' + server._log());
  if (!serverUp) { await cleanup(); process.exit(1); }
  const mocksUp = (await waitFor('http://127.0.0.1:' + MOCK1_PORT + '/v1/models', 10000)) &&
    (await waitFor('http://127.0.0.1:' + MOCK2_PORT + '/v1/models', 10000));
  check('mock providers start', mocksUp);
  if (!mocksUp) { await cleanup(); process.exit(1); }

  // --- Set up two mock providers via the dashboard API ---------------------
  const created1 = await apiJson('/api/providers', {
    method: 'POST',
    body: JSON.stringify({
      name: 'Mock One', type: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:' + MOCK1_PORT + '/v1',
      apiKey: '', priority: 1, timeoutMs: 10000,
    }),
  });
  check('create provider mock1 (201)', created1.res.status === 201,
    'status ' + created1.res.status + ' ' + created1.text.slice(0, 200));
  const mock1Id = created1.json && created1.json.id;

  const created2 = await apiJson('/api/providers', {
    method: 'POST',
    body: JSON.stringify({
      name: 'Mock Two', type: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:' + MOCK2_PORT + '/v1',
      apiKey: '', priority: 2, timeoutMs: 10000,
    }),
  });
  check('create provider mock2 (201)', created2.res.status === 201,
    'status ' + created2.res.status + ' ' + created2.text.slice(0, 200));
  const mock2Id = created2.json && created2.json.id;

  const disc1 = await apiJson('/api/providers/' + mock1Id + '/discover', { method: 'POST' });
  check('discover mock1 models', disc1.res.ok && disc1.json && disc1.json.count === 2,
    JSON.stringify(disc1.json));
  const disc2 = await apiJson('/api/providers/' + mock2Id + '/discover', { method: 'POST' });
  check('discover mock2 models', disc2.res.ok && disc2.json && disc2.json.count === 2,
    JSON.stringify(disc2.json));

  // --- /v1/models ------------------------------------------------------------
  const models = await apiJson('/v1/models');
  const modelIds = (models.json && models.json.data || []).map((m) => m.id);
  check('/v1/models lists mock models',
    models.res.ok && modelIds.includes('mock-echo') && modelIds.includes('mock-echo-2'),
    JSON.stringify(modelIds));

  // --- /v1/chat/completions non-stream ---------------------------------------
  const chat = await apiJson('/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      model: 'mock-echo',
      messages: [{ role: 'user', content: 'hello chat' }],
    }),
  });
  const chatText = chat.json && chat.json.choices && chat.json.choices[0] &&
    chat.json.choices[0].message && chat.json.choices[0].message.content;
  check('chat completions non-stream echoes',
    chat.res.ok && chatText === 'Echo: hello chat',
    'status ' + chat.res.status + ' ' + chat.text.slice(0, 200));
  check('chat non-stream returns usage',
    !!(chat.json && chat.json.usage && chat.json.usage.prompt_tokens > 0),
    JSON.stringify(chat.json && chat.json.usage));

  // --- /v1/chat/completions stream -------------------------------------------
  const streamRes = await api('/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      model: 'mock-echo',
      messages: [{ role: 'user', content: 'hello stream' }],
      stream: true,
    }),
  });
  const streamText = await streamRes.text();
  // Concatenate the delta contents across SSE chunks (text is split per chunk).
  let streamed = '';
  for (const line of streamText.split('\n')) {
    if (!line.startsWith('data: ') || line.includes('[DONE]')) continue;
    try {
      const chunk = JSON.parse(line.slice(6));
      streamed += (chunk.choices && chunk.choices[0] && chunk.choices[0].delta && chunk.choices[0].delta.content) || '';
    } catch (e) { /* ignore */ }
  }
  check('chat completions stream echoes and ends with [DONE]',
    streamRes.ok && streamed === 'Echo: hello stream' && streamText.includes('data: [DONE]'),
    'status ' + streamRes.status + ' streamed=' + JSON.stringify(streamed));

  // --- /v1/messages -----------------------------------------------------------
  const msgs = await apiJson('/v1/messages', {
    method: 'POST',
    body: JSON.stringify({
      model: 'mock-echo',
      messages: [{ role: 'user', content: 'hello anthropic' }],
      max_tokens: 100,
    }),
  });
  const msgText = msgs.json && msgs.json.content && msgs.json.content[0] && msgs.json.content[0].text;
  check('/v1/messages returns Anthropic shape echo',
    msgs.res.ok && msgs.json.type === 'message' && msgs.json.role === 'assistant' &&
    msgText === 'Echo: hello anthropic' &&
    msgs.json.usage && typeof msgs.json.usage.input_tokens === 'number',
    'status ' + msgs.res.status + ' ' + msgs.text.slice(0, 300));

  // --- /v1/messages stream ----------------------------------------------------
  const msgStreamRes = await api('/v1/messages', {
    method: 'POST',
    body: JSON.stringify({
      model: 'mock-echo',
      messages: [{ role: 'user', content: 'hello anthropic stream' }],
      max_tokens: 100,
      stream: true,
    }),
  });
  const msgStreamText = await msgStreamRes.text();
  let msgStreamed = '';
  for (const line of msgStreamText.split('\n')) {
    if (!line.startsWith('data: ')) continue;
    try {
      const ev = JSON.parse(line.slice(6));
      if (ev.delta && ev.delta.type === 'text_delta') msgStreamed += ev.delta.text || '';
    } catch (e) { /* ignore */ }
  }
  check('/v1/messages stream emits Anthropic events',
    msgStreamRes.ok && msgStreamText.includes('event: message_start') &&
    msgStreamed === 'Echo: hello anthropic stream' &&
    msgStreamText.includes('event: message_stop'),
    'status ' + msgStreamRes.status + ' streamed=' + JSON.stringify(msgStreamed));

  // --- /v1/responses -----------------------------------------------------------
  const resp = await apiJson('/v1/responses', {
    method: 'POST',
    body: JSON.stringify({ model: 'mock-echo', input: 'hello responses' }),
  });
  const respText = resp.json && resp.json.output && resp.json.output[0] &&
    resp.json.output[0].content && resp.json.output[0].content[0] && resp.json.output[0].content[0].text;
  check('/v1/responses works',
    resp.res.ok && resp.json.object === 'response' && resp.json.status === 'completed' &&
    respText === 'Echo: hello responses',
    'status ' + resp.res.status + ' ' + resp.text.slice(0, 300));

  // --- Fallback: mock1 429 -> mock2 succeeds ----------------------------------
  await mockControl(MOCK1_PORT, 'fail429');
  const fb = await apiJson('/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      model: 'mock-echo',
      messages: [{ role: 'user', content: 'hello fallback' }],
    }),
  });
  const fbText = fb.json && fb.json.choices && fb.json.choices[0] &&
    fb.json.choices[0].message && fb.json.choices[0].message.content;
  check('fallback: mock1 429 -> mock2 succeeds',
    fb.res.ok && fbText === 'Echo: hello fallback',
    'status ' + fb.res.status + ' ' + fb.text.slice(0, 200));
  const logAfterFb = await apiJson('/api/usage/log?limit=5');
  const fbEntry = (logAfterFb.json && logAfterFb.json.entries || [])
    .find((e) => e.model === 'mock-echo' && e.fallbackUsed);
  check('usage log records fallbackUsed with 2 attempts',
    !!(fbEntry && fbEntry.attempts && fbEntry.attempts.length === 2 &&
      fbEntry.attempts[0].providerId === mock1Id && fbEntry.attempts[1].providerId === mock2Id),
    JSON.stringify(logAfterFb.json && logAfterFb.json.entries));
  await mockControl(MOCK1_PORT, 'ok');

  // --- Token saver --------------------------------------------------------------
  const bloated = [];
  bloated.push({ role: 'system', content: 'You   are    a   helpful    assistant.   ' });
  bloated.push({ role: 'system', content: 'Always   answer   briefly.   ' });
  for (let i = 0; i < 25; i++) {
    bloated.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: 'filler   message   number   ' + i + '   with   extra    spaces.   ' });
  }
  bloated.push({ role: 'user', content: 'hello   saver    world' });
  const saverRes = await api('/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({ model: 'mock-echo', messages: bloated }),
  });
  const savedHeader = saverRes.headers.get('x-onegate-tokens-saved');
  const saverJson = await saverRes.json().catch(() => null);
  const saverText = saverJson && saverJson.choices && saverJson.choices[0] &&
    saverJson.choices[0].message && saverJson.choices[0].message.content;
  check('token saver reports saved tokens via header',
    saverRes.ok && savedHeader !== null && Number(savedHeader) > 0,
    'header=' + savedHeader);
  check('token saver trims the echoed prompt',
    saverText === 'Echo: hello saver world',
    JSON.stringify(saverText));

  // --- Dashboard routes ---------------------------------------------------------
  const dashRoutes = [
    '/api/status', '/api/providers', '/api/models',
    '/api/usage', '/api/usage?range=7d', '/api/usage/log',
    '/api/settings', '/api/freetier',
  ];
  let dashOk = true;
  let dashDetail = '';
  for (const route of dashRoutes) {
    const r = await api(route);
    if (r.status !== 200) { dashOk = false; dashDetail += route + '=' + r.status + ' '; }
  }
  check('dashboard routes return 200', dashOk, dashDetail);

  // --- Auth: wrong key rejected --------------------------------------------------
  const badAuth = await fetch('http://127.0.0.1:' + SERVER_PORT + '/api/status', {
    headers: { authorization: 'Bearer wrong-key' },
  });
  check('wrong gateway key -> 401', badAuth.status === 401, 'status ' + badAuth.status);

  // --- Provider CRUD end-to-end ---------------------------------------------------
  const created = await apiJson('/api/providers', {
    method: 'POST',
    body: JSON.stringify({
      name: 'CRUD Test', type: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:' + MOCK2_PORT + '/v1',
      apiKey: 'secret-key-1234', priority: 5,
    }),
  });
  const crudId = created.json && created.json.id;
  check('CRUD: create returns 201, masks apiKey',
    created.res.status === 201 && created.json && !('apiKey' in created.json) &&
    created.json.apiKeySet === true && created.json.apiKeyLast4 === '1234',
    'status ' + created.res.status + ' ' + created.text.slice(0, 200));
  const listed = await apiJson('/api/providers');
  check('CRUD: created provider appears in list',
    !!(listed.json && listed.json.providers || []).find((p) => p.id === crudId),
    JSON.stringify((listed.json && listed.json.providers || []).map((p) => p.id)));
  const updated = await apiJson('/api/providers/' + crudId, {
    method: 'PUT',
    body: JSON.stringify({ priority: 7, enabled: false }),
  });
  check('CRUD: update changes priority/enabled',
    updated.res.ok && updated.json && updated.json.priority === 7 && updated.json.enabled === false,
    JSON.stringify(updated.json));
  const deleted = await apiJson('/api/providers/' + crudId, { method: 'DELETE' });
  const listedAfter = await apiJson('/api/providers');
  check('CRUD: delete removes provider',
    deleted.res.ok && deleted.json && deleted.json.ok === true &&
    !((listedAfter.json && listedAfter.json.providers) || []).find((p) => p.id === crudId),
    JSON.stringify(deleted.json));

  // --- /v1/models unknown model -> 404 -------------------------------------------
  const unknown = await apiJson('/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({ model: 'no-such-model', messages: [{ role: 'user', content: 'hi' }] }),
  });
  check('unknown model -> 404 model_not_found',
    unknown.res.status === 404 && unknown.json && unknown.json.error && unknown.json.error.code === 'model_not_found',
    'status ' + unknown.res.status + ' ' + unknown.text.slice(0, 200));

  await cleanup();
  log('\n' + passes + ' passed, ' + failures + ' failed');
  process.exit(failures ? 1 : 0);
}

main().catch(async (err) => {
  console.error('verify runner error: ' + (err && err.stack || err));
  await cleanup();
  process.exit(1);
});
