import { ProxyAgent, fetch as undiciFetch, type Dispatcher } from 'undici';

export interface RemoteAiConfig {
  /**
   * Mode 1 (Recommended): Thin Cloudflare AI Gateway Worker URL, e.g. https://ai.yourdomain.com
   * Preserves 100% identical env.AI.run() protocol for chat, multipart image models, and flare models.
   */
  gatewayUrl?: string;
  gatewaySecret?: string;
  /**
   * Mode 2: Direct Cloudflare Workers AI REST API (no extra Worker needed).
   */
  accountId?: string;
  apiToken?: string;
  /**
   * Optional HTTP/HTTPS proxy URL for Mainland China VPS -> Cloudflare stability,
   * e.g. http://127.0.0.1:7890
   */
  proxyUrl?: string;
  /** Custom fetch override for tests. */
  fetchImpl?: typeof fetch;
}

interface MultipartInput {
  multipart: {
    body: ReadableStream<Uint8Array> | Uint8Array | Buffer | null;
    contentType: string | null;
  };
}

function isMultipartInput(input: unknown): input is MultipartInput {
  return Boolean(input && typeof input === 'object' && 'multipart' in input && (input as MultipartInput).multipart);
}

async function readStreamToBuffer(body: ReadableStream<Uint8Array> | Uint8Array | Buffer | null): Promise<Uint8Array> {
  if (!body) return new Uint8Array(0);
  if (body instanceof Uint8Array) return body;
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return merged;
}

/**
 * Adapter implementing Cloudflare Workers `env.AI.run(model, input, options)` over HTTP,
 * allowing an Aliyun VPS to continue calling Cloudflare Workers AI models.
 */
export class RemoteAiAdapter {
  readonly #config: RemoteAiConfig;
  readonly #dispatcher?: Dispatcher;

  constructor(config: RemoteAiConfig) {
    this.#config = config;
    if (config.proxyUrl) {
      this.#dispatcher = new ProxyAgent(config.proxyUrl);
    }
  }

  get isConfigured(): boolean {
    return Boolean(this.#config.gatewayUrl || (this.#config.accountId && this.#config.apiToken));
  }

  async #doFetch(url: string, init: RequestInit): Promise<Response> {
    if (this.#config.fetchImpl) {
      return this.#config.fetchImpl(url, init);
    }
    if (this.#dispatcher) {
      // undici fetch supports dispatcher for ProxyAgent
      const res = await undiciFetch(url, {
        ...(init as Parameters<typeof undiciFetch>[1]),
        dispatcher: this.#dispatcher,
      });
      return res as unknown as Response;
    }
    return fetch(url, init);
  }

  async run(
    model: string,
    input: unknown,
    options?: { returnRawResponse?: boolean; signal?: AbortSignal },
  ): Promise<unknown> {
    const returnRaw = options?.returnRawResponse === true;
    const headers = new Headers();
    let body: BodyInit;

    if (isMultipartInput(input)) {
      const bytes = await readStreamToBuffer(input.multipart.body);
      if (input.multipart.contentType) {
        headers.set('Content-Type', input.multipart.contentType);
      }
      body = new Uint8Array(bytes);
    } else {
      headers.set('Content-Type', 'application/json');
      body = JSON.stringify(input ?? {});
    }

    if (this.#config.gatewayUrl) {
      const base = this.#config.gatewayUrl.replace(/\/+$/, '');
      const url = `${base}/ai/run/${model.replace(/^\/+/, '')}`;
      if (this.#config.gatewaySecret) {
        headers.set('X-AI-Gateway-Secret', this.#config.gatewaySecret);
      }
      if (returnRaw) {
        headers.set('X-Return-Raw-Response', 'true');
      }
      const res = await this.#doFetch(url, {
        method: 'POST',
        headers,
        body,
        signal: options?.signal,
      });
      if (returnRaw) return res;
      if (!res.ok) {
        throw new Error(`AI gateway HTTP ${res.status}`);
      }
      const ct = res.headers.get('content-type') ?? '';
      return ct.includes('application/json') ? res.json() : res;
    }

    if (!this.#config.accountId || !this.#config.apiToken) {
      throw new Error('RemoteAiAdapter is not configured (set AI_GATEWAY_URL or CF_ACCOUNT_ID + CF_API_TOKEN)');
    }

    const encodedModel = model.replace(/^\/+/, '');
    const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(this.#config.accountId)}/ai/run/${encodedModel}`;
    headers.set('Authorization', `Bearer ${this.#config.apiToken}`);

    const res = await this.#doFetch(url, {
      method: 'POST',
      headers,
      body,
      signal: options?.signal,
    });

    if (returnRaw) {
      // Workers AI REST API wraps JSON results in { result: ..., success: true, errors: [] },
      // while native env.AI.run(..., { returnRawResponse: true }) returns the raw model JSON directly.
      const ct = res.headers.get('content-type') ?? '';
      if (res.ok && ct.includes('application/json')) {
        const parsed = (await res.json()) as Record<string, unknown>;
        const unwrapped =
          parsed && typeof parsed === 'object' && 'result' in parsed && 'success' in parsed
            ? parsed.result
            : parsed;
        return new Response(JSON.stringify(unwrapped), {
          status: res.status,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return res;
    }

    if (!res.ok) {
      throw new Error(`Cloudflare Workers AI HTTP ${res.status}`);
    }
    const ct = res.headers.get('content-type') ?? '';
    return ct.includes('application/json') ? res.json() : res;
  }

  asAi(): Ai {
    return this as unknown as Ai;
  }

  async close(): Promise<void> {
    if (this.#dispatcher && 'close' in this.#dispatcher && typeof this.#dispatcher.close === 'function') {
      await this.#dispatcher.close();
    }
  }
}
