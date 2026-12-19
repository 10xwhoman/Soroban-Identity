/**
 * Geographic redundancy for the indexer service (#1488).
 *
 * Deployment model: the indexer runs in two AWS regions, active-passive.
 * The primary region indexes; the passive region runs the same binary with
 * INDEXER_ROLE=passive and does NOT poll/write while the primary is healthy
 * (two writers would race on the shared cursor/event tables). Route53
 * health checks drive DNS-based switchover of the public indexer hostname
 * (see infra/terraform/modules/indexer-failover), and this monitor is the
 * in-process half: a passive instance probes the primary's /health endpoint
 * and only promotes itself to active after a configurable number of
 * consecutive failures, so a single blip never causes split-brain indexing.
 * When the primary recovers for a configurable number of consecutive
 * checks, the promoted instance demotes itself back to passive.
 *
 * Roles:
 * - "standalone" (default): single-region deployment, indexer always active.
 * - "primary": active region, indexer always active.
 * - "passive": standby region, indexer active only while promoted.
 */

export const INDEXER_ROLES = ["standalone", "primary", "passive"];

export function normalizeIndexerRole(value) {
  const role = String(value ?? "").trim().toLowerCase();
  return INDEXER_ROLES.includes(role) ? role : "standalone";
}

/** Whether the indexer may poll/write immediately at boot for this role. */
export function indexerActiveAtBoot(role) {
  return normalizeIndexerRole(role) !== "passive";
}

export class IndexerFailoverMonitor {
  /**
   * @param {object} config - loadConfig() output (indexer* fields).
   * @param {object} [deps]
   * @param {Function} [deps.fetchImpl] - fetch-compatible probe function.
   * @param {Function} [deps.onPromote] - called once when passive -> active.
   * @param {Function} [deps.onDemote] - called once when active -> passive.
   * @param {object} [deps.logger]
   */
  constructor(config, { fetchImpl = fetch, onPromote, onDemote, logger = console } = {}) {
    this.role = normalizeIndexerRole(config.indexerRole);
    this.region = config.indexerRegion ?? "";
    this.primaryRegion = config.indexerPrimaryRegion ?? "";
    this.secondaryRegion = config.indexerSecondaryRegion ?? "";
    this.primaryHealthUrl = config.indexerPrimaryHealthUrl ?? "";
    this.failureThreshold = Math.max(1, config.indexerFailoverFailureThreshold ?? 3);
    this.recoveryThreshold = Math.max(1, config.indexerFailoverRecoveryThreshold ?? 2);
    this.checkIntervalMs = config.indexerFailoverCheckIntervalMs ?? 30_000;
    this.checkTimeoutMs = config.indexerFailoverCheckTimeoutMs ?? 5_000;
    this.fetchImpl = fetchImpl;
    this.onPromote = onPromote;
    this.onDemote = onDemote;
    this.logger = logger;

    this.promoted = false;
    this.consecutiveFailures = 0;
    this.consecutiveSuccesses = 0;
    this.timer = null;
    this.checking = false;
  }

  /** Only a passive instance with a primary health URL needs monitoring. */
  get enabled() {
    return this.role === "passive" && Boolean(this.primaryHealthUrl);
  }

  get active() {
    return indexerActiveAtBoot(this.role) || this.promoted;
  }

  status() {
    return {
      role: this.role,
      region: this.region,
      primaryRegion: this.primaryRegion,
      secondaryRegion: this.secondaryRegion,
      active: this.active,
      promoted: this.promoted,
      consecutiveFailures: this.consecutiveFailures,
      consecutiveSuccesses: this.consecutiveSuccesses,
      failureThreshold: this.failureThreshold,
      recoveryThreshold: this.recoveryThreshold,
    };
  }

  async probePrimary() {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.checkTimeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    try {
      const response = await this.fetchImpl(this.primaryHealthUrl, {
        method: "GET",
        signal: controller.signal,
      });
      return Boolean(response?.ok);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Run one health check and apply the promotion/demotion state machine.
   * Returns the status after the check. Safe to call directly in tests.
   */
  async checkOnce() {
    if (!this.enabled || this.checking) return this.status();
    this.checking = true;
    try {
      const healthy = await this.probePrimary();
      if (healthy) {
        this.consecutiveSuccesses += 1;
        this.consecutiveFailures = 0;
        if (this.promoted && this.consecutiveSuccesses >= this.recoveryThreshold) {
          this.promoted = false;
          this.consecutiveSuccesses = 0;
          this.logger.info(
            { region: this.region, primaryRegion: this.primaryRegion },
            "Primary indexer recovered; demoting this instance back to passive",
          );
          await this.onDemote?.(this.status());
        }
      } else {
        this.consecutiveFailures += 1;
        this.consecutiveSuccesses = 0;
        if (!this.promoted && this.consecutiveFailures >= this.failureThreshold) {
          this.promoted = true;
          this.consecutiveFailures = 0;
          this.logger.warn(
            { region: this.region, primaryRegion: this.primaryRegion },
            "Primary indexer unreachable; promoting passive indexer to active (DNS failover should follow via Route53 health checks)",
          );
          await this.onPromote?.(this.status());
        }
      }
      return this.status();
    } finally {
      this.checking = false;
    }
  }

  start() {
    if (!this.enabled || this.timer) return false;
    this.timer = setInterval(() => {
      this.checkOnce().catch((error) =>
        this.logger.error({ error: error.message }, "Indexer failover check failed"),
      );
    }, this.checkIntervalMs);
    if (typeof this.timer.unref === "function") this.timer.unref();
    return true;
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
