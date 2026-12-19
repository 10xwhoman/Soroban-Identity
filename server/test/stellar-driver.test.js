import test from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@stellar/stellar-sdk";
import { stellarDriver } from "../src/stellar-driver.js";

test("driver invokes registry and resolves the controller DID", async () => {
  const address = Keypair.random().publicKey();
  const calls = [];
  const driver = stellarDriver(
    {
      invoke: async (...args) => calls.push(args),
      resolveDid: async () => ({ active: true }),
    },
    "registry",
  );
  const did = await driver.create(address, { name: "one" });
  assert.equal((await driver.resolve(did)).body.id, did);
  await driver.update(did, { name: "two" });
  await driver.deactivate(did);
  assert.deepEqual(
    calls.map((c) => c[1]),
    ["create_did", "update_did", "deactivate_did"],
  );
  await assert.rejects(driver.update(did, {}));
});
