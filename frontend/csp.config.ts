/**
 * Content Security Policy for the frontend (#754).
 *
 * Kept in one module because the policy has to be applied in three different
 * places — the Vite dev server, `vite preview`, and whatever static host
 * serves `dist/` in production — and three hand-maintained copies drift.
 *
 * ## Why development and production differ
 *
 * Vite's dev server rewrites modules on the fly and injects an inline
 * bootstrap script, so development genuinely requires `'unsafe-inline'` and
 * `'unsafe-eval'`. Production does not: the build emits external bundles, so
 * `script-src 'self'` is enough. Shipping the dev policy to production is the
 * usual way a CSP ends up providing no protection at all, so the two are
 * derived separately here rather than sharing one permissive baseline.
 *
 * ## Nonces
 *
 * A static SPA has no server to mint a per-response nonce, which is why the
 * production policy relies on `'self'` and external bundles instead. The API
 * server issues real nonces for the one page it renders itself — see
 * `server/src/security-headers.js`.
 */

/** Soroban RPC endpoints the app is allowed to talk to. */
export const ALLOWED_RPC_ORIGINS = [
  "https://soroban-testnet.stellar.org",
  "https://soroban-mainnet.stellar.org",
  "https://soroban-testnet-backup.stellar.org",
  "https://soroban-mainnet-backup.stellar.org",
];

/** WalletConnect's relay, required for wallet pairing. */
export const WALLET_CONNECT_ORIGINS = ["wss://relay.walletconnect.com"];

/**
 * XLM/USD price feeds used by the fee estimator, and Plausible's event API.
 * When enabling Plausible from plausible.io, also pass
 * `extraScriptSrc: ["https://plausible.io"]` (or self-host the script).
 */
export const PRICE_FEED_ORIGINS = ["https://api.coingecko.com", "https://api.stellar.expert"];
export const ANALYTICS_ORIGINS = ["https://plausible.io"];

export interface CspOptions {
  /** `development` relaxes script-src for Vite's dev server. */
  mode: "development" | "production";
  /** Where violations are posted, e.g. `https://api.example.org/csp-report`. */
  reportUri?: string;
  /** Extra origins the deployment needs, beyond the defaults above. */
  extraConnectSrc?: string[];
  extraScriptSrc?: string[];
  extraStyleSrc?: string[];
  extraImgSrc?: string[];
  extraFontSrc?: string[];
  /**
   * Dedicated badge subdomain, e.g. `https://badge.example.org`. The badge
   * document is meant to be framed by arbitrary third-party sites, so it gets
   * its own permissive framing policy instead of the app's `frame-ancestors
   * 'none'` (#1510).
   */
  badgeOrigin?: string;
  /** Hostname of the badge subdomain, e.g. `badge.example.org`. */
  badgeHost?: string;
  /** Path prefix the badge is served from on the badge host. Defaults to `/*`. */
  badgePath?: string;
}

function unique(sources: string[]): string[] {
  return [...new Set(sources)];
}

/**
 * Build the policy string.
 *
 * @example
 * buildFrontendCsp({ mode: "production", reportUri: "https://api.example.org/csp-report" })
 */
export function buildFrontendCsp(options: CspOptions): string {
  const isDev = options.mode === "development";

  const scriptSrc = unique([
    "'self'",
    // Required by Vite's dev server only — never emitted for production.
    ...(isDev ? ["'unsafe-inline'", "'unsafe-eval'"] : []),
    ...(options.extraScriptSrc ?? []),
  ]);

  const directives: Record<string, string[]> = {
    "default-src": ["'self'"],
    "script-src": scriptSrc,
    // Styled-component and CSS-in-JS libraries inject <style> at runtime, so
    // style-src keeps 'unsafe-inline'. It is far less dangerous than the
    // script-src equivalent: injected CSS cannot execute.
    "style-src": unique(["'self'", "'unsafe-inline'", ...(options.extraStyleSrc ?? [])]),
    "connect-src": unique([
      "'self'",
      ...ALLOWED_RPC_ORIGINS,
      ...WALLET_CONNECT_ORIGINS,
      ...PRICE_FEED_ORIGINS,
      ...ANALYTICS_ORIGINS,
      ...(options.extraConnectSrc ?? []),
    ]),
    // data: is needed for the inline SVG favicon.
    "img-src": unique(["'self'", "data:", ...(options.extraImgSrc ?? [])]),
    "font-src": unique(["'self'", ...(options.extraFontSrc ?? [])]),
    "object-src": ["'none'"],
    "base-uri": ["'self'"],
    "form-action": ["'self'"],
    "frame-ancestors": ["'none'"],
  };

  const parts = Object.entries(directives).map(([name, sources]) => `${name} ${sources.join(" ")}`);

  if (!isDev) {
    parts.push("upgrade-insecure-requests");
  }

  if (options.reportUri) {
    parts.push(`report-uri ${options.reportUri}`);
  }

  return parts.join("; ");
}

/**
 * The full header set, keyed by header name.
 *
 * @param options.reportOnly - Report violations without blocking them. Use
 *   this until the reports come back clean; an enforced policy that is even
 *   slightly too tight breaks the app for every visitor at once.
 */
export function buildSecurityHeaders(
  options: CspOptions & { reportOnly?: boolean }
): Record<string, string> {
  const policy = buildFrontendCsp(options);

  const cspHeader = options.reportOnly
    ? "Content-Security-Policy-Report-Only"
    : "Content-Security-Policy";

  const headers: Record<string, string> = {
    [cspHeader]: policy,
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  };

  if (options.mode === "production") {
    headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains";
  }

  return headers;
}

