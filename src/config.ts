// قراءة إعداد الموديلات: الملف + تعديلات المستخدم من اللوحة (قاعدة البيانات تغلب الملف)
import CONFIG from '../config/models.json';
import * as db from './db';

export const TIERS = ['cheap', 'balanced', 'best'] as const;
export type Tier = (typeof TIERS)[number];

export interface ModelEntry {
  id: string;
  input_per_mtok: number | null;
  output_per_mtok: number | null;
  context_tokens: number | null;
  quality_note: string | null;
  id_verified?: boolean;
}

export type ProviderModels = Record<Tier, ModelEntry | null>;
export type AllModels = Record<string, ProviderModels>;

export const CONFIG_FILE: any = CONFIG;
export const CONFIG_UPDATED_AT: string = CONFIG.updated_at;
export const TIER_RULE: any = CONFIG.rule;

export function blended(m: ModelEntry | null): number {
  if (!m) return Number.POSITIVE_INFINITY;
  const i = m.input_per_mtok ?? 0;
  const o = m.output_per_mtok ?? 0;
  if (i === 0 && o === 0) return Number.POSITIVE_INFINITY;
  return (3 * i + 1 * o) / 4;
}

/** الموديلات الفعّالة = تعديلات القاعدة (لو موجودة) وإلا الملف */
export async function effectiveModels(env: any, tenantId: string): Promise<AllModels> {
  const out: AllModels = {};
  const providers = Object.keys(CONFIG.providers);
  for (const p of providers) {
    out[p] = { cheap: null, balanced: null, best: null };
    for (const t of TIERS) {
      const entry = CONFIG.providers[p]?.models?.[t];
      if (entry) out[p][t] = { ...entry };
    }
  }
  const rows = await db.listModelOverrides(env, tenantId);
  for (const r of rows as any[]) {
    if (!out[r.provider]) out[r.provider] = { cheap: null, balanced: null, best: null };
    if (!TIERS.includes(r.tier)) continue;
    const base = out[r.provider][r.tier as Tier];
    out[r.provider][r.tier as Tier] = {
      id: r.model_id,
      input_per_mtok: r.input_per_mtok ?? base?.input_per_mtok ?? null,
      output_per_mtok: r.output_per_mtok ?? base?.output_per_mtok ?? null,
      context_tokens: r.context_tokens ?? base?.context_tokens ?? null,
      quality_note: r.quality_note ?? base?.quality_note ?? null,
      id_verified: base?.id_verified,
    };
  }
  return out;
}

export function estimateCost(entry: ModelEntry | null | undefined, promptTokens: number, completionTokens: number) {
  if (!entry || (entry.input_per_mtok == null && entry.output_per_mtok == null)) return { usd: 0, known: false };
  const usd =
    (promptTokens / 1_000_000) * (entry.input_per_mtok ?? 0) + (completionTokens / 1_000_000) * (entry.output_per_mtok ?? 0);
  return { usd: Math.round(usd * 1e6) / 1e6, known: true };
}

export function pricingAgeDays(now = Date.now()): number {
  const t = Date.parse(CONFIG_UPDATED_AT);
  if (Number.isNaN(t)) return 9999;
  return Math.floor((now - t) / 86_400_000);
}

export function pricingWarning(now = Date.now()): string | null {
  const age = pricingAgeDays(now);
  if (age > 45) return `جدول الأسعار آخر تحديث له ${CONFIG_UPDATED_AT} (${age} يوم) — الأسعار ممكن تكون قديمة.`;
  return null;
}

export function providersInConfig(): string[] {
  return Object.keys(CONFIG.providers);
}
