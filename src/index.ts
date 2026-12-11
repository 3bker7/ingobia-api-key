// راوتر الخدمة
import { sha256Hex } from './crypto';
import { getApiKeyByHash, touchApiKey } from './db';
import { handleAdmin } from './admin';
import { GatewayError, errorResponse, handleChatCompletions, handleModels } from './gateway';

const CORS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization,content-type,x-api-key',
  'access-control-allow-methods': 'GET,POST,DELETE,OPTIONS',
};

async function authenticate(request: Request, env: any) {
  const auth = request.headers.get('authorization') || '';
  const raw = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : (request.headers.get('x-api-key') || '').trim();
  if (!raw) throw new GatewayError(401, 'محتاج مفتاح البوابة في الهيدر: Authorization: Bearer sk-gw-...', 'missing_api_key', 'authentication_error');
  const hash = await sha256Hex(raw);
  const row: any = await getApiKeyByHash(env, hash);
  if (!row || row.status !== 'active') throw new GatewayError(401, 'مفتاح البوابة غير صالح', 'invalid_api_key', 'authentication_error');
  return row;
}

export default {
  async fetch(request: Request, env: any, ctx: any): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    try {
      if (url.pathname === '/health') {
        return Response.json({ ok: true, service: 'llm-gateway', time: new Date().toISOString() }, { headers: CORS });
      }

      if (url.pathname === '/' || url.pathname === '/admin') return handleAdmin(request, env, ctx);
      if (url.pathname.startsWith('/admin/')) return handleAdmin(request, env, ctx);

      if (url.pathname === '/v1/models' && request.method === 'GET') {
        const apiKey = await authenticate(request, env);
        ctx.waitUntil(touchApiKey(env, apiKey.id, Date.now()));
        return await handleModels(env, apiKey.tenant_id);
      }

      if (url.pathname === '/v1/chat/completions' && request.method === 'POST') {
        const apiKey = await authenticate(request, env);
        ctx.waitUntil(touchApiKey(env, apiKey.id, Date.now()));
        return await handleChatCompletions(env, ctx, request, apiKey);
      }

      return Response.json({ error: { message: `المسار ${url.pathname} مش موجود`, code: 'not_found' } }, { status: 404, headers: CORS });
    } catch (e: any) {
      if (e instanceof GatewayError) return errorResponse(e);
      return Response.json(
        { error: { message: String(e?.message ?? e), type: 'server_error', code: 'internal_error' } },
        { status: 500, headers: CORS }
      );
    }
  },
};
