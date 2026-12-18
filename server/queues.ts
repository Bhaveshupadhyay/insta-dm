/**
 * Cloudflare Queues on pg-boss, with the same delivery rules, so the
 * consumers in src/ (consumer.ts, replies.ts, dlq.ts) run unchanged:
 *
 * - A message is a job whose data is { body, attempts }. attempts counts
 *   deliveries, starting at 1, like msg.attempts on Cloudflare.
 * - msg.retry({ delaySeconds }) re-sends the body as a new job that starts
 *   after the delay, with attempts + 1. Past max_retries it goes to the dead
 *   letter queue instead (comments-in → comments-dlq, public-replies → replies-dlq).
 * - After the handler returns, messages it neither acked nor retried count as
 *   acked. If it throws, every message it didn't ack is retried.
 * - The pg-boss job itself always completes: our retries are new jobs, so a
 *   retry can carry its own delay. pg-boss's own retry (retryLimit) only comes
 *   into play when the worker process dies mid-batch and the job expires.
 *
 * The settings mirror the consumers in wrangler.jsonc. Concurrency stays at 1
 * per queue (one worker process): the hourly DM budget relies on it, as it did
 * with max_concurrency = 1. Only analyze-reel, which sends nothing, runs more.
 */
import type { Job, PgBoss } from "pg-boss";
import { log } from "../src/log";

export interface QueueConfig {
  name: string;
  batchSize: number;
  /** How often to look for ready jobs. Plays the role of max_batch_timeout. */
  pollSeconds: number;
  maxRetries: number;
  deadLetter?: string;
  /** Batches handled at once; 1 unless set. */
  concurrency?: number;
}

export const QUEUES: QueueConfig[] = [
  { name: "comments-in", batchSize: 10, pollSeconds: 5, maxRetries: 5, deadLetter: "comments-dlq" },
  { name: "public-replies", batchSize: 1, pollSeconds: 2, maxRetries: 10, deadLetter: "replies-dlq" },
  // No dead letters: the Reel's row holds the state, and the reconciler requeues it.
  { name: "analyze-reel", batchSize: 1, pollSeconds: 5, maxRetries: 3, concurrency: 3 },
  { name: "comments-dlq", batchSize: 10, pollSeconds: 30, maxRetries: 10 },
  { name: "replies-dlq", batchSize: 10, pollSeconds: 30, maxRetries: 10 },
];

/** Scheduled jobs: data.cron is the expression runCron() switches on. */
export const CRON_QUEUE = "cron";
/** The crons in wrangler.jsonc (UTC), each under a pg-boss schedule key. */
export const CRONS = [
  { key: "reconcile", cron: "*/15 * * * *" },
  { key: "sweep", cron: "0 * * * *" },
  { key: "daily", cron: "30 3 * * *" },
];

/** A consumer invocation may run this long (Cloudflare: 15 min wall clock). */
export const EXPIRE_SECONDS = 15 * 60;
/** Delay for messages retried because the handler threw. */
export const CRASH_RETRY_DELAY_S = 10;

export interface Envelope<T = unknown> {
  body: T;
  attempts: number;
}

/** The producer side: env.COMMENTS_Q.send(...) and sendBatch(...). */
export class PgQueue<T = unknown> {
  constructor(
    private readonly boss: PgBoss,
    readonly name: string,
  ) {}

  async send(body: T, opts?: { delaySeconds?: number; contentType?: string }): Promise<void> {
    const data: Envelope<T> = { body, attempts: 1 };
    await this.boss.send(this.name, data, opts?.delaySeconds ? { startAfter: opts.delaySeconds } : {});
  }

  async sendBatch(messages: Iterable<{ body: T; delaySeconds?: number }>, opts?: { delaySeconds?: number }): Promise<void> {
    const jobs = [...messages].map((m) => {
      const delay = m.delaySeconds ?? opts?.delaySeconds;
      const data: Envelope<T> = { body: m.body, attempts: 1 };
      return delay ? { data, startAfter: delay } : { data };
    });
    if (jobs.length) await this.boss.insert(this.name, jobs);
  }
}

export function queue<T>(boss: PgBoss, name: string): Queue<T> {
  return new PgQueue<T>(boss, name) as unknown as Queue<T>;
}

type Settled = { kind: "none" } | { kind: "ack" } | { kind: "retry"; delaySeconds?: number };

/** One message of a batch, with Cloudflare's Message interface. */
export class PgMessage<T = unknown> {
  settled: Settled = { kind: "none" };
  /** ack() was called on this message itself (getQueueResult's explicitAcks). */
  explicitAck = false;
  constructor(
    readonly id: string,
    readonly timestamp: Date,
    readonly body: T,
    readonly attempts: number,
  ) {}
  ack() {
    this.settled = { kind: "ack" };
    this.explicitAck = true;
  }
  retry(opts?: { delaySeconds?: number }) {
    this.settled = { kind: "retry", delaySeconds: opts?.delaySeconds };
  }
}

export class PgMessageBatch<T = unknown> {
  constructor(
    readonly queue: string,
    readonly messages: PgMessage<T>[],
  ) {}
  ackAll() {
    for (const m of this.messages) if (m.settled.kind === "none") m.settled = { kind: "ack" };
  }
  retryAll(opts?: { delaySeconds?: number }) {
    for (const m of this.messages) if (m.settled.kind !== "ack") m.settled = { kind: "retry", delaySeconds: opts?.delaySeconds };
  }
}

