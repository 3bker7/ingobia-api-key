// محوّلات المزودين: تحويل طلب بشكل OpenAI لصيغة المزود، وترجمة الرد/الستريم للعكس.
const enc = new TextEncoder();

export const PROVIDERS = ['openai', 'openrouter', 'groq', 'google', 'anthropic'] as const;
export type ProviderId = (typeof PROVIDERS)[number];

export interface StreamStats {
  contentChars: number;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
  finish?: string | null;
}

export interface Adapter {
  buildRequest(base: string, apiKey: string, model: string, body: any, stream: boolean): { url: string; headers: Record<string, string>; body: string };
  toOpenAI(json: any, model: string): any;
  streamToOpenAI(upstream: ReadableStream<Uint8Array>, model: string, stats: StreamStats): ReadableStream<Uint8Array>;
}

function trimSlash(s: string) {
  return s.replace(/\/+$/, '');
}

function mapFinish(r?: string | null): string | null {
  if (!r) return null;
  const x = String(r).toUpperCase();
  if (['STOP', 'END_TURN', 'STOP_SEQUENCE', 'COMPLETE', 'FINISH_REASON_STOP'].includes(x)) return 'stop';
  if (['MAX_TOKENS', 'LENGTH', 'MAX_OUTPUT_TOKENS'].includes(x)) return 'length';
  if (['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT'].includes(x)) return 'content_filter';
  if (['TOOL_CALLS', 'TOOL_USE', 'FUNCTION_CALL'].includes(x)) return 'tool_calls';
  return 'stop';
}

function chunkString(model: string, id: string, created: number, delta: any, finish: string | null, usage?: any) {
  const o: any = {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
  if (usage) o.usage = usage;
  return `data: ${JSON.stringify(o)}\n\n`;
}

async function* readLines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let buf = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      yield buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
    }
  }
  if (buf.trim()) yield buf;
}

function fromGenerator(gen: AsyncGenerator<Uint8Array>): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { value, done } = await gen.next();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    async cancel() {
      await gen.return?.(undefined as any);
    },
  });
}

// ---------- مزودين بشكل OpenAI (openai / openrouter / groq) ----------

function openAICompatible(baseUrl: string, opts: { streamUsage: boolean } = { streamUsage: true }): Adapter {
  return {
    buildRequest(base, apiKey, model, body, stream) {
      const payload: any = { ...body, model };
      if (stream) {
        payload.stream = true;
        if (opts.streamUsage && !payload.stream_options) payload.stream_options = { include_usage: true };
      } else {
        delete payload.stream;
        delete payload.stream_options;
      }
      return {
        url: `${trimSlash(base || baseUrl)}/chat/completions`,
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      };
    },
    toOpenAI(json, model) {
      return { ...json, model };
    },
    streamToOpenAI(upstream, model, stats) {
      async function* gen() {
        for await (const line of readLines(upstream)) {
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (data && data !== '[DONE]') {
            try {
              const j = JSON.parse(data);
              const t = j?.choices?.[0]?.delta?.content;
              if (typeof t === 'string') stats.contentChars += t.length;
              const f = j?.choices?.[0]?.finish_reason;
              if (f) stats.finish = f;
              if (j?.usage) {
                stats.usage = {
                  prompt_tokens: j.usage.prompt_tokens ?? 0,
                  completion_tokens: j.usage.completion_tokens ?? 0,
                  total_tokens: j.usage.total_tokens ?? 0,
                };
              }
            } catch {}
          }
          yield enc.encode(`${line}\n\n`);
        }
        yield enc.encode('data: [DONE]\n\n');
      }
      return fromGenerator(gen());
    },
  };
}

// ---------- Google Gemini ----------

