import { describe, it, expect, vi } from "vitest";
import { Account, BASE_FEE, Contract, Keypair, Networks, Operation, xdr } from "@stellar/stellar-sdk";
import {
  FEE_ESTIMATE_CACHE_TTL_MS,
  SorobanTransactionBuilder,
} from "./transaction-builder";
import type { SorobanIdentityConfig } from "./types";

vi.mock("@stellar/stellar-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@stellar/stellar-sdk")>();
  return {
    ...actual,
    rpc: {
      ...actual.rpc,
      Server: vi.fn(),
    },
  };
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeBuilder() {
  const account = new Account(Keypair.random().publicKey(), "0");
  const config: SorobanIdentityConfig = {
    rpcUrl: "https://soroban-testnet.stellar.org",
    networkPassphrase: Networks.TESTNET,
  } as SorobanIdentityConfig;
  return new SorobanTransactionBuilder(account, config);
}

/** Synthetic no-op operation for testing multi-op accumulation. */
function makeOp(bumpTo = "9999999"): xdr.Operation {
  // bumpSequence is a lightweight op available in stellar-sdk that doesn't
  // need a contract and satisfies the xdr.Operation type.
  return xdr.Operation.fromXDR(
    Operation.bumpSequence({ bumpTo }).toXDR(),
    "raw",
  );
}

// ---------------------------------------------------------------------------

describe("SorobanTransactionBuilder default fee", () => {
  it("defaults to the BASE_FEE constant instead of a hardcoded literal", () => {
    const builder = makeBuilder();
    const tx = builder.addOperation(makeOp()).build();
    expect(tx.fee).toBe(BASE_FEE);
  });
});

// ---------------------------------------------------------------------------
// Issue #477 — estimateFee must reflect accumulated multi-operation state
// ---------------------------------------------------------------------------

describe("SorobanTransactionBuilder.estimateFee (#477)", () => {
  it("builds a single-op tx when the builder is empty (fallback path)", async () => {
    const { rpc: SorobanRpc } = await import("@stellar/stellar-sdk");

    // Capture the tx passed to simulateTransaction so we can inspect its ops.
    let capturedTx: any = null;
    const mockServer = {
      simulateTransaction: vi.fn(async (tx: any) => {
        capturedTx = tx;
        return { minResourceFee: "100" };
      }),
    };
    vi.mocked(SorobanRpc.Server as any).mockImplementation(function () { return mockServer; });

    const builder = makeBuilder(); // no ops accumulated
    const op = makeOp();
    await builder.estimateFee(op);

    expect(capturedTx).not.toBeNull();
    expect(capturedTx.operations).toHaveLength(1);

    vi.mocked(SorobanRpc.Server as any).mockReset();
  });

  it("uses accumulated operations instead of the single argument (#477)", async () => {
    const { rpc: SorobanRpc } = await import("@stellar/stellar-sdk");

    let capturedTx: any = null;
    const mockServer = {
      simulateTransaction: vi.fn(async (tx: any) => {
        capturedTx = tx;
        return { minResourceFee: "300" };
      }),
    };
    vi.mocked(SorobanRpc.Server as any).mockImplementation(function () { return mockServer; });

    const builder = makeBuilder();
    // Accumulate 3 operations on the builder.
    builder.addOperation(makeOp()).addOperation(makeOp()).addOperation(makeOp());

    // Pass a fourth "dummy" op — it must NOT appear in the simulated tx.
    const dummyOp = makeOp();
    const estimate = await builder.estimateFee(dummyOp);

    // The simulated transaction must contain all 3 accumulated ops,
    // not just the single argument passed to estimateFee.
    expect(capturedTx).not.toBeNull();
    expect(capturedTx.operations).toHaveLength(3);

    // Fee must be built from the simulation result, not re-computed for 1 op.
    const baseFee = parseInt(BASE_FEE, 10);
    expect(estimate.resourceFee).toBe(300);
    expect(estimate.totalFee).toBe(baseFee + 300);

    vi.mocked(SorobanRpc.Server as any).mockReset();
  });

  it("fee estimate scales with operation count (single vs multi)", async () => {
    const { rpc: SorobanRpc } = await import("@stellar/stellar-sdk");

    // Simulate a server that charges 100 minResourceFee per operation.
    const mockServer = {
      simulateTransaction: vi.fn(async (tx: any) => ({
        minResourceFee: String(tx.operations.length * 100),
      })),
    };
    vi.mocked(SorobanRpc.Server as any).mockImplementation(function () { return mockServer; });

    const singleBuilder = makeBuilder();
    const singleEstimate = await singleBuilder.estimateFee(makeOp());

    const multiBuilder = makeBuilder();
    multiBuilder.addOperation(makeOp()).addOperation(makeOp()).addOperation(makeOp());
    const multiEstimate = await multiBuilder.estimateFee(makeOp());

    // Multi-op estimate must exceed single-op estimate.
    expect(multiEstimate.totalFee).toBeGreaterThan(singleEstimate.totalFee);
    // And must reflect all 3 accumulated ops (300 resource fee vs 100).
    expect(multiEstimate.resourceFee).toBe(300);
    expect(singleEstimate.resourceFee).toBe(100);

    vi.mocked(SorobanRpc.Server as any).mockReset();
  });
});

