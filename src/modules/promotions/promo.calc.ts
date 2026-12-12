import crypto from 'crypto';

/*
 * Pure rules of Business Promotions (no database here, so every rule is unit-tested on its own). Money is integer paise.
 */

export type Method = 'same' | 'selected' | 'nearby' | 'district' | 'state';
export const METHODS: Method[] = ['same', 'selected', 'nearby', 'district', 'state'];
export const MAX_PINCODES = 50;
export const MAX_RADIUS_KM = 100;

export interface Target { method: Method; main_pincode: string; pincodes: string[]; district: string | null; state: string | null; lat: number | null; lng: number | null; radius_km: number | null; categories: string[] }
export interface Area { pincode: string | null; district: string | null; state: string | null; lat: number | null; lng: number | null; categories: string[] }

const norm = (s: string | null | undefined) => String(s ?? '').trim().toLowerCase();

export function distanceKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const rad = (d: number) => (d * Math.PI) / 180; const R = 6371;
  const dLat = rad(lat2 - lat1); const dLng = rad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/** Whether a shop falls inside a promotion's area and categories. */
export function matchesTarget(t: Target, a: Area): boolean {
  if (t.categories.length) {
    const mine = new Set(a.categories.map(norm));
    if (!t.categories.some((c) => mine.has(norm(c)))) return false;
  }
  switch (t.method) {
    case 'same': return !!a.pincode && a.pincode === t.main_pincode;
    case 'selected': return !!a.pincode && t.pincodes.includes(a.pincode);
    case 'district': return !!t.district && norm(a.district) === norm(t.district) && norm(a.state) === norm(t.state);
    case 'state': return !!t.state && norm(a.state) === norm(t.state);
    case 'nearby':
      if (a.pincode && a.pincode === t.main_pincode) return true;          // the same pincode is always near
      if (t.lat == null || t.lng == null || a.lat == null || a.lng == null || !t.radius_km) return false;
      return distanceKm(t.lat, t.lng, a.lat, a.lng) <= t.radius_km;
    default: return false;
  }
}

/** Checks the area a retailer picked. */
export function targetProblem(t: Pick<Target, 'method' | 'pincodes' | 'district' | 'state' | 'lat' | 'lng' | 'radius_km'>): string | null {
  if (!METHODS.includes(t.method)) return 'Choose where to promote';
  if (t.method === 'selected') {
    if (!t.pincodes.length) return 'Add at least one pincode';
    if (t.pincodes.length > MAX_PINCODES) return `Up to ${MAX_PINCODES} pincodes`;
    if (!t.pincodes.every((p) => /^\d{6}$/.test(p))) return 'Each pincode is 6 digits';
  }
  if (t.method === 'nearby') {
    if (t.lat == null || t.lng == null) return 'Set your shop location in Store settings first, so nearby shops can be found';
    if (!t.radius_km || t.radius_km < 1 || t.radius_km > MAX_RADIUS_KM) return `Nearby is 1 to ${MAX_RADIUS_KM} km`;
  }
  if ((t.method === 'district' || t.method === 'state') && !t.state) return 'Could not find the district and state of your pincode. Try again later, or choose pincodes instead.';
  if (t.method === 'district' && !t.district) return 'Could not find the district of your pincode. Try again later, or choose pincodes instead.';
  return null;
}

export interface Terms {
  description: string | null; mrp_paise: number | null; price_paise: number; allow_lead: boolean; allow_direct: boolean;
  lead_incentive_paise: number; sale_incentive_paise: number; customer_offer: string | null; stock_units: number | null;
  delivery_by: 'owner' | 'partner'; warranty: string | null; return_policy: string | null; lead_valid_days: number; valid_until: Date;
}

/** Checks the commercial terms of a promotion. */
export function termsProblem(t: Terms, now = new Date()): string | null {
  if (!(t.price_paise > 0)) return 'Enter the selling price';
  if (t.mrp_paise != null && t.mrp_paise < t.price_paise) return 'The M.R.P. cannot be less than the selling price';
  if (!t.allow_lead && !t.allow_direct) return 'Choose Lead, Direct sale, or both';
  if (t.allow_lead && !(t.lead_incentive_paise > 0)) return 'Enter what a partner earns for a lead that buys';
  if (t.allow_direct && !(t.sale_incentive_paise > 0)) return 'Enter what a partner earns on a direct sale';
  if (t.lead_incentive_paise < 0 || t.sale_incentive_paise < 0) return 'Incentives cannot be negative';
  if (t.lead_incentive_paise >= t.price_paise || t.sale_incentive_paise >= t.price_paise) return 'The incentive must be less than the selling price';
  if (t.stock_units != null && (!Number.isInteger(t.stock_units) || t.stock_units < 0)) return 'Stock is a whole number';
  if (!Number.isInteger(t.lead_valid_days) || t.lead_valid_days < 7 || t.lead_valid_days > 30) return 'A lead stays valid for 7 to 30 days';
  const days = (t.valid_until.getTime() - now.getTime()) / 86400_000;
  if (!(days > 0)) return 'The offer must end in the future';
  if (days > 366) return 'An offer can run for up to a year';
  return null;
}

/** Fields whose change needs partners to accept again (a new version). */
const KEYS: (keyof Terms)[] = ['description', 'mrp_paise', 'price_paise', 'allow_lead', 'allow_direct', 'lead_incentive_paise', 'sale_incentive_paise', 'customer_offer', 'stock_units', 'delivery_by', 'warranty', 'return_policy', 'lead_valid_days'];

export function sameTerms(a: Terms, b: Terms): boolean {
  const v = (x: unknown) => (x === undefined || x === '' ? null : typeof x === 'boolean' ? Number(x) : x);
  return KEYS.every((k) => v(a[k]) === v(b[k])) && Math.abs(a.valid_until.getTime() - b.valid_until.getTime()) < 60_000;
}

/** The incentive a lead or a sale earns under some terms. */
export const incentiveFor = (t: Pick<Terms, 'lead_incentive_paise' | 'sale_incentive_paise'>, kind: 'lead' | 'direct') =>
  kind === 'lead' ? t.lead_incentive_paise : t.sale_incentive_paise;

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // no 0/O, 1/I: read out over the phone
export function referralCode(len = 8): string {
  const b = crypto.randomBytes(len);
  return Array.from(b, (x) => ALPHABET[x % ALPHABET.length]).join('');
}

/** The text in a partner's QR: the app's Play Store page carrying the referral, so a new install opens the offer. */
export const referralQrText = (playUrl: string, code: string) => `${playUrl}${playUrl.includes('?') ? '&' : '?'}referrer=${encodeURIComponent(`aayme_ref=${code}`)}`;

/** A referral code read from a QR, an install referrer or typed in. */
export function codeFromReferral(text: string): string | null {
  const t = String(text ?? '').trim();
  const m = t.match(/aayme_ref(?:=|%3D)([A-Za-z0-9]{6,12})/i) ?? t.match(/^AYR-([A-Za-z0-9]{6,12})$/i);
  return m ? m[1].toUpperCase() : null;
}
