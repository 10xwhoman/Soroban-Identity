import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Claim dispute review queue (#1489).
 *
 * A dispute is raised against an attestation and enters the arbitrator
 * review queue as `pending_review`. An arbitrator resolves it as `upheld`
 * or `rejected`. Records persist to a JSON store (DISPUTE_STORE_PATH, or
 * <DATA_DIR>/disputes.json), mirroring the attestation index pattern.
 * The on-chain counterpart is `raise_attestation_dispute` /
 * `resolve_attestation_dispute` in the credential-manager contract.
 */

export class DisputeError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function storePath() {
  return path.resolve(
    process.env.DISPUTE_STORE_PATH
      ?? path.join(process.env.DATA_DIR ?? './data', 'disputes.json'),
  );
}

let writeChain = Promise.resolve();

async function readDisputes() {
  try {
    const parsed = JSON.parse(await fs.readFile(storePath(), 'utf8'));
    return Array.isArray(parsed.disputes) ? parsed.disputes : [];
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function writeDisputes(disputes) {
  const file = storePath();
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  await fs.writeFile(tmp, JSON.stringify({ disputes }, null, 2));
  await fs.rename(tmp, file);
}

function mutate(fn) {
  const run = writeChain.then(async () => {
    const disputes = await readDisputes();
    const result = fn(disputes);
    await writeDisputes(disputes);
    return result;
  });
  // Keep the chain alive after a rejected mutation (e.g. duplicate dispute).
  writeChain = run.catch(() => {});
  return run;
}

export async function createDispute({ attestationId, reporter, reason, now = new Date() }) {
  const cleanReason = String(reason ?? '').trim();
  if (!cleanReason) {
    throw new DisputeError(400, 'INVALID_DISPUTE_REASON', 'A dispute reason is required.');
  }
  if (cleanReason.length > 1000) {
    throw new DisputeError(400, 'INVALID_DISPUTE_REASON', 'Dispute reason must be at most 1000 characters.');
  }
  if (!reporter) {
    throw new DisputeError(400, 'INVALID_REPORTER', 'A reporter identity is required.');
  }
  return mutate((disputes) => {
    const duplicate = disputes.some(
      (d) => d.attestationId === attestationId
        && d.reporter === reporter
        && d.status === 'pending_review',
    );
    if (duplicate) {
      throw new DisputeError(409, 'DISPUTE_ALREADY_OPEN', 'You already have a pending dispute on this attestation.');
    }
    const dispute = {
      id: crypto.randomUUID(),
      attestationId,
      reporter,
      reason: cleanReason,
      status: 'pending_review',
      createdAt: now.toISOString(),
      resolvedAt: null,
      resolvedBy: null,
      decision: null,
    };
    disputes.push(dispute);
    return dispute;
  });
}

export async function listDisputes({ status } = {}) {
  const disputes = await readDisputes();
  return status ? disputes.filter((d) => d.status === status) : disputes;
}

export async function resolveDispute(id, { decision, arbitrator, now = new Date() }) {
  if (!['upheld', 'rejected'].includes(decision)) {
    throw new DisputeError(400, 'INVALID_DECISION', 'Decision must be "upheld" or "rejected".');
  }
  return mutate((disputes) => {
    const dispute = disputes.find((d) => d.id === id);
    if (!dispute) throw new DisputeError(404, 'DISPUTE_NOT_FOUND', 'Dispute was not found.');
    if (dispute.status !== 'pending_review') {
      throw new DisputeError(409, 'DISPUTE_ALREADY_RESOLVED', 'Dispute has already been resolved.');
    }
    dispute.status = decision;
    dispute.decision = decision;
    dispute.resolvedBy = arbitrator ?? null;
    dispute.resolvedAt = now.toISOString();
    return dispute;
  });
}
