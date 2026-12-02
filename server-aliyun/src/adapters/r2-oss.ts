import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import OSS from 'ali-oss';

export interface OssBucketConfig {
  region: string;
  bucket: string;
  accessKeyId: string;
  accessKeySecret: string;
  endpoint?: string;
  /** Optional public HTTPS endpoint/custom domain used when generating client-facing presigned URLs. */
  publicEndpoint?: string;
  internal?: boolean;
  secure?: boolean;
  /** Optional key prefix, e.g. "photos" or "comics" so both R2 buckets can share one OSS bucket. */
  prefix?: string;
}

export interface ObjectUrlSigner {
  signGetUrl(key: string, expiresSeconds?: number, process?: string): string;
  signPutUrl(key: string, expiresSeconds?: number, contentType?: string): string;
}

async function toBuffer(value: unknown): Promise<Buffer> {
  if (value === null || value === undefined) return Buffer.alloc(0);
  if (Buffer.isBuffer(value)) return value;
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (value instanceof Blob) return Buffer.from(await value.arrayBuffer());
  if (value instanceof ReadableStream) {
    const chunks: Uint8Array[] = [];
    const reader = value.getReader();
    try {
      for (;;) {
        const { done, value: chunk } = await reader.read();
        if (done) break;
        if (chunk) chunks.push(chunk);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks);
  }
  throw new TypeError('Unsupported R2 put value type');
}

function makeR2ObjectBody(
  key: string,
  bytes: Buffer,
  contentType?: string,
  etag?: string,
  customMetadata?: Record<string, string>,
): R2ObjectBody {
  const normalizedEtag = etag ? etag.replace(/^"+|"+$/g, '') : createHash('md5').update(bytes).digest('hex');
  const httpEtag = `"${normalizedEtag}"`;
  const httpMetadata: R2HTTPMetadata = contentType ? { contentType } : {};
  let bodyUsed = false;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.byteLength > 0) {
        controller.enqueue(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
      }
      controller.close();
    },
  });

  const obj = {
    key,
    version: normalizedEtag,
    size: bytes.byteLength,
    etag: normalizedEtag,
    httpEtag,
    checksums: { toJSON: () => ({}) },
    uploaded: new Date(),
    httpMetadata,
    customMetadata: customMetadata ?? {},
    storageClass: 'Standard',
    body: stream,
    get bodyUsed() {
      return bodyUsed;
    },
    async arrayBuffer() {
      bodyUsed = true;
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
    async bytes() {
      bodyUsed = true;
      return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    },
    async text() {
      bodyUsed = true;
      return bytes.toString('utf8');
    },
    async json<T>() {
      bodyUsed = true;
      return JSON.parse(bytes.toString('utf8')) as T;
    },
    async blob() {
      bodyUsed = true;
      return new Blob([new Uint8Array(bytes)], { type: contentType ?? 'application/octet-stream' });
    },
    writeHttpMetadata(headers: Headers) {
      if (contentType) headers.set('content-type', contentType);
    },
  };

  return obj as unknown as R2ObjectBody;
}

function extractCustomMetadata(headers: Record<string, unknown> | undefined): Record<string, string> {
  const meta: Record<string, string> = {};
  if (!headers) return meta;
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (lower.startsWith('x-oss-meta-') && typeof v === 'string') {
      meta[lower.slice('x-oss-meta-'.length)] = v;
    }
  }
  return meta;
}

/**
 * Aliyun OSS backed implementation of the Cloudflare R2Bucket subset used by LookMe workers.
 */
export class OssR2Adapter implements ObjectUrlSigner {
  readonly #client: OSS;
  readonly #publicClient: OSS;
  readonly #prefix: string;

