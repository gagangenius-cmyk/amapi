import { describe, expect, it } from 'vitest';
import { coinsAfterReversal, collusionPairs, conversionPct, istDay, mergeByPincode, reversalFlag, severityOf, weekKey } from '../src/modules/business/business.calc';

describe('conversionPct', () => {
  it('rounds and never divides by zero', () => { expect(conversionPct(1, 3)).toBe(33); expect(conversionPct(0, 0)).toBe(0); });
});

describe('reversalFlag', () => {
  it('needs enough orders before it flags', () => { expect(reversalFlag(4, 4).flagged).toBe(false); expect(reversalFlag(6, 3)).toEqual({ rate: 0.5, flagged: true }); expect(reversalFlag(10, 2).flagged).toBe(false); });
});

describe('collusionPairs', () => {
  it('finds shops that mark each other’s leads sold, once per pair', () => {
    const won = [{ owner: 1, partner: 2, n: 3 }, { owner: 2, partner: 1, n: 4 }, { owner: 1, partner: 3, n: 9 }, { owner: 3, partner: 1, n: 1 }];
    expect(collusionPairs(won)).toEqual([{ a: 1, b: 2, ab: 3, ba: 4 }]);
  });
});

describe('severityOf', () => {
  it('self-dealing is high', () => { expect(severityOf('self_lead')).toBe('high'); expect(severityOf('fast_won')).toBe('medium'); expect(severityOf('lead_burst')).toBe('low'); });
});

describe('mergeByPincode', () => {
  it('merges and fills zeros, skipping rows without a pincode', () => {
    const out = mergeByPincode(['shops', 'leads'] as const, { shops: [{ pincode: '221106', n: 3 }, { pincode: null, n: 9 }], leads: [{ pincode: '221106', n: 5 }, { pincode: '800001', n: 1 }] });
    expect(out).toEqual(expect.arrayContaining([{ pincode: '221106', shops: 3, leads: 5 }, { pincode: '800001', shops: 0, leads: 1 }]));
    expect(out).toHaveLength(2);
  });
});

describe('coinsAfterReversal', () => {
  it('keeps only what already expired', () => { expect(coinsAfterReversal(100, 30)).toBe(30); expect(coinsAfterReversal(100, 0)).toBe(0); expect(coinsAfterReversal(10, 50)).toBe(10); });
});

describe('alert keys', () => {
  it('a week starts on Monday in India', () => {
    expect(weekKey(new Date('2026-12-14T00:00:00Z'))).toBe('W2026-12-14');        // Monday 05:30 IST
    expect(weekKey(new Date('2026-12-20T17:00:00Z'))).toBe('W2026-12-14');        // Sunday 22:30 IST
    expect(weekKey(new Date('2026-12-20T19:00:00Z'))).toBe('W2026-12-21');        // Monday 00:30 IST
  });
  it('the day is the Indian date', () => { expect(istDay(new Date('2026-12-12T20:00:00Z'))).toBe('2026-12-13'); });
});
