import { describe, it, expect } from 'vitest';
import { inboxState, markAllRead, loadReadIds, saveReadIds, INBOX_READ_STORAGE_KEY } from './notificationInbox';

const events = [
  { id: 'e1', type: 'CredentialIssued', ledger: 10, timestamp: 1000, summary: 'Issued KYC' },
  { id: 'e2', type: 'CredentialRevoked', ledger: 12, timestamp: 3000, summary: 'Revoked' },
  { id: 'e3', type: 'Reputation', ledger: 11, timestamp: 3000, summary: 'Score up' },
];

describe('notification inbox (#1458)', () => {
  it('sorts newest first and counts unread items', () => {
    const state = inboxState(events, new Set(['e2']));
    expect(state.items.map((i) => i.id)).toEqual(['e2', 'e3', 'e1']);
    expect(state.unreadCount).toBe(2);
    expect(state.items[0].read).toBe(true);
  });

  it('marks every current event as read and keeps unknown ids harmlessly', () => {
    const next = markAllRead(events, new Set(['old-gone']));
    expect(inboxState(events, next).unreadCount).toBe(0);
    expect(next.has('old-gone')).toBe(true);
  });

  it('round-trips read ids and tolerates corrupt storage', () => {
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    saveReadIds(new Set(['e1']), storage);
    expect([...loadReadIds(storage)]).toEqual(['e1']);
    store.set(INBOX_READ_STORAGE_KEY, '{bad');
    expect(loadReadIds(storage).size).toBe(0);
  });
});
