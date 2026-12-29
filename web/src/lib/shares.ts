import { apiFetch } from './api.ts';
import type { UploadTarget } from './driveUpload.ts';

/** Mirrors the server (MAX_TEXT_KB, MAX_FILE_SIZE_MB, PIN_TTL_OPTIONS_MINUTES); the server is the source of truth. */
export const MAX_TEXT_BYTES = 100 * 1024;
export const MAX_FILE_BYTES = 100 * 1024 * 1024;
export const TTL_OPTIONS_MINUTES = [1, 2, 5, 10, 15] as const;
export const DEFAULT_TTL_MINUTES = 10;

export const PIN_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const PIN_LENGTH = 6;

export type ShareMode = 'TEMP' | 'HISTORY';
export type ShareKind = 'text' | 'file';

export interface CreatedShare {
  id: string;
  pin: string;
  pinExpiresAt: string;
}

export type ReceivedShare = { expiresInSeconds: number } & (
  | { kind: 'text'; text: string }
  | { kind: 'file'; fileName: string; mimeType: string; sizeBytes: number | null }
);

export function textByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** Keeps only characters that can appear in a PIN, uppercased. */
export function cleanPinInput(raw: string): string {
  return [...raw.toUpperCase()]
    .filter((ch) => PIN_ALPHABET.includes(ch))
    .join('')
    .slice(0, PIN_LENGTH);
}

export function createTextShare(input: { text: string; mode: ShareMode; ttlMinutes: number }) {
  return apiFetch<CreatedShare>('/api/shares', {
    method: 'POST',
    body: JSON.stringify({ kind: 'text', ...input }),
  });
}

export function createFileShare(input: { driveFileId: string; mode: ShareMode; ttlMinutes: number }) {
  return apiFetch<CreatedShare>('/api/shares', {
    method: 'POST',
    body: JSON.stringify({ kind: 'file', ...input }),
  });
}

/** Short-lived access token + app folder id for a direct upload to the user's Drive. */
export function getUploadTarget() {
  return apiFetch<UploadTarget>('/api/drive/token');
}

/** 1536 → "1.5 KB", 5242880 → "5.0 MB". */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

export function receiveShare(pin: string) {
  return apiFetch<ReceivedShare>(`/api/receive/${encodeURIComponent(pin)}`);
}

/** Streamed through our server with the sender's token; the receiver never gets a Drive link. */
export function downloadUrl(pin: string): string {
  return `/api/receive/${encodeURIComponent(pin)}/download`;
}

export type HistoryItem = {
  id: string;
  pin: string;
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

export function listHistory(cursor?: string | null) {
  const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
  return apiFetch<HistoryPage>(`/api/shares${query}`);
}

/** DELETE_FAILED: the share is gone, but its Drive file waits until Drive is reconnected. */
export function deleteShare(id: string) {
  return apiFetch<{ id: string; status: 'DELETED' | 'DELETE_FAILED' }>(
    `/api/shares/${encodeURIComponent(id)}`,
    {
      method: 'DELETE',
    },
  );
}
