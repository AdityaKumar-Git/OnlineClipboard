import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { env } from '../config/env.js';
import { AppError } from '../lib/errors.js';
import { prisma } from '../lib/prisma.js';
import {
  deleteDriveFile,
  deleteDriveFileQuietly,
  driveUnavailable,
  getAppFolderFile,
  MAX_FILE_BYTES,
} from './drive.js';
import { lookupPin, releasePin, reservePin } from './pin.js';
import { driveNotConnected, withDriveToken } from './tokens.js';

const shareMode = z.enum(['TEMP', 'HISTORY']);
/** The only PIN lifetimes a share can have (the Send page offers exactly these). */
export const PIN_TTL_OPTIONS_MINUTES = [1, 2, 5, 10, 15] as const;

const ttlMinutes = z
  .number()
  .int()
  .refine((v) => (PIN_TTL_OPTIONS_MINUTES as readonly number[]).includes(v), {
    message: `must be one of ${PIN_TTL_OPTIONS_MINUTES.join(', ')}`,
  });

const textShareBody = z.object({
  kind: z.literal('text'),
  text: z.string().refine((t) => t.trim().length > 0, 'must not be empty'),
  mode: shareMode,
  ttlMinutes,
});

const fileShareBody = z.object({
  kind: z.literal('file'),
  // Drive file ids are URL-safe base64-ish; anything else can't be one.
  driveFileId: z.string().regex(/^[A-Za-z0-9_-]{10,200}$/, 'is not a Drive file id'),
  mode: shareMode,
  ttlMinutes,
});

export const createShareBody = z.discriminatedUnion('kind', [textShareBody, fileShareBody]);

export type CreateTextShareInput = z.infer<typeof textShareBody>;
export type CreateFileShareInput = z.infer<typeof fileShareBody>;

export interface CreatedShare {
  id: string;
  pin: string;
  pinExpiresAt: string;
}

export const MAX_TEXT_BYTES = env.MAX_TEXT_KB * 1024;

export function assertTextSize(text: string) {
  if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) {
    throw new AppError(413, 'TEXT_TOO_LARGE', `Text must be at most ${env.MAX_TEXT_KB} KB`);
  }
}

type ShareContent = Pick<
  Prisma.ShareUncheckedCreateInput,
  'kind' | 'textContent' | 'driveFileId' | 'fileName' | 'mimeType' | 'sizeBytes'
>;

/**
 * Reserves a PIN in Redis first (the PIN is valid only while that key exists), then stores
 * the share. If the DB write fails the PIN is released so it can't point at nothing.
 */
async function storeShare(
  ownerId: string,
  content: ShareContent,
  { mode, ttlMinutes }: { mode: 'TEMP' | 'HISTORY'; ttlMinutes: number },
): Promise<CreatedShare> {
  const id = randomUUID();
  const ttlSeconds = ttlMinutes * 60;
  const pinExpiresAt = new Date(Date.now() + ttlSeconds * 1000);
  const pin = await reservePin(id, ttlSeconds);

  try {
    await prisma.share.create({
      data: {
        id,
        ownerId,
        ...content,
        pin,
        mode,
        pinExpiresAt,
        deleteAfter: mode === 'TEMP' ? pinExpiresAt : null,
      },
    });
  } catch (err) {
    await releasePin(id).catch(() => {});
    throw err;
  }

  return { id, pin, pinExpiresAt: pinExpiresAt.toISOString() };
}

export async function createTextShare(ownerId: string, input: CreateTextShareInput): Promise<CreatedShare> {
  assertTextSize(input.text);
  return storeShare(ownerId, { kind: 'TEXT', textContent: input.text }, input);
}

/** Uploads are named `{uuid}-{originalName}` in Drive; the share shows the original name. */
const UPLOAD_PREFIX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-/i;
export const displayFileName = (driveName: string) => driveName.replace(UPLOAD_PREFIX, '') || driveName;

/**
 * The browser uploaded the file straight to Drive and sends only its id. Name, type and size
 * come from Drive (never from the client), and the file must sit in the user's app folder.
 */
export async function createFileShare(ownerId: string, input: CreateFileShareInput): Promise<CreatedShare> {
  const user = await prisma.user.findUnique({
    where: { id: ownerId },
    select: { driveConnected: true, driveFolderId: true },
  });
  if (!user?.driveConnected || !user.driveFolderId) throw driveNotConnected();

  const folderId = user.driveFolderId;
  const file = await withDriveToken(ownerId, async (accessToken) => {
    const f = await getAppFolderFile(accessToken, input.driveFileId, folderId);
    if (f.sizeBytes > MAX_FILE_BYTES) {
      // Our app made this upload, so clean it up rather than leave it eating the user's quota.
      await deleteDriveFileQuietly(accessToken, f.id);
      throw new AppError(413, 'FILE_TOO_LARGE', `Files must be at most ${env.MAX_FILE_SIZE_MB} MB`);
    }
    return f;
  }).catch((err: unknown) => {
    // A second 401 after the retry: Drive still refuses the token.
    throw err instanceof AppError ? err : driveUnavailable(err, 'files.get');
  });

  const alreadyShared = await prisma.share.findFirst({
    where: { driveFileId: file.id, status: { not: 'DELETED' } },
    select: { id: true },
  });
  if (alreadyShared) {
    throw new AppError(409, 'FILE_ALREADY_SHARED', 'This file is already shared. Upload it again.');
  }

  return storeShare(
    ownerId,
    {
      kind: 'FILE',
      driveFileId: file.id,
      fileName: displayFileName(file.name),
      mimeType: file.mimeType,
      sizeBytes: BigInt(file.sizeBytes),
    },
    input,
  );
}

