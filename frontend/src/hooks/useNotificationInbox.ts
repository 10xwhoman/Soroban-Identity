import { useCallback, useMemo, useState } from 'react';
import { useContractEvents } from './useContractEvents';
import { toOnChainInboxEvents } from '../utils/onChainInboxEvents';
import {
  inboxState,
  loadReadIds,
  markAllRead as markAllReadIds,
  saveReadIds,
  type OnChainEvent,
} from '../utils/notificationInbox';

export interface InboxItem extends OnChainEvent {
  read: boolean;
}

export interface NotificationInbox {
  items: InboxItem[];
  unreadCount: number;
  markRead: (id: string) => void;
  markAllRead: () => void;
  connected: boolean;
  error: string | null;
}

/**
 * Inbox fed by the contract event stream (#1458). Read state is persisted with the
 * helpers in utils/notificationInbox, so it survives reloads on this device.
 */
export function useNotificationInbox(): NotificationInbox {
  const { events, connected, error } = useContractEvents();
  const [readIds, setReadIds] = useState<Set<string>>(() => loadReadIds());

  const onChainEvents = useMemo(() => toOnChainInboxEvents(events), [events]);
  const state = useMemo(() => inboxState(onChainEvents, readIds), [onChainEvents, readIds]);

  const markRead = useCallback((id: string) => {
    setReadIds((prev) => {
      if (prev.has(id)) return prev;
      const next = new Set(prev).add(id);
      saveReadIds(next);
      return next;
    });
  }, []);

  const markAllRead = useCallback(() => {
    setReadIds((prev) => {
      const next = markAllReadIds(onChainEvents, prev);
      saveReadIds(next);
      return next;
    });
  }, [onChainEvents]);

  return { items: state.items, unreadCount: state.unreadCount, markRead, markAllRead, connected, error };
}
