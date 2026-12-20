import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { randomBytes } from "node:crypto";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import { Client, type ClientChannel } from "ssh2";
import pool from "../config/db.js";
import { touchContainer, keepAlive } from "./containerActivity.js";

export const TERMINAL_PATH = "/api/docker/me/terminal";

const TICKET_TTL_MS = 30_000; // ticket must be used within 30s
const MAX_SESSIONS_PER_USER = 3;
const IDLE_TIMEOUT_MS = 30 * 60_000; // no keystrokes for 30 min -> disconnect
const CONNECT_ATTEMPTS = 15; // containers that were just started need a moment for sshd
const CONNECT_RETRY_MS = 1_000;
const RETRYABLE = new Set([
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNRESET",
]);

/* ------------------------------------------------------------------------------------------ */
/* One-time tickets                                                                           */
/* The browser gets a ticket from an authenticated HTTP route (your identity middleware runs  */
/* there), then opens the WebSocket with ?ticket=... . The upgrade request never needs to     */
/* understand cookies or sessions itself.                                                     */
/* ------------------------------------------------------------------------------------------ */
const tickets = new Map<string, { userId: number; expires: number }>();

export function issueTerminalTicket(userId: number): string {
  const now = Date.now();
  for (const [t, v] of tickets) if (v.expires < now) tickets.delete(t);

  const ticket = randomBytes(24).toString("base64url");
  tickets.set(ticket, { userId, expires: now + TICKET_TTL_MS });
  return ticket;
}

function redeemTicket(ticket: string | null): number | null {
  if (!ticket) return null;
  const entry = tickets.get(ticket);
  tickets.delete(ticket); // one-time use
  if (!entry || entry.expires < Date.now()) return null;
  return entry.userId;
}

/* ------------------------------------------------------------------------------------------ */
/* WebSocket <-> SSH                                                                          */
/* Browser -> server: JSON {type:"input", data} | {type:"resize", cols, rows}                 */
/* Server -> browser: binary frames with raw terminal output (xterm decodes UTF-8 itself)     */
/* ------------------------------------------------------------------------------------------ */
const sessions = new Map<number, number>();

function reject(socket: Duplex, code: number, text: string): void {
  socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

const clamp = (v: unknown, min: number, max: number, dflt: number) =>
  typeof v === "number" && Number.isFinite(v)
    ? Math.min(max, Math.max(min, Math.floor(v)))
    : dflt;

/** Call once with the HTTP server (bin/www). */
export function attachTerminalServer(server: Server): void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== TERMINAL_PATH) return reject(socket, 404, "Not Found");

    const userId = redeemTicket(url.searchParams.get("ticket"));
    if (userId == null) return reject(socket, 401, "Unauthorized");
    if ((sessions.get(userId) ?? 0) >= MAX_SESSIONS_PER_USER)
      return reject(socket, 429, "Too Many Requests");

    const d = url.searchParams.get("device");
    const device = d === "client" || d === "server" ? d : "";

    console.log(`[terminal] upgrade for user ${userId}`);
    wss.handleUpgrade(req, socket, head, (ws) => {
      openSession(ws, userId, device).catch((err) => {
        console.error("[terminal] session failed:", err);
        ws.close();
      });
    });
  });
}

async function hasFinishedClient(userId: number): Promise<boolean> {
  const { rows } = await pool.query(
    `SELECT 1 FROM public.challenge_solves
      WHERE user_id = $1 AND challenge IN ('client', 'server')
      LIMIT 1`,
    [userId],
  );
  return rows.length > 0;
}

