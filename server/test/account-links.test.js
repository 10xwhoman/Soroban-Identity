import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Keypair, Networks, TransactionBuilder } from "@stellar/stellar-sdk";
import { AccountLinksError, AccountLinksService } from "../src/account-links.js";

const SESSION_SECRET = "test-account-link-secret-which-is-at-least-32-bytes";

/** Fake GitHub attestation service (#1548). Records calls; `failIssue`/`failRevoke` make it throw. */
function fakeAttestations({ failIssue = false, failRevoke = false } = {}) {
  const calls = { issued: [], revoked: [] };
  return {
    calls,
    async issue(subject, login) {
      if (failIssue) throw new Error("chain down");
      calls.issued.push({ subject, login });
      return `att-${calls.issued.length}`;
    },
    async revoke(id) {
      if (failRevoke) throw new Error("chain down");
      calls.revoked.push(id);
      return true;
    },
  };
}

async function makeFixture({ now = () => Date.now(), fetchImpl, emailTransport, githubAttestations = fakeAttestations() } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soroban-account-links-"));
  const filePath = path.join(dir, "links.json");
  const sent = [];
  const mailer = emailTransport ?? {
    enabled: true,
    async send(message) { sent.push(message); return { status: 202 }; },
  };
  const service = new AccountLinksService({
    accountLinksSessionSecret: SESSION_SECRET,
    accountLinksStorePath: filePath,
    accountLinksAppUrl: "https://identity.example/app",
    githubClientId: "client-id",
    githubClientSecret: "client-secret",
    githubRedirectUri: "https://identity.example/account-links/github/callback",
    network: "testnet",
    ...((emailTransport === null) ? {} : {}),
  }, {
    emailTransport: mailer,
    fetchImpl: fetchImpl ?? (async () => ({ ok: true, json: async () => ({ access_token: "test-access-token" }) })),
    now,
    githubAttestations,
  });
  return { service, filePath, dir, sent, githubAttestations, cleanup: () => fs.rm(dir, { recursive: true, force: true }) };
}

async function signedChallenge(service, keypair) {
  const challenge = await service.issueChallenge(keypair.publicKey());
  const transaction = TransactionBuilder.fromXDR(challenge.xdr, Networks.TESTNET);
  transaction.sign(keypair);
  return { challenge, signedXdr: transaction.toXDR() };
}

function expectAccountLinksError(promise, status, code) {
  return assert.rejects(promise, (error) => {
    assert.ok(error instanceof AccountLinksError);
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    return true;
  });
}

test("wallet-signed challenge creates a short-lived session and cannot be replayed", async (t) => {
  const fixture = await makeFixture();
  t.after(fixture.cleanup);
  const keypair = Keypair.random();
  const { challenge, signedXdr } = await signedChallenge(fixture.service, keypair);

  const session = await fixture.service.createSession({ challengeId: challenge.challengeId, signedXdr });
  assert.equal(fixture.service.authenticate(session.token), keypair.publicKey());
  assert.ok(Date.parse(session.expiresAt) > Date.now());
  await expectAccountLinksError(
    fixture.service.createSession({ challengeId: challenge.challengeId, signedXdr }),
    409,
    "WALLET_CHALLENGE_REPLAYED",
  );
});

test("wallet proof rejects a transaction signed by a different key", async (t) => {
  const fixture = await makeFixture();
  t.after(fixture.cleanup);
  const owner = Keypair.random();
  const attacker = Keypair.random();
  const challenge = await fixture.service.issueChallenge(owner.publicKey());
  const transaction = TransactionBuilder.fromXDR(challenge.xdr, Networks.TESTNET);
  transaction.sign(attacker);

  await expectAccountLinksError(
    fixture.service.createSession({ challengeId: challenge.challengeId, signedXdr: transaction.toXDR() }),
    401,
    "INVALID_WALLET_PROOF",
  );
});

test("concurrent submissions consume a wallet challenge only once", async (t) => {
  const fixture = await makeFixture();
  t.after(fixture.cleanup);
  const keypair = Keypair.random();
  const { challenge, signedXdr } = await signedChallenge(fixture.service, keypair);
  const outcomes = await Promise.allSettled([
    fixture.service.createSession({ challengeId: challenge.challengeId, signedXdr }),
    fixture.service.createSession({ challengeId: challenge.challengeId, signedXdr }),
  ]);
  assert.equal(outcomes.filter((result) => result.status === "fulfilled").length, 1);
  const rejected = outcomes.find((result) => result.status === "rejected");
  assert.equal(rejected.reason.code, "WALLET_CHALLENGE_REPLAYED");
});

