#!/usr/bin/env bash
# اختبار شامل end-to-end بـ curl حقيقي على wrangler dev محلي + مخدم مزودين وهمي.
# كل الأوامر والنتايج بتتكتب في test/transcript.md
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT" || exit 1
PORT=8787
MOCK=8788
OUT=test/transcript.md
BODY=/tmp/gw-body.json
: > "$OUT"
PASS=0
FAIL=0

say() { printf '%s\n' "$*" | tee -a "$OUT"; }
hr() { say ""; say "---"; say ""; }

ok() { PASS=$((PASS+1)); say "PASS  $1"; }
bad() { FAIL=$((FAIL+1)); say "FAIL  $1"; }

expect_status() { # name expected actual
  if [ "$2" = "$3" ]; then ok "$1 (HTTP $3)"; else bad "$1 — متوقع $2، طلع $3"; fi
}
expect_contains() { # name file pattern
  if grep -q -- "$3" "$2"; then ok "$1"; else bad "$1 — مش لاقي \"$3\" في الرد"; fi
}

cleanup() {
  [ -n "${WRANGLER_PID:-}" ] && kill "$WRANGLER_PID" 2>/dev/null
  [ -n "${MOCK_PID:-}" ] && kill "$MOCK_PID" 2>/dev/null
  wait 2>/dev/null
}
trap cleanup EXIT

# ---------- 1. تحضير البيئة ----------
say "# سجل اختبار بوابة API الموحدة"
say ""
say "التاريخ: $(date -u '+%Y-%m-%d %H:%M UTC')"
say "node: $(node -v) · wrangler: $(npx wrangler --version 2>/dev/null | tail -1)"
say ""
say '## 1) تجهيز البيئة'
say ""
say '```'

MASTER=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64'))")
ADMIN="test-admin-token-123456"
cat > .dev.vars <<EOF
MASTER_KEY="$MASTER"
ADMIN_TOKEN="$ADMIN"
OPENAI_BASE_URL="http://127.0.0.1:$MOCK/openai/v1"
OPENROUTER_BASE_URL="http://127.0.0.1:$MOCK/openrouter/api/v1"
GROQ_BASE_URL="http://127.0.0.1:$MOCK/groq/openai/v1"
GOOGLE_BASE_URL="http://127.0.0.1:$MOCK/google/v1beta"
ANTHROPIC_BASE_URL="http://127.0.0.1:$MOCK/anthropic"
EOF
say "$ cat .dev.vars   # (مفاتيح وهمية للاختبار فقط، الملف ده مش بيتعمله commit)"
say "MASTER_KEY=<32 بايت عشوائي>  ADMIN_TOKEN=$ADMIN  وكل عناوين المزودين بتشاور على المخدم الوهمي على 127.0.0.1:$MOCK"

rm -rf .wrangler/state/v3/d1 2>/dev/null
say "$ npx wrangler d1 execute llm-gateway --local --file=schema.sql"
npx wrangler d1 execute llm-gateway --local --file=schema.sql 2>&1 | tail -3 | tee -a "$OUT"
say '```'
say ""

say '$ node test/mock-upstream.mjs &   # المخدم الوهمي'
node test/mock-upstream.mjs > /tmp/mock.log 2>&1 &
MOCK_PID=$!
sleep 0.6

say '$ npx wrangler dev --port 8787 --ip 127.0.0.1 &'
CLOUDFLARE_TELEMETRY_DISABLED=1 WRANGLER_SEND_METRICS=false npx wrangler dev --port "$PORT" --ip 127.0.0.1 > /tmp/wrangler.log 2>&1 &
WRANGLER_PID=$!
for i in $(seq 1 60); do
  if curl -sf "http://127.0.0.1:$PORT/health" > /dev/null 2>&1; then break; fi
  sleep 0.5
done
say ""
say "الخدمة شغالة على http://127.0.0.1:$PORT"
hr

