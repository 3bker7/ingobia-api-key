// منطق البوابة: التوجيه، سلسلة الفشل الكاملة، الدوران بين المفاتيح، التبريد، التسجيل.
import { decryptSecret, newId } from './crypto';
import * as db from './db';
import { baseUrlFor, getAdapter, PROVIDERS, type StreamStats } from './providers';
import {
  CONFIG_UPDATED_AT,
  TIERS,
  TIER_RULE,
  blended,
  effectiveModels,
  estimateCost,
  pricingWarning,
  type ModelEntry,
  type Tier,
} from './config';

const CORS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization,content-type,x-api-key',
  'access-control-allow-methods': 'GET,POST,DELETE,OPTIONS',
};

export class GatewayError extends Error {
  status: number;
  code: string;
  type: string;
  detail: any;
  constructor(status: number, message: string, code: string, type = 'invalid_request_error', detail: any = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.type = type;
    this.detail = detail;
  }
}

export function errorResponse(err: GatewayError) {
  return new Response(
    JSON.stringify({ error: { message: err.message, type: err.type, code: err.code, ...(err.detail ? { detail: err.detail } : {}) } }),
    { status: err.status, headers: { 'content-type': 'application/json; charset=utf-8', ...CORS } }
  );
}

export interface Target {
  provider: string;
  model: string;
  tier: string | null;
  source: 'explicit' | 'tier' | 'fallback' | 'degrade';
  entry?: ModelEntry | null;
}

export function parseModel(m: string): { provider: string; model: string } {
  const s = String(m || '').trim();
  const i = s.indexOf('/');
  if (i > 0) {
    const p = s.slice(0, i).toLowerCase();
    if ((PROVIDERS as readonly string[]).includes(p)) return { provider: p, model: s.slice(i + 1) };
    throw new GatewayError(
      404,
      `مزود غير معروف "${p}". المتاح: ${PROVIDERS.join(', ')}. اكتب الاسم بصيغة provider/model، أو استخدم cheap / balanced / best.`,
      'model_not_found'
    );
  }
  if (!s) throw new GatewayError(400, 'الحقل model مطلوب', 'missing_model');
  return { provider: 'openai', model: s };
}

/** كل المزودين اللي عندهم مفتاح شغال + موديل للفئة المطلوبة، مرتبين بالأرخص (تكلفة مختلطة) */
export function tierTargets(models: any, avail: Set<string>, tier: Tier, pinned?: string | null): Target[] {
  const out: Target[] = [];
  for (const provider of Object.keys(models)) {
    if (!avail.has(provider)) continue;
    if (pinned && provider !== pinned) continue;
    const entry: ModelEntry | null = models[provider]?.[tier] ?? null;
    if (!entry || !entry.id) continue;
    out.push({ provider, model: entry.id, tier, source: 'tier', entry });
  }
  out.sort((a, b) => blended(a.entry ?? null) - blended(b.entry ?? null));
  return out;
}

/**
 * سلسلة الأهداف بالترتيب:
 *  - اسم فئة (cheap/balanced/best): كل مزود بموديله في الفئة، الأرخص أولًا، ولو الفئة فاضية نرفع للفئة الأعلى.
 *  - موديل صريح: المزود المطلوب، ثم بديله المحدد، ثم (افتراضيًا) الموديل المتوازن عند باقي المزودين.
 */
