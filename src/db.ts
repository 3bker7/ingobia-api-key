// كل استعلامات قاعدة البيانات في مكان واحد
export interface ProviderKeyRow {
  id: string;
  tenant_id: string;
  provider: string;
  label: string;
  secret_ct: string;
  secret_iv: string;
  key_hint: string;
  status: string;
  cooldown_until: number;
  last_error: string | null;
  last_error_at: number | null;
  last_used_at: number | null;
  last_success_at: number | null;
  exhausted_at: number | null;
  exhausted_reason: string | null;
  request_count: number;
  error_count: number;
  tokens_total: number;
  created_at: number;
}

export async function getApiKeyByHash(env: any, hash: string) {
  return env.DB.prepare('SELECT * FROM api_keys WHERE key_hash = ?').bind(hash).first();
}

export async function listApiKeys(env: any, tenantId: string) {
  const r = await env.DB.prepare(
    'SELECT id, name, key_prefix, rpm_limit, daily_token_limit, status, created_at, last_used_at FROM api_keys WHERE tenant_id = ? ORDER BY created_at DESC'
  ).bind(tenantId).all();
  return r.results ?? [];
}

export async function touchApiKey(env: any, id: string, now: number) {
  return env.DB.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').bind(now, id).run();
}

/** مفاتيح المزود المتاحة الآن، الأقل استخدامًا آخر مرة الأول (LRU → توزيع شبه دائري) */
export async function pickProviderKeys(env: any, tenantId: string, provider: string, limit: number) {
  const now = Date.now();
  const r = await env.DB.prepare(
    `SELECT * FROM provider_keys
      WHERE tenant_id = ? AND provider = ? AND status = 'active' AND cooldown_until <= ?
      ORDER BY COALESCE(last_used_at, 0) ASC, request_count ASC
      LIMIT ?`
  ).bind(tenantId, provider, now, limit).all();
  return (r.results ?? []) as ProviderKeyRow[];
}

export async function availableProviders(env: any, tenantId: string): Promise<Set<string>> {
  const now = Date.now();
  const r = await env.DB.prepare(
    `SELECT DISTINCT provider FROM provider_keys
      WHERE tenant_id = ? AND status = 'active' AND cooldown_until <= ?`
  ).bind(tenantId, now).all();
  return new Set((r.results ?? []).map((x: any) => x.provider));
}

export async function addProviderKeyTokens(env: any, id: string, tokens: number) {
  if (!tokens) return;
  return env.DB.prepare('UPDATE provider_keys SET tokens_total = tokens_total + ? WHERE id = ?').bind(tokens, id).run();
}

export async function markKeySuccess(env: any, id: string, now: number) {
  return env.DB.prepare(
    `UPDATE provider_keys
        SET cooldown_until = 0, error_count = 0, last_used_at = ?, last_success_at = ?,
            request_count = request_count + 1, last_error = NULL
      WHERE id = ?`
  ).bind(now, now, id).run();
}

/** خطأ مؤقت: تبريد بمدة، ويرجع تلقائيًا للـpool بعد ما ينتهي */
export async function markKeyCooldown(
  env: any,
  id: string,
  opts: { cooldownMs: number; error: string; disableAfter?: number }
) {
  const now = Date.now();
  const disableAfter = opts.disableAfter ?? 0;
  return env.DB.prepare(
    `UPDATE provider_keys
        SET cooldown_until = ?, last_error = ?, last_error_at = ?, error_count = error_count + 1,
            request_count = request_count + 1,
            status = CASE WHEN ? > 0 AND error_count + 1 >= ? THEN 'disabled' ELSE status END
      WHERE id = ?`
  ).bind(now + opts.cooldownMs, opts.error.slice(0, 300), now, disableAfter, disableAfter, id).run();
}

/** الرصيد خلص: المفتاح بيتشال من الـpool لحد ما المستخدم يرجّعه بنفسه */
export async function markKeyExhausted(env: any, id: string, reason: string) {
  const now = Date.now();
  return env.DB.prepare(
    `UPDATE provider_keys
        SET status = 'exhausted', exhausted_at = ?, exhausted_reason = ?, last_error = ?,
            last_error_at = ?, request_count = request_count + 1, cooldown_until = 0
      WHERE id = ?`
  ).bind(now, reason.slice(0, 200), reason.slice(0, 300), now, id).run();
}

export async function setKeyStatus(env: any, id: string, status: string) {
  if (status === 'active') {
    return env.DB.prepare(
      `UPDATE provider_keys SET status='active', cooldown_until=0, error_count=0, exhausted_at=NULL, exhausted_reason=NULL, last_error=NULL WHERE id = ?`
    ).bind(id).run();
  }
  return env.DB.prepare('UPDATE provider_keys SET status = ?, cooldown_until = 0 WHERE id = ?').bind(status, id).run();
}

export async function deleteProviderKey(env: any, id: string) {
  return env.DB.prepare('DELETE FROM provider_keys WHERE id = ?').bind(id).run();
}

export async function listProviderKeys(env: any, tenantId: string) {
  const r = await env.DB.prepare(
    `SELECT id, provider, label, key_hint, status, cooldown_until, last_error, last_error_at, last_used_at,
            last_success_at, exhausted_at, exhausted_reason, request_count, error_count, tokens_total, created_at
       FROM provider_keys WHERE tenant_id = ? ORDER BY provider, created_at`
  ).bind(tenantId).all();
  return r.results ?? [];
}

