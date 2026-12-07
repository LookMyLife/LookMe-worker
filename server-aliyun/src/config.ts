export interface ServerConfig {
  port: number;
  host: string;
  dbPath: string;
  storageMode: 'oss' | 'local';
  localStorageDir: string;
  oss?: {
    region: string;
    accessKeyId: string;
    accessKeySecret: string;
    endpoint?: string;
    publicEndpoint?: string;
    internal: boolean;
    secure: boolean;
    signedUrlEnabled: boolean;
    signedUrlTtlSeconds: number;
    photosBucket: string;
    photosPrefix: string;
    comicsBucket: string;
    comicsPrefix: string;
  };
  ai: {
    gatewayUrl?: string;
    gatewaySecret?: string;
    accountId?: string;
    apiToken?: string;
    proxyUrl?: string;
  };
  hosts: {
    upload?: string;
    story?: string;
    comic?: string;
    debug?: string;
  };
  flags: {
    photoAnalysisEnabled: boolean;
    outboxBatchSize: number;
    outboxLeaseSeconds: number;
    outboxRetryBaseSeconds: number;
    outboxRetryMaxSeconds: number;
    outboxCronIntervalMs: number;
    storyGenerationEnabled: boolean;
    comicGenerationEnabled: boolean;
    comicAllowAllAuthenticatedUsers: boolean;
    comicGeneratorOwnerIds: string;
    comicFlareEnabled: boolean;
    dailyReviewEnabled?: boolean;
    dailyReviewModel?: string;
    dailyReviewHourBj?: number;
    dailyReviewMinuteBj?: number;
    debugPassword?: string;
    debugAllowHttpCookie: boolean;
  };
}

function boolEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return raw === 'true' || raw === '1';
}

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid integer environment variable ${name}=${raw}`);
  }
  return parsed;
}

export function loadConfig(): ServerConfig {
  const storageMode = (process.env.STORAGE_MODE ?? 'oss').toLowerCase() === 'local' ? 'local' : 'oss';
  const baseOssBucket = process.env.OSS_BUCKET ?? '';
  const photosBucket = process.env.OSS_PHOTOS_BUCKET || baseOssBucket;
  const comicsBucket = process.env.OSS_COMICS_BUCKET || baseOssBucket;
  const shareSingleBucket = Boolean(baseOssBucket && photosBucket === comicsBucket);

  let oss: ServerConfig['oss'];
  if (storageMode === 'oss') {
    const region = process.env.OSS_REGION ?? '';
    const accessKeyId = process.env.OSS_ACCESS_KEY_ID ?? '';
    const accessKeySecret = process.env.OSS_ACCESS_KEY_SECRET ?? '';
    if (!region || !accessKeyId || !accessKeySecret || !photosBucket || !comicsBucket) {
      throw new Error(
        'STORAGE_MODE=oss requires OSS_REGION, OSS_ACCESS_KEY_ID, OSS_ACCESS_KEY_SECRET, and OSS_BUCKET (or OSS_PHOTOS_BUCKET + OSS_COMICS_BUCKET)',
      );
    }
    oss = {
      region,
      accessKeyId,
      accessKeySecret,
      endpoint: process.env.OSS_ENDPOINT || undefined,
      publicEndpoint: process.env.OSS_PUBLIC_ENDPOINT || undefined,
      internal: boolEnv('OSS_INTERNAL', true),
      secure: boolEnv('OSS_SECURE', true),
      signedUrlEnabled: boolEnv('OSS_SIGNED_URL_ENABLED', true),
      signedUrlTtlSeconds: intEnv('OSS_SIGNED_URL_TTL_SECONDS', 300),
      photosBucket,
      photosPrefix: process.env.OSS_PHOTOS_PREFIX ?? (shareSingleBucket ? 'photos' : ''),
      comicsBucket,
      comicsPrefix: process.env.OSS_COMICS_PREFIX ?? (shareSingleBucket ? 'comics' : ''),
    };
  }

  return {
    port: intEnv('PORT', 8787),
    host: process.env.HOST ?? '0.0.0.0',
    dbPath: process.env.SQLITE_DB_PATH ?? '/data/lookme.db',
    storageMode,
    localStorageDir: process.env.LOCAL_STORAGE_DIR ?? '/data/storage',
    oss,
    ai: {
      gatewayUrl: process.env.AI_GATEWAY_URL || undefined,
      gatewaySecret: process.env.AI_GATEWAY_SECRET || undefined,
      accountId: process.env.CF_ACCOUNT_ID || undefined,
      apiToken: process.env.CF_API_TOKEN || undefined,
      proxyUrl: process.env.AI_PROXY_URL || process.env.HTTPS_PROXY || undefined,
    },
    hosts: {
      upload: process.env.HOST_UPLOAD?.toLowerCase() || undefined,
      story: process.env.HOST_STORY?.toLowerCase() || undefined,
      comic: process.env.HOST_COMIC?.toLowerCase() || undefined,
      debug: process.env.HOST_DEBUG?.toLowerCase() || undefined,
    },
    flags: {
      photoAnalysisEnabled: boolEnv('PHOTO_ANALYSIS_ENABLED', true),
      outboxBatchSize: intEnv('OUTBOX_BATCH_SIZE', 10),
      outboxLeaseSeconds: intEnv('OUTBOX_LEASE_SECONDS', 60),
      outboxRetryBaseSeconds: intEnv('OUTBOX_RETRY_BASE_SECONDS', 60),
      outboxRetryMaxSeconds: intEnv('OUTBOX_RETRY_MAX_SECONDS', 3600),
      outboxCronIntervalMs: intEnv('OUTBOX_CRON_INTERVAL_MS', 60_000),
      storyGenerationEnabled: boolEnv('STORY_GENERATION_ENABLED', true),
      comicGenerationEnabled: boolEnv('COMIC_GENERATION_ENABLED', true),
      comicAllowAllAuthenticatedUsers: boolEnv('COMIC_ALLOW_ALL_AUTHENTICATED_USERS', true),
      comicGeneratorOwnerIds: process.env.COMIC_GENERATOR_OWNER_IDS ?? '',
      comicFlareEnabled: boolEnv('COMIC_FLARE_ENABLED', true),
      dailyReviewEnabled: boolEnv('DAILY_REVIEW_ENABLED', true),
      dailyReviewModel: process.env.DAILY_REVIEW_MODEL?.trim() || '@cf/qwen/qwen3.8-27b',
      dailyReviewHourBj: intEnv('DAILY_REVIEW_HOUR_BJ', 23),
      dailyReviewMinuteBj: intEnv('DAILY_REVIEW_MINUTE_BJ', 55),
      debugPassword: process.env.DEBUG_PASSWORD || undefined,
      debugAllowHttpCookie: boolEnv('DEBUG_ALLOW_HTTP_COOKIE', false),
    },
  };
}
