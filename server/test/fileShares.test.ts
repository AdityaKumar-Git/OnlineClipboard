import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import session from 'express-session';
import type { FakeRedis } from './helpers/fakeRedis.js';
import { signIn } from './helpers/signIn.js';

const m = vi.hoisted(() => ({
  redis: null as unknown as FakeRedis,
  user: null as null | {
    id: string;
    driveConnected: boolean;
    driveFolderId: string | null;
    driveRefreshTokenEnc?: string | null;
  },
  shareCreate: vi.fn(),
  shareFindFirst: vi.fn(),
  verifySignInCode: vi.fn(),
  refreshDriveAccessToken: vi.fn(),
  filesGet: vi.fn(),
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
    user: {
      upsert: vi.fn(async () => m.user),
      findUnique: vi.fn(async () => m.user),
    },
    share: { create: m.shareCreate, findFirst: m.shareFindFirst },
  },
}));
vi.mock('../src/services/googleAuth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/googleAuth.js')>()),
  verifySignInCode: m.verifySignInCode,
  refreshDriveAccessToken: m.refreshDriveAccessToken,
}));
vi.mock('../src/lib/google.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/google.js')>()),
  driveFor: (accessToken: string) => {
    m.tokensUsed.push(accessToken);
    return { files: { get: m.filesGet, delete: m.filesDelete } };
  },
}));

const { createApp } = await import('../src/app.js');
const { displayFileName } = await import('../src/services/shares.js');
const { encrypt } = await import('../src/services/crypto.js');

const FOLDER = 'folder-1';
const FILE_ID = 'file_abcDEF123-xyz';
const UUID = '3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b';
const MB = 1024 * 1024;
const body = { kind: 'file', driveFileId: FILE_ID, mode: 'TEMP', ttlMinutes: 5 };

const driveFile = (over: Record<string, unknown> = {}) => ({
  data: {
    id: FILE_ID,
    name: `${UUID}-holiday photos.zip`,
    mimeType: 'application/zip',
    size: String(3 * MB),
    parents: [FOLDER],
    trashed: false,
    ...over,
  },
});
const googleError = (status: number, message = 'error') => Object.assign(new Error(message), { status });

async function signedInAgent() {
  const agent = request.agent(createApp({ sessionStore: new session.MemoryStore() }));
  await signIn(agent);
  return agent;
}

