import { Router, Request, Response, NextFunction } from "express";
import createError from "http-errors";
import Docker from "dockerode";
import pool from "../config/db.js";
import { issueTerminalTicket } from "../services/terminal.js";
import { touchContainer } from "../services/containerActivity.js";

/**
 * Routes for the logged-in player's own environment.
 * Mounted at /api/docker/me with the identity middleware (no requireAdmin).
 */
const router = Router();
const docker = new Docker();

function userIdOf(req: Request): number {
  const id = (req as any).user?.id;
  if (typeof id !== "number") throw createError(401);
  return id;
}

/** "running", "exited", ... or "missing" */
async function containerState(name: string): Promise<string> {
  try {
    return (await docker.getContainer(name).inspect()).State.Status;
  } catch (err: any) {
    if (err.statusCode === 404) return "missing";
    throw err;
  }
}

type Status = "none" | "starting" | "running" | "stopped" | "failed";

async function instanceStatus(userId: number) {
  const { rows } = await pool.query<{
    status: string;
    last_error: string | null;
  }>(
    `SELECT status, last_error
       FROM public.container_jobs
      WHERE user_id = $1 AND action = 'create'
      ORDER BY id DESC
      LIMIT 1`,
    [userId],
  );
  const job = rows[0];

  const [client, server] = await Promise.all([
    containerState(`ch-client-${userId}`),
    containerState(`ch-server-${userId}`),
  ]);

  let status: Status;
  if (job && (job.status === "pending" || job.status === "processing"))
    status = "starting";
  else if (client === "running" && server === "running") status = "running";
  else if (job?.status === "failed") status = "failed";
  else if (client === "missing" && server === "missing") status = "none";
  else status = "stopped";

  return { status };
}

/** GET /api/docker/me/instance -> { status } */
router.get(
  "/instance",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      res.json(await instanceStatus(userIdOf(req)));
    } catch (err) {
      next(err);
    }
  },
);

/**
 * POST /api/docker/me/instance/start
 * Queues a 'create' job. The worker creates whatever is missing and starts stopped
 * containers, so this also works as "restart" and as "retry after a failure".
 */
router.post(
  "/instance/start",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const userId = userIdOf(req);
      await pool.query(
        `INSERT INTO public.container_jobs (user_id, action)
       VALUES ($1, 'create')
       ON CONFLICT DO NOTHING`,
        [userId],
      );
      await pool.query(`SELECT pg_notify('container_jobs', $1)`, [
        `create:${userId}`,
      ]);
      res.status(202).json(await instanceStatus(userId));
    } catch (err) {
      next(err);
    }
  },
);

/** POST /api/docker/me/terminal/ticket -> { ticket }, valid once for 30s */
router.post(
  "/terminal/ticket",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const userId = userIdOf(req);
      await touchContainer(userId); // marks the instance used; starts it if it was idle-stopped
      res.json({ ticket: issueTerminalTicket(userId) });
    } catch (err) {
      next(err);
    }
  },
);

export default router;