export async function buildChain(env: any, tenantId: string, requested: string, opts: { allowDegrade: boolean }) {
  const models = await effectiveModels(env, tenantId);
  const avail = await db.availableProviders(env, tenantId);
  const [rawName, pinnedRaw] = String(requested || '').split('@');
  const name = rawName.trim();
  const pinned = pinnedRaw ? pinnedRaw.trim().toLowerCase() : null;
  const asTier = name.toLowerCase() as Tier;

  if ((TIERS as readonly string[]).includes(asTier)) {
    let usedTier: Tier = asTier;
    let escalated: { from: Tier; to: Tier } | null = null;
    let list = tierTargets(models, avail, usedTier, pinned);
    if (!list.length) {
      for (const t of TIERS.slice(TIERS.indexOf(asTier) + 1)) {
        const l = tierTargets(models, avail, t, pinned);
        if (l.length) {
          list = l;
          usedTier = t;
          escalated = { from: asTier, to: t };
          break;
        }
      }
    }
    if (!list.length) {
      throw new GatewayError(
        503,
        `مفيش موديل متاح لفئة "${asTier}"${pinned ? ` عند ${pinned}` : ''} ولا في الفئات الأعلى — مفيش مفاتيح مزود شغالة، أو الموديل مش محدد في الإعداد.`,
        'no_model_available',
        'server_error'
      );
    }
    return {
      targets: list,
      meta: { alias: asTier, requested_tier: asTier, tier: usedTier, escalated, pinned, degraded_to: null as string | null },
    };
  }

  const t = parseModel(requested);
  const targets: Target[] = [{ ...t, tier: null, source: 'explicit', entry: findEntry(models, t.provider, t.model) }];

  const fb = await db.getFallback(env, tenantId, String(requested));
  if (fb) {
    if ((TIERS as readonly string[]).includes(fb.toLowerCase())) {
      targets.push(...tierTargets(models, avail, fb.toLowerCase() as Tier));
    } else {
      const p = parseModel(fb);
      targets.push({ ...p, tier: null, source: 'fallback', entry: findEntry(models, p.provider, p.model) });
    }
  }

  if (opts.allowDegrade) {
    for (const cand of tierTargets(models, avail, 'balanced')) {
      if (!targets.some((x) => x.provider === cand.provider)) targets.push({ ...cand, source: 'degrade' });
    }
  }

  return { targets, meta: { alias: null, requested_tier: null, tier: null, escalated: null, pinned: null, degraded_to: null as string | null } };
}

function findEntry(models: any, provider: string, model: string): ModelEntry | null {
  for (const tier of TIERS) {
    const e = models?.[provider]?.[tier];
    if (e && e.id === model) return e;
  }
  return null;
}

// ---------- تصنيف أخطاء المزود ----------

type ErrKind = 'quota' | 'auth' | 'ratelimit' | 'server' | 'request';

export function classifyError(status: number, text: string): ErrKind {
  const t = (text || '').toLowerCase();
  if (status === 402) return 'quota';
  if (status === 429) {
    const quotaWords = ['insufficient_quota', 'quota exceeded', 'exceeded your current quota', 'billing', 'credit balance', 'per day', 'daily limit', 'out of credits'];
    if (quotaWords.some((w) => t.includes(w))) return 'quota';
    return 'ratelimit';
  }
  if (status === 401 || status === 403) return 'auth';
  if (status === 400 && (t.includes('api key not valid') || t.includes('api_key_invalid') || t.includes('invalid api key') || t.includes('incorrect api key')))
    return 'auth';
  if (status >= 500) return 'server';
  return 'request';
}

function cooldownMsFor(kind: ErrKind, env: any, retryAfter: string | null): number {
  const c429 = Number(env.COOLDOWN_429_SECONDS ?? 60) * 1000;
  const cauth = Number(env.COOLDOWN_AUTH_SECONDS ?? 600) * 1000;
  const ra = Number(retryAfter);
  if (kind === 'ratelimit') return Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 3_600_000) : c429;
  if (kind === 'auth') return cauth;
  return 15_000;
}

function estimateTokensFromText(text: string) {
  return Math.max(1, Math.ceil(String(text || '').length / 4));
}