test("GitHub linking consumes OAuth state and prevents linking one GitHub ID to two wallets", async (t) => {
  const fetchCalls = [];
  const fetchImpl = async (url, options) => {
    fetchCalls.push(String(url));
    if (String(url).includes("access_token")) return { ok: true, json: async () => ({ access_token: "temporary-token" }) };
    return { ok: true, json: async () => ({ id: 7319, login: "octocat", avatar_url: "https://avatars.githubusercontent.com/u/1" }) };
  };
  const fixture = await makeFixture({ fetchImpl });
  t.after(fixture.cleanup);

  const owner = Keypair.random();
  const { authorizationUrl } = await fixture.service.beginGithubLink(owner.publicKey());
  const state = new URL(authorizationUrl).searchParams.get("state");
  assert.ok(state);
  const storedBefore = await fs.readFile(fixture.filePath, "utf8");
  assert.equal(storedBefore.includes(state), false);
  const result = await fixture.service.completeGithubCallback({ code: "one-use-code", state });
  assert.equal(result.address, owner.publicKey());
  assert.equal(result.login, "octocat");
  assert.equal((await fixture.service.getLinks(owner.publicKey())).github.login, "octocat");
  assert.deepEqual(fetchCalls, ["https://github.com/login/oauth/access_token", "https://api.github.com/user"]);
  await expectAccountLinksError(
    fixture.service.completeGithubCallback({ code: "replay", state }),
    400,
    "INVALID_GITHUB_STATE",
  );

  const other = Keypair.random();
  const second = await fixture.service.beginGithubLink(other.publicKey());
  await expectAccountLinksError(
    fixture.service.completeGithubCallback({ code: "second-code", state: new URL(second.authorizationUrl).searchParams.get("state") }),
    409,
    "GITHUB_ACCOUNT_ALREADY_LINKED",
  );
});

test("verified email tokens are stored as hashes and consumed once", async (t) => {
  const fixture = await makeFixture();
  t.after(fixture.cleanup);
  const owner = Keypair.random();
  const response = await fixture.service.sendEmailVerification(owner.publicKey(), "Alice@example.com");
  assert.match(response.message, /confirmation link/);
  assert.equal(fixture.sent.length, 1);
  const href = fixture.sent[0].html.match(/href="([^"]+)"/)[1];
  const url = new URL(href);
  const token = new URLSearchParams(url.hash.slice(1)).get("account_link_token");
  assert.ok(token);
  const stored = await fs.readFile(fixture.filePath, "utf8");
  assert.equal(stored.includes(token), false);
  assert.equal(stored.includes("alice@example.com"), true);

  assert.deepEqual(await fixture.service.confirmEmail(token), { success: true, address: owner.publicKey() });
  assert.deepEqual((await fixture.service.getLinks(owner.publicKey())).email.email, "alice@example.com");
  await expectAccountLinksError(fixture.service.confirmEmail(token), 400, "INVALID_EMAIL_TOKEN");
});

test("email address ownership is unique and confirmation cannot be replayed by another wallet", async (t) => {
  const fixture = await makeFixture();
  t.after(fixture.cleanup);
  const first = Keypair.random();
  const second = Keypair.random();
  await fixture.service.sendEmailVerification(first.publicKey(), "owner@example.com");
  const link = fixture.sent[0].html.match(/href="([^"]+)"/)[1];
  const token = new URLSearchParams(new URL(link).hash.slice(1)).get("account_link_token");
  await fixture.service.confirmEmail(token);
  const result = await fixture.service.sendEmailVerification(second.publicKey(), "OWNER@example.com");
  assert.match(result.message, /confirmation link/);
  assert.equal(fixture.sent.length, 1);
  assert.equal((await fixture.service.getLinks(second.publicKey())).email, null);
});

test("invalid wallet address is rejected before a challenge can be issued", async (t) => {
  const fixture = await makeFixture();
  t.after(fixture.cleanup);
  await expectAccountLinksError(fixture.service.issueChallenge("not-a-stellar-key"), 400, "INVALID_WALLET_ADDRESS");
});

