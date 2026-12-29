import { useAuth } from '../auth/useAuth.ts';
import type { DriveStatus } from '../auth/AuthContext.ts';

/** "tomorrow" is the usual case; the 24-hour window can also end later today or be over already. */
function expiryMessage(expiresAt: string | null, now = new Date()): string {
  const expires = expiresAt ? new Date(expiresAt) : null;
  if (expires && expires <= now) return 'Your Google Drive connection has probably expired.';
  if (expires && expires.toDateString() === now.toDateString()) {
    return 'Your Google Drive connection expires today.';
  }
  return 'Your Google Drive connection expires tomorrow.';
}

function reminderFor(drive: DriveStatus): { text: string; action: string } | null {
  if (drive.needsReconnect) {
    return {
      text: "Google Drive is disconnected, so your shared files can't be downloaded or deleted.",
      action: 'Reconnect Google Drive',
    };
  }
  if (drive.reconnectSoon) return { text: expiryMessage(drive.expiresAt), action: 'Reconnect now' };
  return null;
}

/** Banner for a signed-in user whose Drive connection is about to end, or already has. */
export default function DriveReminder() {
  const { user } = useAuth();
  const reminder = user && reminderFor(user.drive);
  if (!reminder) return null;

  return (
    <div className="alert alert-warn banner" role="status">
      <span>{reminder.text}</span>
      <a className="button" href="/auth/google/drive">
        {reminder.action}
      </a>
    </div>
  );
}
