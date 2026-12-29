import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import session from 'express-session';
import type { FakeRedis } from './helpers/fakeRedis.js';

const m = vi.hoisted(() => ({
  redis: null as unknown as FakeRedis,
  shareFindUnique: vi.fn(),
  shareUpdateMany: vi.fn(),
  userFindUnique: vi.fn(),
  filesGet: vi.fn(),
  filesExport: vi.fn(),
  tokensUsed: [] as string[],
}));

vi.mock('../src/lib/redis.js', async () => {
  const { FakeRedis } = await import('./helpers/fakeRedis.js');
  m.redis = new FakeRedis();
  return { redis: m.redis };
});
vi.mock('../src/lib/prisma.js', () => ({
  prisma: {
    share: { findUnique: m.shareFindUnique, updateMany: m.shareUpdateMany },
    user: { findUnique: m.userFindUnique, update: vi.fn() },
  },
}));
vi.mock('../src/lib/google.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/google.js')>()),
  driveFor: (accessToken: string) => {
    m.tokensUsed.push(accessToken);
    return { files: { get: m.filesGet, export: m.filesExport } };
  },
}));

const { createApp } = await import('../src/app.js');
const { reservePin } = await import('../src/services/pin.js');

const FILE_ID = 'file_abc123';
const BYTES = Buffer.from('\x89PNG fake image bytes');

const app = () => request(createApp({ sessionStore: new session.MemoryStore() }));
const fileShare = (over: Record<string, unknown> = {}) => ({
  id: 'share-1',
  ownerId: 'owner-1',
  kind: 'FILE',
  status: 'ACTIVE',
  textContent: null,
  driveFileId: FILE_ID,
  fileName: 'holiday “photo”.png',
  mimeType: 'image/png',
  sizeBytes: BigInt(BYTES.length),
  ...over,
});
const meta = (over: Record<string, unknown> = {}) => ({
  data: { id: FILE_ID, mimeType: 'image/png', size: String(BYTES.length), trashed: false, ...over },
});
const googleError = (status: number) => Object.assign(new Error(`google ${status}`), { status });
/** Supertest parser that collects a binary body into a Buffer. */
const binary = (res: request.Response, cb: (err: Error | null, body: Buffer) => void) => {
  const stream = res as unknown as NodeJS.ReadableStream;
  const chunks: Buffer[] = [];
  stream.on('data', (c: Buffer) => chunks.push(c));
  stream.on('end', () => cb(null, Buffer.concat(chunks)));
};

/** files.get answers metadata calls with `metaRes` and media calls with the bytes. */
function driveServes(metaRes: unknown, bytes = BYTES) {
  m.filesGet.mockImplementation(async (params: { alt?: string }) =>
    params.alt === 'media' ? { data: Readable.from([bytes]) } : metaRes,
  );
}

let pin: string;

