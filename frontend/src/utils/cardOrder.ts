/**
 * Manual ordering for credential cards (#1459).
 *
 * The saved order is a list of ids. Ids that are saved come first, in the saved
 * order. Any other items keep their current order after them, so new credentials
 * still appear. Storage errors (private mode, quota) fall back to the default order.
 */

export const CARD_ORDER_STORAGE_KEY = 'credentialCardOrder';

export function applyCardOrder<T extends { id: string }>(items: T[], savedIds: string[]): T[] {
  const rank = new Map(savedIds.map((id, index) => [id, index]));
  return [...items].sort((a, b) => {
    const ra = rank.get(a.id);
    const rb = rank.get(b.id);
    if (ra === undefined && rb === undefined) return 0;
    if (ra === undefined) return 1;
    if (rb === undefined) return -1;
    return ra - rb;
  });
}

/** New saved order with `fromId` moved to the position of `toId`. Unknown ids leave the order unchanged. */
export function moveCardId(ids: string[], fromId: string, toId: string): string[] {
  const from = ids.indexOf(fromId);
  const to = ids.indexOf(toId);
  if (from === -1 || to === -1 || from === to) return ids;
  const next = [...ids];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

export function loadCardOrder(storage: Pick<Storage, 'getItem'> | undefined = globalThis.localStorage): string[] {
  try {
    const raw = storage?.getItem(CARD_ORDER_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

export function saveCardOrder(ids: string[], storage: Pick<Storage, 'setItem'> | undefined = globalThis.localStorage): void {
  try {
    storage?.setItem(CARD_ORDER_STORAGE_KEY, JSON.stringify(ids));
  } catch {
    // Saving the order is best effort; the in-memory order still applies.
  }
}