function gwHeaders(meta: any, extra: Record<string, string> = {}) {
  const h: Record<string, string> = { ...CORS, 'x-gateway-config-updated': CONFIG_UPDATED_AT, ...extra };
  if (meta?.alias) h['x-gateway-alias'] = meta.alias;
  if (meta?.tier) h['x-gateway-tier'] = meta.tier;
  if (meta?.escalated) h['x-gateway-escalated'] = `${meta.escalated.from}->${meta.escalated.to}`;
  if (meta?.degraded_to) h['x-gateway-degraded-to'] = meta.degraded_to;
  const warn = pricingWarning();
  if (warn) h['x-gateway-config-warning'] = encodeURIComponent(warn);
  return h;
}

// ---------- /v1/models ----------

export async function handleModels(env: any, tenantId: string) {
  const models = await effectiveModels(env, tenantId);
  const avail = await db.availableProviders(env, tenantId);
  const data: any[] = TIERS.map((t) => ({
    id: t,
    object: 'model',
    owned_by: 'gateway',
    description: `أرخص موديل متاح في فئة ${t}، ولو الفئة فاضية بيرفع للفئة الأعلى`,
  }));
  for (const provider of Object.keys(models)) {
    for (const t of TIERS) {
      const e = models[provider][t];
      if (!e?.id) continue;
      data.push({
        id: `${provider}/${e.id}`,
        object: 'model',
        owned_by: provider,
        tier: t,
        available: avail.has(provider),
        context_tokens: e.context_tokens,
        pricing: { input_per_mtok: e.input_per_mtok, output_per_mtok: e.output_per_mtok },
        quality_note: e.quality_note,
      });
    }
  }
  return Response.json(
    { object: 'list', data, config_updated_at: CONFIG_UPDATED_AT, tier_rule: TIER_RULE },
    { headers: gwHeaders(null) }
  );
}

// ---------- /v1/chat/completions ----------

