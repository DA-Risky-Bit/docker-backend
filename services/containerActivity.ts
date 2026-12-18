import pool from "../config/db.js";
import { createContainerForUser } from "./container.js";

const TOUCH_THROTTLE_MS = 30_000; // far below the 5-minute idle window
const KEEPALIVE_MS = 60_000;

const lastTouch = new Map<number, number>();
const waking = new Map<number, Promise<void>>();

/**
 * Call before every use of a user's containers (opening an SSH/TCP proxy connection,
 * an HTTP request to it, ...). Records the activity and, if the containers were stopped
 * for being idle, starts them again before returning.
 */
export async function touchContainer(userId: number): Promise<void> {
  const now = Date.now();
  const prev = lastTouch.get(userId);
  if (prev && now - prev < TOUCH_THROTTLE_MS) return;
  lastTouch.set(userId, now);

  // 'stopping' -> 'running' also cancels a queued stop job (it re-checks the state).
  const { rows } = await pool.query<{ prev_state: string }>(
    `UPDATE public.challenge_instances c
        SET last_used_at = now(), state = 'running'
       FROM (SELECT user_id, state
               FROM public.challenge_instances
              WHERE user_id = $1 AND state <> 'removed'
                FOR UPDATE) prev
      WHERE c.user_id = prev.user_id
  RETURNING prev.state AS prev_state`,
    [userId],
  );

  if (rows[0]?.prev_state === "stopped") await wake(userId);
}

/**
 * For long-lived connections (an open SSH session): keeps the containers marked as used
 * while the connection is open. Call the returned function when the connection closes.
 *
 *   await touchContainer(userId);
 *   const release = keepAlive(userId);
 *   socket.once("close", release);
 */
export function keepAlive(userId: number): () => void {
  const t = setInterval(() => {
    touchContainer(userId).catch((err) =>
      console.error(`[container-activity] keepalive for user ${userId} failed:`, (err as Error).message),
    );
  }, KEEPALIVE_MS);
  return () => clearInterval(t);
}

/** Starts the stopped containers once, even when several connections arrive at the same moment. */
function wake(userId: number): Promise<void> {
  let p = waking.get(userId);
  if (!p) {
    p = (async () => {
      try {
        await createContainerForUser(userId); // idempotent: starts what exists, recreates what is missing
      } catch (err) {
        lastTouch.delete(userId);
        await pool.query(
          `UPDATE public.challenge_instances SET state = 'stopped' WHERE user_id = $1 AND state = 'running'`,
          [userId],
        );
        throw err;
      } finally {
        waking.delete(userId);
      }
    })();
    waking.set(userId, p);
  }
  return p;
}