// ---------------------------------------------------------------------------
// Issue #1493 — fee estimate cache TTL must be 30 seconds
// ---------------------------------------------------------------------------

describe("SorobanTransactionBuilder.estimateFee cache TTL (#1493)", () => {
  it("exports a 30-second TTL and reuses the estimate within it", async () => {
    const { rpc: SorobanRpc } = await import("@stellar/stellar-sdk");
    expect(FEE_ESTIMATE_CACHE_TTL_MS).toBe(30_000);

    const mockServer = {
      simulateTransaction: vi.fn(async () => ({ minResourceFee: "100" })),
    };
    vi.mocked(SorobanRpc.Server as any).mockImplementation(function () { return mockServer; });

    const builder = makeBuilder();
    const op = makeOp();
    const first = await builder.estimateFee(op);
    const second = await builder.estimateFee(op);

    expect(mockServer.simulateTransaction).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);

    vi.mocked(SorobanRpc.Server as any).mockReset();
  });

  it("re-simulates after 30 seconds instead of serving a stale fee", async () => {
    const { rpc: SorobanRpc } = await import("@stellar/stellar-sdk");

    let fee = "100";
    const mockServer = {
      simulateTransaction: vi.fn(async () => ({ minResourceFee: fee })),
    };
    vi.mocked(SorobanRpc.Server as any).mockImplementation(function () { return mockServer; });

    let now = 1_000_000;
    const dateNow = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const builder = makeBuilder();
      const op = makeOp();
      const first = await builder.estimateFee(op);
      expect(first.resourceFee).toBe(100);

      // Post-upgrade fees differ; after the TTL the new fee must be used.
      fee = "250";
      now += FEE_ESTIMATE_CACHE_TTL_MS + 1;
      const second = await builder.estimateFee(op);

      expect(mockServer.simulateTransaction).toHaveBeenCalledTimes(2);
      expect(second.resourceFee).toBe(250);
    } finally {
      dateNow.mockRestore();
      vi.mocked(SorobanRpc.Server as any).mockReset();
    }
  });

  it("does not reuse a cached estimate for different operations", async () => {
    const { rpc: SorobanRpc } = await import("@stellar/stellar-sdk");

    const mockServer = {
      simulateTransaction: vi.fn(async () => ({ minResourceFee: "100" })),
    };
    vi.mocked(SorobanRpc.Server as any).mockImplementation(function () { return mockServer; });

    const builder = makeBuilder();
    await builder.estimateFee(makeOp("9999999"));
    await builder.estimateFee(makeOp("8888888"));

    expect(mockServer.simulateTransaction).toHaveBeenCalledTimes(2);

    vi.mocked(SorobanRpc.Server as any).mockReset();
  });
});
