import { join } from 'node:path';
import { uploadWorker, image2txtWorker, storyWorker, comicWorker, debugWorker } from '#worker-registry';
import { installRuntimeShims } from './runtime-shim';
import { SqliteD1Adapter } from './adapters/d1-sqlite';
import { LocalFsR2Adapter, OssR2Adapter } from './adapters/r2-oss';
import { RemoteAiAdapter } from './adapters/ai-remote';
import { SharpImagesAdapter } from './adapters/images-sharp';
import { InProcessQueue } from './adapters/queue-local';
import type { ServerConfig } from './config';

export interface UnifiedEnv {
  DB: D1Database;
  PHOTOS: R2Bucket;
  COMICS: R2Bucket;
  IMAGE2TXT_QUEUE: Queue;
  AI?: Ai;
  IMAGES?: ImagesBinding;
  PHOTO_ANALYSIS_ENABLED: boolean;
  OUTBOX_BATCH_SIZE: number;
  OUTBOX_LEASE_SECONDS: number;
  OUTBOX_RETRY_BASE_SECONDS: number;
  OUTBOX_RETRY_MAX_SECONDS: number;
  STORY_GENERATION_ENABLED: boolean;
  COMIC_GENERATION_ENABLED: boolean;
  COMIC_ALLOW_ALL_AUTHENTICATED_USERS: boolean;
  COMIC_GENERATOR_OWNER_IDS: string;
  COMIC_FLARE_ENABLED: boolean;
  DEBUG_PASSWORD?: string;
}

export interface LookMeAppOverrides {
  ai?: Ai;
  photos?: R2Bucket;
  comics?: R2Bucket;
  images?: ImagesBinding;
  disableCron?: boolean;
}

export interface LookMeApp {
  fetch(request: Request): Promise<Response>;
  runOutboxCron(): Promise<void>;
  drainBackground(): Promise<void>;
  close(): Promise<void>;
  readonly db: SqliteD1Adapter;
  readonly env: UnifiedEnv;
  readonly queue: InProcessQueue;
}

function requestHostname(request: Request): string {
  const hostHeader = request.headers.get('x-forwarded-host') ?? request.headers.get('host');
  if (hostHeader) {
    return hostHeader.split(',', 1)[0].trim().split(':', 1)[0].toLowerCase();
  }
  return new URL(request.url).hostname.toLowerCase();
}