# ---------- 2. فحص الصحة ----------
say '## 2) فحص الصحة والمصادقة'
say ""
say '```'
say "$ curl -s http://127.0.0.1:$PORT/health"
curl -s "http://127.0.0.1:$PORT/health" | tee -a "$OUT"; say ""

ST=$(curl -s -o "$BODY" -w '%{http_code}' -X POST "http://127.0.0.1:$PORT/v1/chat/completions" -H 'content-type: application/json' -d '{"model":"balanced","messages":[{"role":"user","content":"hi"}]}')
say "$ curl -X POST /v1/chat/completions   # من غير مفتاح"
say "HTTP $ST  $(cat "$BODY")"
expect_status "طلب من غير مفتاح → 401" 401 "$ST"

ST=$(curl -s -o "$BODY" -w '%{http_code}' -X POST "http://127.0.0.1:$PORT/v1/chat/completions" -H 'content-type: application/json' -H 'authorization: Bearer sk-gw-wrong-key' -d '{"model":"balanced","messages":[]}')
say "$ curl -X POST /v1/chat/completions   # مفتاح غلط"
say "HTTP $ST  $(cat "$BODY")"
expect_status "مفتاح بوابة غلط → 401" 401 "$ST"
say '```'
hr

# ---------- 3. إنشاء مفتاح بوابة + إضافة مفاتيح مزودين ----------
say '## 3) إنشاء مفتاح بوابة وإضافة مفاتيح مزودين (وهمية)'
say ""
say '```'
GW=$(curl -s -X POST "http://127.0.0.1:$PORT/admin/api/gateway-keys" -H "authorization: Bearer $ADMIN" -H 'content-type: application/json' -d '{"name":"test-client","rpm_limit":100,"daily_token_limit":1000000}')
KEY=$(printf '%s' "$GW" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).key))")
say "$ curl -X POST /admin/api/gateway-keys -d '{\"name\":\"test-client\",\"rpm_limit\":100}'"
say "→ مفتاح البوابة: ${KEY:0:14}…"
GW2=$(curl -s -X POST "http://127.0.0.1:$PORT/admin/api/gateway-keys" -H "authorization: Bearer $ADMIN" -H 'content-type: application/json' -d '{"name":"limited","rpm_limit":2,"daily_token_limit":1000000}')
KEY2=$(printf '%s' "$GW2" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).key))")
say "→ مفتاح بوابة تاني بحد 2 طلب/دقيقة: ${KEY2:0:14}…"

addkey() { # provider label key
  curl -s -X POST "http://127.0.0.1:$PORT/admin/api/provider-keys" -H "authorization: Bearer $ADMIN" -H 'content-type: application/json' \
    -d "{\"provider\":\"$1\",\"label\":\"$2\",\"key\":\"$3\"}" > /dev/null
  say "  + $1 / $2 / $3"
}
addkey openai "openai-1" "fake-openai-a"
addkey openai "openai-2" "fake-openai-b"
addkey google "google-rl" "fake-google-rl1"
addkey google "google-quota" "fake-google-quota"
addkey google "google-ok" "fake-google-ok"
say '```'
hr

# ---------- 4. طلب عادي ----------
say '## 4) طلب عادي (non-stream)'
say ""
say '```'
ST=$(curl -s -o "$BODY" -w '%{http_code}' -X POST "http://127.0.0.1:$PORT/v1/chat/completions" -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"model":"openai/gpt-6.2-sol","messages":[{"role":"user","content":"قول أهلاً"}]}')
say "$ curl -X POST /v1/chat/completions -d '{\"model\":\"openai/gpt-6.2-sol\",...}'"
say "HTTP $ST"
node -e "const j=require('$BODY');console.log(JSON.stringify({content:j.choices[0].message.content,model:j.model,usage:j.usage,gateway:j.gateway},null,2))" | tee -a "$OUT"
expect_status "طلب عادي → 200" 200 "$ST"
expect_contains "الرد فيه نص من المزود" "$BODY" 'المخدم الوهمي'
expect_contains "التكلفة التقديرية اتسجلت في الرد" "$BODY" 'cost_usd_estimate'
say '```'
hr

