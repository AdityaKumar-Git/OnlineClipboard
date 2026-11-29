import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { env } from '../config/env.js';
import { AppError } from '../lib/errors.js';
import { prisma } from '../lib/prisma.js';
import { deleteDriveFileQuietly, driveUnavailable, getAppFolderFile, MAX_FILE_BYTES } from './drive.js';
import { releasePin, reservePin } from './pin.js';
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
