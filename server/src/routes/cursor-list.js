/**
 * Cursor-based pagination for indexer list endpoints (#1562).
 *
 * Cursor = base64url(JSON {c: created_at, i: id}). Records are ordered by the
 * composite key (created_at, id) and a page returns rows strictly after the
 * cursor, so concurrent inserts never cause duplicates or skipped rows that
 * were already visible. offset/limit is still accepted but deprecated.
 */
export const CURSOR_MAX_LIMIT = 100;
export const CURSOR_DEFAULT_LIMIT = 20;

export class InvalidCursorError extends Error {}

export function encodeCursor(createdAt, id) {
  return Buffer.from(JSON.stringify({ c: createdAt, i: id }), 'utf8').toString('base64url');
}

export function decodeCursor(cursor) {
  if (cursor === null || cursor === undefined || cursor === '') return null;
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
  } catch {
    throw new InvalidCursorError('cursor is not valid base64-encoded JSON');
  }
  if (!parsed || typeof parsed !== 'object' || !('c' in parsed) || typeof parsed.i !== 'string') {
    throw new InvalidCursorError('cursor must encode created_at and id');
  }
  return { createdAt: parsed.c, id: parsed.i };
}

const keyOf = (r) => ({ c: String(r.created_at ?? r.createdAt ?? r.issuedAt ?? ''), i: String(r.id ?? r.did ?? '') });
const cmp = (a, b) => (a.c === b.c ? (a.i < b.i ? -1 : a.i > b.i ? 1 : 0) : a.c < b.c ? -1 : 1);

function parseLimit(raw) {
  if (raw === null || raw === undefined || raw === '') return CURSOR_DEFAULT_LIMIT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new InvalidCursorError('limit must be a positive integer');
  return Math.min(n, CURSOR_MAX_LIMIT);
}

/**
 * Paginate `items` using query params. Returns
 * `{ data, next_cursor, has_more, deprecatedOffset }`.
 * Throws InvalidCursorError for malformed cursor/limit/offset.
 */
export function paginateList(items, searchParams) {
  const limit = parseLimit(searchParams.get('limit'));
  const sorted = [...items].sort((a, b) => cmp(keyOf(a), keyOf(b)));
  const rawOffset = searchParams.get('offset');
  const cursor = searchParams.get('cursor');

  let start = 0;
  let deprecatedOffset = false;
  if (cursor) {
    const d = decodeCursor(cursor);
    const k = { c: String(d.createdAt ?? ''), i: d.id };
    start = sorted.findIndex((r) => cmp(keyOf(r), k) > 0);
    if (start === -1) start = sorted.length;
  } else if (rawOffset !== null) {
    const n = Number(rawOffset);
    if (!Number.isInteger(n) || n < 0) throw new InvalidCursorError('offset must be a non-negative integer');
    start = n;
    deprecatedOffset = true;
  }

  const data = sorted.slice(start, start + limit);
  const hasMore = start + limit < sorted.length;
  const last = data[data.length - 1];
  const lastKey = last ? keyOf(last) : null;
  return {
    data,
    has_more: hasMore,
    next_cursor: hasMore && lastKey ? encodeCursor(lastKey.c, lastKey.i) : null,
    deprecatedOffset,
  };
}