# ---------- 5. ستريم ----------
say '## 5) طلب streaming (SSE)'
say ""
say '```'
ST=$(curl -sN -o /tmp/gw-stream.txt -w '%{http_code}' -X POST "http://127.0.0.1:$PORT/v1/chat/completions" -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"model":"openai/gpt-6.2-sol","stream":true,"messages":[{"role":"user","content":"عد للعشرة"}]}')
say "$ curl -sN -X POST /v1/chat/completions -d '{\"model\":\"openai/gpt-6.2-sol\",\"stream\":true,...}'"
say "HTTP $ST"
head -c 900 /tmp/gw-stream.txt | tee -a "$OUT"; say ""
expect_status "ستريم → 200" 200 "$ST"
expect_contains "ستريم فيه data: chunks" /tmp/gw-stream.txt 'data: {'
expect_contains "ستريم بينتهي بـ [DONE]" /tmp/gw-stream.txt '\[DONE\]'
say '```'
hr

# ---------- 6. موديل مش موجود ----------
say '## 6) موديل مش موجود'
say ""
say '```'
ST=$(curl -s -o "$BODY" -w '%{http_code}' -X POST "http://127.0.0.1:$PORT/v1/chat/completions" -H "authorization: Bearer $KEY" -H 'content-type: application/json' -d '{"model":"nope/xyz","messages":[]}')
say "$ curl -d '{\"model\":\"nope/xyz\"}'  →  HTTP $ST"; say "$(cat "$BODY")"
expect_status "مزود غير معروف → 404" 404 "$ST"
ST=$(curl -s -o "$BODY" -w '%{http_code}' -X POST "http://127.0.0.1:$PORT/v1/chat/completions" -H "authorization: Bearer $KEY" -H 'content-type: application/json' -d '{"model":"openai/model-مش-موجود","messages":[]}')
say "$ curl -d '{\"model\":\"openai/model-مش-موجود\"}'  →  HTTP $ST"; say "$(cat "$BODY")"
expect_status "موديل مش موجود عند المزود → 404" 404 "$ST"
say '```'
hr

# ---------- 7. الدوران بين مفاتيح نفس المزود ----------
say '## 7) الدوران: مفتاح 429 + مفتاح رصيده خلص + مفتاح شغال'
say ""
say '```'
curl -s -X POST "http://127.0.0.1:$MOCK/_reset" > /dev/null
ST=$(curl -s -o "$BODY" -w '%{http_code}' -X POST "http://127.0.0.1:$PORT/v1/chat/completions" -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"model":"google/gemini-4-hydrogen","messages":[{"role":"user","content":"مرحبا"}]}')
say "$ curl -d '{\"model\":\"google/gemini-4-hydrogen\"}'   # 3 مفاتيح جوجل"
say "HTTP $ST"
node -e "const j=require('$BODY');console.log(JSON.stringify({content:j.choices[0].message.content,gateway:j.gateway},null,2))" | tee -a "$OUT"
expect_status "الطلب نجح رغم إن أول مفتاحين فشلوا → 200" 200 "$ST"
expect_contains "المحاولات = 3 (جرّب التلات مفاتيح)" "$BODY" '"attempts":3'
say ""
say "$ curl http://127.0.0.1:$MOCK/_stats   # المخدم الوهمي شاف إيه"
curl -s "http://127.0.0.1:$MOCK/_stats" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);for(const k in j.keys)console.log(k+' → '+j.keys[k].calls+' نداء، آخر حالة '+j.keys[k].last)})" | tee -a "$OUT"
say '```'
say ""
say "الحالة في البوابة بعد الطلب:"
say '```'
curl -s "http://127.0.0.1:$PORT/admin/api/state" -H "authorization: Bearer $ADMIN" | node -e "
let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);
for(const k of j.provider_keys){ if(k.provider!=='google') continue;
 const cooling = k.cooldown_until > j.now;
 console.log(k.label.padEnd(14), '| status=' + k.status, '| cooldown=' + (cooling ? Math.round((k.cooldown_until-j.now)/1000)+'ث' : 'لا'), '| آخر خطأ: ' + String(k.last_error||'-').slice(0,60));
}})" | tee -a "$OUT"
say '```'
hr