export async function handleChatCompletions(env: any, ctx: any, request: Request, apiKey: any) {
  const started = Date.now();
  const tenantId = apiKey.tenant_id;

  let body: any;
  const rawText = await request.text();
  try {
    body = JSON.parse(rawText);
  } catch {
    throw new GatewayError(400, 'الجسم مش JSON صالح', 'invalid_json');
  }
  if (!body || typeof body !== 'object') throw new GatewayError(400, 'الجسم لازم يكون JSON object', 'invalid_json');
  if (!body.model) throw new GatewayError(400, 'الحقل model مطلوب', 'missing_model');
  const stream = body.stream === true;
  const allowDegrade = body.fallback !== 'none';

  // حدود الاستخدام
  const nowMs = Date.now();
  const day = new Date(nowMs).toISOString().slice(0, 10);
  const minute = Math.floor(nowMs / 60000);
  const dayRow: any = await db.getCounter(env, apiKey.id, `d:${day}`);
  if (apiKey.daily_token_limit > 0 && dayRow && dayRow.tokens >= apiKey.daily_token_limit) {
    throw new GatewayError(
      429,
      `تجاوزت حد التوكنز اليومي للمفتاح (${dayRow.tokens}/${apiKey.daily_token_limit})`,
      'daily_token_limit_exceeded',
      'rate_limit_error'
    );
  }
  const minuteRow: any = await db.bumpCounter(env, apiKey.id, `m:${minute}`, 1, 0);
  if (apiKey.rpm_limit > 0 && minuteRow && minuteRow.requests > apiKey.rpm_limit) {
    throw new GatewayError(
      429,
      `تجاوزت حد الطلبات في الدقيقة (${minuteRow.requests}/${apiKey.rpm_limit})`,
      'rate_limit_exceeded',
      'rate_limit_error',
      { limit: apiKey.rpm_limit, window: '1m' }
    );
  }

  let chain: any;
  try {
    chain = await buildChain(env, tenantId, body.model, { allowDegrade });
  } catch (e: any) {
    if (e instanceof GatewayError && e.code === 'no_model_available') {
      const rep = await buildFailureReport(env, tenantId);
      throw new GatewayError(503, `${e.message} ${rep.short}`, 'all_keys_failed', 'server_error', { providers: rep.providers });
    }
    throw e;
  }
  const { targets, meta } = chain;
  const maxKeysPerProvider = Number(env.MAX_KEYS_PER_PROVIDER ?? 10);

  let attempts = 0;
  const tried: any[] = [];
  let lastError: { status: number; message: string } | null = null;

  for (const target of targets) {
    const keys = await db.pickProviderKeys(env, tenantId, target.provider, maxKeysPerProvider);
    if (!keys.length) {
      tried.push({ provider: target.provider, model: target.model, reason: 'no_keys_available' });
      continue;
    }
    for (const key of keys) {
      attempts++;

      let apiKeyPlain: string;
      try {
        apiKeyPlain = await decryptSecret(env.MASTER_KEY, key.secret_ct, key.secret_iv);
      } catch (e: any) {
        await db.markKeyCooldown(env, key.id, { cooldownMs: 3_600_000, error: `فك التشفير فشل: ${e?.message}` });
        tried.push({ provider: target.provider, key: key.key_hint, reason: 'decrypt_failed' });
        lastError = { status: 500, message: 'فشل فك تشفير مفتاح المزود — تأكد إن MASTER_KEY ما اتغيّرش' };
        continue;
      }

      const adapter = getAdapter(target.provider);
      const req = adapter.buildRequest(baseUrlFor(env, target.provider), apiKeyPlain, target.model, body, stream);

      let resp: Response;
      try {
        resp = await fetch(req.url, { method: 'POST', headers: req.headers, body: req.body });
      } catch (e: any) {
        await db.markKeyCooldown(env, key.id, { cooldownMs: 15_000, error: `network: ${e?.message ?? e}` });
        tried.push({ provider: target.provider, key: key.key_hint, reason: 'network' });
        lastError = { status: 502, message: `فشل الاتصال بمزود ${target.provider}` };
        continue;
      }

      if (resp.ok) {
        await db.markKeySuccess(env, key.id, Date.now());
        if (target.source === 'degrade') meta.degraded_to = `${target.provider}/${target.model}`;
        return await respondSuccess(env, ctx, {
          resp,
          adapter,
          target,
          meta,
          body,
          apiKey,
          providerKey: key,
          stream,
          attempts,
          started,
        });
      }

      const errText = await resp.text().catch(() => '');
      const kind = classifyError(resp.status, errText);
      tried.push({ provider: target.provider, key: key.key_hint, reason: `http_${resp.status}_${kind}` });

      if (kind === 'quota') {
        await db.markKeyExhausted(env, key.id, `${resp.status}: ${errText}`);
        lastError = { status: 429, message: `${target.provider}: المفتاح ${key.key_hint} خلص رصيده` };
        continue;
      }
      if (kind === 'auth') {
        await db.markKeyCooldown(env, key.id, {
          cooldownMs: cooldownMsFor(kind, env, resp.headers.get('retry-after')),
          error: `${resp.status}: ${errText}`,
          disableAfter: 3,
        });
        lastError = { status: 503, message: `${target.provider}: مفتاح مرفوض (${resp.status})` };
        continue;
      }
      if (kind === 'ratelimit' || kind === 'server') {
        await db.markKeyCooldown(env, key.id, {
          cooldownMs: cooldownMsFor(kind, env, resp.headers.get('retry-after')),
          error: `${resp.status}: ${errText}`,
        });
        lastError = { status: kind === 'ratelimit' ? 429 : 502, message: `${target.provider}: ${resp.status} ${errText.slice(0, 160)}` };
        continue;
      }

      // خطأ في الطلب نفسه (موديل غلط، صيغة غلط) — مفيش فايدة من مفتاح تاني
      await db.logRequest(env, {
        id: newId('req'),
        tenant_id: tenantId,
        api_key_id: apiKey.id,
        provider: target.provider,
        provider_key_id: key.id,
        model: `${target.provider}/${target.model}`,
        status: 'error',
        http_status: resp.status,
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
        tokens_estimated: 0,
        cost_usd: 0,
        latency_ms: Date.now() - started,
        attempts,
        stream: stream ? 1 : 0,
        error: errText.slice(0, 300),
        created_at: Date.now(),
      });
      throw new GatewayError(
        resp.status,
        `${target.provider} رفض الطلب: ${errText.slice(0, 300)}`,
        resp.status === 404 ? 'model_not_found' : 'upstream_error'
      );
    }
  }

  // كل السلسلة خلصت
  const report = await buildFailureReport(env, tenantId);
  await db.logRequest(env, {
    id: newId('req'),
    tenant_id: tenantId,
    api_key_id: apiKey.id,
    provider: targets[0]?.provider ?? 'unknown',
    provider_key_id: null,
    model: String(body.model),
    status: 'error',
    http_status: lastError?.status ?? 503,
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0,
    tokens_estimated: 0,
    cost_usd: 0,
    latency_ms: Date.now() - started,
    attempts,
    stream: stream ? 1 : 0,
    error: lastError?.message?.slice(0, 300) ?? 'all attempts failed',
    created_at: Date.now(),
  });

  throw new GatewayError(
    lastError?.status === 429 ? 429 : 503,
    `${report.headline} — ${attempts} محاولة على ${targets.length} هدف. ${report.short}`,
    lastError?.status === 429 ? 'all_keys_rate_limited' : 'all_keys_failed',
    'server_error',
    { tried, providers: report.providers }
  );
}