async function openSession(ws: WebSocket, userId: number, device: string): Promise<void> {
  sessions.set(userId, (sessions.get(userId) ?? 0) + 1);

  let ssh: Client | null = null;
  let stream: ClientChannel | null = null;
  let size = { cols: 80, rows: 24 };
  const pending: string[] = [];
  let idle: NodeJS.Timeout | undefined;
  let retry: NodeJS.Timeout | undefined;
  let release: (() => void) | undefined;
  let closed = false;

  const close = (reason?: string) => {
    if (closed) return;
    closed = true;
    console.log(`[terminal] user ${userId} closed: ${reason ?? "no reason"}`);
    clearTimeout(idle);
    clearTimeout(retry);
    release?.(); // stop counting this session as activity; the idle-stop clock starts now

    const left = (sessions.get(userId) ?? 1) - 1;
    if (left > 0) sessions.set(userId, left);
    else sessions.delete(userId);

    if (reason && ws.readyState === WebSocket.OPEN)
      ws.send(Buffer.from(`\r\n[${reason}]\r\n`));
    ws.close();
    ssh?.end();
  };

  const touch = () => {
    clearTimeout(idle);
    idle = setTimeout(
      () => close("disconnected after 30 minutes of inactivity"),
      IDLE_TIMEOUT_MS,
    );
  };
  touch();

  ws.on("message", (raw: RawData) => {
    touch();
    let msg: { type?: string; data?: unknown; cols?: unknown; rows?: unknown };
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (msg.type === "input" && typeof msg.data === "string") {
      if (stream) stream.write(msg.data);
      else pending.push(msg.data);
    } else if (msg.type === "resize") {
      size = {
        cols: clamp(msg.cols, 10, 500, 80),
        rows: clamp(msg.rows, 5, 200, 24),
      };
      stream?.setWindow(size.rows, size.cols, 0, 0);
    }
  });
  ws.on("close", (code, why) =>
    close(`websocket closed (code ${code}${why.length ? `, ${why}` : ""})`),
  );
  ws.on("error", (err) => close(`websocket error (${err.message})`));

  let creds:
    | {
        client_user: string;
        client_pw: string;
        server_user: string;
        server_pw: string;
      }
    | undefined;
  try {
    const { rows } = await pool.query<{
      client_user: string;
      client_pw: string;
      server_user: string;
      server_pw: string;
    }>(
      `SELECT client_user, client_pw, server_user, server_pw
        FROM public.challenge_instances
        WHERE user_id = $1`,
      [userId],
    );
    creds = rows[0];
  } catch (err) {
    console.error("[terminal] credential lookup failed:", err);
    return close("internal error");
  }
  if (!creds)
    return close("your environment does not exist yet, start it first");
  if (closed) return;

  // Mark the environment as used and start it if it was stopped for inactivity.
  // An open terminal keeps it running (keepAlive), until this session closes.
  try {
    await touchContainer(userId);
  } catch (err) {
    console.error(
      `[terminal] could not wake environment of user ${userId}:`,
      err,
    );
    return close("could not start your environment, try starting it again");
  }
  if (closed) return;
  release = keepAlive(userId);

  let toServer: boolean;
  try {
    toServer = await hasFinishedClient(userId);
  } catch (err) {
    console.error("[terminal] solve lookup failed:", err);
    return close("internal error");
  }
  if (closed) return;

  const useServer = device === "client" ? false : toServer;

  if (device === "server" && !toServer)
    return close("finish the client challenge first to unlock the server");

  const target = useServer
    ? { host: `ch-server-${userId}`, username: creds.server_user, password: creds.server_pw }
    : { host: `ch-client-${userId}`, username: creds.client_user, password: creds.client_pw };

  const connect = async (attempt: number): Promise<void> => {
    if (closed) return;
    const c = new Client();
    ssh = c;
    let ready = false;
    let retrying = false;

    c.on("ready", () => {
      ready = true;
      c.shell(
        { term: "xterm-256color", cols: size.cols, rows: size.rows },
        (err, s) => {
          if (err) return close("could not open a shell");
          stream = s;
          for (const d of pending.splice(0)) s.write(d);

          const forward = (d: Buffer) => {
            if (ws.readyState === WebSocket.OPEN) ws.send(d);
          };
          s.on("data", forward);
          s.stderr.on("data", forward);
          s.on("close", () => close("session ended"));
        },
      );
    });

    c.on("error", (err: Error & { code?: string }) => {
      // A container that was just started: DNS name or sshd may not be up yet.
      if (
        !ready &&
        !closed &&
        attempt < CONNECT_ATTEMPTS &&
        err.code &&
        RETRYABLE.has(err.code)
      ) {
        retrying = true;
        if (attempt === 1 && ws.readyState === WebSocket.OPEN) {
          ws.send(Buffer.from("[starting your environment...]\r\n"));
        }
        retry = setTimeout(() => connect(attempt + 1), CONNECT_RETRY_MS);
        return;
      }
      close(`could not connect to your environment (${err.message})`);
    });

    c.on("close", () => {
      if (!retrying) close();
    });

    c.connect({
      ...target,
      port: 22,
      readyTimeout: 10_000,
      keepaliveInterval: 15_000,
      hostVerifier: () => true,
    });
  };

  connect(1);
}