function toGeminiBody(body: any) {
  const messages: any[] = Array.isArray(body.messages) ? body.messages : [];
  let system: string | undefined;
  const contents: any[] = [];
  for (const m of messages) {
    const text =
      typeof m?.content === 'string'
        ? m.content
        : Array.isArray(m?.content)
          ? m.content.map((p: any) => (typeof p === 'string' ? p : p?.text ?? '')).join('')
          : '';
    if (m?.role === 'system' || m?.role === 'developer') {
      system = system ? `${system}\n${text}` : text;
      continue;
    }
    contents.push({ role: m?.role === 'assistant' ? 'model' : 'user', parts: [{ text }] });
  }
  const payload: any = { contents };
  if (system) payload.systemInstruction = { parts: [{ text: system }] };
  const gc: any = {};
  if (typeof body.temperature === 'number') gc.temperature = body.temperature;
  if (typeof body.top_p === 'number') gc.topP = body.top_p;
  if (typeof body.max_tokens === 'number') gc.maxOutputTokens = body.max_tokens;
  if (body.stop) gc.stopSequences = Array.isArray(body.stop) ? body.stop : [body.stop];
  if (Object.keys(gc).length) payload.generationConfig = gc;
  return payload;
}

const googleAdapter: Adapter = {
  buildRequest(base, apiKey, model, body, stream) {
    const path = stream
      ? `models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`
      : `models/${encodeURIComponent(model)}:generateContent`;
    return {
      url: `${trimSlash(base)}/${path}`,
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(toGeminiBody(body)),
    };
  },
  toOpenAI(json, model) {
    const cand = json?.candidates?.[0];
    const text = (cand?.content?.parts ?? []).map((p: any) => p?.text ?? '').join('');
    const u = json?.usageMetadata;
    return {
      id: `chatcmpl-gw-${Math.random().toString(36).slice(2, 12)}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: mapFinish(cand?.finishReason) }],
      usage: {
        prompt_tokens: u?.promptTokenCount ?? 0,
        completion_tokens: u?.candidatesTokenCount ?? 0,
        total_tokens: u?.totalTokenCount ?? 0,
      },
    };
  },
  streamToOpenAI(upstream, model, stats) {
    const id = `chatcmpl-gw-${Math.random().toString(36).slice(2, 12)}`;
    const created = Math.floor(Date.now() / 1000);
    async function* gen() {
      yield enc.encode(chunkString(model, id, created, { role: 'assistant', content: '' }, null));
      for await (const line of readLines(upstream)) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        let j: any;
        try {
          j = JSON.parse(data);
        } catch {
          continue;
        }
        const cand = j?.candidates?.[0];
        const text = (cand?.content?.parts ?? []).map((p: any) => p?.text ?? '').join('');
        if (text) {
          stats.contentChars += text.length;
          yield enc.encode(chunkString(model, id, created, { content: text }, null));
        }
        if (cand?.finishReason) stats.finish = cand.finishReason;
        if (j?.usageMetadata) {
          stats.usage = {
            prompt_tokens: j.usageMetadata.promptTokenCount ?? 0,
            completion_tokens: j.usageMetadata.candidatesTokenCount ?? 0,
            total_tokens: j.usageMetadata.totalTokenCount ?? 0,
          };
        }
      }
      yield enc.encode(chunkString(model, id, created, {}, mapFinish(stats.finish), stats.usage));
      yield enc.encode('data: [DONE]\n\n');
    }
    return fromGenerator(gen());
  },
};

// ---------- Anthropic ----------

function toAnthropicBody(body: any) {
  const messages: any[] = Array.isArray(body.messages) ? body.messages : [];
  let system: string | undefined;
  const out: any[] = [];
  for (const m of messages) {
    const text =
      typeof m?.content === 'string'
        ? m.content
        : Array.isArray(m?.content)
          ? m.content.map((p: any) => (typeof p === 'string' ? p : p?.text ?? '')).join('')
          : '';
    if (m?.role === 'system' || m?.role === 'developer') {
      system = system ? `${system}\n${text}` : text;
      continue;
    }
    out.push({ role: m?.role === 'assistant' ? 'assistant' : 'user', content: text });
  }
  const payload: any = {
    max_tokens: typeof body.max_tokens === 'number' ? body.max_tokens : 1024,
    messages: out,
  };
  if (system) payload.system = system;
  if (typeof body.temperature === 'number') payload.temperature = body.temperature;
  if (typeof body.top_p === 'number') payload.top_p = body.top_p;
  if (body.stop) payload.stop_sequences = Array.isArray(body.stop) ? body.stop : [body.stop];
  return payload;
}

const anthropicAdapter: Adapter = {
  buildRequest(base, apiKey, model, body, stream) {
    const payload = toAnthropicBody(body);
    payload.model = model;
    if (stream) payload.stream = true;
    return {
      url: `${trimSlash(base)}/v1/messages`,
      headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    };
  },
  toOpenAI(json, model) {
    const text = (json?.content ?? []).filter((b: any) => b?.type === 'text').map((b: any) => b.text).join('');
    return {
      id: json?.id ?? `chatcmpl-gw-${Math.random().toString(36).slice(2, 12)}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: mapFinish(json?.stop_reason) }],
      usage: {
        prompt_tokens: json?.usage?.input_tokens ?? 0,
        completion_tokens: json?.usage?.output_tokens ?? 0,
        total_tokens: (json?.usage?.input_tokens ?? 0) + (json?.usage?.output_tokens ?? 0),
      },
    };
  },
  streamToOpenAI(upstream, model, stats) {
    const id = `chatcmpl-gw-${Math.random().toString(36).slice(2, 12)}`;
    const created = Math.floor(Date.now() / 1000);
    async function* gen() {
      yield enc.encode(chunkString(model, id, created, { role: 'assistant', content: '' }, null));
      let inTok = 0;
      let outTok = 0;
      for await (const line of readLines(upstream)) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        let j: any;
        try {
          j = JSON.parse(data);
        } catch {
          continue;
        }
        if (j.type === 'message_start' && j.message?.usage) inTok = j.message.usage.input_tokens ?? 0;
        if (j.type === 'content_block_delta' && j.delta?.type === 'text_delta') {
          const t = j.delta.text ?? '';
          if (t) {
            stats.contentChars += t.length;
            yield enc.encode(chunkString(model, id, created, { content: t }, null));
          }
        }
        if (j.type === 'message_delta') {
          if (j.usage?.output_tokens != null) outTok = j.usage.output_tokens;
          if (j.delta?.stop_reason) stats.finish = j.delta.stop_reason;
        }
        if (j.type === 'error') {
          yield enc.encode(`data: ${JSON.stringify({ error: j.error })}\n\n`);
        }
      }
      stats.usage = { prompt_tokens: inTok, completion_tokens: outTok, total_tokens: inTok + outTok };
      yield enc.encode(chunkString(model, id, created, {}, mapFinish(stats.finish), stats.usage));
      yield enc.encode('data: [DONE]\n\n');
    }
    return fromGenerator(gen());
  },
};

const openaiAdapter = openAICompatible('https://api.openai.com/v1');
const openrouterAdapter = openAICompatible('https://openrouter.ai/api/v1');
const groqAdapter = openAICompatible('https://api.groq.com/openai/v1');

export function baseUrlFor(env: any, provider: string): string {
  switch (provider) {
    case 'openai':
      return env.OPENAI_BASE_URL || 'https://api.openai.com/v1';
    case 'openrouter':
      return env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1';
    case 'groq':
      return env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1';
    case 'google':
      return env.GOOGLE_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta';
    case 'anthropic':
      return env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com';
    default:
      throw new Error(`مزود غير معروف: ${provider}`);
  }
}

export function getAdapter(provider: string): Adapter {
  switch (provider) {
    case 'openai':
      return openaiAdapter;
    case 'openrouter':
      return openrouterAdapter;
    case 'groq':
      return groqAdapter;
    case 'google':
      return googleAdapter;
    case 'anthropic':
      return anthropicAdapter;
    default:
      throw new Error(`مزود غير معروف: ${provider}`);
  }
}
