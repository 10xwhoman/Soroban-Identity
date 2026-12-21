import { createElement, lazy, type ComponentType, type LazyExoticComponent } from "react";

type Loader<P> = () => Promise<{ default: ComponentType<P> }>;

export type PreloadableComponent<P> = ComponentType<P> & {
  /** Starts fetching the chunk; resolves once the module is loaded. */
  preload: () => Promise<{ default: ComponentType<P> }>;
};

const CHUNK_ERROR_PATTERN =
  /Loading chunk [\w-]+ failed|Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module/i;

export function isChunkLoadError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "ChunkLoadError" || CHUNK_ERROR_PATTERN.test(error.message);
}

async function withRetry<T>(fn: () => Promise<T>, retries: number, delayMs: number): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (retries <= 0 || !isChunkLoadError(err)) throw err;
    await new Promise((r) => setTimeout(r, delayMs));
    return withRetry(fn, retries - 1, delayMs * 2);
  }
}

/**
 * React.lazy with:
 *  - `preload()` so routes can be fetched on idle / hover;
 *  - no Suspense fallback once a chunk is already loaded (renders the module
 *    directly instead of going through the lazy wrapper);
 *  - automatic retry of transient chunk failures, and a fresh lazy wrapper
 *    after a hard failure so an error boundary "Retry" can re-fetch.
 */
export function lazyWithPreload<P extends object>(
  factory: Loader<P>,
  { retries = 2, retryDelayMs = 500 } = {},
): PreloadableComponent<P> {
  let loaded: ComponentType<P> | null = null;
  let pending: Promise<{ default: ComponentType<P> }> | null = null;

  const load = () => {
    pending ??= withRetry(factory, retries, retryDelayMs).then(
      (mod) => {
        loaded = mod.default;
        return mod;
      },
      (err) => {
        pending = null;
        LazyComponent = lazy(load);
        throw err;
      },
    );
    return pending;
  };

  let LazyComponent: LazyExoticComponent<ComponentType<P>> = lazy(load);

  const Preloadable = ((props: P) =>
    createElement((loaded ?? LazyComponent) as ComponentType<P>, props)) as PreloadableComponent<P>;
  Preloadable.preload = load;
  return Preloadable;
}

/** Runs `cb` when the browser is idle (falls back to a timeout). */
export function onIdle(cb: () => void, timeout = 2000): () => void {
  const w = window as Window & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    cancelIdleCallback?: (id: number) => void;
  };
  if (typeof w.requestIdleCallback === "function") {
    const id = w.requestIdleCallback(cb, { timeout });
    return () => w.cancelIdleCallback?.(id);
  }
  const id = window.setTimeout(cb, 1);
  return () => window.clearTimeout(id);
}