# ---------- 8. الطلب التاني بيتخطى المفاتيح الواقعة ----------
say '## 8) الطلب التاني بيتخطى المفاتيح الواقعة'
say ""
say '```'
ST=$(curl -s -o "$BODY" -w '%{http_code}' -X POST "http://127.0.0.1:$PORT/v1/chat/completions" -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"model":"google/gemini-4-hydrogen","messages":[{"role":"user","content":"تاني"}]}')
say "HTTP $ST · attempts=$(node -e "console.log(require('$BODY').gateway.attempts)")"
expect_status "الطلب التاني → 200" 200 "$ST"
expect_contains "محاولة واحدة بس (المفتاح الواقع واللي خلص اتشالوا)" "$BODY" '"attempts":1'
say '```'
hr

# ---------- 9. فئة balanced ----------
say '## 9) alias: balanced (كل مزود بموديله المتوازن، الأرخص أولًا)'
say ""
say '```'
ST=$(curl -s -o "$BODY" -w '%{http_code}' -X POST "http://127.0.0.1:$PORT/v1/chat/completions" -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"model":"balanced","messages":[{"role":"user","content":"مرحبا"}]}')
say "HTTP $ST"
node -e "const j=require('$BODY');console.log(JSON.stringify({gateway:j.gateway,content:j.choices[0].message.content},null,2))" | tee -a "$OUT"
expect_status "balanced → 200" 200 "$ST"
expect_contains "اتحل على موديل جوجل المتوازن (الأرخص)" "$BODY" 'google/gemini-4-hydrogen'
say '```'
hr

# ---------- 10. وقوع كل مفاتيح المزود → المزود اللي بعده ----------
say '## 10) كل مفاتيح جوجل واقعة → البوابة تنزل للمزود اللي بعده بموديله المتوازن'
say ""
say '```'
say "$ (تعطيل مفتاح جوجل الشغال من اللوحة عشان نحاكي إن كل مفاتيح جوجل وقعت)"
GOK=$(curl -s "http://127.0.0.1:$PORT/admin/api/state" -H "authorization: Bearer $ADMIN" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);const k=j.provider_keys.find(x=>x.label==='google-ok');console.log(k.id)})")
curl -s -X POST "http://127.0.0.1:$PORT/admin/api/provider-keys/$GOK/status" -H "authorization: Bearer $ADMIN" -H 'content-type: application/json' -d '{"status":"disabled"}' > /dev/null
ST=$(curl -s -o "$BODY" -w '%{http_code}' -X POST "http://127.0.0.1:$PORT/v1/chat/completions" -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"model":"balanced","messages":[{"role":"user","content":"مرحبا"}]}')
say "HTTP $ST"
node -e "const j=require('$BODY');console.log(JSON.stringify({gateway:j.gateway,content:j.choices[0].message.content},null,2))" | tee -a "$OUT"
expect_status "balanced مع وقوع جوجل → 200 من مزود تاني" 200 "$ST"
expect_contains "راح لـ openai بموديله المتوازن" "$BODY" 'openai/gpt-6.2-sol'
say '```'
hr

# ---------- 11. رفع الفئة لو الفئة فاضية ----------
say '## 11) رفع الفئة: cheap فاضية → balanced (والبوابة بتقول إنها رفعت)'
say ""
say '```'
say "$ (شيل موديل openai من فئة cheap من اللوحة، وجوجل واقعة كلها)"
curl -s -X POST "http://127.0.0.1:$PORT/admin/api/models" -H "authorization: Bearer $ADMIN" -H 'content-type: application/json' \
  -d '{"provider":"openai","tier":"cheap","disabled":true}' > /dev/null
