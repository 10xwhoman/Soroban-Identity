import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDataLoaders } from '../src/dataloader.js';
import { executeGraphQL, GRAPHQL_SCHEMA_SDL } from '../src/graphql.js';
import { listAttestationsForDid, listAttestationsForDids } from '../src/storage.js';

// #1494: resolving attestations for a list of identities must batch into a
// single attestation store read instead of one read per identity (N+1).

const ALICE = 'did:stellar:GALICE';
const BOB = 'did:stellar:GBOB';
const CAROL = 'did:stellar:GCAROL';
const ISSUER = 'did:stellar:GISSUER';
const UNKNOWN = 'did:stellar:GUNKNOWN';

const ATTESTATIONS = [
  { id: 'att-1', subject: ALICE, issuer: ISSUER, status: 'active', claim: 'membership' },
  // Alice is the issuer here, so this belongs to both Alice and Bob.
  { id: 'att-2', subject: BOB, issuer: ALICE, status: 'active', claim: 'role' },
  // Revoked: must never be returned.
  { id: 'att-3', subject: ALICE, issuer: ISSUER, status: 'revoked', claim: 'membership' },
  // Self-attestation: subject === issuer, must be included exactly once.
  { id: 'att-4', subject: CAROL, issuer: CAROL, status: 'active', claim: 'self' },
  { id: 'att-5', subject: 'did:stellar:GDAVE', issuer: ISSUER, status: 'active', claim: 'role' },
];

/** Point the attestation store at a temp index file for one test. */
async function withAttestationStore(t, records = ATTESTATIONS) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'attestations-1494-'));
  const storePath = path.join(dir, 'attestations.json');
  await fs.writeFile(storePath, JSON.stringify({ attestations: records }));
  const previous = process.env.ATTESTATION_STORE_PATH;
  process.env.ATTESTATION_STORE_PATH = storePath;
  t.after(async () => {
    if (previous === undefined) delete process.env.ATTESTATION_STORE_PATH;
    else process.env.ATTESTATION_STORE_PATH = previous;
    await fs.rm(dir, { recursive: true, force: true });
  });
}

/**
 * Batched reader that counts store round trips while delegating to the real
 * storage helper, so grouping is exercised end to end.
 */
function countingAttestationReader() {
  const reader = async (dids) => {
    reader.calls += 1;
    reader.batches.push([...dids]);
    return listAttestationsForDids(dids);
  };
  reader.calls = 0;
  reader.batches = [];
  return reader;
}

function makeLoaders(readAttestationsForDids) {
  return createDataLoaders({ config: {}, readAll: async () => [], readAttestationsForDids });
}

const idsOf = (records) => records.map((r) => r.id);

test('listAttestationsForDids groups current attestations by DID', async (t) => {
  await withAttestationStore(t);

  const grouped = await listAttestationsForDids([ALICE, BOB, CAROL, UNKNOWN, ALICE]);

  assert.ok(grouped instanceof Map);
  assert.deepEqual(idsOf(grouped.get(ALICE)), ['att-1', 'att-2'], 'subject and issuer sides, revoked excluded');
  assert.deepEqual(idsOf(grouped.get(BOB)), ['att-2']);
  assert.deepEqual(idsOf(grouped.get(CAROL)), ['att-4'], 'self-attestation included once');
  assert.deepEqual(grouped.get(UNKNOWN), [], 'unknown DID maps to an empty array');
  assert.equal(grouped.size, 4, 'duplicate DIDs are grouped once');
});

test('listAttestationsForDids matches listAttestationsForDid per DID', async (t) => {
  await withAttestationStore(t);

  const grouped = await listAttestationsForDids([ALICE, BOB, CAROL, UNKNOWN]);
  for (const did of [ALICE, BOB, CAROL, UNKNOWN]) {
    assert.deepEqual(idsOf(grouped.get(did)), idsOf(await listAttestationsForDid(did)), did);
  }
});

test('listAttestationsForDids tolerates empty and invalid input', async (t) => {
  await withAttestationStore(t);

  assert.equal((await listAttestationsForDids([])).size, 0);
  assert.equal((await listAttestationsForDids(null)).size, 0);
  assert.equal((await listAttestationsForDids([null, '', 42])).size, 0);
});

