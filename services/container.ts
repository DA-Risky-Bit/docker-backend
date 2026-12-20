import { generateKeyPairSync, randomBytes } from "node:crypto";
import { hostname } from "node:os";
import Docker from "dockerode";
import sshpk from "sshpk";
import pool from "../config/db.js";

const docker = new Docker(); // /var/run/docker.sock

const CLIENT_IMAGE = process.env.CH_CLIENT_IMAGE ?? "myctf/client:1.0";
const SERVER_IMAGE = process.env.CH_SERVER_IMAGE ?? "myctf/server:1.0";
// This service itself reaches the players' clients, so it joins every player network.
// Inside a container the hostname is the container's own ID (unless compose sets `hostname:`).
const PROXY = process.env.CH_PROXY_CONTAINER ?? hostname();
const ADMIN_KEYS = process.env.CH_ADMIN_KEYS ?? "/srv/ch/admin_authorized_keys"; // path on the HOST
// Each player network gets its own /28 out of this range (a /16 = 4096 players, user ids 0..4095).
const NET_BASE = process.env.CH_NET_BASE ?? "10.200.0.0/16";

const names = (userId: number) => ({
  network: `ch-net-${userId}`,
  server: `ch-server-${userId}`,
  client: `ch-client-${userId}`,
});

type Creds = { client_pw: string; server_pw: string; server_key_b64: string };

/* ------------------------------------------------------------------------------------------ */
/* Helpers                                                                                    */
/* ------------------------------------------------------------------------------------------ */

const status = (err: unknown) => (err as { statusCode?: number })?.statusCode;

function generateServerKey(): { privB64: string; pubB64: string } {
  const { privateKey } = generateKeyPairSync("ed25519");
  const key = sshpk.parsePrivateKey(privateKey.export({ type: "pkcs8", format: "pem" }), "pem");
  key.comment = "svcuser@server";
  return {
    privB64: Buffer.from(key.toString("openssh")).toString("base64"),
    pubB64: Buffer.from(key.toPublic().toString("ssh") + "\n").toString("base64"),
  };
}

function publicFromPrivate(privB64: string): string {
  const key = sshpk.parsePrivateKey(Buffer.from(privB64, "base64"), "openssh");
  return Buffer.from(key.toPublic().toString("ssh") + "\n").toString("base64");
}

async function getOrCreateCreds(userId: number): Promise<Creds> {
  const { privB64 } = generateServerKey();
  await pool.query(
    `INSERT INTO public.challenge_instances (user_id, client_pw, server_pw, server_key_b64)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (user_id) DO NOTHING`,
    [userId, randomBytes(6).toString("hex"), randomBytes(6).toString("hex"), privB64],
  );
  const { rows } = await pool.query<Creds>(
    `SELECT client_pw, server_pw, server_key_b64
       FROM public.challenge_instances WHERE user_id = $1`,
    [userId],
  );
  if (!rows[0]) throw new Error(`challenge_instances row for user ${userId} missing (user deleted?)`);
  return rows[0];
}

export function subnetFor(userId: number): string {
  const [ip, bits] = NET_BASE.split("/");
  const slots = 2 ** (28 - Number(bits));
  if (!Number.isInteger(userId) || userId < 0 || userId >= slots) {
    throw new Error(`user id ${userId} does not fit into ${NET_BASE} (${slots} /28 subnets), use a bigger CH_NET_BASE`);
  }
  const n = ip.split(".").reduce((acc, octet) => acc * 256 + Number(octet), 0) + userId * 16;
  return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".") + "/28";
}

async function ensureNetwork(name: string, userId: number): Promise<void> {
  try {
    await docker.getNetwork(name).inspect();
  } catch (err) {
    if (status(err) !== 404) throw err;
    try {
      await docker.createNetwork({
        Name: name,
        Driver: "bridge",
        IPAM: { Driver: "default", Config: [{ Subnet: subnetFor(userId) }] },
        Labels: { "riskybit.challenge": "1" },
      });
    } catch (e) {
      if (status(e) !== 409) throw e;
    }
  }
}

async function ensureContainer(opts: Docker.ContainerCreateOptions & { name: string }): Promise<void> {
  try {
    const info = await docker.getContainer(opts.name).inspect();
    if (!info.State.Running) await docker.getContainer(opts.name).start();
    return;
  } catch (err) {
    if (status(err) !== 404) throw err;
  }
  try {
    const c = await docker.createContainer(opts);
    await c.start();
  } catch (err) {
    if (status(err) !== 409) throw err;
  }
}

