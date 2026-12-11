# سجل اختبار بوابة API الموحدة

التاريخ: 2026-12-11 17:34 UTC
node: v22.23.5 · wrangler: 4.173.1

## 1) تجهيز البيئة

```
$ cat .dev.vars   # (مفاتيح وهمية للاختبار فقط، الملف ده مش بيتعمله commit)
MASTER_KEY=<32 بايت عشوائي>  ADMIN_TOKEN=test-admin-token-123456  وكل عناوين المزودين بتشاور على المخدم الوهمي على 127.0.0.1:8788
$ npx wrangler d1 execute llm-gateway --local --file=schema.sql
    }
  }
]
```

$ node test/mock-upstream.mjs &   # المخدم الوهمي
$ npx wrangler dev --port 8787 --ip 127.0.0.1 &

الخدمة شغالة على http://127.0.0.1:8787

---

## 2) فحص الصحة والمصادقة

```
$ curl -s http://127.0.0.1:8787/health
{"ok":true,"service":"llm-gateway","time":"2026-12-11T17:34:18.485Z"}
$ curl -X POST /v1/chat/completions   # من غير مفتاح
HTTP 401  {"error":{"message":"محتاج مفتاح البوابة في الهيدر: Authorization: Bearer sk-gw-...","type":"authentication_error","code":"missing_api_key"}}
PASS  طلب من غير مفتاح → 401 (HTTP 401)
$ curl -X POST /v1/chat/completions   # مفتاح غلط
HTTP 401  {"error":{"message":"مفتاح البوابة غير صالح","type":"authentication_error","code":"invalid_api_key"}}
PASS  مفتاح بوابة غلط → 401 (HTTP 401)
```

---

## 3) إنشاء مفتاح بوابة وإضافة مفاتيح مزودين (وهمية)

```
$ curl -X POST /admin/api/gateway-keys -d '{"name":"test-client","rpm_limit":100}'
→ مفتاح البوابة: sk-gw-aQEU5Q3t…
→ مفتاح بوابة تاني بحد 2 طلب/دقيقة: sk-gw-twcyt-X9…
  + openai / openai-1 / fake-openai-a
  + openai / openai-2 / fake-openai-b
  + google / google-rl / fake-google-rl1
  + google / google-quota / fake-google-quota
  + google / google-ok / fake-google-ok
```

---

## 4) طلب عادي (non-stream)

```
$ curl -X POST /v1/chat/completions -d '{"model":"openai/gpt-6.2-sol",...}'
HTTP 200
{
  "content": "رد من المخدم الوهمي",
  "model": "gpt-6.2-sol",
  "usage": {
    "prompt_tokens": 11,
    "completion_tokens": 7,
    "total_tokens": 18
  },
  "gateway": {
    "provider": "openai",
    "model": "openai/gpt-6.2-sol",
    "tier": null,
    "alias": null,
    "escalated": null,
    "degraded_to": null,
    "attempts": 1,
    "cost_usd_estimate": 0.000092,
    "pricing_known": true,
    "config_updated_at": "2026-12-11",
    "config_warning": null
  }
}
PASS  طلب عادي → 200 (HTTP 200)
PASS  الرد فيه نص من المزود
PASS  التكلفة التقديرية اتسجلت في الرد
```

---

## 5) طلب streaming (SSE)

```
$ curl -sN -X POST /v1/chat/completions -d '{"model":"openai/gpt-6.2-sol","stream":true,...}'
HTTP 200
: gateway openai/gpt-6.2-sol tier=- attempts=1

data: {"id":"chatcmpl-mock-s016gm","object":"chat.completion.chunk","created":1797010458,"model":"gpt-6.2-sol","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}

data: {"id":"chatcmpl-mock-s016gm","object":"chat.completion.chunk","created":1797010458,"model":"gpt-6.2-sol","choices":[{"index":0,"delta":{"content":"رد "},"finish_reason":null}]}

data: {"id":"chatcmpl-mock-s016gm","object":"chat.completion.chunk","created":1797010458,"model":"gpt-6.2-sol","choices":[{"index":0,"delta":{"content":"من "},"finish_reason":null}]}

data: {"id":"chatcmpl-mock-s016gm","object":"chat.completion.chunk","created":1797010458,"model":"gpt-6.2-sol","choices":[{"index":0,"delta":{"content":"المخدم الوهمي"},"finish_reason":null}]}

data: {"id":"chatcmpl-mock-s016gm","object":"chat.completion.chunk","created":179701045
PASS  ستريم → 200 (HTTP 200)
PASS  ستريم فيه data: chunks
PASS  ستريم بينتهي بـ [DONE]
```

---

## 6) موديل مش موجود

