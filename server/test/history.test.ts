import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import session from 'express-session';
import type { FakeRedis } from './helpers/fakeRedis.js';
import { signIn } from './helpers/signIn.js';

const m = vi.hoisted(() => ({
  redis: null as unknown as FakeRedis,
  findMany: vi.fn(),
  findFirst: vi.fn(),
  update: vi.fn(),
  userFindUnique: vi.fn(),
  verifySignInCode: vi.fn(),
  filesDelete: vi.fn(),
  tokensUsed: [] as string[],
}));

vi.mock('../src/lib/redis.js', async () => {
  const { FakeRedis } = await import('./helpers/fakeRedis.js');
  m.redis = new FakeRedis();
  return { redis: m.redis };
});
vi.mock('../src/lib/prisma.js', () => ({
  prisma: {
    user: { upsert: vi.fn(async () => ({ id: 'user-1' })), findUnique: m.userFindUnique, update: vi.fn() },
    share: { findMany: m.findMany, findFirst: m.findFirst, update: m.update },
  },
}));
vi.mock('../src/services/googleAuth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/googleAuth.js')>()),
  verifySignInCode: m.verifySignInCode,
}));
vi.mock('../src/lib/google.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/google.js')>()),
  driveFor: (accessToken: string) => {
    m.tokensUsed.push(accessToken);
    return { files: { delete: m.filesDelete } };
  },
}));

const { createApp } = await import('../src/app.js');
const { reservePin } = await import('../src/services/pin.js');
const { HISTORY_PAGE_SIZE } = await import('../src/services/shares.js');

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const googleError = (status: number) => Object.assign(new Error(`google ${status}`), { status });

const row = (n: number, over: Record<string, unknown> = {}) => ({
  id: ID(n),
  kind: 'FILE',
  pin: 'ZZZZZZ',
  pinExpiresAt: new Date('2026-12-14T10:10:00Z'),
  createdAt: new Date('2026-12-14T10:00:00Z'),
  textContent: null,
  fileName: `file-${n}.png`,
  mimeType: 'image/png',
  sizeBytes: BigInt(2048),
  ...over,
});

async function signedInAgent() {
  const agent = request.agent(createApp({ sessionStore: new session.MemoryStore() }));
  await signIn(agent);
  return agent;
}

beforeEach(async () => {
  m.redis.flush();
  m.tokensUsed.length = 0;
  m.verifySignInCode.mockResolvedValue({ sub: 'sub-1', email: 'a@example.com', name: 'A' });
  m.update.mockResolvedValue({});
  m.filesDelete.mockResolvedValue({});
  await m.redis.set('gtoken:user-1', 'access-cached', 'EX', 3000);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe('GET /api/shares (history)', () => {
  it('lists the user’s ACTIVE HISTORY shares, newest first, with PIN state from Redis', async () => {
    const agent = await signedInAgent();
    const pin = await reservePin(ID(1), 600);
    m.findMany.mockResolvedValue([
      row(1, { pin }),
      row(2, {
        kind: 'TEXT',
        pin: 'QQQQQQ',
        textContent: 'x'.repeat(250),
        fileName: null,
        mimeType: null,
        sizeBytes: null,
      }),
    ]);

    const res = await agent.get('/api/shares');

    expect(res.status).toBe(200);
    expect(m.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { ownerId: 'user-1', mode: 'HISTORY', status: 'ACTIVE' },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: HISTORY_PAGE_SIZE + 1,
      }),
    );
    expect(res.body.nextCursor).toBeNull();
    expect(res.body.items).toEqual([
      {
        id: ID(1),
        kind: 'file',
        pin,
        pinActive: true,
        pinExpiresAt: '2026-12-14T10:10:00.000Z',
        createdAt: '2026-12-14T10:00:00.000Z',
        fileName: 'file-1.png',
        mimeType: 'image/png',
        sizeBytes: 2048,
      },
      expect.objectContaining({
        id: ID(2),
        kind: 'text',
        pinActive: false,
        textPreview: 'x'.repeat(200),
        textTruncated: true,
      }),
    ]);
    // Never leaks Drive ids or the owner's token.
    expect(JSON.stringify(res.body)).not.toMatch(/driveFileId|access-cached/);
  });

  it('pages with a cursor: 20 items and the last id as nextCursor', async () => {
    const agent = await signedInAgent();
    m.findMany.mockResolvedValue(Array.from({ length: HISTORY_PAGE_SIZE + 1 }, (_, i) => row(i + 1)));

    const first = await agent.get('/api/shares');
    expect(first.body.items).toHaveLength(HISTORY_PAGE_SIZE);
    expect(first.body.nextCursor).toBe(ID(HISTORY_PAGE_SIZE));

    m.findMany.mockResolvedValue([row(21)]);
    const second = await agent.get('/api/shares').query({ cursor: first.body.nextCursor });

    expect(m.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ cursor: { id: ID(HISTORY_PAGE_SIZE) }, skip: 1 }),
    );
    expect(second.body.nextCursor).toBeNull();
  });

  it('rejects a malformed cursor with 400', async () => {
    const agent = await signedInAgent();
    const res = await agent.get('/api/shares').query({ cursor: 'nope' });
    expect(res.status).toBe(400);
    expect(m.findMany).not.toHaveBeenCalled();
  });

  it('needs a session', async () => {
    const res = await request(createApp({ sessionStore: new session.MemoryStore() })).get('/api/shares');
    expect(res.status).toBe(401);
  });
});

