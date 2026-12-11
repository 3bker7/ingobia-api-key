-- llm-gateway schema (D1 / SQLite)

CREATE TABLE IF NOT EXISTS tenants (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- مفاتيح العملاء اللي بيستخدموا البوابة (sk-gw-...)
CREATE TABLE IF NOT EXISTS api_keys (
  id                TEXT PRIMARY KEY,
  tenant_id         TEXT NOT NULL,
  name              TEXT NOT NULL,
  key_hash          TEXT NOT NULL UNIQUE,
  key_prefix        TEXT NOT NULL,
  rpm_limit         INTEGER NOT NULL DEFAULT 60,
  daily_token_limit INTEGER NOT NULL DEFAULT 1000000,
  status            TEXT NOT NULL DEFAULT 'active',
  created_at        INTEGER NOT NULL,
  last_used_at      INTEGER
);

-- مفاتيح المزودين (مشفرة AES-GCM)
-- status: active | cooling (تبريد مؤقت) | exhausted (خلص رصيده) | disabled (معطّل بخطأ متكرر)
CREATE TABLE IF NOT EXISTS provider_keys (
  id             TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL,
  provider       TEXT NOT NULL,
  label          TEXT NOT NULL,
  secret_ct      TEXT NOT NULL,
  secret_iv      TEXT NOT NULL,
  key_hint       TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'active',
  cooldown_until INTEGER NOT NULL DEFAULT 0,
  last_error     TEXT,
  last_error_at  INTEGER,
  last_used_at   INTEGER,
  last_success_at INTEGER,
  exhausted_at   INTEGER,
  exhausted_reason TEXT,
  request_count  INTEGER NOT NULL DEFAULT 0,
  error_count    INTEGER NOT NULL DEFAULT 0,
  tokens_total   INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_provider_keys_pool
  ON provider_keys (tenant_id, provider, status, cooldown_until);

-- تعديل المستخدم للموديل المختار لكل مزود ولكل فئة (بيغلب ملف الإعداد)
CREATE TABLE IF NOT EXISTS provider_model_overrides (
  tenant_id       TEXT NOT NULL,
  provider        TEXT NOT NULL,
  tier            TEXT NOT NULL,           -- cheap | balanced | best
  model_id        TEXT NOT NULL,
  input_per_mtok  REAL,
  output_per_mtok REAL,
  context_tokens  INTEGER,
  quality_note    TEXT,
  updated_at      INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, provider, tier)
);

CREATE TABLE IF NOT EXISTS requests (
  id                TEXT PRIMARY KEY,
  tenant_id         TEXT NOT NULL,
  api_key_id        TEXT,
  provider          TEXT NOT NULL,
  provider_key_id   TEXT,
  model             TEXT NOT NULL,
  status            TEXT NOT NULL,
  http_status       INTEGER NOT NULL,
  prompt_tokens     INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens      INTEGER NOT NULL DEFAULT 0,
  tokens_estimated  INTEGER NOT NULL DEFAULT 0,
  cost_usd          REAL NOT NULL DEFAULT 0,
  latency_ms        INTEGER NOT NULL DEFAULT 0,
  attempts          INTEGER NOT NULL DEFAULT 1,
  stream            INTEGER NOT NULL DEFAULT 0,
  error             TEXT,
  created_at        INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_requests_created ON requests (tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS usage_counters (
  api_key_id TEXT NOT NULL,
  window     TEXT NOT NULL,
  requests   INTEGER NOT NULL DEFAULT 0,
  tokens     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (api_key_id, window)
);

CREATE TABLE IF NOT EXISTS model_fallbacks (
  tenant_id      TEXT NOT NULL,
  model          TEXT NOT NULL,
  fallback_model TEXT NOT NULL,
  PRIMARY KEY (tenant_id, model)
);

INSERT OR IGNORE INTO tenants (id, name, created_at) VALUES ('t_default', 'Default', 0);