export async function getCounter(env: any, apiKeyId: string, window: string) {
  return env.DB.prepare('SELECT requests, tokens FROM usage_counters WHERE api_key_id = ? AND window = ?')
    .bind(apiKeyId, window)
    .first();
}

export async function bumpCounter(env: any, apiKeyId: string, window: string, requests = 0, tokens = 0) {
  return env.DB.prepare(
    `INSERT INTO usage_counters (api_key_id, window, requests, tokens) VALUES (?, ?, ?, ?)
     ON CONFLICT(api_key_id, window) DO UPDATE SET requests = requests + excluded.requests, tokens = tokens + excluded.tokens
     RETURNING requests, tokens`
  ).bind(apiKeyId, window, requests, tokens).first();
}

export async function logRequest(env: any, row: any) {
  return env.DB.prepare(
    `INSERT INTO requests (id, tenant_id, api_key_id, provider, provider_key_id, model, status, http_status,
                           prompt_tokens, completion_tokens, total_tokens, tokens_estimated, cost_usd, latency_ms,
                           attempts, stream, error, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).bind(
    row.id, row.tenant_id, row.api_key_id, row.provider, row.provider_key_id, row.model, row.status, row.http_status,
    row.prompt_tokens, row.completion_tokens, row.total_tokens, row.tokens_estimated, row.cost_usd, row.latency_ms,
    row.attempts, row.stream, row.error, row.created_at
  ).run();
}

export async function listRequests(env: any, tenantId: string, limit = 50) {
  const r = await env.DB.prepare(
    `SELECT id, provider, provider_key_id, model, status, http_status, prompt_tokens, completion_tokens, total_tokens,
            tokens_estimated, cost_usd, latency_ms, attempts, stream, error, created_at
       FROM requests WHERE tenant_id = ? ORDER BY created_at DESC LIMIT ?`
  ).bind(tenantId, limit).all();
  return r.results ?? [];
}

export async function getFallback(env: any, tenantId: string, model: string): Promise<string | null> {
  const row: any = await env.DB.prepare('SELECT fallback_model FROM model_fallbacks WHERE tenant_id = ? AND model = ?')
    .bind(tenantId, model)
    .first();
  return row?.fallback_model ?? null;
}

export async function listFallbacks(env: any, tenantId: string) {
  const r = await env.DB.prepare('SELECT model, fallback_model FROM model_fallbacks WHERE tenant_id = ? ORDER BY model')
    .bind(tenantId).all();
  return r.results ?? [];
}

export async function setFallback(env: any, tenantId: string, model: string, fallback: string) {
  return env.DB.prepare(
    'INSERT INTO model_fallbacks (tenant_id, model, fallback_model) VALUES (?,?,?) ON CONFLICT(tenant_id, model) DO UPDATE SET fallback_model = excluded.fallback_model'
  ).bind(tenantId, model, fallback).run();
}

export async function deleteFallback(env: any, tenantId: string, model: string) {
  return env.DB.prepare('DELETE FROM model_fallbacks WHERE tenant_id = ? AND model = ?').bind(tenantId, model).run();
}

// --- تعديلات الموديل من اللوحة ---
export async function listModelOverrides(env: any, tenantId: string) {
  const r = await env.DB.prepare('SELECT * FROM provider_model_overrides WHERE tenant_id = ?').bind(tenantId).all();
  return r.results ?? [];
}

export async function upsertModelOverride(env: any, tenantId: string, provider: string, tier: string, m: any) {
  return env.DB.prepare(
    `INSERT INTO provider_model_overrides (tenant_id, provider, tier, model_id, input_per_mtok, output_per_mtok, context_tokens, quality_note, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?)
     ON CONFLICT(tenant_id, provider, tier) DO UPDATE SET
       model_id = excluded.model_id, input_per_mtok = excluded.input_per_mtok, output_per_mtok = excluded.output_per_mtok,
       context_tokens = excluded.context_tokens, quality_note = excluded.quality_note, updated_at = excluded.updated_at`
  )
    .bind(tenantId, provider, tier, m.model_id, m.input_per_mtok ?? null, m.output_per_mtok ?? null, m.context_tokens ?? null, m.quality_note ?? null, Date.now())
    .run();
}

export async function deleteModelOverride(env: any, tenantId: string, provider: string, tier: string) {
  return env.DB.prepare('DELETE FROM provider_model_overrides WHERE tenant_id = ? AND provider = ? AND tier = ?')
    .bind(tenantId, provider, tier).run();
}

export async function summary(env: any, tenantId: string) {
  const now = Date.now();
  return env.DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM requests WHERE tenant_id = ?1) AS requests_total,
       (SELECT COUNT(*) FROM requests WHERE tenant_id = ?1 AND status = 'error') AS requests_failed,
       (SELECT COALESCE(SUM(cost_usd),0) FROM requests WHERE tenant_id = ?1) AS cost_total,
       (SELECT COALESCE(SUM(total_tokens),0) FROM requests WHERE tenant_id = ?1) AS tokens_total,
       (SELECT COUNT(*) FROM provider_keys WHERE tenant_id = ?1 AND status = 'active') AS keys_active,
       (SELECT COUNT(*) FROM provider_keys WHERE tenant_id = ?1 AND status = 'active' AND cooldown_until > ?2) AS keys_cooling,
       (SELECT COUNT(*) FROM provider_keys WHERE tenant_id = ?1 AND status = 'exhausted') AS keys_exhausted,
       (SELECT COUNT(*) FROM provider_keys WHERE tenant_id = ?1 AND status = 'disabled') AS keys_disabled`
  ).bind(tenantId, now).first();
}
