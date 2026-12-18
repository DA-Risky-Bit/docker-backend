import type { PoolClient } from "pg";
import pool from "../config/db.js";
import {
  createContainerForUser,
  removeContainerForUser,
  stopContainerForUser,
} from "../services/container.js";

const CHANNEL = "container_jobs";
const BATCH = 5;
const MAX_ATTEMPTS = 8;
const LEASE = "5 minutes";
const IDLE_AFTER = "5 minutes"; // stop a user's containers after this long without use
const SWEEP_MS = 30_000;
const RECONNECT_MS = 5_000;

type Job = { id: string; user_id: number; action: "create" | "delete" | "stop"; attempts: number };

let listener: PoolClient | null = null;
let sweepTimer: NodeJS.Timeout | null = null;
let reconnectTimer: NodeJS.Timeout | null = null;
let running: Promise<void> | null = null;
let again = false;
let stopping = false;

/** Claim due jobs. Expired 'processing' leases are reclaimed, so a crash never strands a job. */
async function claim(): Promise<Job[]> {
  const { rows } = await pool.query<Job>(
    `UPDATE public.container_jobs j
        SET status = 'processing',
            attempts = j.attempts + 1,
            run_after = now() + $2::interval,
            updated_at = now()
      WHERE j.id IN (
            SELECT id FROM public.container_jobs
             WHERE status IN ('pending', 'processing')
               AND run_after <= now()
             ORDER BY id
             FOR UPDATE SKIP LOCKED
             LIMIT $1)
      RETURNING j.id, j.user_id, j.action, j.attempts`,
    [BATCH, LEASE],
  );
  return rows;
}

/**
 * Queue a 'stop' job for every running instance that has been idle for IDLE_AFTER.
 * Flipping running -> stopping in the same statement means each idle instance is queued
 * exactly once, even with several backend replicas sweeping at the same time.
 */
async function enqueueIdleStops(): Promise<number> {
  const { rowCount } = await pool.query(
    `WITH idle AS (
       UPDATE public.challenge_instances
          SET state = 'stopping'
        WHERE state = 'running'
          AND last_used_at < now() - $1::interval
       RETURNING user_id
     )
     INSERT INTO public.container_jobs (user_id, action)
     SELECT user_id, 'stop' FROM idle
     ON CONFLICT DO NOTHING -- ux_container_jobs_open: an open stop job already covers it`,
    [IDLE_AFTER],
  );
  return rowCount ?? 0;
}

/** Stops the containers unless the user came back after the stop was queued. */
async function stopIfStillIdle(userId: number): Promise<void> {
  const { rowCount } = await pool.query(
    `SELECT 1 FROM public.challenge_instances WHERE user_id = $1 AND state = 'stopping'`,
    [userId],
  );
  if (!rowCount) return; // touched again (now 'running') or removed

  await stopContainerForUser(userId);

  const done = await pool.query(
    `UPDATE public.challenge_instances SET state = 'stopped'
      WHERE user_id = $1 AND state = 'stopping'`,
    [userId],
  );
  // The user came back while we were stopping: bring the containers back up.
  if (!done.rowCount) await createContainerForUser(userId);
}

async function handle(job: Job): Promise<void> {
  try {
    if (job.action === "create") {
      await createContainerForUser(job.user_id);
      await pool.query(
        `UPDATE public.challenge_instances SET state = 'running', last_used_at = now() WHERE user_id = $1`,
        [job.user_id],
      );
    } else if (job.action === "stop") {
      await stopIfStillIdle(job.user_id);
    } else {
      await removeContainerForUser(job.user_id);
      await pool.query(
        `UPDATE public.challenge_instances SET state = 'removed' WHERE user_id = $1`,
        [job.user_id],
      );
    }

    await pool.query(
      `UPDATE public.container_jobs
          SET status = 'done', last_error = NULL, updated_at = now()
        WHERE id = $1`,
      [job.id],
    );
  } catch (err) {
    const giveUp = job.attempts >= MAX_ATTEMPTS;
    const delaySec = Math.min(5 * 2 ** job.attempts, 3600); // 10s, 20s, 40s … max 1h
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[container-jobs] ${job.action} for user ${job.user_id} failed (attempt ${job.attempts}):`, msg);

    await pool.query(
      `UPDATE public.container_jobs
          SET status = $2,
              run_after = now() + make_interval(secs => $3),
              last_error = $4,
              updated_at = now()
        WHERE id = $1`,
      [job.id, giveUp ? "failed" : "pending", delaySec, msg.slice(0, 2000)],
    );
  }
}

/** Single-flight: a NOTIFY that arrives while draining just triggers one more pass. */
function drain(): void {
  if (stopping) return;
  if (running) {
    again = true;
    return;
  }
  running = (async () => {
    try {
      do {
        again = false;
        const jobs = await claim();
        for (const job of jobs) {
          if (stopping) return; // unhandled claimed jobs are retried once their lease expires
          await handle(job);
        }
        if (jobs.length === BATCH) again = true;
      } while (again && !stopping);
    } catch (err) {
      console.error("[container-jobs] drain failed:", err);
    } finally {
      running = null;
    }
  })();
}

/** Periodic pass: queue stops for idle instances, then process whatever is due. */
async function sweep(): Promise<void> {
  if (stopping) return;
  try {
    const n = await enqueueIdleStops();
    if (n) console.log(`[container-jobs] stopping ${n} idle instance(s)`);
  } catch (err) {
    console.error("[container-jobs] idle sweep failed:", err instanceof Error ? err.message : err);
  }
  drain();
}

function scheduleReconnect(err: unknown): void {
  if (stopping || reconnectTimer) return;
  console.error(
    `[container-jobs] listener unavailable, retrying in ${RECONNECT_MS / 1000}s:`,
    err instanceof Error ? err.message : err,
  );
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void listen();
  }, RECONNECT_MS);
}

/** Holds one pool connection for LISTEN; on any error it is destroyed and re-established. */
async function listen(): Promise<void> {
  if (stopping) return;

  let client: PoolClient;
  try {
    client = await pool.connect();
  } catch (err) {
    scheduleReconnect(err);
    return;
  }

  let dead = false;
  const lost = (err: unknown) => {
    if (dead) return;
    dead = true;
    client.removeAllListeners("notification");
    client.release(true); // destroy, don't return a broken connection to the pool
    if (listener === client) listener = null;
    scheduleReconnect(err);
  };

  client.on("notification", (msg) => {
    if (msg.channel === CHANNEL) drain();
  });
  client.on("error", lost);

  try {
    await client.query(`LISTEN ${CHANNEL}`);
    listener = client;
    console.log(`[container-jobs] listening on "${CHANNEL}"`);
    drain(); // catch up on anything that happened while we were not listening
  } catch (err) {
    lost(err);
  }
}

export async function startContainerJobs(): Promise<void> {
  stopping = false;
  await listen();
  sweepTimer = setInterval(() => void sweep(), SWEEP_MS);
}

/** Stops listening and waits for the job currently being handled to finish. */
export async function stopContainerJobs(): Promise<void> {
  stopping = true;
  if (sweepTimer) clearInterval(sweepTimer);
  if (reconnectTimer) clearTimeout(reconnectTimer);
  sweepTimer = reconnectTimer = null;

  if (listener) {
    const client = listener;
    listener = null;
    client.removeAllListeners("notification");
    try {
      await client.query(`UNLISTEN ${CHANNEL}`);
      client.release();
    } catch {
      client.release(true);
    }
  }

  await running;
}
