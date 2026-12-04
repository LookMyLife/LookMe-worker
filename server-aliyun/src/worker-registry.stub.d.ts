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
export declare const chatWorker: {
  fetch(request: Request, env: unknown): Promise<Response>;
};
