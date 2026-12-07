import { join } from 'node:path';
import { uploadWorker, image2txtWorker, storyWorker, comicWorker, debugWorker, dailyReview } from '#worker-registry';
import { installRuntimeShims } from './runtime-shim';
import { SqliteD1Adapter } from './adapters/d1-sqlite';
import { LocalFsR2Adapter, OssR2Adapter, type ObjectUrlSigner } from './adapters/r2-oss';
import { RemoteAiAdapter } from './adapters/ai-remote';
import { SharpImagesAdapter } from './adapters/images-sharp';
import { InProcessQueue } from './adapters/queue-local';
import { handleChatRequest, DEFAULT_DASHSCOPE_BASE_URL, DEFAULT_DASHSCOPE_CHAT_MODEL, type DashScopeChatConfig } from './chat';
import { handleDebugMediaRedirect, patchDebugAppScriptForOssDirect } from './debug-oss';
import { handleDirectPhotoUpload } from './direct-upload';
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
  chat?: DashScopeChatConfig;
  photos?: R2Bucket;
  comics?: R2Bucket;
  photosSigner?: ObjectUrlSigner;
  comicsSigner?: ObjectUrlSigner;
  images?: ImagesBinding;
  disableCron?: boolean;
}

export interface LookMeApp {
  fetch(request: Request): Promise<Response>;
  runOutboxCron(): Promise<void>;
  runDailyReviewCron(nowMs?: number): Promise<{ date: string; generated: number; failed: number }>;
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
  let photosSigner: ObjectUrlSigner | undefined = overrides.photosSigner;
  let comicsSigner: ObjectUrlSigner | undefined = overrides.comicsSigner;
  const signedUrlEnabled = config.oss?.signedUrlEnabled ?? Boolean(overrides.comicsSigner);
  const signedUrlTtl = config.oss?.signedUrlTtlSeconds ?? 300;

