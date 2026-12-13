import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import cron from 'node-cron';
import { prisma } from './lib/prisma.js';
import { redis } from './lib/redis.js';
import { runCleanup } from './services/cleanup.js';

/** Unique per process, so a worker only ever releases its own lock. */
const workerId = `${hostname()}:${process.pid}:${randomUUID()}`;

async function tick() {
  try {
    const summary = await runCleanup(workerId);
    if (!summary) return; // Another worker holds the lock.
    if (summary.checked > 0) console.log('[worker] cleanup:', JSON.stringify(summary));
  } catch (err) {
    console.error('[worker] cleanup run failed:', err instanceof Error ? err.message : err);
  }
}

// Every minute; a slow run is never overlapped by the next one in this process.
const task = cron.schedule('* * * * *', tick, { noOverlap: true, name: 'cleanup' });
console.log('[worker] cleanup worker started, runs every minute');
void tick();

async function shutdown(signal: string) {
  console.log(`[worker] ${signal} received, shutting down`);
  await task.stop();
  await Promise.allSettled([prisma.$disconnect(), redis.quit()]);
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
