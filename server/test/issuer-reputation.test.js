import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { IssuerReputationService } from "../src/issuer-reputation.js";

test("issuer reputation scores issuance, revocation, and disputes off-chain", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "issuer-reputation-"));
  const service = new IssuerReputationService({ storePath: path.join(dir, "scores.json") });
  await service.recordActivity("issuer-1", "attestationIssued", 10);
  await service.recordActivity("issuer-1", "attestationRevoked", 1);
  await service.recordActivity("issuer-1", "disputeUpheld", 1);
  const score = await service.getScore("issuer-1");
  assert.equal(score.attestationsIssued, 10);
  assert.equal(score.attestationsRevoked, 1);
  assert.equal(score.score, 62);
  assert.match(await readFile(path.join(dir, "scores.json"), "utf8"), /issuer-1/);
});