export function createLookMeApp(config: ServerConfig, overrides: LookMeAppOverrides = {}): LookMeApp {
  installRuntimeShims();

  const db = new SqliteD1Adapter(config.dbPath);

  let photos: R2Bucket;
  let comics: R2Bucket;
  if (overrides.photos && overrides.comics) {
    photos = overrides.photos;
    comics = overrides.comics;
  } else if (config.storageMode === 'oss' && config.oss) {
    photos = new OssR2Adapter({
      region: config.oss.region,
      bucket: config.oss.photosBucket,
      accessKeyId: config.oss.accessKeyId,
      accessKeySecret: config.oss.accessKeySecret,
      endpoint: config.oss.endpoint,
      internal: config.oss.internal,
      secure: config.oss.secure,
      prefix: config.oss.photosPrefix,
    }).asR2();
    comics = new OssR2Adapter({
      region: config.oss.region,
      bucket: config.oss.comicsBucket,
      accessKeyId: config.oss.accessKeyId,
      accessKeySecret: config.oss.accessKeySecret,
      endpoint: config.oss.endpoint,
      internal: config.oss.internal,
      secure: config.oss.secure,
      prefix: config.oss.comicsPrefix,
    }).asR2();
  } else {
    photos = new LocalFsR2Adapter(join(config.localStorageDir, 'photos')).asR2();
    comics = new LocalFsR2Adapter(join(config.localStorageDir, 'comics')).asR2();
  }

  const remoteAi = new RemoteAiAdapter(config.ai);
  const ai = overrides.ai ?? (remoteAi.isConfigured ? remoteAi.asAi() : undefined);
  const images = overrides.images ?? new SharpImagesAdapter().asImages();
  const queue = new InProcessQueue({
    queueName: 'lookme-aliyun-image2txt',
    maxConcurrency: 2,
    maxRetries: 8,
    defaultRetryDelaySeconds: 60,
  });

  const env: UnifiedEnv = {
    DB: db.asD1(),
    PHOTOS: photos,
    COMICS: comics,
    IMAGE2TXT_QUEUE: queue.asQueue(),
    AI: ai,
    IMAGES: images,
    PHOTO_ANALYSIS_ENABLED: config.flags.photoAnalysisEnabled,
    OUTBOX_BATCH_SIZE: config.flags.outboxBatchSize,
    OUTBOX_LEASE_SECONDS: config.flags.outboxLeaseSeconds,
    OUTBOX_RETRY_BASE_SECONDS: config.flags.outboxRetryBaseSeconds,
    OUTBOX_RETRY_MAX_SECONDS: config.flags.outboxRetryMaxSeconds,
    STORY_GENERATION_ENABLED: config.flags.storyGenerationEnabled,
    COMIC_GENERATION_ENABLED: config.flags.comicGenerationEnabled,
    COMIC_ALLOW_ALL_AUTHENTICATED_USERS: config.flags.comicAllowAllAuthenticatedUsers,
    COMIC_GENERATOR_OWNER_IDS: config.flags.comicGeneratorOwnerIds,
    COMIC_FLARE_ENABLED: config.flags.comicFlareEnabled,
    DEBUG_PASSWORD: config.flags.debugPassword,
  };

  queue.setConsumer(async (batch) => {
    await image2txtWorker.queue!(batch as never, env as never);
  });

  const pendingTasks = new Set<Promise<unknown>>();
  function makeCtx(): ExecutionContext {
    return {
      waitUntil(promise: Promise<unknown>) {
        const tracked = Promise.resolve(promise).catch((error) => {
          console.error(JSON.stringify({ event: 'wait_until_error', error: String(error) }));
        });
        pendingTasks.add(tracked);
        void tracked.finally(() => pendingTasks.delete(tracked));
      },
      passThroughOnException() {
        // no-op on Node host
      },
      props: {},
    } as ExecutionContext;
  }

  async function runOutboxCron(): Promise<void> {
    if (!env.PHOTO_ANALYSIS_ENABLED) return;
    await uploadWorker.scheduled!(
      { cron: '* * * * *', scheduledTime: Date.now(), noRetry() {} } as ScheduledController,
      env as never,
    );
  }

  let cronTimer: ReturnType<typeof setInterval> | null = null;
  if (!overrides.disableCron && config.flags.outboxCronIntervalMs > 0) {
    cronTimer = setInterval(() => {
      void runOutboxCron().catch((error) => {
        console.error(JSON.stringify({ event: 'outbox_cron_error', error: String(error) }));
      });
    }, config.flags.outboxCronIntervalMs);
    cronTimer.unref?.();
  }

  async function fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/healthz' && request.method === 'GET') {
      const ok = await db.prepare('SELECT 1 AS ok').first<{ ok: number }>();
      return Response.json(
        {
          ok: ok?.ok === 1,
          storage: config.storageMode,
          ai_configured: Boolean(env.AI),
          photo_analysis_enabled: env.PHOTO_ANALYSIS_ENABLED,
        },
        { headers: { 'Cache-Control': 'no-store' } },
      );
    }

    const hostname = requestHostname(request);
    const ctx = makeCtx();

    // 1. Subdomain-based routing (matches existing Cloudflare multi-subdomain setup)
    if (config.hosts.debug && hostname === config.hosts.debug) {
      return debugWorker.fetch!(request as never, env as never) as unknown as Promise<Response>;
    }
    if (config.hosts.story && hostname === config.hosts.story) {
      return storyWorker.fetch!(request as never, env as never) as unknown as Promise<Response>;
    }
    if (config.hosts.comic && hostname === config.hosts.comic) {
      return comicWorker.fetch!(request as never, env as never) as unknown as Promise<Response>;
    }
    if (config.hosts.upload && hostname === config.hosts.upload) {
      return uploadWorker.fetch!(request as never, env as never, ctx) as unknown as Promise<Response>;
    }

    // 2. Path-based fallback (supports running all APIs behind a single ICP-filed domain)
    const p = url.pathname;
    if (p === '/stories') {
      return storyWorker.fetch!(request as never, env as never) as unknown as Promise<Response>;
    }
    if (p === '/daily' || p === '/comics' || p.startsWith('/comics/')) {
      return comicWorker.fetch!(request as never, env as never) as unknown as Promise<Response>;
    }
    if (p === '/photos' || p.startsWith('/auth/')) {
      return uploadWorker.fetch!(request as never, env as never, ctx) as unknown as Promise<Response>;
    }
    if (config.flags.debugPassword && !config.hosts.debug) {
      return debugWorker.fetch!(request as never, env as never) as unknown as Promise<Response>;
    }

    return Response.json({ error: 'not_found' }, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  }

  async function drainBackground(): Promise<void> {
    while (pendingTasks.size > 0) {
      await Promise.allSettled([...pendingTasks]);
    }
    await queue.drain();
  }

  async function close(): Promise<void> {
    if (cronTimer) {
      clearInterval(cronTimer);
      cronTimer = null;
    }
    queue.close();
    await Promise.allSettled([...pendingTasks]);
    await remoteAi.close();
    db.close();
  }

  return { fetch, runOutboxCron, drainBackground, close, db, env, queue };
}
