import { describe, expect, it } from 'vitest';
import { codeFromReferral, matchesTarget, referralCode, referralQrText, sameTerms, Target, targetProblem, Terms, termsProblem } from '../src/modules/promotions/promo.calc';

const target = (over: Partial<Target> = {}): Target => ({ method: 'same', main_pincode: '221106', pincodes: [], district: 'Varanasi', state: 'Uttar Pradesh', lat: 25.3176, lng: 82.9739, radius_km: null, categories: [], ...over });
const shop = (over: object = {}) => ({ pincode: '221106', district: 'Varanasi', state: 'Uttar Pradesh', lat: 25.32, lng: 82.97, categories: [] as string[], ...over });
const terms = (over: Partial<Terms> = {}): Terms => ({
  description: null, mrp_paise: 1700000, price_paise: 1500000, allow_lead: true, allow_direct: true, lead_incentive_paise: 10000, sale_incentive_paise: 50000,
  customer_offer: null, stock_units: 100, delivery_by: 'owner', warranty: 'Manufacturer warranty', return_policy: null, lead_valid_days: 15, valid_until: new Date(Date.now() + 30 * 86400_000), ...over,
});

describe('promotion targeting (pure)', () => {
  it('same pincode, picked pincodes, district and state', () => {
    expect(matchesTarget(target(), shop())).toBe(true);
    expect(matchesTarget(target(), shop({ pincode: '221108' }))).toBe(false);
    const picked = target({ method: 'selected', pincodes: ['221106', '221108', '221204'] });
    expect(matchesTarget(picked, shop({ pincode: '221204' }))).toBe(true);
    expect(matchesTarget(picked, shop({ pincode: '110001' }))).toBe(false);
    expect(matchesTarget(target({ method: 'district' }), shop({ pincode: '221011' }))).toBe(true);
    expect(matchesTarget(target({ method: 'district' }), shop({ district: 'Lucknow' }))).toBe(false);
    // a district of the same name in another state is not the same district
    expect(matchesTarget(target({ method: 'district' }), shop({ state: 'Bihar' }))).toBe(false);
    expect(matchesTarget(target({ method: 'state' }), shop({ district: 'Lucknow' }))).toBe(true);
    // a shop whose district is not known yet is not matched by district
    expect(matchesTarget(target({ method: 'district' }), shop({ district: null, state: null }))).toBe(false);
  });

  it('nearby uses the distance between shops, and the same pincode always counts', () => {
    const near = target({ method: 'nearby', radius_km: 5 });
    expect(matchesTarget(near, shop({ pincode: '221005', lat: 25.34, lng: 82.99 }))).toBe(true);       // ~3 km
    expect(matchesTarget(near, shop({ pincode: '226001', lat: 26.85, lng: 80.95 }))).toBe(false);      // Lucknow
    expect(matchesTarget(near, shop({ lat: null, lng: null }))).toBe(true);                             // same pincode
    expect(matchesTarget(near, shop({ pincode: '221005', lat: null, lng: null }))).toBe(false);
  });

  it('category targeting: only shops that sell one of the categories', () => {
    const mobile = target({ categories: ['Mobile & Tech', 'Electronics'] });
    expect(matchesTarget(mobile, shop({ categories: ['mobile & tech', 'Grocery'] }))).toBe(true);
    expect(matchesTarget(mobile, shop({ categories: ['Grocery'] }))).toBe(false);
    expect(matchesTarget(mobile, shop())).toBe(false);
  });

  it('checks the area picked', () => {
    expect(targetProblem({ method: 'selected', pincodes: [], district: null, state: null, lat: null, lng: null, radius_km: null })).toMatch(/at least one/);
    expect(targetProblem({ method: 'selected', pincodes: ['22110'], district: null, state: null, lat: null, lng: null, radius_km: null })).toMatch(/6 digits/);
    expect(targetProblem({ method: 'nearby', pincodes: [], district: null, state: null, lat: null, lng: null, radius_km: 5 })).toMatch(/location/);
    expect(targetProblem({ method: 'nearby', pincodes: [], district: null, state: null, lat: 25, lng: 82, radius_km: 500 })).toMatch(/km/);
    expect(targetProblem({ method: 'district', pincodes: [], district: null, state: null, lat: null, lng: null, radius_km: null })).toMatch(/district/);
    expect(targetProblem({ method: 'same', pincodes: [], district: null, state: null, lat: null, lng: null, radius_km: null })).toBeNull();
  });
});

describe('promotion terms (pure)', () => {
  it('accepts sensible terms and refuses mistakes', () => {
    expect(termsProblem(terms())).toBeNull();
    expect(termsProblem(terms({ allow_lead: false, allow_direct: false }))).toMatch(/Lead, Direct/);
    expect(termsProblem(terms({ lead_incentive_paise: 0 }))).toMatch(/lead that buys/);
    expect(termsProblem(terms({ allow_lead: false, lead_incentive_paise: 0 }))).toBeNull();
    expect(termsProblem(terms({ sale_incentive_paise: 1500000 }))).toMatch(/less than the selling price/);
    expect(termsProblem(terms({ mrp_paise: 1000 }))).toMatch(/M.R.P./);
    expect(termsProblem(terms({ lead_valid_days: 3 }))).toMatch(/7 to 30/);
    expect(termsProblem(terms({ valid_until: new Date(Date.now() - 1000) }))).toMatch(/future/);
  });

  it('a lower incentive is a change of terms (a new version); the same terms are not', () => {
    const a = terms();
    expect(sameTerms(a, { ...a })).toBe(true);
    expect(sameTerms(a, { ...a, sale_incentive_paise: 40000 })).toBe(false);
    expect(sameTerms(a, { ...a, warranty: '' as any, description: null })).toBe(false);
    expect(sameTerms(a, { ...a, valid_until: new Date(a.valid_until.getTime() + 10 * 86400_000) })).toBe(false);
  });
});

describe('referral codes (pure)', () => {
  it('are easy to read out and survive a QR round trip', () => {
    const c = referralCode();
    expect(c).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
    expect(codeFromReferral(referralQrText('https://play.google.com/store/apps/details?id=com.aayme.b2b', c))).toBe(c);
    expect(codeFromReferral(`AYR-${c.toLowerCase()}`)).toBe(c);
    // a plain store code is not mistaken for a referral
    expect(codeFromReferral('AB12CD34')).toBeNull();
  });
});
