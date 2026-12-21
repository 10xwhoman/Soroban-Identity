import { describe, it, expect } from 'vitest';
import { balanceBreakdown, fetchXlmBalance, horizonUrlFor } from './xlmBalance';

describe('balanceBreakdown (#1545)', () => {
  it('uses 2 XLM plus 0.5 per subentry for the reserve', () => {
    expect(balanceBreakdown(10, 0)).toEqual({ total: 10, reserve: 2, available: 8 });
    expect(balanceBreakdown(10, 4)).toEqual({ total: 10, reserve: 4, available: 6 });
  });

  it('never reports negative available XLM', () => {
    expect(balanceBreakdown(1, 0).available).toBe(0);
  });
});

describe('horizonUrlFor', () => {
  it('picks the Horizon host for each network', () => {
    expect(horizonUrlFor('testnet')).toBe('https://horizon-testnet.stellar.org');
    expect(horizonUrlFor('mainnet')).toBe('https://horizon.stellar.org');
  });
});

describe('fetchXlmBalance', () => {
  it('reads the native balance and subentry count', async () => {
    const fake = (async () =>
      new Response(JSON.stringify({ subentry_count: 3, balances: [{ asset_type: 'credit_alphanum4', balance: '9' }, { asset_type: 'native', balance: '12.5000000' }] }), { status: 200 })) as typeof fetch;
    await expect(fetchXlmBalance('GABC', 'testnet', fake)).resolves.toEqual({ balance: 12.5, subentryCount: 3 });
  });

  it('throws on an HTTP error so the header can show --', async () => {
    const fake = (async () => new Response('nope', { status: 404 })) as typeof fetch;
    await expect(fetchXlmBalance('GABC', 'mainnet', fake)).rejects.toThrow('404');
  });
});
