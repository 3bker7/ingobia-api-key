// لوحة تحكم بسيطة (HTML + JS خام) + واجهة /admin/api
import { encryptSecret, hintOf, newId, randomToken, safeEqual, sha256Hex } from './crypto';
import * as db from './db';
import { CONFIG_FILE, CONFIG_UPDATED_AT, TIERS, TIER_RULE, blended, effectiveModels, pricingWarning } from './config';
import { PROVIDERS } from './providers';
import { buildChain, tierTargets } from './gateway';

function json(data: any, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
}

function adminToken(request: Request, url: URL): string | null {
  const auth = request.headers.get('authorization') || '';
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  const q = url.searchParams.get('token');
  return q ? q.trim() : null;
}

export async function handleAdmin(request: Request, env: any, ctx: any): Promise<Response> {
  const url = new URL(request.url);
  const tenantId = env.DEFAULT_TENANT || 't_default';

  if (url.pathname === '/admin' || url.pathname === '/admin/') {
    return new Response(ADMIN_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  }

  const provided = adminToken(request, url);
  if (!provided || !env.ADMIN_TOKEN || !safeEqual(provided, env.ADMIN_TOKEN)) {
    return json({ error: { message: 'توكن الإدارة مرفوض', code: 'unauthorized' } }, 401);
  }

  const parts = url.pathname.replace(/^\/admin\/api\/?/, '').split('/').filter(Boolean);
  const [head, second, third] = parts;

  try {
    if (request.method === 'GET' && head === 'state') {
      const models = await effectiveModels(env, tenantId);
      const avail = await db.availableProviders(env, tenantId);
      const chain = [];
      for (const t of TIERS) {
        chain.push({
          tier: t,
          targets: tierTargets(models, avail, t as any).map((x) => ({
            provider: x.provider,
            model: x.model,
            blended: blended(x.entry ?? null),
            input: x.entry?.input_per_mtok ?? null,
            output: x.entry?.output_per_mtok ?? null,
          })),
        });
      }
      return json({
        summary: await db.summary(env, tenantId),
        provider_keys: await db.listProviderKeys(env, tenantId),
        api_keys: await db.listApiKeys(env, tenantId),
        requests: await db.listRequests(env, tenantId, 50),
        models,
        overrides: await db.listModelOverrides(env, tenantId),
        fallbacks: await db.listFallbacks(env, tenantId),
        chain,
        meta: {
          config_updated_at: CONFIG_UPDATED_AT,
          config_warning: pricingWarning(),
          tier_rule: TIER_RULE,
          providers: PROVIDERS,
          config_file: CONFIG_FILE.providers,
        },
        now: Date.now(),
      });
    }

    if (request.method === 'POST' && head === 'provider-keys' && parts.length === 1) {
      const b: any = await request.json();
      const provider = String(b.provider || '').trim().toLowerCase();
      const secret = String(b.key || '').trim();
      if (!(PROVIDERS as readonly string[]).includes(provider)) return json({ error: 'مزود غير معروف' }, 400);
      if (secret.length < 8) return json({ error: 'المفتاح قصير جدًا' }, 400);
      const { ct, iv } = await encryptSecret(env.MASTER_KEY, secret);
      const id = newId('pk');
      await env.DB.prepare(
        `INSERT INTO provider_keys (id, tenant_id, provider, label, secret_ct, secret_iv, key_hint, status, created_at)
         VALUES (?,?,?,?,?,?,?, 'active', ?)`
      )
        .bind(id, tenantId, provider, String(b.label || provider), ct, iv, hintOf(secret), Date.now())
        .run();
      return json({ ok: true, id, hint: hintOf(secret) });
    }

    if (request.method === 'POST' && head === 'provider-keys' && second && third === 'status') {
      const b: any = await request.json();
      await db.setKeyStatus(env, second, String(b.status || 'active'));
      return json({ ok: true });
    }

    if (request.method === 'DELETE' && head === 'provider-keys' && parts.length === 2) {
      await db.deleteProviderKey(env, second);
      return json({ ok: true });
    }

    if (request.method === 'POST' && head === 'gateway-keys' && parts.length === 1) {
      const b: any = await request.json();
      const token = `sk-gw-${randomToken(24)}`;
      const hash = await sha256Hex(token);
      const id = newId('gk');
      await env.DB.prepare(
        `INSERT INTO api_keys (id, tenant_id, name, key_hash, key_prefix, rpm_limit, daily_token_limit, status, created_at)
         VALUES (?,?,?,?,?,?,?, 'active', ?)`
      )
        .bind(id, tenantId, String(b.name || 'key'), hash, token.slice(0, 12), Number(b.rpm_limit ?? 60), Number(b.daily_token_limit ?? 1000000), Date.now())
        .run();
      return json({ ok: true, id, key: token });
    }

    if (request.method === 'DELETE' && head === 'gateway-keys' && parts.length === 2) {
      await env.DB.prepare('DELETE FROM api_keys WHERE id = ? AND tenant_id = ?').bind(second, tenantId).run();
      return json({ ok: true });
    }

    if (request.method === 'POST' && head === 'models') {
      const b: any = await request.json();
      if (!b.provider || !TIERS.includes(b.tier)) return json({ error: 'provider/tier غلط' }, 400);
      if (b.reset) {
        await db.deleteModelOverride(env, tenantId, b.provider, b.tier);
        return json({ ok: true, reset: true });
      }
      if (b.disabled) {
        await db.upsertModelOverride(env, tenantId, b.provider, b.tier, { model_id: '', quality_note: 'مش مستخدم' });
        return json({ ok: true, disabled: true });
      }
      if (!b.model_id) return json({ error: 'model_id مطلوب' }, 400);
      await db.upsertModelOverride(env, tenantId, b.provider, b.tier, {
        model_id: b.model_id,
        input_per_mtok: b.input_per_mtok === '' || b.input_per_mtok == null ? null : Number(b.input_per_mtok),
        output_per_mtok: b.output_per_mtok === '' || b.output_per_mtok == null ? null : Number(b.output_per_mtok),
        context_tokens: b.context_tokens === '' || b.context_tokens == null ? null : Number(b.context_tokens),
        quality_note: b.quality_note ?? null,
      });
      return json({ ok: true });
    }

    if (request.method === 'POST' && head === 'fallbacks') {
      const b: any = await request.json();
      if (!b.model || !b.fallback_model) return json({ error: 'محتاج model و fallback_model' }, 400);
      await db.setFallback(env, tenantId, b.model, b.fallback_model);
      return json({ ok: true });
    }

    if (request.method === 'DELETE' && head === 'fallbacks' && second) {
      await db.deleteFallback(env, tenantId, decodeURIComponent(second));
      return json({ ok: true });
    }

    if (request.method === 'POST' && head === 'preview') {
      const b: any = await request.json();
      const { targets, meta } = await buildChain(env, tenantId, String(b.model || 'balanced'), { allowDegrade: b.fallback !== 'none' });
      return json({ meta, targets: targets.map((t) => ({ provider: t.provider, model: t.model, source: t.source, tier: t.tier })) });
    }

    return json({ error: 'مش موجود' }, 404);
  } catch (e: any) {
    return json({ error: String(e?.message ?? e) }, 500);
  }
}

const ADMIN_HTML = String.raw`<!doctype html>
<html lang="ar" dir="rtl"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Ingobia API Key — لوحة التحكم</title>
<style>
:root{--bg:#0e1116;--panel:#161b23;--line:#232a35;--txt:#e6edf3;--muted:#8b97a8;--ok:#3fb950;--warn:#d29922;--bad:#f85149;--acc:#4493f8}
*{box-sizing:border-box}
body{margin:0;font:15px/1.6 system-ui,-apple-system,"Segoe UI",Tahoma,sans-serif;background:var(--bg);color:var(--txt)}
header{padding:18px 22px;border-bottom:1px solid var(--line);display:flex;gap:14px;align-items:center;flex-wrap:wrap}
h1{font-size:18px;margin:0}
.chip{background:var(--panel);border:1px solid var(--line);border-radius:999px;padding:4px 12px;font-size:13px;color:var(--muted)}
.chip b{color:var(--txt)}
main{padding:18px 22px;max-width:1100px}
nav{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:16px}
nav button{background:var(--panel);color:var(--txt);border:1px solid var(--line);padding:8px 14px;border-radius:8px;cursor:pointer;font-size:14px}
nav button.on{background:var(--acc);border-color:var(--acc);color:#fff}
section{display:none}section.on{display:block}
.card{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:16px;margin-bottom:16px}
table{width:100%;border-collapse:collapse;font-size:13.5px}
th,td{text-align:right;padding:8px 6px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--muted);font-weight:600}
input,select,textarea{background:#0b0f14;border:1px solid var(--line);color:var(--txt);border-radius:8px;padding:8px 10px;font:inherit;width:100%}
.row{display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end}
.row>div{flex:1;min-width:150px}
button.act{background:#21262d;color:var(--txt);border:1px solid var(--line);border-radius:8px;padding:6px 10px;cursor:pointer;font-size:12.5px}
button.prim{background:var(--acc);border-color:var(--acc);color:#fff;padding:9px 16px;border-radius:8px;border:0;cursor:pointer;font:inherit}
.s-ok{color:var(--ok)}.s-warn{color:var(--warn)}.s-bad{color:var(--bad)}.muted{color:var(--muted)}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px}
td.err{max-width:210px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
code{background:#0b0f14;border:1px solid var(--line);border-radius:6px;padding:1px 6px}
.note{background:#1c2128;border:1px solid var(--line);border-left:3px solid var(--warn);padding:10px 12px;border-radius:8px;margin-bottom:12px;font-size:13.5px}
.login{max-width:420px;margin:12vh auto}
</style></head>
<body>
<header>
  <h1>Ingobia API Key</h1>
  <span class="chip">طلبات <b id="c-req">—</b></span>
  <span class="chip">فشل <b id="c-fail">—</b></span>
  <span class="chip">تكلفة تقديرية <b id="c-cost">—</b></span>
  <span class="chip">مفاتيح شغالة <b id="c-ok">—</b></span>
  <span class="chip">تبريد <b id="c-cool">—</b></span>
  <span class="chip">خلص رصيدها <b id="c-exh">—</b></span>
</header>
<main>
  <div id="login" class="card login">
    <h3 style="margin-top:0">توكن الإدارة</h3>
    <p class="muted">نفس ADMIN_TOKEN اللي في .dev.vars أو اللي حطيته بـ wrangler secret put.</p>
    <div class="row"><div><input id="tok" type="password" placeholder="ADMIN_TOKEN" autocomplete="off"></div>
    <div style="flex:0"><button class="prim" onclick="saveTok()">دخول</button></div></div>
  </div>
  <div id="app" style="display:none">
    <nav>
      <button data-t="keys" class="on">مفاتيح المزودين</button>
      <button data-t="models">المزودين والموديلات</button>
      <button data-t="chain">سلسلة الفشل</button>
      <button data-t="logs">السجل</button>
      <button data-t="gw">مفاتيح البوابة</button>
    </nav>

    <section id="t-keys" class="on">
      <div class="card">
        <h3 style="margin-top:0">إضافة مفتاح مزود</h3>
        <div class="row">
          <div><label class="muted">المزود</label><select id="p-provider"></select></div>
          <div><label class="muted">اسم للتمييز</label><input id="p-label" placeholder="مثلاً: جيميناي حساب 1"></div>
          <div><label class="muted">المفتاح</label><input id="p-key" type="password" placeholder="AIza... / sk-..." autocomplete="off"></div>
          <div style="flex:0"><button class="prim" onclick="addKey()">إضافة</button></div>
        </div>
        <p class="muted" style="margin-bottom:0">المفتاح بيتخزن مشفر (AES-GCM). مش بيظهر تاني بعد الإضافة، بس آخر 4 حروف.</p>
      </div>
      <div class="card"><h3 style="margin-top:0">المفاتيح</h3><div id="keys-tbl"></div></div>
    </section>

    <section id="t-models">
      <div class="card">
        <h3 style="margin-top:0">الموديل المختار لكل مزود</h3>
        <div id="rule-note" class="note"></div>
        <div id="models-tbl"></div>
      </div>
    </section>

    <section id="t-chain">
      <div class="card">
        <h3 style="margin-top:0">ترتيب السلسلة (الأرخص أولًا)</h3>
        <p class="muted">لما مفتاح يخلص أو يضرب، البوابة بتنزل لللي بعده في نفس المزود، وبعدين للمزود اللي بعده بموديله المتوازن.</p>
        <div id="chain-tbl"></div>
      </div>
    </section>

    <section id="t-logs">
      <div class="card"><h3 style="margin-top:0">آخر 50 طلب</h3><div id="logs-tbl"></div></div>
    </section>

    <section id="t-gw">
      <div class="card">
        <h3 style="margin-top:0">عنوان البوابة</h3>
        <div class="mono" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <code id="base-url" style="font-size:14px">https://ingobia-api-key.a7med3bker.workers.dev/v1</code>
          <button class="act" onclick="copyEl('base-url',this)">نسخ</button>
        </div>
        <p class="muted" style="margin-bottom:0">أي تطبيق بيتكلم بصيغة OpenAI بياخد العنوان ده + مفتاح sk-gw-.</p>
      </div>
      <div class="card">
        <h3 style="margin-top:0">مفتاح بوابة جديد</h3>
        <div class="row">
          <div><label class="muted">الاسم</label><input id="g-name" placeholder="مثلاً: تطبيقي"></div>
          <div><label class="muted">طلب/دقيقة</label><input id="g-rpm" type="number" value="60"></div>
          <div><label class="muted">توكنز/يوم</label><input id="g-day" type="number" value="1000000"></div>
          <div style="flex:0"><button class="prim" onclick="addGw()">إنشاء</button></div>
        </div>
        <div id="gw-out" class="mono" style="margin-top:12px"></div>
      </div>
      <div class="card"><h3 style="margin-top:0">مفاتيح البوابة</h3><div id="gw-tbl"></div></div>
      <div class="card"><h3 style="margin-top:0">بدائل موديل صريح</h3>
        <p class="muted">لو طلبت موديل صريح وفشل، البوابة بتروح للموديل البديل ده (ينفع يكون اسم فئة).</p>
        <div class="row">
          <div><input id="f-model" placeholder="openai/gpt-6.2-astra"></div>
          <div><input id="f-fb" placeholder="balanced"></div>
          <div style="flex:0"><button class="prim" onclick="addFb()">حفظ</button></div>
        </div>
        <div id="fb-tbl" style="margin-top:12px"></div>
      </div>
    </section>
  </div>
</main>
<script>
var S = null;
(function(){ var q = new URLSearchParams(location.search).get('token'); if (q) localStorage.setItem('gw_admin', q); })();
function tok(){ return localStorage.getItem('gw_admin') || ''; }
function saveTok(){ localStorage.setItem('gw_admin', document.getElementById('tok').value.trim()); boot(); }
async function api(path, opts){
  opts = opts || {};
  opts.headers = Object.assign({'authorization':'Bearer '+tok()}, opts.headers||{});
  if (opts.body && !opts.headers['content-type']) opts.headers['content-type'] = 'application/json';
  var r = await fetch('/admin/api/'+path, opts);
  var j = await r.json().catch(function(){return {};});
  if (!r.ok) { alert((j.error && (j.error.message||j.error)) || ('خطأ '+r.status)); throw new Error('http '+r.status); }
  return j;
}
function esc(s){ return String(s==null?'':s).replace(/[&<>"]/g, function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c];}); }
function ts(ms){ if(!ms) return '—'; var d=new Date(ms); return d.toLocaleString('ar-EG',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}); }
function money(n){ return '$'+(Number(n||0)).toFixed(4); }

async function boot(){
  if (!tok()) { document.getElementById('login').style.display='block'; return; }
  try { S = await api('state'); } catch(e){ document.getElementById('login').style.display='block'; return; }
  document.getElementById('login').style.display='none';
  document.getElementById('app').style.display='block';
  render();
}
function render(){
  var s = S.summary||{};
  document.getElementById('c-req').textContent = s.requests_total||0;
  document.getElementById('c-fail').textContent = s.requests_failed||0;
  document.getElementById('c-cost').textContent = money(s.cost_total);
  document.getElementById('c-ok').textContent = s.keys_active||0;
  document.getElementById('c-cool').textContent = s.keys_cooling||0;
  document.getElementById('c-exh').textContent = s.keys_exhausted||0;

  var ps = document.getElementById('p-provider');
  ps.innerHTML = (S.meta.providers||[]).map(function(p){ return '<option>'+p+'</option>'; }).join('');

  document.getElementById('rule-note').innerHTML = '<b>قاعدة الاختيار:</b> ' + esc(S.meta.tier_rule.balanced) +
    '<br><b>الأسعار:</b> ملف config/models.json آخر تحديث ' + esc(S.meta.config_updated_at) +
    (S.meta.config_warning ? ' — <span class="s-warn">'+esc(S.meta.config_warning)+'</span>' : '') +
    '<br><span class="muted">التعديل من هنا بيتخزن في قاعدة البيانات وبيغلب الملف.</span>';

  // keys
  var k = S.provider_keys||[];
  var h = '<table><tr><th>المزود</th><th>الاسم</th><th>المفتاح</th><th>الحالة</th><th>طلبات</th><th>توكنز</th><th>آخر نجاح</th><th>آخر خطأ</th><th></th></tr>';
  if (!k.length) h += '<tr><td colspan="9" class="muted">مفيش مفاتيح لسه.</td></tr>';
  k.forEach(function(x){
    var st = x.status, cls='s-ok', label='شغال';
    if (st==='active' && x.cooldown_until > S.now) { st='cooling'; }
    if (st==='cooling'){ cls='s-warn'; label='تبريد لحد '+ts(x.cooldown_until); }
    else if (st==='exhausted'){ cls='s-bad'; label='خلص رصيده'; }
    else if (st==='disabled'){ cls='s-bad'; label='معطّل'; }
    h += '<tr><td>'+esc(x.provider)+'</td><td>'+esc(x.label)+'</td><td class="mono">'+esc(x.key_hint)+'</td>'+
         '<td class="'+cls+'">'+esc(label)+'</td><td>'+(x.request_count||0)+'</td><td>'+(x.tokens_total||0)+'</td>'+
         '<td class="muted">'+ts(x.last_success_at)+'</td>'+
         '<td class="muted mono err">'+esc((x.last_error||'').slice(0,90))+'</td>'+
         '<td><button class="act" onclick="setStatus(\''+x.id+'\',\'active\')">رجّعه للخدمة</button> '+
         '<button class="act" onclick="setStatus(\''+x.id+'\',\'disabled\')">تعطيل</button> '+
         '<button class="act" onclick="delKey(\''+x.id+'\')">حذف</button></td></tr>';
  });
  document.getElementById('keys-tbl').innerHTML = h+'</table>';

  // models
  var mh = '<table><tr><th>المزود</th><th>الفئة</th><th>الموديل (id)</th><th>إدخال/مليون</th><th>إخراج/مليون</th><th>سياق</th><th>ملاحظة</th><th></th></tr>';
  var provs = Object.keys(S.models||{});
  provs.forEach(function(p){
    ['cheap','balanced','best'].forEach(function(t){
      var e = S.models[p][t];
      var isOv = (S.overrides||[]).some(function(o){return o.provider===p && o.tier===t;});
      mh += '<tr><td>'+p+'</td><td>'+t+(isOv?' <span class="s-warn">(معدّل)</span>':'')+'</td>'+
        '<td><input class="mono" id="m-'+p+'-'+t+'-id" value="'+esc(e?e.id:'')+'" placeholder="مش محدد"></td>'+
        '<td><input id="m-'+p+'-'+t+'-in" type="number" step="0.01" value="'+(e&&e.input_per_mtok!=null?e.input_per_mtok:'')+'"></td>'+
        '<td><input id="m-'+p+'-'+t+'-out" type="number" step="0.01" value="'+(e&&e.output_per_mtok!=null?e.output_per_mtok:'')+'"></td>'+
        '<td><input id="m-'+p+'-'+t+'-ctx" type="number" value="'+(e&&e.context_tokens!=null?e.context_tokens:'')+'" placeholder="—"></td>'+
        '<td class="muted" style="font-size:12px;max-width:220px">'+esc(e?e.quality_note||'':'')+'</td>'+
        '<td><button class="act" onclick="saveModel(\''+p+'\',\''+t+'\')">حفظ</button>'+
        (isOv?' <button class="act" onclick="saveModel(\''+p+'\',\''+t+'\',1)">رجوع للملف</button>':'')+'</td></tr>';
    });
  });
  document.getElementById('models-tbl').innerHTML = mh+'</table>';

  // chain
  var ch = '';
  (S.chain||[]).forEach(function(c){
    ch += '<h4 style="margin:14px 0 6px">'+c.tier+'</h4>';
    if (!c.targets.length) { ch += '<div class="muted">فاضي (هيرفع للفئة الأعلى)</div>'; return; }
    ch += '<table><tr><th>#</th><th>المزود</th><th>الموديل</th><th>إدخال</th><th>إخراج</th><th>تكلفة مختلطة</th></tr>';
    c.targets.forEach(function(t,i){
      ch += '<tr><td>'+(i+1)+'</td><td>'+esc(t.provider)+'</td><td class="mono">'+esc(t.model)+'</td><td>'+(t.input==null?'—':'$'+t.input)+'</td><td>'+(t.output==null?'—':'$'+t.output)+'</td><td class="muted">'+(isFinite(t.blended)?t.blended.toFixed(3):'—')+'</td></tr>';
    });
    ch += '</table>';
  });
  document.getElementById('chain-tbl').innerHTML = ch;

  // logs
  var lg = '<table><tr><th>الوقت</th><th>الموديل</th><th>الحالة</th><th>توكنز</th><th>تكلفة</th><th>محاولات</th><th>زمن</th><th>ستريم</th></tr>';
  (S.requests||[]).forEach(function(r){
    lg += '<tr><td class="muted">'+ts(r.created_at)+'</td><td class="mono">'+esc(r.model)+'</td>'+
      '<td class="'+(r.status==='ok'?'s-ok':'s-bad')+'">'+r.http_status+'</td>'+
      '<td>'+(r.total_tokens||0)+(r.tokens_estimated?' <span class="muted">(تقديري)</span>':'')+'</td>'+
      '<td>'+money(r.cost_usd)+'</td><td>'+r.attempts+'</td><td class="muted">'+r.latency_ms+'ms</td><td>'+(r.stream?'نعم':'لا')+'</td></tr>';
  });
  if (!(S.requests||[]).length) lg += '<tr><td colspan="8" class="muted">مفيش طلبات لسه.</td></tr>';
  document.getElementById('logs-tbl').innerHTML = lg+'</table>';

  // gw keys
  var gh = '<table><tr><th>الاسم</th><th>المفتاح</th><th>طلب/دقيقة</th><th>توكنز/يوم</th><th>آخر استخدام</th><th></th></tr>';
  (S.api_keys||[]).forEach(function(a){
    gh += '<tr><td>'+esc(a.name)+'</td><td class="mono">'+esc(a.key_prefix)+'…</td><td>'+a.rpm_limit+'</td><td>'+a.daily_token_limit+'</td><td class="muted">'+ts(a.last_used_at)+'</td><td><button class="act" onclick="delGw(\''+a.id+'\')">حذف</button></td></tr>';
  });
  if (!(S.api_keys||[]).length) gh += '<tr><td colspan="6" class="muted">اعمل مفتاح بوابة الأول.</td></tr>';
  document.getElementById('gw-tbl').innerHTML = gh+'</table>';

  var fh = '<table><tr><th>الموديل</th><th>البديل</th><th></th></tr>';
  (S.fallbacks||[]).forEach(function(f){
    fh += '<tr><td class="mono">'+esc(f.model)+'</td><td class="mono">'+esc(f.fallback_model)+'</td><td><button class="act" onclick="delFb(\''+encodeURIComponent(f.model)+'\')">حذف</button></td></tr>';
  });
  if (!(S.fallbacks||[]).length) fh += '<tr><td colspan="3" class="muted">مفيش بدائل مخصصة — البوابة بتستخدم المتوازن عند المزودين التانيين تلقائيًا.</td></tr>';
  document.getElementById('fb-tbl').innerHTML = fh+'</table>';
}

async function addKey(){
  var provider = document.getElementById('p-provider').value;
  var label = document.getElementById('p-label').value;
  var key = document.getElementById('p-key').value;
  if (!key) return;
  await api('provider-keys', {method:'POST', body: JSON.stringify({provider:provider,label:label,key:key})});
  document.getElementById('p-key').value='';
  boot();
}
async function setStatus(id, st){
  await api('provider-keys/'+id+'/status', {method:'POST', body: JSON.stringify({status:st})});
  boot();
}
async function delKey(id){ if(!confirm('حذف المفتاح؟')) return; await api('provider-keys/'+id, {method:'DELETE'}); boot(); }
async function delGw(id){ if(!confirm('حذف مفتاح البوابة؟')) return; await api('gateway-keys/'+id, {method:'DELETE'}); boot(); }
async function saveModel(p,t,reset){
  var body = {provider:p, tier:t, reset: !!reset};
  if (!reset){
    body.model_id = document.getElementById('m-'+p+'-'+t+'-id').value;
    body.input_per_mtok = document.getElementById('m-'+p+'-'+t+'-in').value;
    body.output_per_mtok = document.getElementById('m-'+p+'-'+t+'-out').value;
    body.context_tokens = document.getElementById('m-'+p+'-'+t+'-ctx').value;
    if (!body.model_id) return alert('اكتب اسم الموديل');
  }
  await api('models', {method:'POST', body: JSON.stringify(body)});
  boot();
}
function copyEl(id, btn){
  var el = document.getElementById(id);
  if (!el) return;
  var txt = (el.innerText || el.textContent || '').trim();
  var label = btn ? btn.textContent : '';
  function done(){ if(!btn) return; btn.textContent = 'اتنسخ'; setTimeout(function(){ btn.textContent = label; }, 2000); }
  function fallback(){
    try {
      var r = document.createRange(); r.selectNodeContents(el);
      var sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r);
      var ok = document.execCommand('copy');
      sel.removeAllRanges();
      if (ok) done();
    } catch (e) {}
  }
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(txt).then(done, fallback);
  } else {
    fallback();
  }
}
async function addGw(){
  var j = await api('gateway-keys', {method:'POST', body: JSON.stringify({
    name: document.getElementById('g-name').value || 'key',
    rpm_limit: Number(document.getElementById('g-rpm').value||60),
    daily_token_limit: Number(document.getElementById('g-day').value||1000000)
  })});
  document.getElementById('gw-out').innerHTML = 'المفتاح (هيظهر مرة واحدة بس): <br><code id="gw-code" style="font-size:15px">'+esc(j.key)+'</code> <button class="act" onclick="copyEl(\'gw-code\',this)">نسخ</button>';
  boot();
}
async function addFb(){
  var m = document.getElementById('f-model').value, f = document.getElementById('f-fb').value;
  if (!m || !f) return;
  await api('fallbacks', {method:'POST', body: JSON.stringify({model:m, fallback_model:f})});
  boot();
}
async function delFb(m){ await api('fallbacks/'+m, {method:'DELETE'}); boot(); }

document.querySelectorAll('nav button').forEach(function(b){
  b.onclick = function(){
    document.querySelectorAll('nav button').forEach(function(x){x.classList.remove('on')});
    document.querySelectorAll('section').forEach(function(x){x.classList.remove('on')});
    b.classList.add('on');
    document.getElementById('t-'+b.dataset.t).classList.add('on');
  };
});
boot();
</script>
</body></html>`;