/** What to do with each message once the handler is done. */
export function outcomes<T>(batch: PgMessageBatch<T>, threw: boolean) {
  return batch.messages.map((m) => {
    if (m.settled.kind === "retry") return { msg: m, retry: true, delaySeconds: m.settled.delaySeconds ?? 0 };
    if (m.settled.kind === "none" && threw) return { msg: m, retry: true, delaySeconds: CRASH_RETRY_DELAY_S };
    return { msg: m, retry: false, delaySeconds: 0 };
  });
}

/** Move a message to the queue's dead letter queue (or drop it, logged, if it has none). */
export async function deadLetter(boss: PgBoss, cfg: QueueConfig, msg: PgMessage) {
  if (cfg.deadLetter) {
    await boss.send(cfg.deadLetter, { body: msg.body, attempts: 1 } satisfies Envelope);
    log("warn", "queue.dead_lettered", { queue: cfg.name, dlq: cfg.deadLetter, attempts: msg.attempts });
  } else {
    log("error", "queue.dropped", { queue: cfg.name, attempts: msg.attempts, body: msg.body });
  }
}

/**
 * A delivery past the budget: max_retries retries means max_retries + 1 deliveries.
 * Our retries and pg-boss's own redeliveries (a worker that died) both count.
 */
export const overBudget = (cfg: QueueConfig, msg: PgMessage) => msg.attempts > cfg.maxRetries + 1;

/** Re-send a retried message, or move it to the dead letter queue past max_retries. */
export async function reschedule(boss: PgBoss, cfg: QueueConfig, msg: PgMessage, delaySeconds: number) {
  // msg.attempts deliveries so far means msg.attempts - 1 retries; this would be one more.
  if (msg.attempts > cfg.maxRetries) return deadLetter(boss, cfg, msg);
  const data: Envelope = { body: msg.body, attempts: msg.attempts + 1 };
  await boss.send(cfg.name, data, delaySeconds > 0 ? { startAfter: Math.ceil(delaySeconds) } : {});
}

export function toBatch<T>(name: string, jobs: Job<Envelope<T>>[]): PgMessageBatch<T> {
  return new PgMessageBatch(
    name,
    // A job pg-boss redelivered after a worker died counts those deliveries too.
    jobs.map((j) => new PgMessage(j.id, new Date(), j.data.body, (j.data.attempts ?? 1) + (j.retryCount ?? 0))),
  );
}

export type BatchHandler = (batch: PgMessageBatch) => Promise<void>;

/** Create the queues (idempotent). Run by the migrator, which owns pgboss. */
export async function createQueues(boss: PgBoss) {
  // Dead letter queues first: a queue can only name one that exists.
  const ordered = [...QUEUES].sort((a, b) => Number(!!a.deadLetter) - Number(!!b.deadLetter));
  for (const q of ordered) {
    await boss.createQueue(q.name, {
      expireInSeconds: EXPIRE_SECONDS,
      // Only for a worker that died mid-batch: our own retries are new jobs.
      retryLimit: 3,
      retryDelay: 60,
      retryBackoff: true,
      // Finished jobs are deleted after a day (section 1.5: keep the job table small).
      deleteAfterSeconds: 24 * 3600,
      retentionSeconds: 14 * 24 * 3600,
      // A job that keeps killing its worker lands in the same DLQ as one past max_retries,
      // with the same { body, attempts } data, so /admin/dlq can replay it.
      ...(q.deadLetter ? { deadLetter: q.deadLetter } : {}),
    });
    // createQueue leaves an existing queue as it was.
    if (q.deadLetter) await boss.updateQueue(q.name, { deadLetter: q.deadLetter });
  }
  await boss.createQueue(CRON_QUEUE, {
    expireInSeconds: EXPIRE_SECONDS,
    retryLimit: 0, // a missed cron run is picked up by the next one, as on Cloudflare
    deleteAfterSeconds: 24 * 3600,
  });
}

export interface WorkerRef {
  name: string;
  id: string;
}

/** Run one batch of jobs. Returning completes every job in it. */
async function consume(boss: PgBoss, cfg: QueueConfig, handle: BatchHandler, jobs: Job<Envelope>[]) {
  const all = toBatch(cfg.name, jobs);
  // Redelivered past the budget (crashes on top of retries): straight to the DLQ, not to the handler.
  for (const m of all.messages.filter((m) => overBudget(cfg, m))) await deadLetter(boss, cfg, m);
  const batch = new PgMessageBatch(cfg.name, all.messages.filter((m) => !overBudget(cfg, m)));
  if (batch.messages.length === 0) return;
  const threw = await runHandler(cfg, handle, batch);
  const retries = outcomes(batch, threw).filter((o) => o.retry);
  for (const o of retries) await reschedule(boss, cfg, o.msg, o.delaySeconds);
}

/** The handler's run; true if it threw (logged). */
async function runHandler(cfg: QueueConfig, handle: BatchHandler, batch: PgMessageBatch): Promise<boolean> {
  try {
    await handle(batch);
    return false;
  } catch (err) {
    log("error", "queue.handler_threw", { queue: cfg.name, error: String(err) });
    return true;
  }
}

/** Start one consumer per queue. Returns each queue with its pg-boss worker id (what offWork needs). */
export async function startConsumers(boss: PgBoss, handle: BatchHandler): Promise<WorkerRef[]> {
  const ids: WorkerRef[] = [];
  for (const cfg of QUEUES) {
    const id = await boss.work<Envelope>(
      cfg.name,
      { batchSize: cfg.batchSize, pollingIntervalSeconds: cfg.pollSeconds, localConcurrency: cfg.concurrency ?? 1 },
      (jobs) => consume(boss, cfg, handle, jobs),
    );
    ids.push({ name: cfg.name, id });
  }
  return ids;
}