beforeEach(async () => {
  m.redis.flush();
  m.tokensUsed.length = 0;
  pin = await reservePin('share-1', 600);
  await m.redis.set('gtoken:owner-1', 'owner-token', 'EX', 3000);
  m.shareFindUnique.mockResolvedValue(fileShare());
  m.shareUpdateMany.mockResolvedValue({ count: 1 });
  driveServes(meta());
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.resetAllMocks());

describe('GET /api/receive/:pin (file)', () => {
  it('returns file details checked against the owner’s Drive, with no session', async () => {
    const res = await app().get(`/api/receive/${pin}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      kind: 'file',
      fileName: 'holiday “photo”.png',
      mimeType: 'image/png',
      sizeBytes: BYTES.length,
      expiresInSeconds: expect.closeTo(600, -1),
    });
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(m.tokensUsed).toEqual(['owner-token']);
    // Never a Drive link: no webViewLink / webContentLink requested or returned.
    expect(m.filesGet.mock.calls[0]?.[0].fields).not.toMatch(/link/i);
    expect(JSON.stringify(res.body)).not.toContain(FILE_ID);
  });

  it.each([
    ['deleted (404)', () => m.filesGet.mockRejectedValue(googleError(404))],
    ['trashed', () => driveServes(meta({ trashed: true }))],
  ])('answers 410 when the file was %s, marks the share DELETED and kills the PIN', async (_l, setup) => {
    setup();

    const res = await app().get(`/api/receive/${pin}`);

    expect(res.status).toBe(410);
    expect(res.body.error).toEqual({ code: 'FILE_GONE', message: 'This file is no longer available' });
    expect(m.shareUpdateMany).toHaveBeenCalledWith({
      where: { id: 'share-1', status: 'ACTIVE' },
      data: { status: 'DELETED', deletedAt: expect.any(Date) },
    });
    expect(await m.redis.get(`pin:${pin}`)).toBeNull();
  });

  it('answers 409 when the sender’s Drive is disconnected', async () => {
    await m.redis.del('gtoken:owner-1');
    m.userFindUnique.mockResolvedValue({ driveConnected: false, driveRefreshTokenEnc: null });

    const res = await app().get(`/api/receive/${pin}`);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('SENDER_DRIVE_DISCONNECTED');
    expect(m.filesGet).not.toHaveBeenCalled();
    expect(m.shareUpdateMany).not.toHaveBeenCalled();
  });

  it('answers 502 (and keeps the share) when Drive fails for another reason', async () => {
    m.filesGet.mockRejectedValue(googleError(500));

    const res = await app().get(`/api/receive/${pin}`);

    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('GOOGLE_UNAVAILABLE');
    expect(m.shareUpdateMany).not.toHaveBeenCalled();
  });

  it('describes a native Google Doc as a PDF', async () => {
    driveServes(meta({ mimeType: 'application/vnd.google-apps.document', size: undefined }));

    const res = await app().get(`/api/receive/${pin}`);

    expect(res.body).toEqual({
      kind: 'file',
      fileName: 'holiday “photo”.png.pdf',
      mimeType: 'application/pdf',
      sizeBytes: null,
      expiresInSeconds: expect.closeTo(600, -1),
    });
  });
});

describe('GET /api/receive/:pin/download', () => {
  it('streams the bytes with attachment headers and the owner’s token', async () => {
    const res = await app().get(`/api/receive/${pin}/download`).buffer(true).parse(binary);

    expect(res.status).toBe(200);
    expect(Buffer.compare(res.body as Buffer, BYTES)).toBe(0);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['content-length']).toBe(String(BYTES.length));
    expect(res.headers['content-disposition']).toMatch(
      /^attachment; filename="holiday \?photo\?.png"; filename\*=UTF-8''/,
    );
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(m.filesGet).toHaveBeenCalledWith({ fileId: FILE_ID, alt: 'media' }, { responseType: 'stream' });
    expect(new Set(m.tokensUsed)).toEqual(new Set(['owner-token']));
  });

  it('exports a native Google type as PDF', async () => {
    driveServes(meta({ mimeType: 'application/vnd.google-apps.spreadsheet', size: undefined }));
    m.filesExport.mockResolvedValue({ data: Readable.from([Buffer.from('%PDF-1.7')]) });

    const res = await app().get(`/api/receive/${pin}/download`).buffer(true).parse(binary);

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-length']).toBeUndefined();
    expect(res.headers['content-disposition']).toContain('.png.pdf');
    expect(m.filesExport).toHaveBeenCalledWith(
      { fileId: FILE_ID, mimeType: 'application/pdf' },
      { responseType: 'stream' },
    );
  });

  it('answers 410 and marks the share DELETED when Drive 404s on the media request', async () => {
    m.filesGet.mockImplementation(async (params: { alt?: string }) => {
      if (params.alt === 'media') throw googleError(404);
      return meta();
    });

    const res = await app().get(`/api/receive/${pin}/download`);

    expect(res.status).toBe(410);
    expect(res.body.error.code).toBe('FILE_GONE');
    expect(m.shareUpdateMany).toHaveBeenCalled();
  });

  it('retries once with a fresh token when Drive answers 401', async () => {
    m.filesGet.mockRejectedValueOnce(googleError(401));
    m.userFindUnique.mockResolvedValue({ driveConnected: true, driveRefreshTokenEnc: null });

    const res = await app().get(`/api/receive/${pin}/download`);

    // The cached token was dropped; with no refresh token left the sender counts as disconnected.
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('SENDER_DRIVE_DISCONNECTED');
    expect(await m.redis.get('gtoken:owner-1')).toBeNull();
  });

  it.each([
    ['an expired PIN', async () => m.redis.expireNow(`pin:${pin}`)],
    [
      'a text share',
      async () => m.shareFindUnique.mockResolvedValue(fileShare({ kind: 'TEXT', textContent: 'x' })),
    ],
    ['a deleted share', async () => m.shareFindUnique.mockResolvedValue(fileShare({ status: 'DELETED' }))],
  ])('answers the generic 404 for %s, without touching Drive', async (_l, setup) => {
    await setup();

    const res = await app().get(`/api/receive/${pin}/download`);

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('PIN_NOT_FOUND');
    expect(m.filesGet).not.toHaveBeenCalled();
  });

  it('shares the per-IP rate limit with the lookup', async () => {
    const agent = app();
    for (let i = 0; i < 100; i++) await agent.get('/api/receive/ZZZZZZ');

    const res = await agent.get(`/api/receive/${pin}/download`);

    expect(res.status).toBe(429);
    expect(m.filesGet).not.toHaveBeenCalled();
  });
});