test('attestationLoader resolves many DIDs with exactly one store read', async (t) => {
  await withAttestationStore(t);
  const readAttestationsForDids = countingAttestationReader();
  const loaders = makeLoaders(readAttestationsForDids);

  const many = Array.from({ length: 25 }, (_, i) => `did:stellar:GUSER${i}`);
  const results = await loaders.attestationLoader.loadMany([ALICE, BOB, CAROL, UNKNOWN, ...many]);

  assert.equal(readAttestationsForDids.calls, 1, 'one batched read for the whole list');
  assert.equal(readAttestationsForDids.batches[0].length, 29);
  assert.deepEqual(idsOf(results[0]), ['att-1', 'att-2']);
  assert.deepEqual(idsOf(results[1]), ['att-2']);
  assert.deepEqual(idsOf(results[2]), ['att-4']);
  assert.deepEqual(results[3], []);
  assert.ok(results.slice(4).every((r) => Array.isArray(r) && r.length === 0));

  // Repeat loads in the same request come from the loader cache.
  assert.deepEqual(idsOf(await loaders.attestationLoader.load(ALICE)), ['att-1', 'att-2']);
  assert.equal(readAttestationsForDids.calls, 1);
});

test('concurrent single attestation loads batch into one store read', async (t) => {
  await withAttestationStore(t);
  const readAttestationsForDids = countingAttestationReader();
  const loaders = makeLoaders(readAttestationsForDids);

  const [alice, bob, unknown] = await Promise.all([
    loaders.attestationLoader.load(ALICE),
    loaders.attestationLoader.load(BOB),
    loaders.attestationLoader.load(UNKNOWN),
  ]);

  assert.equal(readAttestationsForDids.calls, 1);
  assert.deepEqual(idsOf(alice), ['att-1', 'att-2']);
  assert.deepEqual(idsOf(bob), ['att-2']);
  assert.deepEqual(unknown, []);
});

test('GraphQL identities query returns attestations with one store read', async (t) => {
  await withAttestationStore(t);
  const readAttestationsForDids = countingAttestationReader();
  const loaders = makeLoaders(readAttestationsForDids);

  const result = await executeGraphQL({
    query: `query {
      identities(ids: ["${ALICE}", "${BOB}", "${CAROL}", "${UNKNOWN}"]) {
        id
        attestations { id subject issuer status }
      }
    }`,
    context: { config: {}, loaders },
  });

  assert.equal(result.errors, undefined);
  assert.equal(readAttestationsForDids.calls, 1, 'list resolution is not N+1');
  assert.deepEqual(
    result.data.identities.map((identity) => [identity.id, idsOf(identity.attestations)]),
    [
      [ALICE, ['att-1', 'att-2']],
      [BOB, ['att-2']],
      [CAROL, ['att-4']],
      [UNKNOWN, []],
    ],
  );
});

test('GraphQL identity and identities fields share one attestation batch', async (t) => {
  await withAttestationStore(t);
  const readAttestationsForDids = countingAttestationReader();
  const loaders = makeLoaders(readAttestationsForDids);

  const result = await executeGraphQL({
    query: `query GetIdentities($ids: [ID!]!) {
      identity(id: "${ALICE}") { id attestations { id } }
      identities(ids: $ids) { id attestations { id } }
    }`,
    variables: { ids: [BOB, CAROL, UNKNOWN] },
    context: { config: {}, loaders },
  });

  assert.equal(result.errors, undefined);
  assert.equal(readAttestationsForDids.calls, 1);
  assert.deepEqual(idsOf(result.data.identity.attestations), ['att-1', 'att-2']);
  assert.deepEqual(
    result.data.identities.map((identity) => idsOf(identity.attestations)),
    [['att-2'], ['att-4'], []],
  );
});

test('GraphQL identity without the attestations field does not read the store', async (t) => {
  await withAttestationStore(t);
  const readAttestationsForDids = countingAttestationReader();
  const loaders = makeLoaders(readAttestationsForDids);

  const result = await executeGraphQL({
    query: `{ identities(ids: ["${ALICE}", "${BOB}"]) { id } }`,
    context: { config: {}, loaders },
  });

  assert.equal(result.errors, undefined);
  assert.deepEqual(result.data.identities, [{ id: ALICE }, { id: BOB }]);
  assert.equal(readAttestationsForDids.calls, 0);
});

test('schema SDL exposes Identity, Attestation, identity and identities', () => {
  assert.match(GRAPHQL_SCHEMA_SDL, /type Attestation \{/);
  assert.match(GRAPHQL_SCHEMA_SDL, /type Identity \{\s+id: ID!\s+attestations: \[Attestation!\]!/);
  assert.match(GRAPHQL_SCHEMA_SDL, /identity\(id: ID!\): Identity/);
  assert.match(GRAPHQL_SCHEMA_SDL, /identities\(ids: \[ID!\]!\): \[Identity!\]!/);
});