export async function buildFailureReport(env: any, tenantId: string) {
  const keys: any[] = (await db.listProviderKeys(env, tenantId)) as any[];
  const byProvider = new Map<string, any[]>();
  for (const k of keys) {
    if (!byProvider.has(k.provider)) byProvider.set(k.provider, []);
    byProvider.get(k.provider)!.push(k);
  }
  const now = Date.now();
  const providers: any[] = [];
  const parts: string[] = [];
  for (const [provider, list] of byProvider) {
    const items = list.map((k) => {
      let state = k.status;
      if (k.status === 'active' && k.cooldown_until > now) state = 'cooling';
      return {
        hint: k.key_hint,
        label: k.label,
        state,
        cooldown_until: k.cooldown_until > now ? k.cooldown_until : null,
        last_success_at: k.last_success_at,
        exhausted_at: k.exhausted_at,
        exhausted_reason: k.exhausted_reason,
        last_error: k.last_error,
        requests: k.request_count,
      };
    });
    providers.push({ provider, keys: items });
    const counts: Record<string, number> = {};
    for (const i of items) counts[i.state] = (counts[i.state] ?? 0) + 1;
    const label = (s: string) => ({ exhausted: 'خلص رصيده', cooling: 'في تبريد', disabled: 'معطّل', active: 'متاح' } as any)[s] ?? s;
    const desc = Object.entries(counts).map(([s, n]) => `${n} ${label(s)}`).join('، ');
    const lastOk = items.map((i) => i.last_success_at).filter(Boolean).sort().pop();
    parts.push(`${provider}: ${desc}${lastOk ? ` (آخر نجاح ${new Date(lastOk).toISOString().slice(0, 16).replace('T', ' ')} UTC)` : ' (ولا مرة نجح)'}`);
  }
  return {
    headline: 'كل المفاتيح خلصت أو فشلت',
    short: parts.join(' | ') || 'مفيش مفاتيح مضافة',
    providers,
  };
}