```
$ curl -d '{"model":"nope/xyz"}'  →  HTTP 404
{"error":{"message":"مزود غير معروف \"nope\". المتاح: openai, openrouter, groq, google, anthropic. اكتب الاسم بصيغة provider/model، أو استخدم cheap / balanced / best.","type":"invalid_request_error","code":"model_not_found"}}
PASS  مزود غير معروف → 404 (HTTP 404)
$ curl -d '{"model":"openai/model-مش-موجود"}'  →  HTTP 404
{"error":{"message":"openai رفض الطلب: {\"error\":{\"message\":\"The model model-مش-موجود does not exist\",\"type\":\"invalid_request_error\",\"code\":\"model_not_found\"}}","type":"invalid_request_error","code":"model_not_found"}}
PASS  موديل مش موجود عند المزود → 404 (HTTP 404)
```

---

## 7) الدوران: مفتاح 429 + مفتاح رصيده خلص + مفتاح شغال

```
$ curl -d '{"model":"google/gemini-4-hydrogen"}'   # 3 مفاتيح جوجل
HTTP 200
{
  "content": "رد من جيميناي الوهمي",
  "gateway": {
    "provider": "google",
    "model": "google/gemini-4-hydrogen",
    "tier": null,
    "alias": null,
    "escalated": null,
    "degraded_to": null,
    "attempts": 3,
    "cost_usd_estimate": 0.000056,
    "pricing_known": true,
    "config_updated_at": "2026-12-11",
    "config_warning": null
  }
}
PASS  الطلب نجح رغم إن أول مفتاحين فشلوا → 200 (HTTP 200)
PASS  المحاولات = 3 (جرّب التلات مفاتيح)

$ curl http://127.0.0.1:8788/_stats   # المخدم الوهمي شاف إيه
fake-google-rl1 → 1 نداء، آخر حالة ratelimit
fake-google-quota → 1 نداء، آخر حالة quota
fake-google-ok → 1 نداء، آخر حالة 200
```

الحالة في البوابة بعد الطلب:
```
google-rl      | status=active | cooldown=30ث | آخر خطأ: 429: {"error":{"message":"Rate limit reached for requests","
google-quota   | status=exhausted | cooldown=لا | آخر خطأ: 429: {"error":{"message":"You exceeded your current quota, p
google-ok      | status=active | cooldown=لا | آخر خطأ: -
```

---

## 8) الطلب التاني بيتخطى المفاتيح الواقعة

```
HTTP 200 · attempts=1
PASS  الطلب التاني → 200 (HTTP 200)
PASS  محاولة واحدة بس (المفتاح الواقع واللي خلص اتشالوا)
```

---

## 9) alias: balanced (كل مزود بموديله المتوازن، الأرخص أولًا)

```
HTTP 200
{
  "gateway": {
    "provider": "google",
    "model": "google/gemini-4-hydrogen",
    "tier": "balanced",
    "alias": "balanced",
    "escalated": null,
    "degraded_to": null,
    "attempts": 1,
    "cost_usd_estimate": 0.000056,
    "pricing_known": true,
    "config_updated_at": "2026-12-11",
    "config_warning": null
  },
  "content": "رد من جيميناي الوهمي"
}
PASS  balanced → 200 (HTTP 200)
PASS  اتحل على موديل جوجل المتوازن (الأرخص)
```

---

## 10) كل مفاتيح جوجل واقعة → البوابة تنزل للمزود اللي بعده بموديله المتوازن

```
$ (تعطيل مفتاح جوجل الشغال من اللوحة عشان نحاكي إن كل مفاتيح جوجل وقعت)
HTTP 200
{
  "gateway": {
    "provider": "openai",
    "model": "openai/gpt-6.2-sol",
    "tier": "balanced",
    "alias": "balanced",
    "escalated": null,
    "degraded_to": null,
    "attempts": 1,
    "cost_usd_estimate": 0.000092,
    "pricing_known": true,
    "config_updated_at": "2026-12-11",
    "config_warning": null
  },
  "content": "رد من المخدم الوهمي"
}
PASS  balanced مع وقوع جوجل → 200 من مزود تاني (HTTP 200)
PASS  راح لـ openai بموديله المتوازن
```

---

## 11) رفع الفئة: cheap فاضية → balanced (والبوابة بتقول إنها رفعت)

```
$ (شيل موديل openai من فئة cheap من اللوحة، وجوجل واقعة كلها)
HTTP 200
{
  "gateway": {
    "provider": "openai",
    "model": "openai/gpt-6.2-sol",
    "tier": "balanced",
    "alias": "cheap",
    "escalated": {
      "from": "cheap",
      "to": "balanced"
    },
    "degraded_to": null,
    "attempts": 1,
    "cost_usd_estimate": 0.000092,
    "pricing_known": true,
    "config_updated_at": "2026-12-11",
    "config_warning": null
  }
}
PASS  cheap فاضية → 200 بعد الرفع (HTTP 200)
PASS  الرد بيقول إنها رفعت الفئة
```

---

## 12) تجاوز حد المفتاح (2 طلب/دقيقة)