/** Shared limits: same as COMMON in spawn.sh */
function common(network: string, alias: string): Partial<Docker.ContainerCreateOptions> {
  return {
    Hostname: alias,
    HostConfig: {
      RestartPolicy: { Name: "unless-stopped" },
      Memory: 256 * 1024 * 1024,                  // RAM  256 MB
      MemorySwap: 256 * 1024 * 1024,              // SWAP 256 MB
      NanoCpus: 0.5e9,                            // CPU  0.5 Cores
      ShmSize: 64 * 1024 * 1024,                  // SHM  64 MB
      PidsLimit: 200,                             // PIDS 200
      CapDrop: ["NET_RAW", "MKNOD"],
      LogConfig: { Type: "json-file", Config: { "max-size": "10m", "max-file": "2" } },
      Binds: [`${ADMIN_KEYS}:/etc/ssh/admin_authorized_keys:ro`],
      NetworkMode: network,
    },
    NetworkingConfig: { EndpointsConfig: { [network]: { Aliases: [alias] } } },
  };
}

/* ------------------------------------------------------------------------------------------ */
/* Public API (used by the container job worker; both are idempotent)                         */
/* ------------------------------------------------------------------------------------------ */

export async function createContainerForUser(userId: number): Promise<void> {
  const n = names(userId);
  const creds = await getOrCreateCreds(userId);
  const labels = {
    "com.docker.compose.project": String("riskybit"),
    "com.risky-bit.group":        String("user"),
    "com.risky-bit.display-name": String("user" + userId),
    "com.risky-bit.user":         String(userId)
  };

  await ensureNetwork(n.network, userId);

  await ensureContainer({
    name: n.server,
    Image: SERVER_IMAGE,
    Labels: labels,
    Env: [`SVC_PW=${creds.server_pw}`, `SVC_PUBKEY_B64=${publicFromPrivate(creds.server_key_b64)}`],
    ...common(n.network, "server"),
  });

  await ensureContainer({
    name: n.client,
    Image: CLIENT_IMAGE,
    Labels: labels,
    Env: [`PLAYER_PW=${creds.client_pw}`, `SVC_PRIVKEY_B64=${creds.server_key_b64}`],
    ...common(n.network, "client"),
  });

  await connectSelf(n.network);
}

async function connectSelf(network: string): Promise<void> {
  try {
    await docker.getNetwork(network).connect({ Container: PROXY });
  } catch (err) {
    const msg = String((err as Error)?.message ?? "");
    if (!(status(err) === 403 && msg.includes("already exists"))) throw err;
  }
}

/**
 * Call once at startup: a recreated docker-backend container (redeploy, update) is not
 * attached to the player networks that already exist, so it re-joins all of them.
 */
export async function attachToAllChallengeNetworks(): Promise<void> {
  const networks = await docker.listNetworks({ filters: { label: ["riskybit.challenge=1"] } });
  for (const net of networks) {
    try {
      await connectSelf(net.Name);
    } catch (err) {
      console.error(`[container] could not join ${net.Name}:`, (err as Error).message);
    }
  }
  console.log(`[container] attached to ${networks.length} player network(s)`);
}

export async function removeContainerForUser(userId: number): Promise<void> {
  const n = names(userId);

  try {
    await docker.getNetwork(n.network).disconnect({ Container: PROXY, Force: true });
  } catch {
    /* not connected / network gone */
  }

  for (const name of [n.client, n.server]) {
    try {
      await docker.getContainer(name).remove({ force: true });
    } catch (err) {
      if (status(err) !== 404) throw err;
    }
  }

  try {
    await docker.getNetwork(n.network).remove();
  } catch (err) {
    if (status(err) !== 404) throw err;
  }
  // challenge_instances is removed by ON DELETE CASCADE when the user row is purged
}

/** Stops both containers but keeps them, the network and the creds. Idempotent. */
export async function stopContainerForUser(userId: number): Promise<void> {
  const n = names(userId);
  for (const name of [n.client, n.server]) {
    try {
      await docker.getContainer(name).stop({ t: 5 }); // SIGTERM, then SIGKILL after 5s
    } catch (err) {
      // 304 = already stopped, 404 = gone
      if (status(err) !== 304 && status(err) !== 404) throw err;
    }
  }
}
