import assert from "node:assert/strict";
import { test } from "node:test";
import { createDelegationExpiryMiddleware } from "../src/middleware/delegation-expiry.js";
import { SorobanClient, parseDelegateAuthorized } from "../src/soroban.js";

const SUBJECT = "GSUBJECT";
const DELEGATE = "GDELEGATE";

function request(headers = {}) {
  return { method: "GET", url: "/identity/example", headers };
}

function response() {
  const state = { statusCode: null, headers: {}, body: "" };
  return {
    state,
    writeHead(statusCode, headers = {}) {
      state.statusCode = statusCode;
      Object.assign(state.headers, headers);
      return this;
    },
    end(chunk = "") {
      state.body = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    },
    json() {
      return JSON.parse(state.body);
    },
  };
}

function delegatedHeaders(extra = {}) {
  return {
    "x-delegate-address": DELEGATE,
    "x-delegation-subject": SUBJECT,
    ...extra,
  };
}

test("requests without delegate headers pass and never call the verifier", async () => {
  let calls = 0;
  const middleware = createDelegationExpiryMiddleware({
    verifyDelegate: async () => {
      calls += 1;
      return false;
    },
  });
  const res = response();

  const handled = await middleware(request(), res);

  assert.equal(handled, false);
  assert.equal(calls, 0);
  assert.equal(res.state.statusCode, null);
  assert.equal(res.state.body, "");
});

test("authorized delegation passes", async () => {
  const calls = [];
  const middleware = createDelegationExpiryMiddleware({
    verifyDelegate: async (...args) => {
      calls.push(args);
      return true;
    },
  });
  const res = response();

  const handled = await middleware(request(delegatedHeaders()), res);

  assert.equal(handled, false);
  assert.deepEqual(calls, [[SUBJECT, DELEGATE, undefined]]);
  assert.equal(res.state.statusCode, null);
});

test("expired/revoked/unauthorized delegation is rejected with 403 and the exact code", async () => {
  const middleware = createDelegationExpiryMiddleware({
    verifyDelegate: async () => false,
  });
  const res = response();

  const handled = await middleware(request(delegatedHeaders()), res);

  assert.equal(handled, true);
  assert.equal(res.state.statusCode, 403);
  assert.equal(res.json().error, "forbidden");
  assert.equal(res.json().code, "DELEGATION_EXPIRED_OR_UNAUTHORIZED");
});

test("only one of the two delegate headers is rejected with 403 without verifying", async () => {
  let calls = 0;
  const middleware = createDelegationExpiryMiddleware({
    verifyDelegate: async () => {
      calls += 1;
      return true;
    },
  });

  for (const headers of [
    { "x-delegate-address": DELEGATE },
    { "x-delegation-subject": SUBJECT },
    { "x-delegate-address": DELEGATE, "x-delegation-subject": "  " },
  ]) {
    const res = response();
    const handled = await middleware(request(headers), res);
    assert.equal(handled, true);
    assert.equal(res.state.statusCode, 403);
    assert.equal(res.json().code, "DELEGATION_EXPIRED_OR_UNAUTHORIZED");
  }
  assert.equal(calls, 0);
});

test("verifier error fails closed with 503", async () => {
  const middleware = createDelegationExpiryMiddleware({
    verifyDelegate: async () => {
      throw new Error("rpc unavailable");
    },
  });
  const res = response();

  const handled = await middleware(request(delegatedHeaders()), res);

  assert.equal(handled, true);
  assert.equal(res.state.statusCode, 503);
  assert.equal(res.json().code, "DELEGATION_VERIFICATION_UNAVAILABLE");
});

test("missing verifier fails closed with 503 for delegated requests only", async () => {
  const middleware = createDelegationExpiryMiddleware();

  const delegatedRes = response();
  assert.equal(await middleware(request(delegatedHeaders()), delegatedRes), true);
  assert.equal(delegatedRes.state.statusCode, 503);
  assert.equal(delegatedRes.json().code, "DELEGATION_VERIFICATION_UNAVAILABLE");

  const plainRes = response();
  assert.equal(await middleware(request(), plainRes), false);
  assert.equal(plainRes.state.statusCode, null);
});

test("x-credential-id is forwarded to the verifier", async () => {
  const calls = [];
  const middleware = createDelegationExpiryMiddleware({
    verifyDelegate: async (...args) => {
      calls.push(args);
      return true;
    },
  });
  const credentialId = "ab".repeat(32);

  const handled = await middleware(
    request(delegatedHeaders({ "x-credential-id": credentialId })),
    response(),
  );

  assert.equal(handled, false);
  assert.deepEqual(calls, [[SUBJECT, DELEGATE, credentialId]]);
});

test("default verifier is soroban.isDelegateAuthorized", async () => {
  const calls = [];
  const soroban = {
    async isDelegateAuthorized(...args) {
      calls.push(args);
      return false;
    },
  };
  const middleware = createDelegationExpiryMiddleware({ soroban });
  const res = response();

  const handled = await middleware(request(delegatedHeaders()), res);

  assert.equal(handled, true);
  assert.equal(res.state.statusCode, 403);
  assert.deepEqual(calls, [[SUBJECT, DELEGATE, undefined]]);
});

function makeClient(invokeImpl) {
  const client = new SorobanClient(
    {
      contracts: { credential: "CREDENTIAL_CONTRACT" },
      rpcCacheTtlMs: 1000,
      eventPollIntervalMs: 0,
    },
    null,
  );
  client.invoke = invokeImpl;
  return client;
}

test("isDelegateAuthorized invokes is_delegate_authorized with the zero-id wildcard when no credential id is given", async () => {
  const calls = [];
  const client = makeClient(async (...args) => {
    calls.push(args);
    return "true";
  });

  assert.equal(await client.isDelegateAuthorized(SUBJECT, DELEGATE), true);
  assert.deepEqual(calls, [
    [
      "CREDENTIAL_CONTRACT",
      "is_delegate_authorized",
      [
        "--subject", SUBJECT,
        "--delegate", DELEGATE,
        "--credential_id", "0".repeat(64),
      ],
    ],
  ]);
});

test("isDelegateAuthorized forwards a credential id and parses false", async () => {
  const calls = [];
  const client = makeClient(async (...args) => {
    calls.push(args);
    return "false";
  });
  const credentialId = "cd".repeat(32);

  assert.equal(await client.isDelegateAuthorized(SUBJECT, DELEGATE, credentialId), false);
  assert.deepEqual(calls[0][2], [
    "--subject", SUBJECT,
    "--delegate", DELEGATE,
    "--credential_id", credentialId,
  ]);
});

test("parseDelegateAuthorized accepts booleans and boolean strings, throws otherwise", () => {
  assert.equal(parseDelegateAuthorized(true), true);
  assert.equal(parseDelegateAuthorized(false), false);
  assert.equal(parseDelegateAuthorized(" true \n"), true);
  assert.equal(parseDelegateAuthorized("false"), false);
  assert.throws(() => parseDelegateAuthorized("yes"));
  assert.throws(() => parseDelegateAuthorized(""));
  assert.throws(() => parseDelegateAuthorized(null));
  assert.throws(() => parseDelegateAuthorized({ authorized: true }));
});
