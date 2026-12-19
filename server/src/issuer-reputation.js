import path from "node:path";
import fs from "node:fs/promises";
import { writeAtomic, recoverOrphanedFile } from "./storage.js";

const DEFAULT_WEIGHTS = Object.freeze({
  attestationIssued: 2,
  attestationRevoked: -3,
  disputeOpened: -2,
  disputeUpheld: -5,
  disputeRejected: 1,
});

function cleanIssuer(issuer) {
  if (typeof issuer !== "string" || issuer.trim().length === 0 || issuer.length > 256) {
    throw new TypeError("issuer must be a non-empty string of at most 256 characters");
  }
  return issuer.trim();
}

/** Durable, off-chain issuer activity and trust scoring (#1478). */
export class IssuerReputationService {
  constructor({ storePath, weights = {}, clock = () => Date.now() } = {}) {
    this.storePath = storePath
      ? path.resolve(storePath)
      : path.resolve(process.env.DATA_DIR ?? "./data", "issuer-reputation.json");
    this.weights = { ...DEFAULT_WEIGHTS, ...weights };
    this.clock = clock;
    this.records = new Map();
    this.loaded = false;
  }

  async load() {
    if (this.loaded) return;
    this.loaded = true;
    try {
      await recoverOrphanedFile(this.storePath);
      const parsed = JSON.parse(await fs.readFile(this.storePath, "utf8"));
      for (const record of Array.isArray(parsed.issuers) ? parsed.issuers : []) {
        if (record?.issuer) this.records.set(record.issuer, this.#normalise(record));
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  async #persist() {
    await fs.mkdir(path.dirname(this.storePath), { recursive: true });
    await writeAtomic(this.storePath, JSON.stringify({ issuers: [...this.records.values()] }, null, 2));
  }

  #normalise(record) {
    return {
      issuer: record.issuer,
      attestationsIssued: Number(record.attestationsIssued) || 0,
      attestationsRevoked: Number(record.attestationsRevoked) || 0,
      disputesOpened: Number(record.disputesOpened) || 0,
      disputesUpheld: Number(record.disputesUpheld) || 0,
      disputesRejected: Number(record.disputesRejected) || 0,
      lastActivityAt: record.lastActivityAt ?? null,
    };
  }

  async recordActivity(issuer, activity, count = 1) {
    await this.load();
    issuer = cleanIssuer(issuer);
    if (!Object.hasOwn(this.weights, activity)) throw new TypeError(`Unknown issuer activity: ${activity}`);
    const increment = Math.max(1, Math.floor(Number(count) || 1));
    const record = this.records.get(issuer) ?? this.#normalise({ issuer });
    const field = activity === "attestationIssued" ? "attestationsIssued"
      : activity === "attestationRevoked" ? "attestationsRevoked"
      : activity === "disputeOpened" ? "disputesOpened"
      : activity === "disputeUpheld" ? "disputesUpheld" : "disputesRejected";
    record[field] += increment;
    record.lastActivityAt = new Date(this.clock()).toISOString();
    this.records.set(issuer, record);
    await this.#persist();
    return this.getScoreFromRecord(record);
  }

  getScoreFromRecord(record) {
    const score = record.attestationsIssued * this.weights.attestationIssued
      + record.attestationsRevoked * this.weights.attestationRevoked
      + record.disputesOpened * this.weights.disputeOpened
      + record.disputesUpheld * this.weights.disputeUpheld
      + record.disputesRejected * this.weights.disputeRejected;
    return Math.max(0, Math.min(100, Math.round(50 + score)));
  }

  async getScore(issuer) {
    await this.load();
    issuer = cleanIssuer(issuer);
    const record = this.records.get(issuer) ?? this.#normalise({ issuer });
    return { ...record, score: this.getScoreFromRecord(record) };
  }

  async listScores() {
    await this.load();
    return [...this.records.values()]
      .map((record) => ({ ...record, score: this.getScoreFromRecord(record) }))
      .sort((a, b) => b.score - a.score || a.issuer.localeCompare(b.issuer));
  }
}

export { DEFAULT_WEIGHTS };
