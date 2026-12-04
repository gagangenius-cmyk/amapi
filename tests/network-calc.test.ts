import { describe, expect, it } from 'vitest';
import { afterRefund, coveredByPayments, rateFor, rateProblem, splitOrder, withoutGst } from '../src/modules/network/network.calc';

const line = (rupees: number, over: Partial<{ gst_rate_bps: number | null; commission_bps: number | null; owner_bps: number | null }> = {}) =>
  ({ line_total_paise: rupees * 100, gst_rate_bps: 0, commission_bps: 400, owner_bps: 150, ...over });

describe('network commission split', () => {
  it('₹1,000 at 4% = ₹15 to the owner + ₹25 to the company; the seller keeps ₹960', () => {
    const s = splitOrder([line(1000)]);
    expect(s).toEqual({ base: 100000, total: 4000, owner: 1500, company: 2500 });
    expect(100000 - s.total).toBe(96000);
  });
  it('takes GST out of the base (store prices include GST)', () => {
    expect(withoutGst(118000, 1800)).toBe(100000);
    expect(splitOrder([line(1180, { gst_rate_bps: 1800 })]).base).toBe(100000);
  });
  it('lines without a rate (not a network line) carry nothing', () => {
    expect(splitOrder([line(500, { commission_bps: null, owner_bps: null })])).toEqual({ base: 0, total: 0, owner: 0, company: 0 });
  });
  it('spreads an order discount over the lines and uses it exactly once', () => {
    const s = splitOrder([line(600), line(400)], 10000);      // ₹100 off ₹1,000
    expect(s.base).toBe(90000);
    expect(s.total).toBe(3600);
  });
  it('owner + company always equals the total, with odd paise', () => {
    for (const r of [1, 7, 333, 9999, 12345]) {
      const s = splitOrder([line(0, {}), { line_total_paise: r, gst_rate_bps: 500, commission_bps: 375, owner_bps: 125 }]);
      expect(s.owner + s.company).toBe(s.total);
      expect(s.owner).toBeLessThanOrEqual(s.total);
    }
  });
  it('uses the rate of each line (category rates)', () => {
    const s = splitOrder([line(1000), line(1000, { commission_bps: 200, owner_bps: 50 })]);
    expect(s).toEqual({ base: 200000, total: 6000, owner: 2000, company: 4000 });
  });
});

describe('refunds', () => {
  const orig = { total: 4000, owner: 1500 };
  it('a partial refund shrinks the commission in proportion', () => {
    expect(afterRefund(orig, 100000, 25000)).toEqual({ total: 3000, owner: 1125, company: 1875 });
  });
  it('a full refund cancels it, and refunds never go below zero', () => {
    expect(afterRefund(orig, 100000, 100000)).toEqual({ total: 0, owner: 0, company: 0 });
    expect(afterRefund(orig, 100000, 999999)).toEqual({ total: 0, owner: 0, company: 0 });
  });
  it('two partial refunds give the same result as one of the same total (no drift)', () => {
    expect(afterRefund(orig, 99999, 33333 + 33333)).toEqual(afterRefund(orig, 99999, 66666));
  });
});

describe('rates and dues', () => {
  it('rejects impossible rates', () => {
    expect(rateProblem({ total_bps: 400, owner_bps: 150 })).toBeNull();
    expect(rateProblem({ total_bps: 400, owner_bps: 500 })).toMatch(/owner share/);
    expect(rateProblem({ total_bps: 4000, owner_bps: 150 })).toMatch(/above 20%/);
    expect(rateProblem({ total_bps: -1, owner_bps: 0 })).toMatch(/negative/);
  });
  it('finds the category rate regardless of case, else the default', () => {
    const m = new Map([['grocery', { total_bps: 300, owner_bps: 100 }]]);
    const d = { total_bps: 400, owner_bps: 150 };
    expect(rateFor(' Grocery ', m, d)).toEqual({ total_bps: 300, owner_bps: 100 });
    expect(rateFor('Mobiles', m, d)).toBe(d);
    expect(rateFor(null, m, d)).toBe(d);
  });
  it('a seller payment covers the oldest commissions first, whole ones only', () => {
    const cs = [{ id: 3, total_paise: 500 }, { id: 1, total_paise: 4000 }, { id: 2, total_paise: 1000 }];
    expect([...coveredByPayments(cs, 4999)]).toEqual([1]);
    expect([...coveredByPayments(cs, 5000)]).toEqual([1, 2]);
    expect([...coveredByPayments(cs, 0)]).toEqual([]);
  });
});
