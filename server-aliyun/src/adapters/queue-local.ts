export interface QueueConsumer<T = unknown> {
  (batch: MessageBatch<T>): Promise<void>;
}

interface PendingJob<T> {
  id: string;
  body: T;
  attempts: number;
  timestamp: Date;
}

export interface LocalQueueOptions {
  queueName: string;
  maxConcurrency?: number;
  maxRetries?: number;
  defaultRetryDelaySeconds?: number;
}

/**
 * In-process bounded-concurrency Queue replacing Cloudflare Queues on a single VPS.
 * Preserves ack()/retry({ delaySeconds }) semantics and delegates directly to
 * `worker-image2txt`'s `queue()` handler.
 */
export class InProcessQueue<T = unknown> {
  readonly #queueName: string;
  readonly #maxConcurrency: number;
  readonly #maxRetries: number;
  readonly #defaultRetryDelay: number;
  readonly #ready: PendingJob<T>[] = [];
  readonly #timers = new Set<ReturnType<typeof setTimeout>>();
  #consumer: QueueConsumer<T> | null = null;
  #active = 0;
  #closed = false;
  #drainResolvers: Array<() => void> = [];

  constructor(options: LocalQueueOptions) {
    this.#queueName = options.queueName;
    this.#maxConcurrency = options.maxConcurrency ?? 2;
    this.#maxRetries = options.maxRetries ?? 8;
    this.#defaultRetryDelay = options.defaultRetryDelaySeconds ?? 60;
  }

  setConsumer(consumer: QueueConsumer<T>): void {
    this.#consumer = consumer;
    this.#pump();
  }

  async send(body: T, options?: { delaySeconds?: number }): Promise<void> {
    if (this.#closed) return;
    const job: PendingJob<T> = {
      id: crypto.randomUUID(),
      body,
      attempts: 1,
      timestamp: new Date(),
    };
    const delay = options?.delaySeconds ?? 0;
    if (delay > 0) {
      this.#schedule(job, delay * 1000);
    } else {
      this.#ready.push(job);
      this.#pump();
    }
  }

  async sendBatch(messages: Iterable<{ body: T; delaySeconds?: number }>): Promise<void> {
    for (const msg of messages) {
      await this.send(msg.body, { delaySeconds: msg.delaySeconds });
    }
  }

  #schedule(job: PendingJob<T>, delayMs: number): void {
    if (this.#closed) return;
    const timer = setTimeout(() => {
      this.#timers.delete(timer);
      if (this.#closed) return;
      this.#ready.push(job);
      this.#pump();
    }, delayMs);
    timer.unref?.();
    this.#timers.add(timer);
  }

  #pump(): void {
    if (this.#closed || !this.#consumer) return;
    while (this.#active < this.#maxConcurrency && this.#ready.length > 0) {
      const job = this.#ready.shift()!;
      this.#active++;
      void this.#runJob(job);
    }
    this.#checkDrain();
  }

  async #runJob(job: PendingJob<T>): Promise<void> {
    let settled: 'ack' | 'retry' | null = null;
    let retryDelay = this.#defaultRetryDelay;

    const message: Message<T> = {
      id: job.id,
      timestamp: job.timestamp,
      body: job.body,
      attempts: job.attempts,
      ack() {
        settled = 'ack';
      },
      retry(opts?: { delaySeconds?: number }) {
        settled = 'retry';
        if (opts?.delaySeconds !== undefined) {
          retryDelay = Math.max(1, opts.delaySeconds);
        }
      },
    };

    const batch = {
      queue: this.#queueName,
      messages: [message],
      metadata: {
        metrics: {
          backlogCount: this.#ready.length,
          backlogBytes: 0,
          oldestMessageTimestamp: job.timestamp,
        },
      },
      ackAll() {
        settled = 'ack';
      },
      retryAll(opts?: { delaySeconds?: number }) {
        settled = 'retry';
        if (opts?.delaySeconds !== undefined) {
          retryDelay = Math.max(1, opts.delaySeconds);
        }
      },
    } as unknown as MessageBatch<T>;

    try {
      await this.#consumer!(batch);
    } catch (error) {
      console.error(JSON.stringify({ event: 'local_queue_consumer_error', queue: this.#queueName, id: job.id, error: String(error) }));
      if (!settled) settled = 'retry';
    } finally {
      if (settled === 'retry' && !this.#closed) {
        if (job.attempts < this.#maxRetries) {
          this.#schedule({ ...job, attempts: job.attempts + 1 }, retryDelay * 1000);
        } else {
          console.warn(JSON.stringify({ event: 'local_queue_dlq', queue: this.#queueName, id: job.id, attempts: job.attempts }));
        }
      }
      this.#active--;
      this.#pump();
    }
  }

  #checkDrain(): void {
    if (this.#active === 0 && this.#ready.length === 0) {
      const resolvers = this.#drainResolvers.splice(0);
      for (const resolve of resolvers) resolve();
    }
  }

  /** Wait until all currently queued/active immediate jobs finish (useful for tests). */
  async drain(): Promise<void> {
    if (this.#active === 0 && this.#ready.length === 0) return;
    await new Promise<void>((resolve) => {
      this.#drainResolvers.push(resolve);
    });
  }

  close(): void {
    this.#closed = true;
    for (const timer of this.#timers) {
      clearTimeout(timer);
    }
    this.#timers.clear();
    this.#ready.length = 0;
  }

  asQueue(): Queue<T> {
    return this as unknown as Queue<T>;
  }
}