describe('DELETE /api/shares/:id', () => {
  const fileShare = { id: ID(1), ownerId: 'user-1', kind: 'FILE', driveFileId: 'drive-file-1' };

  it('kills the PIN, deletes the Drive file and marks the share DELETED', async () => {
    const agent = await signedInAgent();
    const pin = await reservePin(ID(1), 600);
    m.findFirst.mockResolvedValue(fileShare);

    const res = await agent.delete(`/api/shares/${ID(1)}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: ID(1), status: 'DELETED' });
    expect(m.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: ID(1), ownerId: 'user-1', status: { in: ['ACTIVE', 'DELETE_FAILED'] } },
      }),
    );
    expect(await m.redis.get(`pin:${pin}`)).toBeNull();
    expect(await m.redis.get(`share-pin:${ID(1)}`)).toBeNull();
    expect(m.filesDelete).toHaveBeenCalledWith({ fileId: 'drive-file-1' });
    expect(m.tokensUsed).toEqual(['access-cached']);
    expect(m.update).toHaveBeenCalledWith({
      where: { id: ID(1) },
      data: { status: 'DELETED', deletedAt: expect.any(Date), textContent: null },
    });
  });

  it('treats a Drive 404 as already deleted', async () => {
    const agent = await signedInAgent();
    m.findFirst.mockResolvedValue(fileShare);
    m.filesDelete.mockRejectedValue(googleError(404));

    const res = await agent.delete(`/api/shares/${ID(1)}`);

    expect(res.body.status).toBe('DELETED');
  });

  it('wipes the text of a text share without calling Drive', async () => {
    const agent = await signedInAgent();
    m.findFirst.mockResolvedValue({ ...fileShare, kind: 'TEXT', driveFileId: null });

    const res = await agent.delete(`/api/shares/${ID(1)}`);

    expect(res.body.status).toBe('DELETED');
    expect(m.filesDelete).not.toHaveBeenCalled();
    expect(m.update.mock.calls[0]?.[0].data.textContent).toBeNull();
  });

  it('marks DELETE_FAILED (PIN still killed) when the owner’s Drive is disconnected', async () => {
    const agent = await signedInAgent();
    const pin = await reservePin(ID(1), 600);
    await m.redis.del('gtoken:user-1');
    m.userFindUnique.mockResolvedValue({ driveConnected: false, driveRefreshTokenEnc: null });
    m.findFirst.mockResolvedValue(fileShare);

    const res = await agent.delete(`/api/shares/${ID(1)}`);

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('DELETE_FAILED');
    expect(await m.redis.get(`pin:${pin}`)).toBeNull();
    expect(m.update).toHaveBeenCalledWith({ where: { id: ID(1) }, data: { status: 'DELETE_FAILED' } });
  });

  it('answers 502 and leaves the share untouched when Drive fails otherwise', async () => {
    const agent = await signedInAgent();
    m.findFirst.mockResolvedValue(fileShare);
    m.filesDelete.mockRejectedValue(googleError(500));

    const res = await agent.delete(`/api/shares/${ID(1)}`);

    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('GOOGLE_UNAVAILABLE');
    expect(m.update).not.toHaveBeenCalled();
  });

  it.each([
    ['someone else’s or an already deleted share', ID(9)],
    ['a malformed id', 'not-a-uuid'],
  ])('answers 404 for %s', async (_l, id) => {
    const agent = await signedInAgent();
    m.findFirst.mockResolvedValue(null);

    const res = await agent.delete(`/api/shares/${id}`);

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('SHARE_NOT_FOUND');
    expect(m.filesDelete).not.toHaveBeenCalled();
    expect(m.update).not.toHaveBeenCalled();
  });
});
