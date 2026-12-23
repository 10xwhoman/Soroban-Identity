import React, { useEffect, useId, useRef, useState } from 'react';
import { useNotificationInbox, type InboxItem } from '../hooks/useNotificationInbox';

export interface NotificationInboxProps {
  className?: string;
}

/**
 * Header bell with an unread count and a dropdown list of attestation and DID
 * notifications (#1458). Opening the list does not mark items read; use the
 * item or "Mark all read".
 */
export default function NotificationInbox({ className }: NotificationInboxProps) {
  const { items, unreadCount, markRead, markAllRead, connected } = useNotificationInbox();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const panelId = useId();

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const label =
    unreadCount > 0 ? `Notifications, ${unreadCount} unread` : 'Notifications';

  return (
    <div ref={rootRef} className={`notification-inbox${className ? ` ${className}` : ''}`}>
      <button
        type="button"
        className="notification-inbox__toggle"
        aria-label={label}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
      >
        <span aria-hidden="true">🔔</span>
        {unreadCount > 0 && (
          <span className="notification-inbox__badge" aria-hidden="true">
            {unreadCount > 99 ? '99+' : unreadCount}
          </span>
        )}
      </button>

      {open && (
        <div id={panelId} className="notification-inbox__panel" role="region" aria-label="Notifications">
          <div className="notification-inbox__header">
            <strong>Notifications</strong>
            <button
              type="button"
              onClick={markAllRead}
              disabled={unreadCount === 0}
            >
              Mark all read
            </button>
          </div>

          {!connected && items.length === 0 && (
            <p className="notification-inbox__empty">Waiting for the event stream…</p>
          )}
          {connected && items.length === 0 && (
            <p className="notification-inbox__empty">No notifications yet.</p>
          )}

          <ul className="notification-inbox__list">
            {items.map((item) => (
              <NotificationRow key={item.id} item={item} onOpen={() => markRead(item.id)} />
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function itemTitle(type: string): string {
  switch (type) {
    case 'CredentialIssued':
      return 'Attestation issued';
    case 'CredentialRevoked':
      return 'Attestation revoked';
    case 'DidUpdated':
      return 'DID updated';
    default:
      return type;
  }
}

function NotificationRow({ item, onOpen }: { item: InboxItem; onOpen: () => void }) {
  return (
    <li className={`notification-inbox__item${item.read ? ' is-read' : ' is-unread'}`}>
      <button type="button" onClick={onOpen}>
        <span className="notification-inbox__title">
          {!item.read && <span className="sr-only">Unread: </span>}
          {itemTitle(item.type)}
        </span>
        <span className="notification-inbox__body">{item.summary}</span>
        <time dateTime={new Date(item.timestamp).toISOString()}>
          {new Date(item.timestamp).toLocaleString()}
        </time>
      </button>
    </li>
  );
}
