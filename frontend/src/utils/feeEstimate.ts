import {
  BASE_FEE,
  Contract,
  SorobanRpc,
  TransactionBuilder,
  type xdr,
} from "@stellar/stellar-sdk";
import { getNetworkConfig } from "../network";

export const STROOPS_PER_XLM = 10_000_000;
/** Re-price in USD when XLM moved more than this fraction since render. */
export const PRICE_DRIFT_THRESHOLD = 0.02;

export interface FeeEstimate {
  /** Soroban resource fee (minResourceFee from simulation), stroops. */
  resourceFee: number;
  /** Inclusion fee (base fee per operation), stroops. */
  inclusionFee: number;
  /** resourceFee + inclusionFee, stroops. */
  totalFee: number;
}

export interface FeeEstimateRequest {
  contractId: string;
  method: string;
  args: xdr.ScVal[];
  /** Source account used for simulation. */
  source: string;
}

export const stroopsToXlm = (stroops: number): number => stroops / STROOPS_PER_XLM;

export function formatXlm(stroops: number): string {
  return `${stroopsToXlm(stroops).toFixed(7)} XLM`;
}

export function formatUsd(stroops: number, xlmUsd: number | null): string {
  if (xlmUsd == null) return "—";
  const usd = stroopsToXlm(stroops) * xlmUsd;
  return usd < 0.01 ? `< $0.01` : `$${usd.toFixed(2)}`;
}

/** True when the price moved more than PRICE_DRIFT_THRESHOLD between two quotes. */
export function hasPriceDrifted(previous: number, current: number): boolean {
  if (!previous || !current) return false;
  return Math.abs(current - previous) / previous > PRICE_DRIFT_THRESHOLD;
}

/**
 * Simulates the invocation via Soroban `simulateTransaction` and returns the
 * same fee breakdown `prepareTransaction` will charge on submission.
 */
export async function estimateInvocationFee(
  { contractId, method, args, source }: FeeEstimateRequest,
  server?: SorobanRpc.Server,
): Promise<FeeEstimate> {
  const networkConfig = getNetworkConfig();
  const rpcUrl = Array.isArray(networkConfig.rpcUrl)
    ? networkConfig.rpcUrl[0]
    : networkConfig.rpcUrl;
  const rpc = server ?? new SorobanRpc.Server(rpcUrl);
  const account = await rpc.getAccount(source);

  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: networkConfig.networkPassphrase,
  })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(30)
    .build();

  const sim = await rpc.simulateTransaction(tx);
  if (SorobanRpc.Api.isSimulationError(sim)) {
    throw new Error(sim.error || "Simulation failed");
  }

  const resourceFee = Number.parseInt(String(sim.minResourceFee ?? "0"), 10) || 0;
  const inclusionFee = Number.parseInt(BASE_FEE, 10) * tx.operations.length;
  return { resourceFee, inclusionFee, totalFee: resourceFee + inclusionFee };
}

const PRICE_CACHE_MS = 60_000;
let priceCache: { value: number; at: number } | null = null;

/**
 * Fetches the XLM/USD price from CoinGecko, falling back to Stellar Expert.
 * Cached for one minute; `force` bypasses the cache (used on submit).
 */
export async function fetchXlmUsdPrice(force = false): Promise<number> {
  if (!force && priceCache && Date.now() - priceCache.at < PRICE_CACHE_MS) {
    return priceCache.value;
  }

  const sources: Array<() => Promise<number>> = [
    async () => {
      const res = await fetch(
        "https://api.coingecko.com/api/v3/simple/price?ids=stellar&vs_currencies=usd",
      );
      if (!res.ok) throw new Error(`CoinGecko ${res.status}`);
      const body = (await res.json()) as { stellar?: { usd?: number } };
      if (typeof body.stellar?.usd !== "number") throw new Error("CoinGecko: no price");
      return body.stellar.usd;
    },
    async () => {
      const res = await fetch("https://api.stellar.expert/explorer/public/xlm-price");
      if (!res.ok) throw new Error(`Stellar Expert ${res.status}`);
      const body = (await res.json()) as unknown;
      // Endpoint returns [[timestamp, price], ...] (latest first) or a number.
      const value = Array.isArray(body)
        ? Number((body[0] as unknown[])?.[1])
        : Number(body);
      if (!Number.isFinite(value)) throw new Error("Stellar Expert: no price");
      return value;
    },
  ];

  let lastError: unknown;
  for (const source of sources) {
    try {
      const value = await source();
      priceCache = { value, at: Date.now() };
      return value;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("XLM price unavailable");
}

/** Test helper. */
export function __resetPriceCache(): void {
  priceCache = null;
}