async function linkGithub(fixture, owner, id = 7319, login = "octocat") {
  const { authorizationUrl } = await fixture.service.beginGithubLink(owner.publicKey());
  const state = new URL(authorizationUrl).searchParams.get("state");
  return fixture.service.completeGithubCallback({ code: `code-${id}`, state });
}

const githubProfileFetch = (id, login) => async (url) => {
  if (String(url).includes("access_token")) return { ok: true, json: async () => ({ access_token: "t" }) };
  return { ok: true, json: async () => ({ id, login, avatar_url: null }) };
};

test("GitHub link records a social.github attestation on chain and stores its id (#1548)", async (t) => {
  const fixture = await makeFixture({ fetchImpl: githubProfileFetch(101, "alice") });
  t.after(fixture.cleanup);
  const owner = Keypair.random();
  await linkGithub(fixture, owner);

  assert.deepEqual(fixture.githubAttestations.calls.issued, [{ subject: owner.publicKey(), login: "alice" }]);
  const stored = JSON.stringify(JSON.parse(await fs.readFile(fixture.filePath, "utf8")));
  assert.ok(stored.includes('"attestationId":"att-1"'));
});

test("GitHub link is refused when no attestation service is configured, and nothing is stored (#1548)", async (t) => {
  const fixture = await makeFixture({ fetchImpl: githubProfileFetch(102, "bob"), githubAttestations: null });
  t.after(fixture.cleanup);
  const owner = Keypair.random();
  await expectAccountLinksError(linkGithub(fixture, owner), 503, "GITHUB_ATTESTATION_UNAVAILABLE");
  assert.equal((await fixture.service.getLinks(owner.publicKey())).github, null);
});

test("GitHub link fails closed when the on-chain write fails (#1548)", async (t) => {
  const fixture = await makeFixture({ fetchImpl: githubProfileFetch(103, "carol"), githubAttestations: fakeAttestations({ failIssue: true }) });
  t.after(fixture.cleanup);
  const owner = Keypair.random();
  await expectAccountLinksError(linkGithub(fixture, owner), 502, "GITHUB_ATTESTATION_FAILED");
  assert.equal((await fixture.service.getLinks(owner.publicKey())).github, null);
});

test("unlinking GitHub revokes the attestation first and clears the link (#1548)", async (t) => {
  const fixture = await makeFixture({ fetchImpl: githubProfileFetch(104, "dave") });
  t.after(fixture.cleanup);
  const owner = Keypair.random();
  await linkGithub(fixture, owner);
  await fixture.service.unlink(owner.publicKey(), "github");

  assert.deepEqual(fixture.githubAttestations.calls.revoked, ["att-1"]);
  assert.equal((await fixture.service.getLinks(owner.publicKey())).github, null);
});

test("a failed on-chain revoke keeps the GitHub link so unlinking can be retried (#1548)", async (t) => {
  const fixture = await makeFixture({ fetchImpl: githubProfileFetch(105, "erin") });
  t.after(fixture.cleanup);
  const owner = Keypair.random();
  await linkGithub(fixture, owner);
  fixture.service.githubAttestations = fakeAttestations({ failRevoke: true });

  await expectAccountLinksError(fixture.service.unlink(owner.publicKey(), "github"), 502, "GITHUB_ATTESTATION_REVOKE_FAILED");
  assert.equal((await fixture.service.getLinks(owner.publicKey())).github.login, "erin");
});

test("a link that loses a race to another wallet revokes its attestation (#1548)", async (t) => {
  let calls = 0;
  const fixture = await makeFixture({
    fetchImpl: async (url) => {
      if (String(url).includes("access_token")) return { ok: true, json: async () => ({ access_token: "t" }) };
      return { ok: true, json: async () => ({ id: 106, login: "frank", avatar_url: null }) };
    },
  });
  t.after(fixture.cleanup);
  const original = fixture.githubAttestations.issue;
  fixture.githubAttestations.issue = async (subject, login) => {
    calls += 1;
    const id = await original(subject, login);
    // Another wallet links the same GitHub ID while this attestation is being written.
    const other = Keypair.random();
    fixture.service.data.accounts[other.publicKey()] = { github: { id: "106", login: "frank" } };
    return id;
  };
  const owner = Keypair.random();
  await expectAccountLinksError(linkGithub(fixture, owner), 409, "GITHUB_ACCOUNT_ALREADY_LINKED");
  assert.equal(calls, 1);
  assert.deepEqual(fixture.githubAttestations.calls.revoked, ["att-1"]);
});

