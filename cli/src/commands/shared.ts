import { readFileSync } from 'node:fs';
import { loadConfig, type CliConfig } from '../config';

export interface GlobalOptions {
  config?: string;
  json?: boolean;
  quiet?: boolean;
  input?: boolean;
  network?: string;
  rpcUrl?: string;
}

/** Load config and apply per-invocation `--network` / `--rpc-url` overrides. */
export function effectiveConfig(globals: GlobalOptions): CliConfig {
  const overrides: CliConfig = {};
  if (globals.network) overrides.network = globals.network as CliConfig['network'];
  if (globals.rpcUrl) overrides.rpcUrl = globals.rpcUrl;
  return loadConfig(globals.config, overrides).config;
}

/** Collect repeatable `--claim key=value` flags. */
export function collectClaim(value: string, previous: Record<string, string> = {}): Record<string, string> {
  const idx = value.indexOf('=');
  if (idx <= 0) throw new Error(`Invalid claim "${value}". Expected key=value.`);
  return { ...previous, [value.slice(0, idx)]: value.slice(idx + 1) };
}

/** Collect repeatable `--meta key=value` flags. */
export const collectMeta = collectClaim;

export function readJsonObject(path: string): Record<string, string> {
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${path} must contain a JSON object`);
  }
  return Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, String(v)]));
}

/**
 * Parse an expiry into Unix seconds. Accepts `0`/`never`, a Unix timestamp,
 * an ISO-8601 date, or a relative duration like `30d`, `12h`, `90m`.
 */
export function parseExpiry(value: string | undefined): number {
  if (!value || value === '0' || value === 'never') return 0;
  const rel = /^\+?(\d+)([dhm])$/.exec(value);
  if (rel) {
    const unit = { d: 86_400, h: 3_600, m: 60 }[rel[2] as 'd' | 'h' | 'm'];
    return Math.floor(Date.now() / 1000) + Number(rel[1]) * unit;
  }
  if (/^\d+$/.test(value)) return Number(value);
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new Error(`Invalid expiry "${value}". Use 30d, an ISO date, or a Unix timestamp.`);
  return Math.floor(ms / 1000);
}

/** Default number of ledger keys requested per `getLedgerEntries` call. */
export const LEDGER_ENTRY_BATCH_SIZE = 100;

/** Default per-batch timeout for `getLedgerEntries` (ms). */
export const LEDGER_ENTRY_BATCH_TIMEOUT_MS = 30_000;

/** Default number of retry attempts per batch after the first failure. */
export const LEDGER_ENTRY_BATCH_RETRIES = 2;

/** Progress output is only emitted once a snapshot has been running this long (ms). */
export const PROGRESS_DELAY_MS = 5_000;

export interface LedgerEntryResult {
  key: string;
  xdr?: string;
  lastModifiedLedgerSeq?: number;
  liveUntilLedgerSeq?: number;
  [k: string]: unknown;
}

export interface ChunkedFetchOptions {
  /** Keys to fetch (e.g. base64-encoded ledger keys). */
  keys: string[];
  /** Performs a single `getLedgerEntries` call for the given batch of keys. */
  fetchBatch: (batch: string[]) => Promise<LedgerEntryResult[]>;
  /** Number of keys per batch. Defaults to 100. */
  batchSize?: number;
  /** Per-batch timeout in milliseconds. Defaults to 30s. */
  timeoutMs?: number;
  /** Retry attempts per batch after the first failure. Defaults to 2. */
  retries?: number;
  /** Delay between retries in milliseconds. Defaults to 250ms. */
  retryDelayMs?: number;
  /** Suppress progress output. */
  quiet?: boolean;
  /** Stream progress output is written to. Defaults to stderr. */
  progressStream?: { write(chunk: string): unknown };
  /** Override the progress delay (ms). Defaults to 5s. */
  progressDelayMs?: number;
  /** Override the clock (ms since epoch) for testing. */
  now?: () => number;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Fetch ledger entries in chunks, avoiding the RPC server's 200-entry limit.
 * Each batch is issued as its own `getLedgerEntries` call with timeout and
 * retry handling; results are aggregated in key order.
 *
 * Progress lines (e.g. `Fetching entries 100/450`) are emitted to stderr only
 * once the overall fetch has been running longer than `progressDelayMs`.
 */
export async function fetchLedgerEntriesChunked(options: ChunkedFetchOptions): Promise<LedgerEntryResult[]> {
  const {
    keys,
    fetchBatch,
    batchSize = LEDGER_ENTRY_BATCH_SIZE,
    timeoutMs = LEDGER_ENTRY_BATCH_TIMEOUT_MS,
    retries = LEDGER_ENTRY_BATCH_RETRIES,
    retryDelayMs = 250,
    quiet = false,
    progressStream = process.stderr,
    progressDelayMs = PROGRESS_DELAY_MS,
    now = () => Date.now(),
  } = options;

  if (!Number.isInteger(batchSize) || batchSize <= 0) {
    throw new Error(`batchSize must be a positive integer, got ${batchSize}`);
  }
  if (!Number.isInteger(retries) || retries < 0) {
    throw new Error(`retries must be a non-negative integer, got ${retries}`);
  }

  const total = keys.length;
  if (total === 0) return [];

  const startedAt = now();
  let progressShown = false;
  const emitProgress = (fetched: number) => {
    if (quiet) return;
    if (!progressShown && now() - startedAt < progressDelayMs) return;
    progressShown = true;
    progressStream.write(`Fetching entries ${fetched}/${total}\n`);
  };

  const results: LedgerEntryResult[] = [];
  let fetched = 0;

  for (let offset = 0; offset < total; offset += batchSize) {
    const batch = keys.slice(offset, offset + batchSize);
    let attempt = 0;
    for (;;) {
      try {
        const batchResults = await withTimeout(
          fetchBatch(batch),
          timeoutMs,
          `getLedgerEntries batch ${offset + 1}-${offset + batch.length}`,
        );
        results.push(...batchResults);
        break;
      } catch (err) {
        if (attempt >= retries) throw err;
        attempt += 1;
        await sleep(retryDelayMs * attempt);
      }
    }
    fetched += batch.length;
    emitProgress(fetched);
  }

  return results;
}