  constructor(config: OssBucketConfig) {
    this.#client = new OSS({
      region: config.region,
      bucket: config.bucket,
      accessKeyId: config.accessKeyId,
      accessKeySecret: config.accessKeySecret,
      endpoint: config.endpoint || undefined,
      internal: config.internal ?? false,
      secure: config.secure ?? true,
    });
    // Dedicated public HTTPS signer so client-facing presigned URLs never point at *-internal.aliyuncs.com.
    this.#publicClient = new OSS({
      region: config.region,
      bucket: config.bucket,
      accessKeyId: config.accessKeyId,
      accessKeySecret: config.accessKeySecret,
      endpoint: config.publicEndpoint || undefined,
      internal: false,
      secure: true,
    });
    this.#prefix = config.prefix ? config.prefix.replace(/^\/+|\/+$/g, '') : '';
  }

  signGetUrl(key: string, expiresSeconds = 300, process?: string): string {
    return this.#publicClient.signatureUrl(this.#ossKey(key), {
      expires: expiresSeconds,
      method: 'GET',
      ...(process ? { process } : {}),
    });
  }

  signPutUrl(key: string, expiresSeconds = 300, contentType = 'image/jpeg'): string {
    return this.#publicClient.signatureUrl(this.#ossKey(key), {
      expires: expiresSeconds,
      method: 'PUT',
      'Content-Type': contentType,
    });
  }

  #ossKey(key: string): string {
    const clean = key.replace(/^\/+/, '');
    return this.#prefix ? `${this.#prefix}/${clean}` : clean;
  }

  async get(key: string): Promise<R2ObjectBody | null> {
    try {
      const result = await this.#client.get(this.#ossKey(key));
      const resHeaders = (result.res as { headers?: Record<string, string> } | undefined)?.headers ?? {};
      const bytes = Buffer.isBuffer(result.content)
        ? result.content
        : Buffer.from(result.content as Uint8Array);
      return makeR2ObjectBody(
        key,
        bytes,
        resHeaders['content-type'],
        resHeaders.etag,
        extractCustomMetadata(resHeaders),
      );
    } catch (error) {
      const err = error as { code?: string; status?: number };
      if (err?.code === 'NoSuchKey' || err?.status === 404) {
        return null;
      }
      throw error;
    }
  }

  async head(key: string): Promise<R2Object | null> {
    try {
      const result = await this.#client.head(this.#ossKey(key));
      const headers = (result.res as { headers?: Record<string, string> } | undefined)?.headers ?? {};
      const size = Number(headers['content-length'] ?? 0);
      const etag = (headers.etag ?? '').replace(/^"+|"+$/g, '');
      return {
        key,
        version: etag,
        size,
        etag,
        httpEtag: `"${etag}"`,
        checksums: { toJSON: () => ({}) },
        uploaded: new Date(headers['last-modified'] ?? Date.now()),
        httpMetadata: headers['content-type'] ? { contentType: headers['content-type'] } : {},
        customMetadata: extractCustomMetadata(headers),
        storageClass: 'Standard',
        writeHttpMetadata(h: Headers) {
          if (headers['content-type']) h.set('content-type', headers['content-type']);
        },
      } as unknown as R2Object;
    } catch (error) {
      const err = error as { code?: string; status?: number };
      if (err?.code === 'NoSuchKey' || err?.status === 404) {
        return null;
      }
      throw error;
    }
  }

  async put(key: string, value: unknown, options?: R2PutOptions): Promise<R2Object | null> {
    const bytes = await toBuffer(value);
    const headers: Record<string, string> = {};
    const httpMeta = options?.httpMetadata;
    let contentType: string | undefined;
    if (httpMeta instanceof Headers) {
      contentType = httpMeta.get('content-type') ?? undefined;
    } else if (httpMeta && typeof httpMeta === 'object') {
      contentType = httpMeta.contentType;
    }
    if (contentType) {
      headers['Content-Type'] = contentType;
    }
    if (options?.customMetadata) {
      for (const [k, v] of Object.entries(options.customMetadata)) {
        headers[`x-oss-meta-${k.toLowerCase()}`] = v;
      }
    }
    const onlyIf = options?.onlyIf;
    if (onlyIf && !(onlyIf instanceof Headers) && onlyIf.etagDoesNotMatch === '*') {
      headers['x-oss-forbid-overwrite'] = 'true';
    }

    try {
      const result = await this.#client.put(this.#ossKey(key), bytes, { headers });
      const resHeaders = (result.res as { headers?: Record<string, string> } | undefined)?.headers ?? {};
      const etag = (resHeaders.etag ?? createHash('md5').update(bytes).digest('hex')).replace(/^"+|"+$/g, '');
      return {
        key,
        version: etag,
        size: bytes.byteLength,
        etag,
        httpEtag: `"${etag}"`,
        checksums: { toJSON: () => ({}) },
        uploaded: new Date(),
        httpMetadata: contentType ? { contentType } : {},
        customMetadata: options?.customMetadata ?? {},
        storageClass: 'Standard',
        writeHttpMetadata(h: Headers) {
          if (contentType) h.set('content-type', contentType);
        },
      } as unknown as R2Object;
    } catch (error) {
      const err = error as { code?: string; status?: number };
      if (err?.code === 'FileAlreadyExists' || err?.status === 409) {
        return null;
      }
      throw error;
    }
  }

  async delete(keys: string | string[]): Promise<void> {
    const list = Array.isArray(keys) ? keys : [keys];
    for (const k of list) {
      await this.#client.delete(this.#ossKey(k));
    }
  }

  asR2(): R2Bucket {
    return this as unknown as R2Bucket;
  }
}