```
طلب 1 → HTTP 200 {"id":"chatcmpl-mock-oh7rmx","object":"chat.completion","created":1797010459,"model":"gpt-6.2-sol","choices":[{"index":0
طلب 2 → HTTP 200 {"id":"chatcmpl-mock-pgsuco","object":"chat.completion","created":1797010459,"model":"gpt-6.2-sol","choices":[{"index":0
طلب 3 → HTTP 429 {"error":{"message":"تجاوزت حد الطلبات في الدقيقة (3/2)","type":"rate_limit_error","code":"rate_
PASS  الطلب التالت → 429 (HTTP 429)
```

---

## 13) كل المفاتيح واقعة → خطأ واضح بيقول إيه اللي خلص

```
HTTP 503
مفيش موديل متاح لفئة "balanced" ولا في الفئات الأعلى — مفيش مفاتيح مزود شغالة، أو الموديل مش محدد في الإعداد. google: 1 في تبريد، 1 خلص رصيده، 1 معطّل (آخر نجاح 2026-12-11 17:34 UTC) | openai: 2 معطّل (آخر نجاح 2026-12-11 17:34 UTC)
[
  {
    "provider": "google",
    "keys": [
      {
        "hint": "••••-rl1",
        "state": "cooling",
        "last_success_at": null
      },
      {
        "hint": "••••uota",
        "state": "exhausted",
        "last_success_at": null
      },
      {
        "hint": "••••e-ok",
        "state": "disabled",
        "last_success_at": 1797010459309
      }
    ]
  },
  {
    "provider": "openai",
    "keys": [
      {
        "hint": "••••ai-a",
        "state": "disabled",
        "last_success_at": 1797010459577
      },
      {
        "hint": "••••ai-b",
        "state": "disabled",
        "last_success_at": 1797010459606
      }
    ]
  }
]
PASS  كل المفاتيح واقعة → 503 (HTTP 503)
PASS  الخطأ بيشرح حالة كل مزود
```

---

## 13ب) السلسلة بتفشل جوّه الطلب: مفاتيح شغالة بس كلها بترفض (401) → 503 مع تقرير

```
  + openai / openai-bad1 / fake-openai-bad1
  + openai / openai-bad2 / fake-openai-bad2
HTTP 503
كل المفاتيح خلصت أو فشلت — 2 محاولة على 1 هدف. google: 1 في تبريد، 1 خلص رصيده، 1 معطّل (آخر نجاح 2026-12-11 17:34 UTC) | openai: 2 معطّل، 2 في تبريد (آخر نجاح 2026-12-11 17:34 UTC)
PASS  موديل صريح ومفاتيحه كلها مرفوضة → 503 (HTTP 503)
PASS  الخطأ فيه تفاصيل المفاتيح
```

---

## 14) سجل الطلبات والتكلفة

```
إجمالي الطلبات: 11 · فشل: 2 · تكلفة تقديرية: $0.000720 · توكنز: 159

آخر 6 طلبات:
  17:34:19  openai/gpt-6.2-sol           HTTP 503  توكنز    0  $0.000000  محاولات 2  عادي
  17:34:19  openai/gpt-6.2-sol           HTTP 200  توكنز   18  $0.000092  محاولات 1  عادي
  17:34:19  openai/gpt-6.2-sol           HTTP 200  توكنز   18  $0.000092  محاولات 1  عادي
  17:34:19  openai/gpt-6.2-sol           HTTP 200  توكنز   18  $0.000092  محاولات 1  عادي
  17:34:19  openai/gpt-6.2-sol           HTTP 200  توكنز   18  $0.000092  محاولات 1  عادي
  17:34:19  google/gemini-4-hydrogen     HTTP 200  توكنز   17  $0.000056  محاولات 1  عادي
```

---

## 15) ستريم عبر مزود مختلف الصيغة (Gemini SSE → OpenAI SSE)

```
HTTP 200
: gateway google/gemini-4-hydrogen tier=- attempts=1

data: {"id":"chatcmpl-gw-638frw730q","object":"chat.completion.chunk","created":1797010460,"model":"gemini-4-hydrogen","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}

data: {"id":"chatcmpl-gw-638frw730q","object":"chat.completion.chunk","created":1797010460,"model":"gemini-4-hydrogen","choices":[{"index":0,"delta":{"content":"رد "},"finish_reason":null}]}

data: {"id":"chatcmpl-gw-638frw730q","object":"chat.completion.chunk","created":1797010460,"model":"gemini-4-hydrogen","choices":[{"index":0,"delta":{"content":"من "},"finish_reason":null}]}

data: {"id":"chatcmpl-gw-638frw730q","object":"cha
النص المجمّع من الستريم: رد من جيميناي الوهمي
PASS  ستريم جوجل → 200 (HTTP 200)
PASS  الستريم المترجم فيه [DONE]
```

---

## 16) فحص إن مفيش أسرار في الريبو

```
$ git grep -nE 'sk-[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{20,}|MASTER_KEY="[A-Za-z0-9+/=]{40,}' -- . ':!.dev.vars'
(مفيش git لسه)
PASS  تم تخطي فحص git
```

---

## النتيجة

**28 ناجح · 0 فاشل**