/**
 * Build the CSP for the dedicated badge subdomain (#1510).
 *
 * The badge is an embeddable iframe, so it must be frameable by any site.
 * Everything else stays locked down: the badge only needs its own scripts,
 * styles and the RPC endpoints it queries.
 */
export function buildBadgeCsp(options: CspOptions): string {
  const isDev = options.mode === "development";

  const directives: Record<string, string[]> = {
    "default-src": ["'self'"],
    "script-src": unique([
      "'self'",
      ...(isDev ? ["'unsafe-inline'", "'unsafe-eval'"] : []),
      ...(options.extraScriptSrc ?? []),
    ]),
    "style-src": unique(["'self'", "'unsafe-inline'", ...(options.extraStyleSrc ?? [])]),
    "connect-src": unique([
      "'self'",
      ...ALLOWED_RPC_ORIGINS,
      ...WALLET_CONNECT_ORIGINS,
      ...(options.extraConnectSrc ?? []),
    ]),
    "img-src": unique(["'self'", "data:", ...(options.extraImgSrc ?? [])]),
    "font-src": unique(["'self'", ...(options.extraFontSrc ?? [])]),
    "object-src": ["'none'"],
    "base-uri": ["'self'"],
    "form-action": ["'self'"],
    // The whole point of the badge subdomain: any site may frame it.
    "frame-ancestors": ["*"],
  };

  const parts = Object.entries(directives).map(([name, sources]) => `${name} ${sources.join(" ")}`);

  if (!isDev) {
    parts.push("upgrade-insecure-requests");
  }

  if (options.reportUri) {
    parts.push(`report-uri ${options.reportUri}`);
  }

  return parts.join("; ");
}

/**
 * Header set for the badge subdomain. Deliberately omits
 * `X-Frame-Options: DENY`, which would block the iframe regardless of CSP.
 */
export function buildBadgeSecurityHeaders(
  options: CspOptions & { reportOnly?: boolean }
): Record<string, string> {
  const policy = buildBadgeCsp(options);

  const cspHeader = options.reportOnly
    ? "Content-Security-Policy-Report-Only"
    : "Content-Security-Policy";

  const headers: Record<string, string> = {
    [cspHeader]: policy,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  };

  if (options.mode === "production") {
    headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains";
  }

  return headers;
}

/** Resolve the badge host from either `badgeHost` or `badgeOrigin`. */
function resolveBadgeHost(options: CspOptions): string | undefined {
  if (options.badgeHost) return options.badgeHost;
  if (!options.badgeOrigin) return undefined;
  try {
    return new URL(options.badgeOrigin).host;
  } catch {
    return options.badgeOrigin.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  }
}

/**
 * Render the badge subdomain's `_headers` block. Returns an empty string when
 * no badge host is configured.
 */
export function renderBadgeHeadersFile(options: CspOptions & { reportOnly?: boolean }): string {
  const host = resolveBadgeHost(options);
  if (!host) return "";

  const headers = buildBadgeSecurityHeaders(options);
  const lines = Object.entries(headers).map(([name, value]) => `  ${name}: ${value}`);
  const path = options.badgePath ?? "/*";

  return `https://${host}${path}\n${lines.join("\n")}\n`;
}

/**
 * Render the header set in the `_headers` format understood by Netlify and
 * Cloudflare Pages.
 *
 * A static host applies nothing by default, so a production CSP only exists
 * if the build emits it. Writing this file during the build means the policy
 * ships with the bundle instead of living in a dashboard someone has to
 * remember to update.
 */
export function renderHeadersFile(options: CspOptions & { reportOnly?: boolean }): string {
  const headers = buildSecurityHeaders(options);
  const lines = Object.entries(headers).map(([name, value]) => `  ${name}: ${value}`);

  const badgeBlock = renderBadgeHeadersFile(options);
  const badgeSection = badgeBlock ? `\n${badgeBlock}` : "";

  return `/*\n${lines.join("\n")}\n\n/assets/*\n  Cache-Control: public, max-age=31536000, immutable\n\n/*.{js,css,woff2,wasm,png,jpg,jpeg,gif,svg,webp,ico}\n  Cache-Control: public, max-age=31536000, immutable\n\n/\n  Cache-Control: public, max-age=0, must-revalidate\n${badgeSection}`;
}

/** Minimal shape of the Rollup plugin context this plugin relies on. */
interface EmitFileContext {
  emitFile(file: { type: "asset"; fileName: string; source: string }): void;
}

/**
 * Vite plugin that writes the production `_headers` file into the build
 * output.
 *
 * A static host applies no headers of its own, so the production CSP only
 * exists if the build emits it. Keeping it here rather than in a hosting
 * dashboard means the policy is versioned with the code that depends on it.
 */
export function emitSecurityHeaders(options: {
  reportUri?: string;
  reportOnly?: boolean;
  badgeOrigin?: string;
  badgeHost?: string;
  badgePath?: string;
}) {
  return {
    name: "emit-security-headers",
    apply: "build" as const,
    generateBundle(this: EmitFileContext) {
      this.emitFile({
        type: "asset",
        fileName: "_headers",
        source: renderHeadersFile({
          mode: "production",
          reportUri: options.reportUri,
          reportOnly: options.reportOnly,
          badgeOrigin: options.badgeOrigin,
          badgeHost: options.badgeHost,
          badgePath: options.badgePath,
        }),
      });
    },
  };
}
