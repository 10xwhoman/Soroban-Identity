/**
 * Privacy-first analytics (Plausible, cookie-free).
 *
 * - Enabled only when VITE_PLAUSIBLE_DOMAIN is set and the user has not
 *   opted out in Privacy Settings.
 * - Loads Plausible's *manual* script so we control every page view and can
 *   scrub identifiers (DIDs, Stellar addresses, credential ids) from URLs.
 * - Every call is a no-op if the script is blocked (uBlock etc.) — nothing
 *   here throws.
 */
import {
  ANALYTICS_OPTOUT_KEY,
  isAnalyticsOptedOut,
  setAnalyticsOptedOut,
  migrateAnalyticsOptOut,
} from "../export/analytics";

export { ANALYTICS_OPTOUT_KEY, migrateAnalyticsOptOut };

export type AnalyticsEvent = "Wallet Connect" | "Identity Create" | "Attestation View";
type Props = Record<string, string | number | boolean>;

type PlausibleFn = ((event: string, options?: { u?: string; props?: Props }) => void) & {
  q?: unknown[];
};

declare global {
  interface Window {
    plausible?: PlausibleFn;
  }
}

const SCRIPT_ID = "plausible-analytics";
const DOMAIN: string | undefined = import.meta.env.VITE_PLAUSIBLE_DOMAIN;
const SCRIPT_SRC: string =
  import.meta.env.VITE_PLAUSIBLE_SRC ?? "https://plausible.io/js/script.manual.js";

// Stellar account / contract ids (G…/C…/M…, 56+ chars), did:stellar:…, long hex ids.
const STELLAR_KEY = /\b[GCM][A-Z2-7]{55,68}\b/g;
const DID = /did:[a-z0-9]+:[A-Za-z0-9._:%-]+/gi;
const HEX_ID = /\b[0-9a-f]{32,}\b/gi;

export function redact(value: string): string {
  return value.replace(DID, "[did]").replace(STELLAR_KEY, "[address]").replace(HEX_ID, "[id]");
}

/** Removes anything that could identify a user from a URL (path ids, query, hash). */
export function sanitizeUrl(href: string): string {
  try {
    const url = new URL(href, window.location.origin);
    const path = url.pathname
      .split("/")
      .map((seg) => {
        const decoded = decodeURIComponent(seg);
        return redact(decoded) !== decoded ? ":id" : seg;
      })
      .join("/");
    return `${url.origin}${path}`;
  } catch {
    return window.location.origin;
  }
}

function sanitizeProps(props?: Props): Props | undefined {
  if (!props) return undefined;
  const out: Props = {};
  for (const [k, v] of Object.entries(props)) {
    out[k] = typeof v === "string" ? redact(v) : v;
  }
  return out;
}

export function getAnalyticsOptOut(): boolean {
  return isAnalyticsOptedOut();
}

export function isAnalyticsEnabled(): boolean {
  return Boolean(DOMAIN) && !isAnalyticsOptedOut();
}

/** Persist opt-out; takes effect immediately (no reload needed). */
export function setAnalyticsOptOut(optedOut: boolean): void {
  setAnalyticsOptedOut(optedOut);
  if (optedOut) {
    document.getElementById(SCRIPT_ID)?.remove();
    // Replace with a no-op so queued/late calls from the script go nowhere.
    window.plausible = undefined;
  } else {
    initAnalytics();
  }
}

function send(event: string, options?: { u?: string; props?: Props }): void {
  if (!isAnalyticsEnabled()) return;
  try {
    const fn = window.plausible;
    if (typeof fn === "function") fn(event, options);
  } catch {
    /* analytics must never break the app */
  }
}

export function trackPageview(href: string = window.location.href): void {
  send("pageview", { u: sanitizeUrl(href) });
}

export function trackEvent(name: AnalyticsEvent, props?: Props): void {
  send(name, { u: sanitizeUrl(window.location.href), props: sanitizeProps(props) });
}

/**
 * In-app "routes" that don't change the URL (the tab panels) are reported as
 * virtual page views, e.g. `/credentials`.
 */
export function trackVirtualPage(path: string): void {
  const clean = `/${path.replace(/^\/+/, "")}`;
  send("pageview", { u: sanitizeUrl(`${window.location.origin}${clean}`) });
}

let historyPatched = false;
let lastTrackedPath: string | null = null;

function onRouteChange(): void {
  const path = window.location.pathname;
  if (path === lastTrackedPath) return;
  lastTrackedPath = path;
  trackPageview();
}

function patchHistory(): void {
  if (historyPatched) return;
  historyPatched = true;
  for (const method of ["pushState", "replaceState"] as const) {
    const original = history[method].bind(history);
    history[method] = ((...args: Parameters<History["pushState"]>) => {
      original(...args);
      onRouteChange();
    }) as History[typeof method];
  }
  window.addEventListener("popstate", onRouteChange);
}

/**
 * Injects the Plausible script (cookie-free) and starts automatic page-view
 * tracking on route changes. Safe to call multiple times.
 */
export function initAnalytics(): void {
  if (typeof window === "undefined" || !isAnalyticsEnabled()) return;

  // Queue stub so calls made before the script loads are not lost; if the
  // script is blocked the stub simply collects and nothing is ever sent.
  if (typeof window.plausible !== "function") {
    const stub: PlausibleFn = (...args: unknown[]) => {
      (stub.q = stub.q || []).push(args);
    };
    window.plausible = stub;
  }

  if (!document.getElementById(SCRIPT_ID)) {
    const script = document.createElement("script");
    script.id = SCRIPT_ID;
    script.defer = true;
    script.src = SCRIPT_SRC;
    script.dataset.domain = DOMAIN as string;
    script.onerror = () => {
      /* blocked by an ad-blocker or offline — stay silent */
    };
    document.head.appendChild(script);
  }

  patchHistory();
  lastTrackedPath = null;
  onRouteChange();
}