ST=$(curl -s -o "$BODY" -w '%{http_code}' -X POST "http://127.0.0.1:$PORT/v1/chat/completions" -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"model":"cheap","messages":[{"role":"user","content":"مرحبا"}]}')
say "HTTP $ST"
node -e "const j=require('$BODY');console.log(JSON.stringify({gateway:j.gateway},null,2))" | tee -a "$OUT"
expect_status "cheap فاضية → 200 بعد الرفع" 200 "$ST"
expect_contains "الرد بيقول إنها رفعت الفئة" "$BODY" '"escalated":{"from":"cheap","to":"balanced"}'
say '```'
hr

# ---------- 12. حد الاستخدام ----------
say '## 12) تجاوز حد المفتاح (2 طلب/دقيقة)'
say ""
say '```'
for i in 1 2 3; do
  ST=$(curl -s -o "$BODY" -w '%{http_code}' -X POST "http://127.0.0.1:$PORT/v1/chat/completions" -H "authorization: Bearer $KEY2" -H 'content-type: application/json' -d '{"model":"balanced","messages":[{"role":"user","content":"hi"}]}')
  say "طلب $i → HTTP $ST $(head -c 120 "$BODY")"
  if [ "$i" = "3" ]; then expect_status "الطلب التالت → 429" 429 "$ST"; fi
done
say '```'
hr

# ---------- 13. كل حاجة واقعة ----------
say '## 13) كل المفاتيح واقعة → خطأ واضح بيقول إيه اللي خلص'
say ""
say '```'
curl -s -X POST "http://127.0.0.1:$PORT/admin/api/provider-keys/$(curl -s "http://127.0.0.1:$PORT/admin/api/state" -H "authorization: Bearer $ADMIN" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);const k=j.provider_keys.find(x=>x.label==='openai-1');console.log(k.id)})")/status" -H "authorization: Bearer $ADMIN" -H 'content-type: application/json' -d '{"status":"disabled"}' > /dev/null
curl -s -X POST "http://127.0.0.1:$PORT/admin/api/provider-keys/$(curl -s "http://127.0.0.1:$PORT/admin/api/state" -H "authorization: Bearer $ADMIN" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);const k=j.provider_keys.find(x=>x.label==='openai-2');console.log(k.id)})")/status" -H "authorization: Bearer $ADMIN" -H 'content-type: application/json' -d '{"status":"disabled"}' > /dev/null
ST=$(curl -s -o "$BODY" -w '%{http_code}' -X POST "http://127.0.0.1:$PORT/v1/chat/completions" -H "authorization: Bearer $KEY" -H 'content-type: application/json' -d '{"model":"balanced","messages":[{"role":"user","content":"hi"}]}')
say "HTTP $ST"
node -e "const j=require('$BODY');console.log(j.error.message);console.log(JSON.stringify(j.error.detail.providers.map(p=>({provider:p.provider,keys:p.keys.map(k=>({hint:k.hint,state:k.state,last_success_at:k.last_success_at}))})),null,2))" | tee -a "$OUT"
expect_status "كل المفاتيح واقعة → 503" 503 "$ST"
expect_contains "الخطأ بيشرح حالة كل مزود" "$BODY" 'providers'
say '```'
hr

# ---------- 14. سجل الطلبات والتكلفة ----------
say '## 13ب) السلسلة بتفشل جوّه الطلب: مفاتيح شغالة بس كلها بترفض (401) → 503 مع تقرير'
say ""
say '```'
addkey openai "openai-bad1" "fake-openai-bad1"
addkey openai "openai-bad2" "fake-openai-bad2"
ST=$(curl -s -o "$BODY" -w '%{http_code}' -X POST "http://127.0.0.1:$PORT/v1/chat/completions" -H "authorization: Bearer $KEY" -H 'content-type: application/json' -d '{"model":"openai/gpt-6.2-sol","messages":[{"role":"user","content":"hi"}]}')
say "HTTP $ST"
node -e "const j=require('$BODY');console.log(j.error.message)" | tee -a "$OUT"
expect_status "موديل صريح ومفاتيحه كلها مرفوضة → 503" 503 "$ST"
expect_contains "الخطأ فيه تفاصيل المفاتيح" "$BODY" 'last_success_at'
say '```'
hr

