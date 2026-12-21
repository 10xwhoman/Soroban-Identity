/**
 * XLM balance and reserve helpers for the header (#1545).
 *
 * Reserve follows the issue: 2 XLM base plus 0.5 XLM per subentry (trustlines,
 * offers, signers, data entries). Available = total - reserve, never below zero.
 */
import type { NetworkName } from '../network';

export const BASE_RESERVE_XLM = 2;
export const SUBENTRY_RESERVE_XLM = 0.5;

export function horizonUrlFor(network: NetworkName): string {
  return network === 'mainnet' ? 'https://horizon.stellar.org' : 'https://horizon-testnet.stellar.org';
}

export function balanceBreakdown(totalXlm: number, subentryCount: number) {
  const reserve = BASE_RESERVE_XLM + Math.max(0, subentryCount) * SUBENTRY_RESERVE_XLM;
  return {
    total: totalXlm,
    reserve,
    available: Math.max(0, totalXlm - reserve),
  };
}

export interface AccountBalance {
  balance: number;
  subentryCount: number;
}

/** Reads the native balance and subentry count from Horizon. Throws on HTTP or network failure. */
export async function fetchXlmBalance(
  accountId: string,
  network: NetworkName,
  fetchImpl: typeof fetch = fetch,
): Promise<AccountBalance> {
  const response = await fetchImpl(`${horizonUrlFor(network)}/accounts/${encodeURIComponent(accountId)}`);
  if (!response.ok) throw new Error(`Horizon responded ${response.status}`);
  const body = (await response.json()) as {
    subentry_count?: number;
    balances?: Array<{ asset_type: string; balance: string }>;
  };
  const native = body.balances?.find((b) => b.asset_type === 'native');
  if (!native) throw new Error('Account has no native balance entry');
  return { balance: Number(native.balance), subentryCount: Number(body.subentry_count ?? 0) };
}
