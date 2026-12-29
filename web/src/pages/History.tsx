import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router';
import { useAuth } from '../auth/useAuth.ts';
import { formatDuration, useCountdown } from '../hooks/useCountdown.ts';
import { ApiError } from '../lib/api.ts';
import { deleteShare, formatBytes, listHistory, type HistoryItem } from '../lib/shares.ts';

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof ApiError && err.status !== 500 ? err.message : fallback;
}

export default function History() {
  const { refresh } = useAuth();
  const [items, setItems] = useState<HistoryItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const applyFirstPage = useCallback(
    (request: Promise<{ items: HistoryItem[]; nextCursor: string | null }>) => {
      request
        .then((page) => {
          setItems(page.items);
          setNextCursor(page.nextCursor);
        })
        .catch((err: unknown) =>
          setError(errorMessage(err, 'Could not load your history. Please try again.')),
        )
        .finally(() => setLoading(false));
    },
    [],
  );

  useEffect(() => applyFirstPage(listHistory()), [applyFirstPage]);

  function retry() {
    setLoading(true);
    setError(null);
    applyFirstPage(listHistory());
  }

  async function loadMore() {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    setError(null);
    try {
      const page = await listHistory(nextCursor);
      // A share deleted meanwhile can't appear twice: keep the first copy of each id.
      setItems((prev) => [...prev, ...page.items.filter((i) => !prev.some((p) => p.id === i.id))]);
      setNextCursor(page.nextCursor);
    } catch (err) {
      setError(errorMessage(err, 'Could not load more. Please try again.'));
    } finally {
      setLoadingMore(false);
    }
  }

  function handleDeleted(id: string, pendingDriveDelete: boolean) {
    // The server just found Drive disconnected: show the reconnect reminder.
    if (pendingDriveDelete) void refresh();
    setItems((prev) => prev.filter((i) => i.id !== id));
    setNotice(
      pendingDriveDelete
        ? 'Deleted. Your Google Drive is disconnected, so the file will be removed from Drive after you reconnect it.'
        : 'Deleted.',
    );
  }

  return (
    <section>
      <h1>History</h1>
      <p className="muted small">
        Shares sent with “Keep it in my history”. Deleting one stops its PIN and removes the file from your
        Google Drive.
      </p>

      {notice && (
        <p className="alert alert-ok" role="status">
          {notice}
        </p>
      )}
      {error && (
        <p className="alert alert-error" role="alert">
          {error}{' '}
          {items.length === 0 && (
            <button type="button" className="button" onClick={retry}>
              Retry
            </button>
          )}
        </p>
      )}

      {loading ? (
        <p className="muted">Loading…</p>
      ) : items.length === 0 && !error ? (
        <div className="card">
          <p>Nothing here yet.</p>
          <p className="muted small">
            On the <Link to="/">Send</Link> page, choose “Keep it in my history” to keep a share here after
            its PIN expires.
          </p>
        </div>
      ) : (
        <ul className="history-list">
          {items.map((item) => (
            <HistoryRow key={item.id} item={item} onDeleted={handleDeleted} onError={setError} />
          ))}
        </ul>
      )}

      {nextCursor && !loading && (
        <button type="button" className="button" onClick={() => void loadMore()} disabled={loadingMore}>
          {loadingMore ? 'Loading…' : 'Load more'}
        </button>
      )}
    </section>
  );
}

function HistoryRow({
  item,
  onDeleted,
  onError,
}: {
  item: HistoryItem;
  onDeleted: (id: string, pendingDriveDelete: boolean) => void;
  onError: (message: string | null) => void;
}) {
  const secondsLeft = useCountdown(item.pinExpiresAt);
  const pinActive = item.pinActive && secondsLeft > 0;
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);

  async function handleDelete() {
    setDeleting(true);
    onError(null);
    try {
      const result = await deleteShare(item.id);
      onDeleted(item.id, result.status === 'DELETE_FAILED');
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        onDeleted(item.id, false); // Already gone (e.g. deleted from another tab).
        return;
      }
      onError(errorMessage(err, 'Could not delete it. Please try again.'));
      setDeleting(false);
      setConfirming(false);
    }
  }

  return (
    <li className="card history-item">
      <div className="history-main">
        <div className="history-what">
          {item.kind === 'file' ? (
            <>
              <strong className="file-name">{item.fileName}</strong>
              <span className="small muted">File · {formatBytes(item.sizeBytes)}</span>
            </>
          ) : (
            <>
              <span className="history-text">
                {item.textPreview}
                {item.textTruncated && '…'}
              </span>
              <span className="small muted">Text</span>
            </>
          )}
        </div>
        <span className={`badge ${pinActive ? 'badge-active' : 'badge-expired'}`}>
          {pinActive ? `PIN ${item.pin} · ${formatDuration(secondsLeft)}` : 'PIN expired'}
        </span>
      </div>

      <div className="history-footer">
        <span className="small muted">{dateFormat.format(new Date(item.createdAt))}</span>
        {confirming ? (
          <span className="actions" role="group" aria-label="Confirm delete">
            <span className="small">
              {item.kind === 'file' ? 'Delete this file from your Drive?' : 'Delete this text?'}
            </span>
            <button
              type="button"
              className="button button-danger"
              onClick={() => void handleDelete()}
              disabled={deleting}
            >
              {deleting ? 'Deleting…' : 'Delete'}
            </button>
            <button type="button" className="button" onClick={() => setConfirming(false)} disabled={deleting}>
              Cancel
            </button>
          </span>
        ) : (
          <button type="button" className="button" onClick={() => setConfirming(true)}>
            Delete
          </button>
        )}
      </div>
    </li>
  );
}
