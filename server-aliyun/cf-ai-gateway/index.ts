/**
 * Optional thin Cloudflare Worker that proxies `env.AI.run()` from your Aliyun VPS
 * over a custom domain, preserving 100% native Workers AI semantics (JSON chat,
 * multipart Klein image models, and gpt-image-2.6-flare).
 *
 * Bindings required in Cloudflare:
 *   - AI binding named `AI`
 *   - Secret named `AI_GATEWAY_SECRET`
 *   - Custom domain route (do NOT use *.workers.dev from Mainland China)
 */
interface Env {
  AI: Ai;
  AI_GATEWAY_SECRET: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method !== 'POST') {
      return Response.json({ error: 'method_not_allowed' }, { status: 405 });
    }
    const secret = request.headers.get('X-AI-Gateway-Secret') ?? '';
    if (!env.AI_GATEWAY_SECRET || secret !== env.AI_GATEWAY_SECRET) {
      return Response.json({ error: 'unauthorized' }, { status: 401 });
    }

    const url = new URL(request.url);
    const prefix = '/ai/run/';
    if (!url.pathname.startsWith(prefix)) {
      return Response.json({ error: 'not_found' }, { status: 404 });
    }
    const model = decodeURIComponent(url.pathname.slice(prefix.length));
    if (!model || model.length > 200) {
      return Response.json({ error: 'invalid_model' }, { status: 400 });
    }

    const contentType = request.headers.get('Content-Type') ?? '';
    const returnRaw = request.headers.get('X-Return-Raw-Response') === 'true';

    let input: unknown;
    if (contentType.toLowerCase().startsWith('multipart/form-data')) {
      input = { multipart: { body: request.body, contentType } };
    } else {
      input = await request.json();
    }

    const result = await (env.AI.run as (m: string, i: unknown, o?: unknown) => Promise<unknown>)(
      model,
      input,
      returnRaw ? { returnRawResponse: true } : undefined,
    );

    if (result instanceof Response) {
      return result;
    }
    return Response.json(result);
  },
};