beforeEach(async () => {
  m.redis.flush();
  m.tokensUsed.length = 0;
  m.user = { id: 'user-1', driveConnected: true, driveFolderId: FOLDER };
  m.verifySignInCode.mockResolvedValue({ sub: 'sub-1', email: 'a@example.com', name: 'A' });
  m.shareCreate.mockImplementation(async ({ data }) => data);
  m.shareFindFirst.mockResolvedValue(null);
  m.filesGet.mockResolvedValue(driveFile());
  m.filesDelete.mockResolvedValue({});
  await m.redis.set('gtoken:user-1', 'access-cached', 'EX', 3000);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe('POST /api/shares (file)', () => {
  it('verifies the file in Drive and stores name, type and size from Drive, not the client', async () => {
    const agent = await signedInAgent();

    const res = await agent
      .post('/api/shares')
      .send({ ...body, fileName: 'evil.exe', mimeType: 'text/html', sizeBytes: 1 });

    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      id: expect.any(String),
      pin: expect.any(String),
      pinExpiresAt: expect.any(String),
    });
    expect(m.filesGet).toHaveBeenCalledWith({
      fileId: FILE_ID,
      fields: 'id, name, mimeType, size, parents, trashed',
    });
    expect(m.tokensUsed).toEqual(['access-cached']);

    const { data } = m.shareCreate.mock.calls[0]![0];
    expect(data).toMatchObject({
      ownerId: 'user-1',
      kind: 'FILE',
      driveFileId: FILE_ID,
      fileName: 'holiday photos.zip',
      mimeType: 'application/zip',
      sizeBytes: BigInt(3 * MB),
      mode: 'TEMP',
    });
    expect(data.textContent).toBeUndefined();
    expect(data.deleteAfter).toEqual(data.pinExpiresAt);
    expect(await m.redis.get(`pin:${res.body.pin}`)).toBe(res.body.id);
    expect(await m.redis.ttl(`pin:${res.body.pin}`)).toBe(300);
  });

  it('keeps HISTORY file shares (no deleteAfter)', async () => {
    const agent = await signedInAgent();
    const res = await agent.post('/api/shares').send({ ...body, mode: 'HISTORY' });

    expect(res.status).toBe(201);
    expect(m.shareCreate.mock.calls[0]![0].data.deleteAfter).toBeNull();
  });

  it('accepts a file of exactly MAX_FILE_SIZE_MB', async () => {
    m.filesGet.mockResolvedValue(driveFile({ size: String(100 * MB) }));
    const agent = await signedInAgent();
    expect((await agent.post('/api/shares').send(body)).status).toBe(201);
  });

  it('rejects a file over MAX_FILE_SIZE_MB (size from Drive), deletes it and reserves no PIN', async () => {
    m.filesGet.mockResolvedValue(driveFile({ size: String(100 * MB + 1) }));
    const agent = await signedInAgent();

    const res = await agent.post('/api/shares').send(body);

    expect(res.status).toBe(413);
    expect(res.body.error).toEqual({ code: 'FILE_TOO_LARGE', message: 'Files must be at most 100 MB' });
    expect(m.filesDelete).toHaveBeenCalledWith({ fileId: FILE_ID });
    expect(m.shareCreate).not.toHaveBeenCalled();
    expect(m.redis.keys()).not.toContainEqual(expect.stringMatching(/^pin:/));
  });

  it.each([
    ['outside the app folder', () => m.filesGet.mockResolvedValue(driveFile({ parents: ['someone-else'] }))],
    ['with no parents', () => m.filesGet.mockResolvedValue(driveFile({ parents: undefined }))],
    ['in the trash', () => m.filesGet.mockResolvedValue(driveFile({ trashed: true }))],
    [
      'unknown to Drive (404, e.g. not created by this app)',
      () => m.filesGet.mockRejectedValue(googleError(404)),
    ],
  ])('rejects a file %s with 404 FILE_NOT_FOUND', async (_label, arrange) => {
    arrange();
    const agent = await signedInAgent();

    const res = await agent.post('/api/shares').send(body);

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('FILE_NOT_FOUND');
    expect(m.shareCreate).not.toHaveBeenCalled();
    expect(m.filesDelete).not.toHaveBeenCalled();
  });

  it('rejects native Google files (no size)', async () => {
    m.filesGet.mockResolvedValue(
      driveFile({ size: undefined, mimeType: 'application/vnd.google-apps.document' }),
    );
    const agent = await signedInAgent();

    const res = await agent.post('/api/shares').send(body);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('UNSUPPORTED_FILE');
  });

  it('rejects a file that already has a live share', async () => {
    m.shareFindFirst.mockResolvedValue({ id: 'share-0' });
    const agent = await signedInAgent();

    const res = await agent.post('/api/shares').send(body);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('FILE_ALREADY_SHARED');
    expect(m.shareCreate).not.toHaveBeenCalled();
  });

  it('answers 409 DRIVE_NOT_CONNECTED without calling Drive when Drive is not connected', async () => {
    m.user = { id: 'user-1', driveConnected: false, driveFolderId: FOLDER };
    const agent = await signedInAgent();

    const res = await agent.post('/api/shares').send(body);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('DRIVE_NOT_CONNECTED');
    expect(m.filesGet).not.toHaveBeenCalled();
  });

  it('retries once with a fresh token when Drive rejects the cached one', async () => {
    m.user!.driveRefreshTokenEnc = encrypt('1//refresh');
    m.filesGet.mockRejectedValueOnce(googleError(401, 'Invalid Credentials'));
    m.refreshDriveAccessToken.mockResolvedValue({ accessToken: 'access-fresh', expiresInSeconds: 3600 });
    const agent = await signedInAgent();

    const res = await agent.post('/api/shares').send(body);

    expect(res.status).toBe(201);
    expect(m.refreshDriveAccessToken).toHaveBeenCalledWith('1//refresh');
    expect(m.tokensUsed).toEqual(['access-cached', 'access-fresh']);
  });

  it('answers 502 GOOGLE_UNAVAILABLE on other Drive errors and logs no token', async () => {
    m.filesGet.mockRejectedValue(googleError(500, 'Backend Error'));
    const agent = await signedInAgent();

    const res = await agent.post('/api/shares').send(body);

    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('GOOGLE_UNAVAILABLE');
    const logged = vi.mocked(console.error).mock.calls.flat().join(' ');
    expect(logged).toContain('status=500');
    expect(logged).not.toContain('access-cached');
  });

  it.each([
    ['a missing driveFileId', { driveFileId: undefined }],
    ['a driveFileId with path characters', { driveFileId: '../../etc/passwd' }],
    ['a too-short driveFileId', { driveFileId: 'abc' }],
    ['a ttl not in the list', { ttlMinutes: 3 }],
  ])('rejects %s with 400 VALIDATION_ERROR', async (_label, patch) => {
    const agent = await signedInAgent();
    const res = await agent.post('/api/shares').send({ ...body, ...patch });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(m.filesGet).not.toHaveBeenCalled();
  });

  it('requires sign-in', async () => {
    const res = await request(createApp({ sessionStore: new session.MemoryStore() }))
      .post('/api/shares')
      .send(body);
    expect(res.status).toBe(401);
  });
});

describe('displayFileName', () => {
  it('strips the upload uuid prefix', () => {
    expect(displayFileName(`${UUID}-report.pdf`)).toBe('report.pdf');
  });
  it('leaves names without the prefix alone', () => {
    expect(displayFileName('report.pdf')).toBe('report.pdf');
    expect(displayFileName('2024-01-01-notes.txt')).toBe('2024-01-01-notes.txt');
  });
  it('keeps the full name if stripping would leave nothing', () => {
    expect(displayFileName(`${UUID}-`)).toBe(`${UUID}-`);
  });
});
