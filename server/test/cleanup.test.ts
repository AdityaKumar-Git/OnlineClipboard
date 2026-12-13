import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FakeRedis } from './helpers/fakeRedis.js';

const m = vi.hoisted(() => ({
  redis: null as unknown as FakeRedis,
  shareFindMany: vi.fn(),
  shareUpdate: vi.fn(),
  userFindUnique: vi.fn(),
  userUpdate: vi.fn(),
  refreshDriveAccessToken: vi.fn(),
  filesDelete: vi.fn(),
}));

vi.mock('../src/lib/redis.js', async () => {
  const { FakeRedis } = await import('./helpers/fakeRedis.js');
  m.redis = new FakeRedis();
  return { redis: m.redis };
});
vi.mock('../src/lib/prisma.js', () => ({
  prisma: {
    share: { findMany: m.shareFindMany, update: m.shareUpdate },
    user: { findUnique: m.userFindUnique, update: m.userUpdate },
  },
}));
vi.mock('../src/services/googleAuth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/googleAuth.js')>()),
  refreshDriveAccessToken: m.refreshDriveAccessToken,
}));
vi.mock('../src/lib/google.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/google.js')>()),
  driveFor: () => ({ files: { delete: m.filesDelete } }),
}));

const { runCleanup, CLEANUP_LOCK_KEY, CLEANUP_LOCK_TTL_SECONDS, CLEANUP_BATCH_SIZE } =
  await import('../src/services/cleanup.js');
const { encrypt } = await import('../src/services/crypto.js');

const NOW = new Date('2026-12-14T12:00:00Z');
const fileShare = (id: string, ownerId = 'owner-1') => ({
  id,
  ownerId,
  kind: 'FILE',
  driveFileId: `drive-${id}`,
});
const textShare = (id: string) => ({ id, ownerId: 'owner-1', kind: 'TEXT', driveFileId: null });
const googleError = (status: number) => Object.assign(new Error(`google ${status}`), { status });
const invalidGrant = () =>
  Object.assign(new Error('invalid_grant'), { response: { status: 400, data: { error: 'invalid_grant' } } });
const statusOf = (id: string) => m.shareUpdate.mock.calls.find(([a]) => a.where.id === id)?.[0].data.status;

beforeEach(async () => {
  m.redis.flush();
  m.shareUpdate.mockResolvedValue({});
  m.userUpdate.mockResolvedValue({});
  m.filesDelete.mockResolvedValue({});
  await m.redis.set('gtoken:owner-1', 'owner-token', 'EX', 3000);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe('cleanup worker run', () => {
  it('picks only expired ACTIVE TEMP shares, oldest first, 100 at a time', async () => {
    m.shareFindMany.mockResolvedValue([]);

    await runCleanup('worker-a', NOW);

    expect(m.shareFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { mode: 'TEMP', status: 'ACTIVE', deleteAfter: { lte: NOW } },
        orderBy: { deleteAfter: 'asc' },
        take: CLEANUP_BATCH_SIZE,
      }),
    );
  });

  it('success: deletes the Drive file and wipes the text, marking both DELETED', async () => {
    m.shareFindMany.mockResolvedValue([fileShare('s1'), textShare('s2')]);

    const summary = await runCleanup('worker-a', NOW);

    expect(summary).toEqual({ checked: 2, deleted: 2, deleteFailed: 0, retryLater: 0 });
    expect(m.filesDelete).toHaveBeenCalledTimes(1);
    expect(m.filesDelete).toHaveBeenCalledWith({ fileId: 'drive-s1' });
    expect(m.shareUpdate).toHaveBeenCalledWith({
      where: { id: 's2' },
      data: { status: 'DELETED', deletedAt: expect.any(Date), textContent: null },
    });
    expect(statusOf('s1')).toBe('DELETED');
  });

  it('a Drive 404 counts as already deleted (idempotent)', async () => {
    m.shareFindMany.mockResolvedValue([fileShare('s1')]);
    m.filesDelete.mockRejectedValue(googleError(404));

    const summary = await runCleanup('worker-a', NOW);

    expect(summary?.deleted).toBe(1);
    expect(statusOf('s1')).toBe('DELETED');
  });

  it('invalid_grant: marks the owner disconnected and the share DELETE_FAILED', async () => {
    await m.redis.del('gtoken:owner-1');
    m.userFindUnique.mockResolvedValue({ driveConnected: true, driveRefreshTokenEnc: encrypt('1//dead') });
    m.refreshDriveAccessToken.mockRejectedValue(invalidGrant());
    m.shareFindMany.mockResolvedValue([fileShare('s1')]);

    const summary = await runCleanup('worker-a', NOW);

    expect(summary).toEqual({ checked: 1, deleted: 0, deleteFailed: 1, retryLater: 0 });
    expect(m.shareUpdate).toHaveBeenCalledWith({ where: { id: 's1' }, data: { status: 'DELETE_FAILED' } });
    expect(m.userUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'owner-1' },
        data: expect.objectContaining({ driveConnected: false }),
      }),
    );
    expect(m.filesDelete).not.toHaveBeenCalled();
  });

  it('other Drive errors leave the share ACTIVE for the next run, and the rest still run', async () => {
    m.shareFindMany.mockResolvedValue([fileShare('s1'), fileShare('s2')]);
    m.filesDelete.mockImplementation(async ({ fileId }) => {
      if (fileId === 'drive-s1') throw googleError(500);
      return {};
    });

    const summary = await runCleanup('worker-a', NOW);

    expect(summary).toEqual({ checked: 2, deleted: 1, deleteFailed: 0, retryLater: 1 });
    expect(statusOf('s1')).toBeUndefined();
    expect(statusOf('s2')).toBe('DELETED');
    const logged = vi.mocked(console.error).mock.calls.flat().join(' ');
    expect(logged).toContain('s1');
    expect(logged).not.toContain('owner-token');
  });

  it('skips the run while another worker holds the lock, and leaves that lock alone', async () => {
    await m.redis.set(CLEANUP_LOCK_KEY, 'worker-b', 'EX', CLEANUP_LOCK_TTL_SECONDS);

    expect(await runCleanup('worker-a', NOW)).toBeNull();

    expect(m.shareFindMany).not.toHaveBeenCalled();
    expect(await m.redis.get(CLEANUP_LOCK_KEY)).toBe('worker-b');
  });

  it('takes the lock with a 55 s expiry and releases it afterwards, even when the run throws', async () => {
    m.shareFindMany.mockResolvedValue([]).mockImplementationOnce(async () => {
      expect(await m.redis.get(CLEANUP_LOCK_KEY)).toBe('worker-a');
      expect(await m.redis.ttl(CLEANUP_LOCK_KEY)).toBe(CLEANUP_LOCK_TTL_SECONDS);
      throw new Error('db down');
    });

    await expect(runCleanup('worker-a', NOW)).rejects.toThrow('db down');

    expect(await m.redis.get(CLEANUP_LOCK_KEY)).toBeNull();
    expect(await runCleanup('worker-b', NOW)).not.toBeNull();
  });

  it('runs again once a crashed worker’s lock has expired', async () => {
    await m.redis.set(CLEANUP_LOCK_KEY, 'crashed', 'EX', CLEANUP_LOCK_TTL_SECONDS);
    m.redis.expireNow(CLEANUP_LOCK_KEY);
    m.shareFindMany.mockResolvedValue([]);

    expect(await runCleanup('worker-a', NOW)).not.toBeNull();
  });
});
