import { describe, expect, it } from 'vitest';
import { appCredit, coveredFifo, incentiveAfterRefund, orderIncentive, withdrawal } from '../src/modules/incentives/incentive.calc';

describe('orderIncentive', () => {
  it('is per unit times quantity', () => { expect(orderIncentive(5000, 3)).toBe(15000); });
  it('is zero without an incentive or quantity', () => { expect(orderIncentive(0, 3)).toBe(0); expect(orderIncentive(5000, 0)).toBe(0); expect(orderIncentive(-1, 2)).toBe(0); });
});

describe('incentiveAfterRefund', () => {
  it('shrinks in proportion and rounds down', () => { expect(incentiveAfterRefund(10000, 30000, 10000)).toBe(6666); });
  it('a full refund leaves nothing', () => { expect(incentiveAfterRefund(10000, 30000, 30000)).toBe(0); expect(incentiveAfterRefund(10000, 30000, 99999)).toBe(0); });
  it('partial refunds use the total so far', () => {
    const once = incentiveAfterRefund(10000, 30000, 15000);
    const twice = incentiveAfterRefund(10000, 30000, 5000 + 10000);
    expect(once).toBe(twice);
  });
  it('no refund keeps it whole', () => { expect(incentiveAfterRefund(10000, 30000, 0)).toBe(10000); });
});

describe('coveredFifo', () => {
  it('covers oldest first and stops at the first gap', () => {
    const rows = [{ id: 3, amount_paise: 500 }, { id: 1, amount_paise: 1000 }, { id: 2, amount_paise: 2000 }];
    expect([...coveredFifo(rows, 2999)]).toEqual([1]);
    expect([...coveredFifo(rows, 3000)]).toEqual([1, 2]);
    expect([...coveredFifo(rows, 3500)]).toEqual([1, 2, 3]);
  });
  it('a reversed (zero) row is covered for free', () => { expect([...coveredFifo([{ id: 1, amount_paise: 0 }], 0)]).toEqual([1]); });
});

describe('withdrawal', () => {
  it('takes back over-payment first', () => { expect(withdrawal(20000, 5000, 10000)).toEqual({ amount: 15000, recover: 5000, ok: true }); });
  it('blocks below the minimum', () => { expect(withdrawal(12000, 5000, 10000).ok).toBe(false); });
  it('never recovers more than available', () => { expect(withdrawal(3000, 5000, 0)).toEqual({ amount: 0, recover: 3000, ok: false }); });
});

describe('appCredit', () => {
  it('is the smaller of withdrawable and dues', () => { expect(appCredit(5000, 3000)).toBe(3000); expect(appCredit(2000, 3000)).toBe(2000); expect(appCredit(0, 3000)).toBe(0); });
});