  if (overrides.photos && overrides.comics) {
    photos = overrides.photos;
    comics = overrides.comics;
  } else if (config.storageMode === 'oss' && config.oss) {
    const photosOss = new OssR2Adapter({
      region: config.oss.region,
      bucket: config.oss.photosBucket,
      accessKeyId: config.oss.accessKeyId,
      accessKeySecret: config.oss.accessKeySecret,
      endpoint: config.oss.endpoint,
      publicEndpoint: config.oss.publicEndpoint,
      internal: config.oss.internal,
      secure: config.oss.secure,
      prefix: config.oss.photosPrefix,
    });
    const comicsOss = new OssR2Adapter({
      region: config.oss.region,
      bucket: config.oss.comicsBucket,
      accessKeyId: config.oss.accessKeyId,
      accessKeySecret: config.oss.accessKeySecret,
      endpoint: config.oss.endpoint,
      publicEndpoint: config.oss.publicEndpoint,
      internal: config.oss.internal,
      secure: config.oss.secure,
      prefix: config.oss.comicsPrefix,
    });
    photos = photosOss.asR2();
    comics = comicsOss.asR2();
    photosSigner = photosSigner ?? photosOss;
    comicsSigner = comicsSigner ?? comicsOss;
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

  const chatConfig: DashScopeChatConfig = overrides.chat ?? {
    apiKey: process.env.DASHSCOPE_API_KEY?.trim(),
    baseUrl: process.env.DASHSCOPE_BASE_URL?.trim() || DEFAULT_DASHSCOPE_BASE_URL,
    model: process.env.CHAT_MODEL?.trim() || DEFAULT_DASHSCOPE_CHAT_MODEL,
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

  const dailyReviewEnabled = config.flags.dailyReviewEnabled ?? true;
  const dailyReviewModel = config.flags.dailyReviewModel?.trim() || dailyReview.DEFAULT_DAILY_REVIEW_MODEL;
  const dailyReviewHourBj = config.flags.dailyReviewHourBj ?? 23;
  const dailyReviewMinuteBj = config.flags.dailyReviewMinuteBj ?? 55;
  let dailyReviewRunning = false;

  async function runDailyReviewCron(nowMs = Date.now()): Promise<{ date: string; generated: number; failed: number }> {
    const date = dailyReview.beijingDateString(nowMs);
    if (!dailyReviewEnabled || !env.AI || dailyReviewRunning) {
      return { date, generated: 0, failed: 0 };
    }
    dailyReviewRunning = true;
    let generated = 0;
    let failed = 0;
    try {
      const pendingOwners = await dailyReview.findUsersPendingDailyReview(env.DB, date);
      for (const ownerId of pendingOwners) {
        try {
          const outcome = await dailyReview.generateAndPersistDailyReview(env.DB, env.AI, ownerId, date, {
            model: dailyReviewModel,
            nowMs,
          });
          if (outcome.status === 'generated') {
            generated++;
            console.info(JSON.stringify({ event: 'daily_review_generated', owner_id: ownerId, date, model: dailyReviewModel }));
          }
        } catch (error) {
          failed++;
          console.error(JSON.stringify({ event: 'daily_review_failed', owner_id: ownerId, date, error: String(error) }));
        }
      }
      return { date, generated, failed };
    } finally {
      dailyReviewRunning = false;
    }
  }

  let cronTimer: ReturnType<typeof setInterval> | null = null;
  if (!overrides.disableCron && config.flags.outboxCronIntervalMs > 0) {
    cronTimer = setInterval(() => {
      void runOutboxCron().catch((error) => {
        console.error(JSON.stringify({ event: 'outbox_cron_error', error: String(error) }));
      });
      if (dailyReviewEnabled && env.AI) {
        const nowMs = Date.now();
        const bj = dailyReview.beijingClockParts(nowMs);
        const reachedSchedule = bj.hour > dailyReviewHourBj || (bj.hour === dailyReviewHourBj && bj.minute >= dailyReviewMinuteBj);
        if (reachedSchedule) {
          void runDailyReviewCron(nowMs).catch((error) => {
            console.error(JSON.stringify({ event: 'daily_review_cron_error', error: String(error) }));
          });
        }
      }
    }, config.flags.outboxCronIntervalMs);
    cronTimer.unref?.();
  }

  async function enrichDailyWithSignedUrls(response: Response): Promise<Response> {
    if (!signedUrlEnabled || !comicsSigner || response.status !== 200) return response;
    const ct = response.headers.get('Content-Type') ?? '';
    if (!ct.includes('application/json')) return response;
    const payload = (await response.json()) as {
      stories?: Array<{ comic?: { run_id?: string; image_url?: string } | null }>;
    };
    const stories = payload.stories;
    if (!Array.isArray(stories) || stories.length === 0) {
      return Response.json(payload, { status: response.status, headers: response.headers });
    }
    const runIds = stories
      .map((s) => s.comic?.run_id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
    if (runIds.length > 0) {
      const placeholders = runIds.map(() => '?').join(',');
      const rows = await db
        .prepare(`SELECT run_id, result_object_key FROM comic_runs WHERE run_id IN (${placeholders}) AND status = 'succeeded' AND result_object_key IS NOT NULL`)
        .bind(...runIds)
        .all<{ run_id: string; result_object_key: string }>();
      const keyByRun = new Map(rows.results.map((r) => [r.run_id, r.result_object_key]));
      for (const story of stories) {
        const runId = story.comic?.run_id;
        const objectKey = runId ? keyByRun.get(runId) : undefined;
        if (story.comic && objectKey) {
          story.comic.image_url = comicsSigner.signGetUrl(objectKey, signedUrlTtl);
        }
      }
    }
    const headers = new Headers(response.headers);
    headers.delete('Content-Length');
    return Response.json(payload, { status: response.status, headers });
  }

  async function handleDebugRequest(request: Request): Promise<Response> {
    if (signedUrlEnabled && (photosSigner || comicsSigner)) {
      const redirected = await handleDebugMediaRedirect(
        request,
        env.DB,
        config.flags.debugPassword,
        photosSigner,
        comicsSigner,
        signedUrlTtl,
      );
      if (redirected) return redirected;
    }

    const response = await (debugWorker.fetch!(request as never, env as never) as unknown as Promise<Response>);
    const headers = new Headers(response.headers);
    let mutated = false;

    if (config.flags.debugAllowHttpCookie) {
      const proto = request.headers.get('x-forwarded-proto')?.split(',', 1)[0]?.trim().toLowerCase()
        ?? new URL(request.url).protocol.replace(':', '').toLowerCase();
      const rawCookie = headers.get('Set-Cookie');
      if (proto === 'http' && rawCookie && /;\s*Secure\b/i.test(rawCookie)) {
        headers.set('Set-Cookie', rawCookie.replace(/;\s*Secure\b/gi, ''));
        mutated = true;
      }
    }

    if (signedUrlEnabled && (photosSigner || comicsSigner)) {
      const csp = headers.get('Content-Security-Policy');
      if (csp && csp.includes("img-src 'self' blob:;")) {
        headers.set('Content-Security-Policy', csp.replace("img-src 'self' blob:;", "img-src 'self' blob: https:;"));
        mutated = true;
      }
      if (request.method === 'GET' && new URL(request.url).pathname === '/app.js' && response.status === 200) {
        const script = patchDebugAppScriptForOssDirect(await response.text());
        headers.delete('Content-Length');
        return new Response(script, { status: response.status, statusText: response.statusText, headers });
      }
    }

    return mutated
      ? new Response(response.body, { status: response.status, statusText: response.statusText, headers })
      : response;
  }

  async function fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/healthz' && request.method === 'GET') {
      const ok = await db.prepare('SELECT 1 AS ok').first<{ ok: number }>();
      const version = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '0.1.0';
      const gitSha = typeof __GIT_SHA__ !== 'undefined' ? __GIT_SHA__ : (process.env.BUILD_GIT_SHA ?? 'dev');
      const gitBranch = typeof __GIT_BRANCH__ !== 'undefined' ? __GIT_BRANCH__ : 'dev';
      const gitMessage = typeof __GIT_MESSAGE__ !== 'undefined' ? __GIT_MESSAGE__ : '';
      const gitAuthor = typeof __GIT_AUTHOR__ !== 'undefined' ? __GIT_AUTHOR__ : 'dev';
      const gitCommittedAt = typeof __GIT_COMMITTED_AT__ !== 'undefined' ? __GIT_COMMITTED_AT__ : '';
      return Response.json(
        {
          ok: ok?.ok === 1,
          version,
          git_sha: gitSha,
          git_branch: gitBranch,
          git_message: gitMessage,
          git_author: gitAuthor,
          git_committed_at: gitCommittedAt,
          storage: config.storageMode,
          signed_urls_enabled: Boolean(signedUrlEnabled && comicsSigner),
          ai_configured: Boolean(env.AI),
          chat_configured: Boolean(chatConfig.apiKey),
          chat_model: chatConfig.model,
          photo_analysis_enabled: env.PHOTO_ANALYSIS_ENABLED,
          daily_review_enabled: dailyReviewEnabled,
          daily_review_model: dailyReviewModel,
        },
        { headers: { 'Cache-Control': 'no-store' } },
      );
    }

    const hostname = requestHostname(request);
    const ctx = makeCtx();

    // Direct-to-OSS non-blocking two-step upload (/photos/presign & /photos/commit)
    if (url.pathname === '/photos/presign' || url.pathname === '/photos/commit') {
      const directRes = await handleDirectPhotoUpload(request, env, photosSigner, signedUrlTtl, runOutboxCron, ctx);
      if (directRes) return directRes;
    }

    // 1. Subdomain-based routing (matches existing Cloudflare multi-subdomain setup)
    if (config.hosts.debug && hostname === config.hosts.debug) {
      return handleDebugRequest(request);
    }
    if (config.hosts.story && hostname === config.hosts.story) {
      return storyWorker.fetch!(request as never, env as never) as unknown as Promise<Response>;
    }
    if (config.hosts.comic && hostname === config.hosts.comic) {
      const res = await (comicWorker.fetch!(request as never, env as never) as unknown as Promise<Response>);
      return url.pathname === '/daily' ? enrichDailyWithSignedUrls(res) : res;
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
      const res = await (comicWorker.fetch!(request as never, env as never) as unknown as Promise<Response>);
      return p === '/daily' ? enrichDailyWithSignedUrls(res) : res;
    }
    if (p.startsWith('/chat/')) {
      const chatRes = await handleChatRequest(request, env.DB, chatConfig);
      if (chatRes) return chatRes;
    }
    if (p === '/photos' || p.startsWith('/auth/') || p === '/devices' || p.startsWith('/devices/')) {
      return uploadWorker.fetch!(request as never, env as never, ctx) as unknown as Promise<Response>;
    }
    if (config.flags.debugPassword && !config.hosts.debug) {
      return handleDebugRequest(request);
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

  return { fetch, runOutboxCron, runDailyReviewCron, drainBackground, close, db, env, queue };
}