// ---------------------------------------------------------------------------------------------
// History and deletion

export const HISTORY_PAGE_SIZE = 20;
const TEXT_PREVIEW_CHARS = 200;

export const historyQuery = z.object({ cursor: z.string().uuid().optional() });

export type HistoryItem = {
  id: string;
  pin: string;
  /** From Redis: a PIN is valid only while its key exists. */
  pinActive: boolean;
  pinExpiresAt: string;
  createdAt: string;
} & (
  | { kind: 'text'; textPreview: string; textTruncated: boolean }
  | { kind: 'file'; fileName: string; mimeType: string; sizeBytes: number }
);

export interface HistoryPage {
  items: HistoryItem[];
  nextCursor: string | null;
}

/** True while `pin:{pin}` still exists and still points at this share. */
async function isPinActive(shareId: string, pin: string): Promise<boolean> {
  return (await lookupPin(pin)) === shareId;
}

/**
 * The user's HISTORY shares, newest first. Only ACTIVE ones: DELETE_FAILED means the user
 * already deleted it and only the Drive file is still waiting to go.
 */
export async function listHistory(ownerId: string, cursor?: string): Promise<HistoryPage> {
  const rows = await prisma.share.findMany({
    where: { ownerId, mode: 'HISTORY', status: 'ACTIVE' },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: HISTORY_PAGE_SIZE + 1,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    select: {
      id: true,
      kind: true,
      pin: true,
      pinExpiresAt: true,
      createdAt: true,
      textContent: true,
      fileName: true,
      mimeType: true,
      sizeBytes: true,
    },
  });

  const page = rows.slice(0, HISTORY_PAGE_SIZE);
  const items = await Promise.all(
    page.map(async (row): Promise<HistoryItem> => {
      const base = {
        id: row.id,
        pin: row.pin,
        pinActive: await isPinActive(row.id, row.pin),
        pinExpiresAt: row.pinExpiresAt.toISOString(),
        createdAt: row.createdAt.toISOString(),
      };
      if (row.kind === 'TEXT') {
        const text = row.textContent ?? '';
        return {
          ...base,
          kind: 'text',
          textPreview: text.slice(0, TEXT_PREVIEW_CHARS),
          textTruncated: text.length > TEXT_PREVIEW_CHARS,
        };
      }
      return {
        ...base,
        kind: 'file',
        fileName: row.fileName ?? 'file',
        mimeType: row.mimeType ?? 'application/octet-stream',
        sizeBytes: Number(row.sizeBytes ?? 0),
      };
    }),
  );

  return { items, nextCursor: rows.length > HISTORY_PAGE_SIZE ? (page.at(-1)?.id ?? null) : null };
}

export type RemovalOutcome = 'DELETED' | 'DELETE_FAILED';

/**
 * Removes a share's content and records the result. Idempotent, so the cleanup worker can
 * reuse it:
 * - TEXT: the text is wiped.
 * - FILE: deleted from the owner's Drive (404 = already gone). If the owner's Drive is not
 *   connected the share becomes DELETE_FAILED, retried after they reconnect.
 * Any other Drive error is thrown and the share is left as it was, to be retried.
 */
export async function removeShareContent(share: {
  id: string;
  ownerId: string;
  kind: 'TEXT' | 'FILE';
  driveFileId: string | null;
}): Promise<RemovalOutcome> {
  let outcome: RemovalOutcome = 'DELETED';

  if (share.kind === 'FILE' && share.driveFileId) {
    const fileId = share.driveFileId;
    try {
      await withDriveToken(share.ownerId, (token) => deleteDriveFile(token, fileId));
    } catch (err) {
      if (!(err instanceof AppError && err.code === 'DRIVE_NOT_CONNECTED')) {
        throw err instanceof AppError ? err : driveUnavailable(err, 'files.delete');
      }
      outcome = 'DELETE_FAILED';
    }
  }

  await prisma.share.update({
    where: { id: share.id },
    data:
      outcome === 'DELETED'
        ? { status: 'DELETED', deletedAt: new Date(), textContent: null }
        : { status: 'DELETE_FAILED' },
  });
  return outcome;
}

const shareNotFound = () => new AppError(404, 'SHARE_NOT_FOUND', 'That share was not found');

/**
 * Owner-only delete. The PIN dies first, so receivers lose access at once even if the Drive
 * step then fails. Returns DELETE_FAILED when the Drive file has to wait for a reconnect.
 */
export async function deleteShare(
  ownerId: string,
  shareId: string,
): Promise<{ id: string; status: RemovalOutcome }> {
  if (!z.string().uuid().safeParse(shareId).success) throw shareNotFound();

  const share = await prisma.share.findFirst({
    // Someone else's share looks exactly like a missing one.
    where: { id: shareId, ownerId, status: { in: ['ACTIVE', 'DELETE_FAILED'] } },
    select: { id: true, ownerId: true, kind: true, driveFileId: true },
  });
  if (!share) throw shareNotFound();

  await releasePin(share.id);
  return { id: share.id, status: await removeShareContent(share) };
}
