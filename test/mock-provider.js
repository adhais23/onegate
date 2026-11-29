// OneGate test mock provider — zero-dependency OpenAI-compatible server.
// Also speaks the Anthropic Messages API and the minimal Responses API so the
// gateway's protocol translation can be tested end to end.
//
// Modes (env MOCK_MODE, or POST /__control {mode}):
//   ok      — normal echo replies
//   fail429 — every AI call returns 429 (tests gateway fallback)
//   fail500 — every AI call returns 500
//   slow    — 3s delay, then normal replies
// Port from env MOCK_PORT (default 18080).
'use strict';

const http = require('http');

let mode = process.env.MOCK_MODE || 'ok';
const port = Number(process.env.MOCK_PORT || 18080);

const MODELS = [
  { id: 'mock-echo', object: 'model', created: 1700000000, owned_by: 'onegate-mock' },
  { id: 'mock-echo-2', object: 'model', created: 1700000000, owned_by: 'onegate-mock' },
];

// Extract plain text from OpenAI-style content (string or [{type:'text'|'image_url',...}]).
function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b && (b.type === 'text' || b.type === 'input_text'))
      .map((b) => b.text || '')
      .join('');
  }
  return '';
}

// Last user message text from a chat-completions messages array.
function lastUserText(messages) {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i] && messages[i].role === 'user') return textOf(messages[i].content);
  }
  return '';
}

function estimateTokens(text) {
  return Math.max(1, Math.ceil(String(text || '').length / 4));
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function openAiError(res, status, message, code) {
  sendJson(res, status, {
    error: { message, type: status === 429 ? 'rate_limit_error' : 'server_error', code: code || 'mock_error' },
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function maybeFail(res) {
  if (mode === 'fail429') {
    openAiError(res, 429, 'mock rate limit', 'rate_limit_exceeded');
    return true;
  }
  if (mode === 'fail500') {
    openAiError(res, 500, 'mock internal error', 'internal_error');
    return true;
  }
  return false;
}

function maybeSlow() {
  return mode === 'slow' ? new Promise((r) => setTimeout(r, 3000)) : Promise.resolve();
}

function handleChatCompletions(body, res) {
  const model = body.model || 'mock-echo';
  const reply = 'Echo: ' + lastUserText(body.messages);
  const promptTokens = estimateTokens(JSON.stringify(body.messages || []));
  const completionTokens = estimateTokens(reply);
  const usage = {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  };
  const id = 'chatcmpl-mock-' + Math.random().toString(36).slice(2, 10);

  if (body.stream) {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    // Split the reply into word-ish chunks so streaming is exercised.
    const words = reply.split(/(?<= )/);
    for (const w of words) {
      const chunk = {
        id,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, delta: { role: 'assistant', content: w }, finish_reason: null }],
      };
      res.write('data: ' + JSON.stringify(chunk) + '\n\n');
    }
    const done = {
      id,
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage,
    };
    res.write('data: ' + JSON.stringify(done) + '\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }

  sendJson(res, 200, {
    id,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }],
    usage,
  });
}

function handleMessages(body, res) {
  const msgs = Array.isArray(body.messages) ? body.messages : [];
  const reply = 'Echo: ' + lastUserText(msgs);
  const inputTokens = estimateTokens(JSON.stringify(msgs));
  const outputTokens = estimateTokens(reply);
  const model = body.model || 'mock-echo';
  if (body.stream) {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    res.write('event: message_start\ndata: ' + JSON.stringify({
      type: 'message_start',
      message: {
        id: 'msg-mock-' + Math.random().toString(36).slice(2, 10),
        type: 'message', role: 'assistant', model, content: [],
        stop_reason: null, stop_sequence: null,
        usage: { input_tokens: inputTokens, output_tokens: 0 },
      },
    }) + '\n\n');
    res.write('event: content_block_start\ndata: ' + JSON.stringify({
      type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' },
    }) + '\n\n');
    for (const w of reply.split(/(?<= )/)) {
      res.write('event: content_block_delta\ndata: ' + JSON.stringify({
        type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: w },
      }) + '\n\n');
    }
    res.write('event: content_block_stop\ndata: ' + JSON.stringify({ type: 'content_block_stop', index: 0 }) + '\n\n');
    res.write('event: message_delta\ndata: ' + JSON.stringify({
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: outputTokens },
    }) + '\n\n');
    res.write('event: message_stop\ndata: ' + JSON.stringify({ type: 'message_stop' }) + '\n\n');
    res.end();
    return;
  }
  sendJson(res, 200, {
    id: 'msg-mock-' + Math.random().toString(36).slice(2, 10),
    type: 'message',
    role: 'assistant',
    model,
    content: [{ type: 'text', text: reply }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: inputTokens, output_tokens: outputTokens },
  });
}

function handleResponses(body, res) {
  const input = body.input;
  let userText = '';
  if (typeof input === 'string') userText = input;
  else if (Array.isArray(input)) {
    const last = [...input].reverse().find((m) => m && (m.role === 'user' || m.type === 'message'));
    if (last) userText = textOf(last.content);
  }
  const reply = 'Echo: ' + userText;
  const model = body.model || 'mock-echo';
  const inputTokens = estimateTokens(JSON.stringify(input || ''));
  const outputTokens = estimateTokens(reply);
  const respObj = {
    id: 'resp-mock-' + Math.random().toString(36).slice(2, 10),
    object: 'response',
    status: 'completed',
    model,
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: reply }] }],
    usage: { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: inputTokens + outputTokens },
  };

  if (body.stream) {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    res.write('data: ' + JSON.stringify({ type: 'response.created', response: { ...respObj, status: 'in_progress', output: [] } }) + '\n\n');
    for (const w of reply.split(/(?<= )/)) {
      res.write('data: ' + JSON.stringify({ type: 'response.output_text.delta', delta: w }) + '\n\n');
    }
    res.write('data: ' + JSON.stringify({ type: 'response.completed', response: respObj }) + '\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }
  sendJson(res, 200, respObj);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');

    if (req.method === 'POST' && url.pathname === '/__control') {
      const body = await readBody(req);
      if (body.mode && ['ok', 'fail429', 'fail500', 'slow'].includes(body.mode)) {
        mode = body.mode;
        sendJson(res, 200, { ok: true, mode });
      } else {
        sendJson(res, 400, { ok: false, error: 'unknown mode' });
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/models') {
      sendJson(res, 200, { object: 'list', data: MODELS });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      if (maybeFail(res)) return;
      await maybeSlow();
      const body = await readBody(req);
      handleChatCompletions(body, res);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/messages') {
      if (maybeFail(res)) return;
      await maybeSlow();
      const body = await readBody(req);
      handleMessages(body, res);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/responses') {
      if (maybeFail(res)) return;
      await maybeSlow();
      const body = await readBody(req);
      handleResponses(body, res);
      return;
    }

    sendJson(res, 404, { error: { message: 'not found', type: 'not_found', code: 'not_found' } });
  } catch (err) {
    if (!res.headersSent) sendJson(res, 500, { error: { message: String(err && err.message || err), type: 'server_error', code: 'mock_error' } });
    else res.end();
  }
});

server.listen(port, '127.0.0.1', () => {
  console.log('mock-provider listening on http://127.0.0.1:' + port + ' mode=' + mode);
});
