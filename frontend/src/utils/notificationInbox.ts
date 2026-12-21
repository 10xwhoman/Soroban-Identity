/**
 * Inbox state for on-chain events (#1458).
 *
 * Read state is a set of event ids saved in localStorage. Unknown ids are ignored, so an
 * old saved list cannot hide new events.
 */
export interface OnChainEvent {
  id: string;
  type: string;
  ledger: number;
  timestamp: number;
  summary: string;
}

export const INBOX_READ_STORAGE_KEY = 'onChainInboxRead';

export function inboxState(events: OnChainEvent[], readIds: ReadonlySet<string>) {
  const items = [...events]
    .sort((a, b) => b.timestamp - a.timestamp || b.ledger - a.ledger)
    .map((e) => ({ ...e, read: readIds.has(e.id) }));
  return { items, unreadCount: items.filter((i) => !i.read).length };
}

export function markAllRead(events: OnChainEvent[], readIds: ReadonlySet<string>): Set<string> {
  const next = new Set(readIds);
  for (const e of events) next.add(e.id);
  return next;
}

export function loadReadIds(storage: Pick<Storage, 'getItem'> | undefined = globalThis.localStorage): Set<string> {
  try {
    const raw = storage?.getItem(INBOX_READ_STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []);
  } catch {
    return new Set();
  }
}

export function saveReadIds(ids: ReadonlySet<string>, storage: Pick<Storage, 'setItem'> | undefined = globalThis.localStorage): void {
  try {
    storage?.setItem(INBOX_READ_STORAGE_KEY, JSON.stringify([...ids]));
  } catch {
    // Best effort.
  }
}