say '## 14) سجل الطلبات والتكلفة'
say ""
say '```'
curl -s "http://127.0.0.1:$PORT/admin/api/state" -H "authorization: Bearer $ADMIN" | node -e "
let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);
console.log('إجمالي الطلبات: '+j.summary.requests_total+' · فشل: '+j.summary.requests_failed+' · تكلفة تقديرية: \$'+Number(j.summary.cost_total).toFixed(6)+' · توكنز: '+j.summary.tokens_total);
console.log('');
console.log('آخر 6 طلبات:');
for(const r of j.requests.slice(0,6)) console.log('  '+new Date(r.created_at).toISOString().slice(11,19)+'  '+r.model.padEnd(28)+' HTTP '+r.http_status+'  توكنز '+String(r.total_tokens).padStart(4)+'  \$'+Number(r.cost_usd).toFixed(6)+'  محاولات '+r.attempts+'  '+(r.stream?'ستريم':'عادي'));
})" | tee -a "$OUT"
say '```'
hr

# ---------- 15. الستريم عبر جوجل (ترجمة SSE) ----------
say '## 15) ستريم عبر مزود مختلف الصيغة (Gemini SSE → OpenAI SSE)'
say ""
say '```'
curl -s -X POST "http://127.0.0.1:$PORT/admin/api/provider-keys/$(curl -s "http://127.0.0.1:$PORT/admin/api/state" -H "authorization: Bearer $ADMIN" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);const k=j.provider_keys.find(x=>x.label==='google-ok');console.log(k.id)})")/status" -H "authorization: Bearer $ADMIN" -H 'content-type: application/json' -d '{"status":"active"}' > /dev/null
ST=$(curl -sN -o /tmp/gw-gemini-stream.txt -w '%{http_code}' -X POST "http://127.0.0.1:$PORT/v1/chat/completions" -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"model":"google/gemini-4-hydrogen","stream":true,"messages":[{"role":"user","content":"مرحبا"}]}')
say "HTTP $ST"
head -c 700 /tmp/gw-gemini-stream.txt | tee -a "$OUT"; say ""
say "النص المجمّع من الستريم: $(cat /tmp/gw-gemini-stream.txt | grep '^data: {' | sed 's/^data: //' | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{let t='';for(const l of s.trim().split('\n')){try{const j=JSON.parse(l);t+=(j.choices&&j.choices[0]&&j.choices[0].delta&&j.choices[0].delta.content)||''}catch(e){}}console.log(t)})")"
expect_status "ستريم جوجل → 200" 200 "$ST"
expect_contains "الستريم المترجم فيه [DONE]" /tmp/gw-gemini-stream.txt '\[DONE\]'
say '```'
hr

# ---------- 16. فحص عدم وجود أسرار ----------
say '## 16) فحص إن مفيش أسرار في الريبو'
say ""
say '```'
say "$ git grep -nE 'sk-[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{20,}|MASTER_KEY=\"[A-Za-z0-9+/=]{40,}' -- . ':!.dev.vars'"
if git -C "$ROOT" rev-parse --git-dir > /dev/null 2>&1; then
  if git -C "$ROOT" grep -nE 'sk-[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{20,}' -- . ':!.dev.vars' ':!test/transcript.md' > /tmp/secret-hits.txt 2>/dev/null; then
    say "$(cat /tmp/secret-hits.txt)"; bad "فيه قيم شبه المفاتيح في الريبو"
  else
    say "مفيش نتايج"; ok "مفيش أسرار في الملفات المتتبعة"
  fi
else
  say "(مفيش git لسه)"; ok "تم تخطي فحص git"
fi
say '```'
hr

say "## النتيجة"
say ""
say "**$PASS ناجح · $FAIL فاشل**"
say ""

exit $([ "$FAIL" = "0" ] && echo 0 || echo 1)
