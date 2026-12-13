import { AppError } from '../lib/errors.js';
import { describeGoogleError } from '../lib/google.js';
import { prisma } from '../lib/prisma.js';
import { redis } from '../lib/redis.js';
import { removeShareContent } from './shares.js';

export const CLEANUP_LOCK_KEY = 'lock:cleanup';
/** Shorter than the 60 s schedule, so a crashed worker's lock is gone by the next run. */
export const CLEANUP_LOCK_TTL_SECONDS = 55;
export const CLEANUP_BATCH_SIZE = 100;

export interface CleanupSummary {
  checked: number;
  deleted: number;
  /** Owner's Drive not connected: retried after they reconnect. */
  deleteFailed: number;
  /** Left ACTIVE for the next run (e.g. Drive was unreachable). */
  retryLater: number;
}

const shareFields = { id: true, ownerId: true, kind: true, driveFileId: true } as const;

/** `SET NX EX`: true if this worker now holds the lock. */
export async function acquireCleanupLock(workerId: string): Promise<boolean> {
  return (await redis.set(CLEANUP_LOCK_KEY, workerId, 'EX', CLEANUP_LOCK_TTL_SECONDS, 'NX')) === 'OK';
}

/** Releases the lock only if this worker still holds it (it may have expired and moved on). */
export async function releaseCleanupLock(workerId: string): Promise<void> {
  if ((await redis.get(CLEANUP_LOCK_KEY)) === workerId) await redis.del(CLEANUP_LOCK_KEY);
}

function errorSummary(err: unknown): string {
  return err instanceof AppError ? `${err.code}: ${err.message}` : describeGoogleError(err);
}

/** Runs `removeShareContent` on each share, never letting one failure stop the rest. */
async function removeAll(
  shares: Parameters<typeof removeShareContent>[0][],
  what: string,
): Promise<CleanupSummary> {
  const summary: CleanupSummary = { checked: shares.length, deleted: 0, deleteFailed: 0, retryLater: 0 };
  for (const share of shares) {
    try {
      const outcome = await removeShareContent(share);
      if (outcome === 'DELETED') summary.deleted++;
      else summary.deleteFailed++;
    } catch (err) {
      summary.retryLater++;
      // Share id only: never its contents or a token.
      console.error(`[cleanup] ${what} ${share.id} failed, will retry:`, errorSummary(err));
    }
  }
  return summary;
}

/**
 * One cleanup pass over expired TEMP shares. It never decides whether a PIN is valid (Redis
 * TTL does that); it only removes content whose PIN has already expired. Safe to repeat.
 */
export async function cleanupExpiredShares(now = new Date()): Promise<CleanupSummary> {
  const shares = await prisma.share.findMany({
    where: { mode: 'TEMP', status: 'ACTIVE', deleteAfter: { lte: now } },
    orderBy: { deleteAfter: 'asc' },
    take: CLEANUP_BATCH_SIZE,
    select: shareFields,
  });
  return removeAll(shares, 'share');
}

/** One locked run: null if another worker holds the lock. */
export async function runCleanup(workerId: string, now = new Date()): Promise<CleanupSummary | null> {
  if (!(await acquireCleanupLock(workerId))) return null;
  try {
    return await cleanupExpiredShares(now);
  } finally {
    await releaseCleanupLock(workerId).catch(() => {});
  }
}

/** After the owner reconnects Drive: retry the deletes that were waiting for a token. */
export async function retryFailedDeletes(ownerId: string): Promise<CleanupSummary> {
  const shares = await prisma.share.findMany({
    where: { ownerId, status: 'DELETE_FAILED' },
    orderBy: { createdAt: 'asc' },
    take: CLEANUP_BATCH_SIZE,
    select: shareFields,
  });
  return removeAll(shares, 'failed delete');
}
