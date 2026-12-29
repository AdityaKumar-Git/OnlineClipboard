import { AppError } from '../lib/errors.js';
import { prisma } from '../lib/prisma.js';
import { getSharedFileMeta, isGoogleNativeType, openSharedFileStream } from './drive.js';
import { lookupPin, normalizePin, pinSecondsLeft, releasePin } from './pin.js';
import { withDriveToken } from './tokens.js';

type ReceivedContent =
  | { kind: 'text'; text: string }
  | { kind: 'file'; fileName: string; mimeType: string; sizeBytes: number | null };

/** `expiresInSeconds` is relative, so the receiver's page doesn't depend on its clock being right. */
export type ReceivedShare = ReceivedContent & { expiresInSeconds: number };

export interface FileDownload {
  fileName: string;
  mimeType: string;
  sizeBytes: number | null;
  stream: NodeJS.ReadableStream;
}

const PDF_MIME = 'application/pdf';

/** Wrong, malformed and expired PINs all get the same answer, so guesses learn nothing. */
export const pinNotFound = () => new AppError(404, 'PIN_NOT_FOUND', 'That PIN is wrong or has expired');

export const fileGone = () => new AppError(410, 'FILE_GONE', 'This file is no longer available');

export const senderDriveDisconnected = () =>
  new AppError(
    409,
    'SENDER_DRIVE_DISCONNECTED',
    "The sender's Google Drive is disconnected, so this file can't be downloaded right now",
  );

const shareSelect = {
  id: true,
  ownerId: true,
  kind: true,
  status: true,
  textContent: true,
  driveFileId: true,
  fileName: true,
  mimeType: true,
  sizeBytes: true,
} as const;

/** Resolves an active PIN to its share row. Validity comes only from the Redis key existing. */
async function findActiveShare(rawPin: string) {
  const pin = normalizePin(rawPin);
  if (!pin) throw pinNotFound();

  const shareId = await lookupPin(pin);
  if (!shareId) throw pinNotFound();

  const share = await prisma.share.findUnique({ where: { id: shareId }, select: shareSelect });
  if (!share || share.status !== 'ACTIVE') throw pinNotFound();
  return share;
}

type ActiveShare = Awaited<ReturnType<typeof findActiveShare>>;
type FileShare = ActiveShare & { driveFileId: string; fileName: string };

function asFileShare(share: ActiveShare): FileShare {
  if (share.kind !== 'FILE' || !share.driveFileId || !share.fileName) throw pinNotFound();
  return share as FileShare;
}

/** The owner deleted the file in Drive: the share is dead, and so is its PIN. */
async function markShareGone(shareId: string): Promise<never> {
  await prisma.share.updateMany({
    where: { id: shareId, status: 'ACTIVE' },
    data: { status: 'DELETED', deletedAt: new Date() },
  });
  await releasePin(shareId);
  throw fileGone();
}

/** Runs a Drive call with the owner's token, turning "not connected" into a receiver-facing message. */
async function withOwnerDrive<T>(ownerId: string, fn: (accessToken: string) => Promise<T>): Promise<T> {
  try {
    return await withDriveToken(ownerId, fn);
  } catch (err) {
    if (err instanceof AppError && err.code === 'DRIVE_NOT_CONNECTED') throw senderDriveDisconnected();
    throw err;
  }
}

/** What the receiver gets: native Google types are delivered as PDF exports. */
function describeDownload(share: FileShare, driveMimeType: string, driveSize: number | null) {
  if (isGoogleNativeType(driveMimeType)) {
    return { fileName: `${share.fileName}.pdf`, mimeType: PDF_MIME, sizeBytes: null, exportAsPdf: true };
  }
  return { fileName: share.fileName, mimeType: driveMimeType, sizeBytes: driveSize, exportAsPdf: false };
}

/** Text, or file details checked live against the owner's Drive. */
async function readContent(share: ActiveShare): Promise<ReceivedContent> {
  if (share.kind === 'TEXT') {
    if (share.textContent === null) throw pinNotFound();
    return { kind: 'text', text: share.textContent };
  }

  const file = asFileShare(share);
  const meta = await withOwnerDrive(file.ownerId, (token) => getSharedFileMeta(token, file.driveFileId));
  if (!meta) return markShareGone(file.id);

  const { fileName, mimeType, sizeBytes } = describeDownload(file, meta.mimeType, meta.sizeBytes);
  return { kind: 'file', fileName, mimeType, sizeBytes };
}

/** The shared content, plus how long the receiver may keep showing it. */
export async function receiveByPin(rawPin: string): Promise<ReceivedShare> {
  const share = await findActiveShare(rawPin);
  const content = await readContent(share);

  // Read last: the Drive check takes time, and the PIN may have expired meanwhile.
  const expiresInSeconds = await pinSecondsLeft(normalizePin(rawPin) ?? '');
  if (expiresInSeconds === 0) throw pinNotFound();
  return { ...content, expiresInSeconds };
}

/** Opens the file's bytes from the owner's Drive. The receiver never sees a Drive link. */
export async function openDownload(rawPin: string): Promise<FileDownload> {
  const file = asFileShare(await findActiveShare(rawPin));

  return withOwnerDrive(file.ownerId, async (token) => {
    const meta = await getSharedFileMeta(token, file.driveFileId);
    if (!meta) return markShareGone(file.id);

    const { exportAsPdf, ...details } = describeDownload(file, meta.mimeType, meta.sizeBytes);
    const stream = await openSharedFileStream(token, file.driveFileId, exportAsPdf);
    if (!stream) return markShareGone(file.id);
    return { ...details, stream };
  });
}
