import { describe, expect, it } from 'vitest';
import { coinsAfterRefund, coinsFor, coinValue, DEFAULT_RULES, expireFifo, rulesProblem } from '../src/modules/subretail/coins.calc';

describe('coin rules (pure)', () => {
  it('earns coins on the eligible part of a sale only, rounded down', () => {
    // the PRD example: a ₹1,000 charger at 10 coins per ₹100 = 100 coins
    expect(coinsFor([{ line_total_paise: 100000, coin_eligible: 1 }], 0, 10)).toEqual({ base: 100000, coins: 100 });
    // a line that does not earn coins is left out
    expect(coinsFor([{ line_total_paise: 100000, coin_eligible: 1 }, { line_total_paise: 50000, coin_eligible: 0 }], 0, 10).coins).toBe(100);
    // ₹99.99 at 10 per ₹100 = 9.999 -> 9
    expect(coinsFor([{ line_total_paise: 9999, coin_eligible: true }], 0, 10).coins).toBe(9);
    expect(coinsFor([{ line_total_paise: 9999, coin_eligible: false }], 0, 10)).toEqual({ base: 0, coins: 0 });
  });

  it('spreads an order discount over the lines by value', () => {
    // ₹1,000 eligible + ₹1,000 not eligible, ₹200 off the order: the eligible part carries ₹100 of it
    expect(coinsFor([{ line_total_paise: 100000, coin_eligible: 1 }, { line_total_paise: 100000, coin_eligible: 0 }], 20000, 10)).toEqual({ base: 90000, coins: 90 });
    // a discount bigger than the order cannot make coins negative
    expect(coinsFor([{ line_total_paise: 1000, coin_eligible: 1 }], 99999, 10)).toEqual({ base: 0, coins: 0 });
  });

  it('takes coins back in proportion to a refund', () => {
    expect(coinsAfterRefund(100, 100000, 0)).toBe(100);
    expect(coinsAfterRefund(100, 100000, 25000)).toBe(75);
    expect(coinsAfterRefund(100, 100000, 100000)).toBe(0);
    expect(coinsAfterRefund(100, 100000, 150000)).toBe(0);
    expect(coinsAfterRefund(7, 300, 100)).toBe(4);          // 4.67 -> 4: never more than earned
  });

  it('values coins at the Main Retailer rate', () => {
    expect(coinValue(250, 100)).toBe(25000);
    expect(coinValue(-5, 100)).toBe(0);
  });

  it('checks the rules a Main Retailer types', () => {
    expect(rulesProblem(DEFAULT_RULES)).toBeNull();
    expect(rulesProblem({ ...DEFAULT_RULES, coins_per_100: 0 })).toMatch(/between 1 and 1000/);
    expect(rulesProblem({ ...DEFAULT_RULES, coins_per_100: 30, coin_value_paise: 100 })).toMatch(/25%/);     // ₹30 back on ₹100
    expect(rulesProblem({ ...DEFAULT_RULES, coins_per_100: 25, coin_value_paise: 100 })).toBeNull();         // exactly 25% is allowed
    expect(rulesProblem({ ...DEFAULT_RULES, expiry_days: 3 })).toMatch(/expire/);
    expect(rulesProblem({ ...DEFAULT_RULES, hold_days: 1.5 })).toMatch(/whole/);
  });

  it('spends the oldest coins first and expires only what is left unspent', () => {
    const past = new Date('2026-01-01'); const future = new Date('2030-01-01'); const now = new Date('2026-06-01');
    const lots = [{ id: 1, coins: 100, expired_coins: 0, expires_at: past }, { id: 2, coins: 50, expired_coins: 0, expires_at: future }];
    // 60 spent: they came out of lot 1, so 40 of lot 1 expire and lot 2 is untouched
    expect(expireFifo(lots, 60, now)).toEqual({ expire: [{ id: 1, coins: 40 }], balance: 50 });
    // everything in lot 1 spent: nothing expires
    expect(expireFifo(lots, 100, now)).toEqual({ expire: [], balance: 50 });
    // nothing has an expiry date: nothing expires
    expect(expireFifo(lots.map((l) => ({ ...l, expires_at: null })), 10, now)).toEqual({ expire: [], balance: 140 });
    // what already expired is not expired twice
    expect(expireFifo([{ id: 1, coins: 100, expired_coins: 40, expires_at: past }], 60, now)).toEqual({ expire: [], balance: 0 });
  });

  it('shows a negative balance when a refund took back coins that were already spent', () => {
    expect(expireFifo([{ id: 1, coins: 20, expired_coins: 0, expires_at: null }], 50, new Date()).balance).toBe(-30);
  });
});
