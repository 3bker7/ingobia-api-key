// مخدم وهمي للمزودين — للاختبار المحلي فقط. بيقلّد OpenAI وGemini وAnthropic.
// سلوك المفتاح بيتحدد من اسمه: bad = 401، quota = 429 (رصيد خلص)، rl = 429 (مؤقت)،
// down = 500، flaky = 429 أول مرتين بعدين شغال، أي حاجة تانية = شغال.
import http from 'node:http';

const PORT = Number(process.env.MOCK_PORT || 8788);
const stats = { keys: {}, calls: [] };
const flakySeen = {};

function keyOf(req, url) {
  const a = req.headers['authorization'] || '';
  if (a.toLowerCase().startsWith('bearer ')) return a.slice(7).trim();
  if (req.headers['x-goog-api-key']) return String(req.headers['x-goog-api-key']);
  if (req.headers['x-api-key']) return String(req.headers['x-api-key']);
  return url.searchParams.get('key') || '';
}

function behavior(key) {
  if (!key) return 'auth';
  if (key.includes('bad')) return 'auth';
  if (key.includes('quota')) return 'quota';
  if (key.includes('rl')) return 'ratelimit';
  if (key.includes('down')) return 'server';
  if (key.includes('flaky')) {
    flakySeen[key] = (flakySeen[key] || 0) + 1;
    return flakySeen[key] <= 2 ? 'ratelimit' : 'ok';
  }
  return 'ok';
}

function fail(res, kind) {
  if (kind === 'auth') {
    res.writeHead(401, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ error: { message: 'Incorrect API key provided', type: 'invalid_request_error', code: 'invalid_api_key' } }));
  }
  if (kind === 'quota') {
    res.writeHead(429, { 'content-type': 'application/json' });
    return res.end(
      JSON.stringify({ error: { message: 'You exceeded your current quota, please check your plan and billing details.', type: 'insufficient_quota', code: 'insufficient_quota' } })
    );
  }
  if (kind === 'ratelimit') {
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '30' });
    return res.end(JSON.stringify({ error: { message: 'Rate limit reached for requests', type: 'requests', code: 'rate_limit_exceeded' } }));
  }
  res.writeHead(500, { 'content-type': 'application/json' });
  return res.end(JSON.stringify({ error: { message: 'upstream boom' } }));
}

function sse(res, lines) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  let i = 0;
  const tick = () => {
    if (i >= lines.length) return res.end();
    res.write(lines[i++]);
    setTimeout(tick, 15);
  };
  tick();
}

const KNOWN = {
  openai: ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6-luna', 'gpt-6.1-terra', 'gpt-4o-mini'],
  google: ['gemini-4-hydrogen', 'gemini-4-carbon', 'gemini-4-neon', 'gemini-3.8-flash'],
  anthropic: ['claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'],
};

function notFound(res, model) {
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { message: 'The model ' + model + ' does not exist', type: 'invalid_request_error', code: 'model_not_found' } }));
}

function handleOpenAI(req, res, body) {
  const model = body.model || 'mock-model';
  if (!KNOWN.openai.includes(model)) return notFound(res, model);
  const id = 'chatcmpl-mock-' + Math.random().toString(36).slice(2, 8);
  const created = Math.floor(Date.now() / 1000);
  const parts = ['رد ', 'من ', 'المخدم الوهمي'];
  if (body.stream) {
    const lines = [
      `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`,
      ...parts.map(
        (p) => `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { content: p }, finish_reason: null }] })}\n\n`
      ),
      `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
      `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [], usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } })}\n\n`,
      'data: [DONE]\n\n',
    ];
    return sse(res, lines);
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(
    JSON.stringify({
      id,
      object: 'chat.completion',
      created,
      model,
      choices: [{ index: 0, message: { role: 'assistant', content: parts.join('') }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
    })
  );
}

function handleGemini(req, res, url, body, stream) {
  const model = decodeURIComponent(url.pathname.split('/models/')[1] || 'gemini-mock').split(':')[0];
  if (!KNOWN.google.includes(model)) return notFound(res, model);
  const parts = ['رد ', 'من ', 'جيميناي الوهمي'];
  if (stream) {
    const lines = [
      ...parts.map((p) => `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: p }], role: 'model' } }] })}\n\n`),
      `data: ${JSON.stringify({ candidates: [{ content: { parts: [] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 5, totalTokenCount: 17 } })}\n\n`,
    ];
    return sse(res, lines);
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(
    JSON.stringify({
      candidates: [{ content: { parts: [{ text: parts.join('') }], role: 'model' }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 5, totalTokenCount: 17 },
      modelVersion: model,
    })
  );
}

function handleAnthropic(req, res, body) {
  if (!KNOWN.anthropic.includes(body.model)) return notFound(res, body.model);
  const parts = ['رد ', 'من ', 'كلود الوهمي'];
  if (body.stream) {
    const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify(Object.assign({ type }, data))}\n\n`;
    const lines = [
      ev('message_start', { message: { id: 'msg_mock', usage: { input_tokens: 9, output_tokens: 0 } } }),
      ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
      ...parts.map((p) => ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: p } })),
      ev('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } }),
      ev('message_stop', {}),
    ];
    return sse(res, lines);
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(
    JSON.stringify({
      id: 'msg_mock',
      type: 'message',
      role: 'assistant',
      model: body.model,
      content: [{ type: 'text', text: parts.join('') }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 9, output_tokens: 4 },
    })
  );
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    if (url.pathname === '/_stats') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(stats, null, 2));
    }
    if (url.pathname === '/_reset') {
      stats.keys = {};
      stats.calls = [];
      for (const k of Object.keys(flakySeen)) delete flakySeen[k];
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end('{"ok":true}');
    }

    const key = keyOf(req, url);
    const kind = behavior(key);
    stats.keys[key] = stats.keys[key] || { calls: 0, last: null };
    stats.keys[key].calls++;
    stats.keys[key].last = kind === 'ok' ? 200 : kind;
    stats.calls.push({ path: url.pathname, key, kind, at: Date.now() });

    if (kind !== 'ok') return fail(res, kind);

    let body = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {}

    if (url.pathname.startsWith('/google/')) return handleGemini(req, res, url, body, url.searchParams.get('alt') === 'sse');
    if (url.pathname.startsWith('/anthropic/')) return handleAnthropic(req, res, body);
    if (url.pathname.endsWith('/chat/completions')) return handleOpenAI(req, res, body);

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'model not found: ' + url.pathname, code: 'model_not_found' } }));
  });
});

server.listen(PORT, '127.0.0.1', () => console.log('mock upstream on http://127.0.0.1:' + PORT));
