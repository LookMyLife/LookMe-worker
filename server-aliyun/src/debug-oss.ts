import type { ObjectUrlSigner } from './adapters/r2-oss';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const SESSION_TTL = 12 * 60 * 60 * 1000;
const ENCODER = new TextEncoder();

export const PHOTO_THUMB_OSS_PROCESS = 'image/resize,w_480/format,webp/quality,q_80';
export const COMIC_THUMB_OSS_PROCESS = 'image/resize,w_720/format,webp/quality,q_85';

function readDebugCookie(request: Request): string {
  const values = (request.headers.get('Cookie') ?? '').split(';').map((p) => p.trim());
  const value = values.find((p) => p.startsWith('lookme_debug='));
  try {
    return value ? decodeURIComponent(value.slice('lookme_debug='.length)) : '';
  } catch {
    return '';
  }
}

async function isDebugSessionValid(request: Request, secret: string): Promise<boolean> {
  const match = /^(\d{13})\.([0-9a-f]{64})$/.exec(readDebugCookie(request));
  if (!match || Number(match[1]) <= Date.now() || Number(match[1]) > Date.now() + SESSION_TTL) {
    return false;
  }
  const key = await crypto.subtle.importKey('raw', ENCODER.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const bytes = Uint8Array.from(match[2].match(/../g)!, (b) => Number.parseInt(b, 16));
  return crypto.subtle.verify('HMAC', key, bytes, ENCODER.encode(match[1]));
}

async function resolveOwnerId(db: D1Database, rawUser: string | null): Promise<string | null> {
  if (!rawUser) return null;
  if (UUID.test(rawUser)) return rawUser.toLowerCase();
  const row = await db
    .prepare('SELECT user_id FROM users WHERE lower(username) = lower(?)')
    .bind(rawUser)
    .first<{ user_id: string }>();
  return row?.user_id ?? rawUser;
}

/**
 * Intercepts worker-debug `/photo/:id` and `/comic/:id` requests in OSS mode and returns
 * a `302 Found` redirect to a short-lived Aliyun OSS presigned HTTPS URL (with optional
 * OSS image-processing thumbnail parameters when `?variant=thumb` is requested).
 */
export async function handleDebugMediaRedirect(
  request: Request,
  db: D1Database,
  debugPassword: string | undefined,
  photosSigner: ObjectUrlSigner | undefined,
  comicsSigner: ObjectUrlSigner | undefined,
  ttlSeconds: number,
): Promise<Response | null> {
  if (request.method !== 'GET' || !debugPassword) return null;
  const url = new URL(request.url);
  const photoMatch = /^\/photo\/([^/]+)$/.exec(url.pathname);
  const comicMatch = /^\/comic\/([^/]+)$/.exec(url.pathname);
  if (!photoMatch && !comicMatch) return null;

  if (photoMatch && !photosSigner) return null;
  if (comicMatch && !comicsSigner) return null;

  if (!(await isDebugSessionValid(request, debugPassword))) {
    return Response.json(
      { error: 'unauthorized' },
      { status: 401, headers: { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' } },
    );
  }

  const id = (photoMatch?.[1] ?? comicMatch?.[1] ?? '').toLowerCase();
  if (!UUID.test(id)) {
    return Response.json({ error: 'not_found' }, { status: 404, headers: { 'Cache-Control': 'private, no-store' } });
  }

  const rawUser = url.searchParams.get('user');
  const ownerId = rawUser ? await resolveOwnerId(db, rawUser) : null;
  const isThumb = url.searchParams.get('variant') === 'thumb';

  if (photoMatch && photosSigner) {
    const row = await db
      .prepare(`SELECT object_key FROM photos WHERE photo_id = ? ${ownerId ? 'AND owner_id = ?' : ''}`)
      .bind(id, ...(ownerId ? [ownerId] : []))
      .first<{ object_key: string }>();
    if (!row?.object_key) {
      return Response.json({ error: 'not_found' }, { status: 404, headers: { 'Cache-Control': 'private, no-store' } });
    }
    const location = photosSigner.signGetUrl(row.object_key, ttlSeconds, isThumb ? PHOTO_THUMB_OSS_PROCESS : undefined);
    return new Response(null, {
      status: 302,
      headers: {
        Location: location,
        'Cache-Control': 'private, no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  if (comicMatch && comicsSigner) {
    const row = await db
      .prepare(
        `SELECT result_object_key FROM comic_runs WHERE run_id = ? ${ownerId ? 'AND owner_id = ?' : ''} AND status = 'succeeded'`,
      )
      .bind(id, ...(ownerId ? [ownerId] : []))
      .first<{ result_object_key: string | null }>();
    if (!row?.result_object_key) {
      return Response.json({ error: 'not_found' }, { status: 404, headers: { 'Cache-Control': 'private, no-store' } });
    }
    const location = comicsSigner.signGetUrl(row.result_object_key, ttlSeconds, isThumb ? COMIC_THUMB_OSS_PROCESS : undefined);
    return new Response(null, {
      status: 302,
      headers: {
        Location: location,
        'Cache-Control': 'private, no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  return null;
}

/**
 * Rewrites worker-debug's `/app.js` photo grid & lightbox loaders from `fetch().blob()`
 * to native `<img>` tags so browsers follow `302` redirects to Aliyun OSS directly without
 * requiring CORS headers on the OSS bucket, and appends `&variant=thumb` for grid thumbnails.
 */
export function patchDebugAppScriptForOssDirect(script: string): string {
  const gridTarget = `    try {
      const result = await response(photoPath(photo), { signal: entry.controller.signal });
      const blob = await result.blob();
      if (epoch !== state.epoch || state.images.get(media) !== entry) return;
      entry.url = URL.createObjectURL(blob);
      img.src = entry.url;
      img.addEventListener('error', () => {
        img.remove();
        media.querySelector('span').textContent = '图片解码失败';
        media.querySelector('button').hidden = false;
      }, { once: true });
      img.addEventListener('click', () => openLightbox(photo));
      media.querySelector('span').textContent = '';
      media.append(img);
    } catch (error) {
      if (epoch !== state.epoch || state.images.get(media) !== entry || error.name === 'AbortError') return;
      if (error.status === 401) { showLogin(errors.unauthorized); return; }
      media.querySelector('span').textContent = error.status === 404 ? '照片不存在' : message(error);
      media.querySelector('button').hidden = false;
    }`;

  const gridReplacement = `    img.addEventListener('load', () => {
      if (epoch !== state.epoch || state.images.get(media) !== entry) return;
      media.querySelector('span').textContent = '';
    }, { once: true });
    img.addEventListener('error', () => {
      if (epoch !== state.epoch || state.images.get(media) !== entry) return;
      img.remove();
      media.querySelector('span').textContent = '图片加载失败';
      media.querySelector('button').hidden = false;
    }, { once: true });
    img.addEventListener('click', () => openLightbox(photo));
    img.src = photoPath(photo) + '&variant=thumb';
    media.append(img);`;

  const lightboxTarget = `    try {
      const result = await response(photoPath(photo), { signal: entry.controller.signal });
      const blob = await result.blob();
      if (epoch !== state.epoch || state.lightbox !== entry) return;
      entry.url = URL.createObjectURL(blob);
      ui['large-photo'].src = entry.url;
      ui['large-caption'].textContent = \`\${timestamp(photo.captured_at_ms)} · \${photo.width} × \${photo.height}\`;
    } catch (error) {
      if (epoch !== state.epoch || state.lightbox !== entry || error.name === 'AbortError') return;
      if (error.status === 401) showLogin(errors.unauthorized);
      else ui['large-caption'].textContent = message(error);
    }`;

  const lightboxReplacement = `    ui['large-photo'].onload = () => {
      if (epoch !== state.epoch || state.lightbox !== entry) return;
      ui['large-caption'].textContent = \`\${timestamp(photo.captured_at_ms)} · \${photo.width} × \${photo.height}\`;
    };
    ui['large-photo'].onerror = () => {
      if (epoch !== state.epoch || state.lightbox !== entry) return;
      ui['large-caption'].textContent = '图片加载失败';
    };
    ui['large-photo'].src = photoPath(photo);`;

  return script.replace(gridTarget, gridReplacement).replace(lightboxTarget, lightboxReplacement);
}
