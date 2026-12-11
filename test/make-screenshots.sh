#!/usr/bin/env bash
# يشغّل جلسة محلية كاملة (مخدم وهمي + البوابة)، يزرع مفاتيح وطلبات حقيقية،
# وبعدين ياخد سكرين شوت للوحة والسجل.
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT" || exit 1
PORT=8787
MOCK=8788
ADMIN="screenshot-admin-token"

cleanup() {
  [ -n "${WRANGLER_PID:-}" ] && kill "$WRANGLER_PID" 2>/dev/null
  [ -n "${MOCK_PID:-}" ] && kill "$MOCK_PID" 2>/dev/null
  wait 2>/dev/null
}
trap cleanup EXIT

echo "[1] vars"; MASTER=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64'))")
cat > .dev.vars <<EOF
MASTER_KEY="$MASTER"
ADMIN_TOKEN="$ADMIN"
OPENAI_BASE_URL="http://127.0.0.1:$MOCK/openai/v1"
OPENROUTER_BASE_URL="http://127.0.0.1:$MOCK/openrouter/api/v1"
GROQ_BASE_URL="http://127.0.0.1:$MOCK/groq/openai/v1"
GOOGLE_BASE_URL="http://127.0.0.1:$MOCK/google/v1beta"
ANTHROPIC_BASE_URL="http://127.0.0.1:$MOCK/anthropic"
EOF

rm -rf .wrangler
npx wrangler d1 execute llm-gateway --local --file=schema.sql > /dev/null 2>&1

echo "[2] db done"; node test/mock-upstream.mjs > /tmp/mock.log 2>&1 &
MOCK_PID=$!
sleep 0.5
CLOUDFLARE_TELEMETRY_DISABLED=1 npx wrangler dev --port "$PORT" --ip 127.0.0.1 > /tmp/wrangler.log 2>&1 &
WRANGLER_PID=$!
for i in $(seq 1 60); do curl -sf "http://127.0.0.1:$PORT/health" >/dev/null 2>&1 && break; sleep 0.5; done

A="authorization: Bearer $ADMIN"
addkey() { curl -s -X POST "http://127.0.0.1:$PORT/admin/api/provider-keys" -H "$A" -H 'content-type: application/json' -d "{\"provider\":\"$1\",\"label\":\"$2\",\"key\":\"$3\"}" > /dev/null; }
addkey openai "openai رئيسي" "fake-openai-a"
addkey openai "openai احتياطي" "fake-openai-b"
addkey google "جيميناي 1" "fake-google-rl1"
addkey google "جيميناي 2" "fake-google-quota"
addkey google "جيميناي 3" "fake-google-ok"
addkey anthropic "كلود 1" "fake-anthropic-ok"

KEY=$(curl -s -X POST "http://127.0.0.1:$PORT/admin/api/gateway-keys" -H "$A" -H 'content-type: application/json' -d '{"name":"تطبيقي","rpm_limit":120,"daily_token_limit":2000000}' | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).key))")

req() { curl -s -o /dev/null -X POST "http://127.0.0.1:$PORT/v1/chat/completions" -H "authorization: Bearer $KEY" -H 'content-type: application/json' -d "$1"; }

req '{"model":"openai/gpt-6.2-sol","messages":[{"role":"user","content":"مرحبا"}]}'
req '{"model":"balanced","messages":[{"role":"user","content":"اكتب سطر"}]}'
req '{"model":"balanced","stream":true,"messages":[{"role":"user","content":"ستريم"}]}'
req '{"model":"google/gemini-4-hydrogen","messages":[{"role":"user","content":"مرحبا"}]}'
req '{"model":"cheap","messages":[{"role":"user","content":"أرخص حاجة"}]}'
req '{"model":"anthropic/claude-sonnet-5-5","messages":[{"role":"user","content":"مرحبا"}]}'
req '{"model":"openai/model-غير-موجود","messages":[{"role":"user","content":"x"}]}'
sleep 0.5

echo "[3] seeded, shooting"; ADMIN_TOKEN="$ADMIN" BASE="http://127.0.0.1:$PORT" node test/make-shots.mjs; echo "[4] done"