/**
 * Local filesystem R2Bucket adapter for offline development and integration tests.
 * Stores object bytes at `<root>/<key>` and metadata sidecar at `<root>/<key>.__meta.json`.
 */
export class LocalFsR2Adapter {
  readonly #root: string;

  constructor(rootDir: string) {
    this.#root = resolve(rootDir);
  }

  #paths(key: string) {
    const clean = key.replace(/^\/+/, '');
    const file = resolve(this.#root, clean);
    if (!file.startsWith(this.#root)) {
      throw new Error('Invalid object key path traversal');
    }
    return { file, meta: `${file}.__meta.json` };
  }

  async get(key: string): Promise<R2ObjectBody | null> {
    const { file, meta } = this.#paths(key);
    try {
      const bytes = await readFile(file);
      let parsed: { contentType?: string; etag?: string; customMetadata?: Record<string, string> } = {};
      try {
        parsed = JSON.parse(await readFile(meta, 'utf8'));
      } catch {
        // sidecar optional
      }
      return makeR2ObjectBody(key, bytes, parsed.contentType, parsed.etag, parsed.customMetadata);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      throw error;
    }
  }

  async head(key: string): Promise<R2Object | null> {
    const { file, meta } = this.#paths(key);
    try {
      const info = await stat(file);
      let parsed: { contentType?: string; etag?: string; customMetadata?: Record<string, string> } = {};
      try {
        parsed = JSON.parse(await readFile(meta, 'utf8'));
      } catch {
        // sidecar optional
      }
      const etag = parsed.etag ?? String(info.mtimeMs);
      return {
        key,
        version: etag,
        size: info.size,
        etag,
        httpEtag: `"${etag}"`,
        checksums: { toJSON: () => ({}) },
        uploaded: info.mtime,
        httpMetadata: parsed.contentType ? { contentType: parsed.contentType } : {},
        customMetadata: parsed.customMetadata ?? {},
        storageClass: 'Standard',
        writeHttpMetadata(h: Headers) {
          if (parsed.contentType) h.set('content-type', parsed.contentType);
        },
      } as unknown as R2Object;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      throw error;
    }
  }

  async put(key: string, value: unknown, options?: R2PutOptions): Promise<R2Object | null> {
    const { file, meta } = this.#paths(key);
    const onlyIf = options?.onlyIf;
    const forbidOverwrite = Boolean(onlyIf && !(onlyIf instanceof Headers) && onlyIf.etagDoesNotMatch === '*');
    if (forbidOverwrite) {
      try {
        await stat(file);
        return null;
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
      }
    }
    const bytes = await toBuffer(value);
    await mkdir(dirname(file), { recursive: true });
    let contentType: string | undefined;
    const httpMeta = options?.httpMetadata;
    if (httpMeta instanceof Headers) {
      contentType = httpMeta.get('content-type') ?? undefined;
    } else if (httpMeta && typeof httpMeta === 'object') {
      contentType = httpMeta.contentType;
    }
    const etag = createHash('md5').update(bytes).digest('hex');
    await writeFile(file, bytes, forbidOverwrite ? { flag: 'wx' } : undefined).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'EEXIST' && forbidOverwrite) return null;
      throw err;
    });
    const customMetadata = options?.customMetadata ?? {};
    await writeFile(meta, JSON.stringify({ contentType, etag, customMetadata }), 'utf8');
    return {
      key,
      version: etag,
      size: bytes.byteLength,
      etag,
      httpEtag: `"${etag}"`,
      checksums: { toJSON: () => ({}) },
      uploaded: new Date(),
      httpMetadata: contentType ? { contentType } : {},
      customMetadata,
      storageClass: 'Standard',
      writeHttpMetadata(h: Headers) {
        if (contentType) h.set('content-type', contentType);
      },
    } as unknown as R2Object;
  }

  async delete(keys: string | string[]): Promise<void> {
    const list = Array.isArray(keys) ? keys : [keys];
    for (const k of list) {
      const { file, meta } = this.#paths(k);
      await unlink(file).catch(() => {});
      await unlink(meta).catch(() => {});
    }
  }

  asR2(): R2Bucket {
    return this as unknown as R2Bucket;
  }
}

export { Readable };
