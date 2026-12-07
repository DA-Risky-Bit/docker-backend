import { dockerScaler } from '../services/dockerScaler.js';

interface FrontendService {
  serviceName: string;
  imageName: string;
  currentReplicas: number;
  minReplicas: number;
  maxReplicas: number;
}


const frontends: FrontendService[] = [
  {
    serviceName: 'admin-frontend',
    imageName: 'ghcr.io/da-risky-bit/admin-frontend:latest',
    currentReplicas: 1,
    minReplicas: 1,
    maxReplicas: 5,
  },
  {
    serviceName: 'chat-frontend',
    imageName: 'ghcr.io/da-risky-bit/chat-frontend:latest',
    currentReplicas: 1,
    minReplicas: 1,
    maxReplicas: 5,
  },
  {
    serviceName: 'challenge-frontend',
    imageName: 'ghcr.io/da-risky-bit/challenge-frontend:latest',
    currentReplicas: 1,
    minReplicas: 1,
    maxReplicas: 5,
  },
];

const CHECK_INTERVAL_MS = 30_000;
const COOLDOWN_MS = 90_000;

let timer: NodeJS.Timeout | null = null;
let inFlight: Promise<void> | null = null;

const lastScaled = new Map<string, number>();

async function tick() {
  for (const f of frontends) {
    try {
      const current = (await dockerScaler.getActiveInstances(f.serviceName)).length;
      if (current === 0) continue;

      const avgCpu = await dockerScaler.getAverageResourceUsage(f.serviceName);
      console.log(`[${f.serviceName}] Replicas: ${current} | Avg CPU: ${avgCpu.toFixed(2)}%`);

      if (Date.now() - (lastScaled.get(f.serviceName) ?? 0) < COOLDOWN_MS) continue;

      let target = current;
      if (avgCpu > 80 && current < f.maxReplicas) target = current + 1;
      else if (avgCpu < 20 && current > f.minReplicas) target = current - 1;

      if (target !== current) {
        console.log(`Scaling ${f.serviceName}: ${current} -> ${target}`);
        await dockerScaler.scaleService(f.serviceName, target);
        lastScaled.set(f.serviceName, Date.now());
      }
    } catch (error) {
      console.error(`Error in scaling loop for ${f.serviceName}:`, error);
    }
  }
}

function runTick() {
  inFlight ??= tick().finally(() => { inFlight = null; });
}

export function startScalingWorker() {
  console.log('Docker Compose multi-service auto-scaler worker started...');
  runTick();
  timer = setInterval(runTick, CHECK_INTERVAL_MS);
}

export async function stopScalingWorker() {
  if (timer) clearInterval(timer);
  timer = null;
  await inFlight;
}
