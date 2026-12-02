import { createHash, randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { DEFAULT_ANALYSIS_VERSION } from '../../worker-cloudflare/shared/analysis-config';
import type { ObjectUrlSigner } from './adapters/r2-oss';
import type { UnifiedEnv } from './app';

const MAX_FILE = 2 * 1024 * 1024;
const MAX_SIDE = 2048;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const VALID_SOURCES = new Set(['cli', 'apple_app', 'device']);

class DirectUploadError extends Error {
  constructor(public status: number, public code: string) {
    super(code);
  }
}

const json = (data: unknown, status: number) =>
  Response.json(data, {
    status,
    headers: { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' },
  });

function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

async function authenticate(request: Request, db: D1Database): Promise<string> {
  const match = /^Bearer (lm_[0-9a-f]{64})$/.exec(request.headers.get('Authorization') ?? '');
  if (!match) throw new DirectUploadError(401, 'unauthorized');
  const tokenHash = sha256Hex(match[1]);
  const user = await db
    .prepare(
      `SELECT u.user_id FROM user_tokens t
       JOIN users u ON u.user_id = t.user_id
       WHERE t.token_hash = ? AND t.revoked_at_ms IS NULL
         AND t.expires_at_ms > ? AND u.status = 'active'`,
    )
    .bind(tokenHash, Date.now())
    .first<{ user_id: string }>();
  if (!user) throw new DirectUploadError(401, 'unauthorized');
  return user.user_id;
}

function parseCapturedAt(value: unknown, source: unknown): { ms: number; offsetMin: number; source: string } | null {
  if ((value === undefined || value === null) && (source === undefined || source === null)) return null;
  if (typeof value !== 'string' || typeof source !== 'string' || !['exif', 'apple_photos', 'device', 'manual'].includes(source)) {
    throw new DirectUploadError(400, 'invalid_captured_at');
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|[+-]\d{2}:\d{2})?$/.exec(value);
  if (!match) throw new DirectUploadError(400, 'invalid_captured_at');
  const [, year, month, day, hour, minute, second, offset] = match;
  const iso = offset ? value : `${value}+08:00`;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) throw new DirectUploadError(400, 'invalid_captured_at');
  let offsetMin = 480;
  if (offset === 'Z') {
    offsetMin = 0;
  } else if (offset) {
    const sign = offset[0] === '-' ? -1 : 1;
    offsetMin = sign * (Number(offset.slice(1, 3)) * 60 + Number(offset.slice(4, 6)));
  }
  void year;
  void month;
  void day;
  void hour;
  void minute;
  void second;
  return { ms, offsetMin, source };
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  const ct = request.headers.get('Content-Type') ?? '';
  if (!/^application\/json(?:\s*;|$)/i.test(ct)) throw new DirectUploadError(415, 'json_required');
  const text = await request.text();
  if (text.length > 16_384) throw new DirectUploadError(413, 'request_too_large');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new DirectUploadError(400, 'invalid_json');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new DirectUploadError(400, 'invalid_json');
  }
  return parsed as Record<string, unknown>;
}

/**
 * Direct-to-OSS two-step upload endpoints:
 *   1) POST /photos/presign -> returns short-lived OSS PUT URL so large JPEG bytes bypass VPS bandwidth.
 *   2) POST /photos/commit  -> verifies uploaded object over internal OSS network using async libvips (`sharp`)
 *      instead of blocking the event loop with synchronous `jpeg-js`, then atomically writes photos + outbox.
 */
