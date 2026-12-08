export declare const uploadWorker: {
  fetch(request: Request, env: unknown, ctx: ExecutionContext): Promise<Response>;
  scheduled(controller: ScheduledController, env: unknown): Promise<void>;
};
export declare const image2txtWorker: {
  queue(batch: MessageBatch<unknown>, env: unknown): Promise<void>;
};
export declare const storyWorker: {
  fetch(request: Request, env: unknown): Promise<Response>;
};
export declare const comicWorker: {
  fetch(request: Request, env: unknown): Promise<Response>;
};
export declare const debugWorker: {
  fetch(request: Request, env: unknown): Promise<Response>;
};
export declare const dailyReview: {
  readonly DEFAULT_DAILY_REVIEW_MODEL: string;
  isValidBeijingDate(date: string): boolean;
  beijingDateString(nowMs?: number): string;
  beijingClockParts(nowMs?: number): { date: string; hour: number; minute: number };
  aggregateDailySources(
    db: D1Database,
    ownerId: string,
    date: string,
  ): Promise<{
    date: string;
    timezone: 'Asia/Shanghai';
    startMs: number;
    endMs: number;
    photos: Array<{ time_bj: string; time_basis: 'captured' | 'uploaded'; summary: string }>;
    stories: Array<{ title: string; summary: string }>;
    chats: Array<{ time_bj: string; role: 'user' | 'assistant'; source: string; text: string }>;
  }>;
  hasDailySources(sources: { photos: unknown[]; stories: unknown[]; chats: unknown[] }): boolean;
  findUsersPendingDailyReview(db: D1Database, date: string): Promise<string[]>;
  generateAndPersistDailyReview(
    db: D1Database,
    ai: Ai,
    ownerId: string,
    date: string,
    options?: { model?: string; force?: boolean; nowMs?: number },
  ): Promise<
    | { status: 'skipped_existing'; date: string }
    | { status: 'no_data'; date: string }
    | { status: 'generated'; review: Record<string, unknown> }
  >;
};
export declare const storyProfilesCatalog: {
  readonly default_version: string;
  readonly profiles: Record<string, { readonly model: string }>;
  readonly model_defaults: Record<string, string>;
};
export declare const comicCatalog: {
  readonly defaultModel: string;
  readonly models: readonly string[];
  readonly uuid: RegExp;
  isModel(model: unknown): model is string;
};