async function respondSuccess(env: any, ctx: any, o: any) {
  const { resp, adapter, target, meta, body, apiKey, providerKey, stream, attempts, started } = o;
  const resolved = `${target.provider}/${target.model}`;
  const extraHeaders: Record<string, string> = {
    'x-gateway-model': resolved,
    'x-gateway-provider': target.provider,
    'x-gateway-attempts': String(attempts),
    'x-gateway-key': providerKey.key_hint,
    'x-gateway-source': target.source,
  };

  if (!stream) {
    const json = await resp.json();
    const oa = adapter.toOpenAI(json, target.model);
    const u = oa?.usage ?? {};
    const prompt_tokens = Number(u.prompt_tokens ?? 0);
    const completion_tokens = Number(u.completion_tokens ?? 0);
    const total_tokens = Number(u.total_tokens ?? prompt_tokens + completion_tokens);
    const cost = estimateCost(target.entry, prompt_tokens, completion_tokens);

    oa.gateway = {
      provider: target.provider,
      model: resolved,
      tier: target.tier ?? meta?.tier ?? null,
      alias: meta?.alias ?? null,
      escalated: meta?.escalated ?? null,
      degraded_to: meta?.degraded_to ?? null,
      attempts,
      cost_usd_estimate: cost.usd,
      pricing_known: cost.known,
      config_updated_at: CONFIG_UPDATED_AT,
      config_warning: pricingWarning(),
    };

    ctx.waitUntil(
      (async () => {
        await db.logRequest(env, {
          id: newId('req'),
          tenant_id: apiKey.tenant_id,
          api_key_id: apiKey.id,
          provider: target.provider,
          provider_key_id: providerKey.id,
          model: resolved,
          status: 'ok',
          http_status: 200,
          prompt_tokens,
          completion_tokens,
          total_tokens,
          tokens_estimated: 0,
          cost_usd: cost.usd,
          latency_ms: Date.now() - started,
          attempts,
          stream: 0,
          error: null,
          created_at: Date.now(),
        });
        await db.addProviderKeyTokens(env, providerKey.id, total_tokens);
        const day = new Date().toISOString().slice(0, 10);
        await db.bumpCounter(env, apiKey.id, `d:${day}`, 0, total_tokens);
      })()
    );

    return new Response(JSON.stringify(oa), {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8', ...gwHeaders(meta, extraHeaders) },
    });
  }

  const stats: StreamStats = { contentChars: 0 };
  const upstreamBody = resp.body;
  if (!upstreamBody) throw new GatewayError(502, 'المزود رجع جسم فاضي', 'upstream_error');

  const translated = adapter.streamToOpenAI(upstreamBody, target.model, stats);
  const info = `: gateway ${resolved} tier=${target.tier ?? meta?.tier ?? '-'} attempts=${attempts}\n\n`;

  const out = translated.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(info));
      },
      flush() {
        const prompt_tokens = stats.usage?.prompt_tokens ?? estimateTokensFromText(JSON.stringify(body.messages ?? []));
        const completion_tokens = stats.usage?.completion_tokens ?? Math.ceil(stats.contentChars / 4);
        const total_tokens = stats.usage?.total_tokens ?? prompt_tokens + completion_tokens;
        const cost = estimateCost(target.entry, prompt_tokens, completion_tokens);
        ctx.waitUntil(
          (async () => {
            await db.logRequest(env, {
              id: newId('req'),
              tenant_id: apiKey.tenant_id,
              api_key_id: apiKey.id,
              provider: target.provider,
              provider_key_id: providerKey.id,
              model: resolved,
              status: 'ok',
              http_status: 200,
              prompt_tokens,
              completion_tokens,
              total_tokens,
              tokens_estimated: stats.usage ? 0 : 1,
              cost_usd: cost.usd,
              latency_ms: Date.now() - started,
              attempts,
              stream: 1,
              error: null,
              created_at: Date.now(),
            });
            await db.addProviderKeyTokens(env, providerKey.id, total_tokens);
            const day = new Date().toISOString().slice(0, 10);
            await db.bumpCounter(env, apiKey.id, `d:${day}`, 0, total_tokens);
          })()
        );
      },
    })
  );

  return new Response(out, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      ...gwHeaders(meta, extraHeaders),
    },
  });
}