export async function handleDirectPhotoUpload(
  request: Request,
  env: UnifiedEnv,
  photosSigner: ObjectUrlSigner | undefined,
  ttlSeconds: number,
  onDispatch: () => Promise<void>,
  ctx: ExecutionContext,
): Promise<Response | null> {
  const pathname = new URL(request.url).pathname;
  if (pathname !== '/photos/presign' && pathname !== '/photos/commit') return null;
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });

  try {
    const owner = await authenticate(request, env.DB);
    const body = await readJsonBody(request);
    const clientPhotoId = typeof body.client_photo_id === 'string' ? body.client_photo_id.toLowerCase() : '';
    const source = typeof body.source === 'string' ? body.source : '';
    const sha256 = typeof body.sha256 === 'string' ? body.sha256.toLowerCase() : '';
    if (!UUID.test(clientPhotoId) || !VALID_SOURCES.has(source) || !SHA256_HEX.test(sha256)) {
      throw new DirectUploadError(400, 'invalid_fields');
    }
    const captured = parseCapturedAt(body.captured_at, body.captured_at_source);

    if (pathname === '/photos/presign') {
      const byteSize = typeof body.byte_size === 'number' ? body.byte_size : -1;
      if (!Number.isInteger(byteSize) || byteSize < 1 || byteSize > MAX_FILE) {
        throw new DirectUploadError(byteSize > MAX_FILE ? 413 : 400, byteSize > MAX_FILE ? 'file_too_large' : 'invalid_fields');
      }
      if (!photosSigner) {
        throw new DirectUploadError(503, 'direct_upload_unavailable');
      }

      const existing = await env.DB.prepare(
        'SELECT photo_id, sha256, source, captured_at_ms, captured_at_source, captured_at_offset_min, uploaded_at_ms FROM photos WHERE owner_id = ? AND client_photo_id = ?',
      )
        .bind(owner, clientPhotoId)
        .first<{
          photo_id: string;
          sha256: string;
          source: string;
          captured_at_ms: number | null;
          captured_at_source: string | null;
          captured_at_offset_min: number | null;
          uploaded_at_ms: number;
        }>();

      if (existing) {
        if (
          existing.sha256 !== sha256 ||
          existing.source !== source ||
          existing.captured_at_ms !== (captured?.ms ?? null) ||
          existing.captured_at_source !== (captured?.source ?? null) ||
          existing.captured_at_offset_min !== (captured?.offsetMin ?? null)
        ) {
          throw new DirectUploadError(409, 'photo_conflict');
        }
        return json({ existing: true, photo_id: existing.photo_id, uploaded_at_ms: existing.uploaded_at_ms }, 200);
      }

      const photoId = randomUUID();
      const objectKey = `photos/v1/${owner}/${photoId}.jpg`;
      const uploadUrl = photosSigner.signPutUrl(objectKey, ttlSeconds, 'image/jpeg');
      return json(
        {
          existing: false,
          photo_id: photoId,
          object_key: objectKey,
          upload_url: uploadUrl,
          expires_in_seconds: ttlSeconds,
          required_headers: { 'Content-Type': 'image/jpeg' },
        },
        200,
      );
    }

    // POST /photos/commit
    const photoId = typeof body.photo_id === 'string' ? body.photo_id.toLowerCase() : '';
    if (!UUID.test(photoId)) throw new DirectUploadError(400, 'invalid_fields');
    const objectKey = `photos/v1/${owner}/${photoId}.jpg`;

    const existing = await env.DB.prepare(
      'SELECT photo_id, sha256, source, captured_at_ms, captured_at_source, captured_at_offset_min, uploaded_at_ms FROM photos WHERE owner_id = ? AND client_photo_id = ?',
    )
      .bind(owner, clientPhotoId)
      .first<{
        photo_id: string;
        sha256: string;
        source: string;
        captured_at_ms: number | null;
        captured_at_source: string | null;
        captured_at_offset_min: number | null;
        uploaded_at_ms: number;
      }>();
    if (existing) {
      if (existing.sha256 !== sha256 || existing.source !== source) {
        throw new DirectUploadError(409, 'photo_conflict');
      }
      ctx.waitUntil(onDispatch());
      return json({ photo_id: existing.photo_id, sha256: existing.sha256, uploaded_at_ms: existing.uploaded_at_ms }, 200);
    }

    const obj = await env.PHOTOS.get(objectKey);
    if (!obj) throw new DirectUploadError(404, 'object_not_found');
    if (obj.size < 1 || obj.size > MAX_FILE) throw new DirectUploadError(413, 'file_too_large');
    const bytes = new Uint8Array(await obj.arrayBuffer());
    if (bytes.byteLength !== obj.size || sha256Hex(bytes) !== sha256) {
      throw new DirectUploadError(409, 'integrity_mismatch');
    }

    // Non-blocking native JPEG validation via sharp (libvips threadpool, never blocks Node event loop).
    let width = 0;
    let height = 0;
    try {
      const pipeline = sharp(bytes, { failOn: 'error' });
      const meta = await pipeline.metadata();
      if (meta.format !== 'jpeg' || !meta.width || !meta.height || meta.width > MAX_SIDE || meta.height > MAX_SIDE) {
        throw new Error('invalid_dimensions');
      }
      // Full pixel decode on libvips worker thread to reject truncated/corrupt JPEGs without blocking JS loop.
      await pipeline.raw().toBuffer();
      width = meta.width;
      height = meta.height;
    } catch {
      throw new DirectUploadError(415, 'invalid_jpeg');
    }

    const uploaded = Date.now();
    const insertPhoto = env.DB.prepare(
      'INSERT INTO photos (photo_id, owner_id, client_photo_id, object_key, sha256, mime_type, byte_size, width, height, source, captured_at_ms, captured_at_source, captured_at_offset_min, uploaded_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(
      photoId,
      owner,
      clientPhotoId,
      objectKey,
      sha256,
      'image/jpeg',
      bytes.byteLength,
      width,
      height,
      source,
      captured?.ms ?? null,
      captured?.source ?? null,
      captured?.offsetMin ?? null,
      uploaded,
    );

    const statements: D1PreparedStatement[] = [insertPhoto];
    if (env.PHOTO_ANALYSIS_ENABLED) {
      statements.push(
        env.DB.prepare(
          'INSERT INTO photo_analysis_dispatch (photo_id, analysis_version, dispatch_after_ms, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?)',
        ).bind(photoId, DEFAULT_ANALYSIS_VERSION, uploaded, uploaded, uploaded),
      );
    }
    await env.DB.batch(statements);
    ctx.waitUntil(onDispatch());

    return json(
      {
        photo_id: photoId,
        sha256,
        source,
        captured_at_ms: captured?.ms ?? null,
        captured_at_source: captured?.source ?? null,
        captured_at_offset_min: captured?.offsetMin ?? null,
        uploaded_at_ms: uploaded,
      },
      201,
    );
  } catch (error) {
    if (error instanceof DirectUploadError) return json({ error: error.code }, error.status);
    return json({ error: 'storage_unavailable' }, 503);
  }
}
