/*
 * Pure coin rules of the Business Network (no database here, so every rule is unit-tested on its own).
 * Money is integer paise; coins are whole numbers.
 */

export interface CoinRules { enabled: boolean; coins_per_100: number; coin_value_paise: number; hold_days: number; expiry_days: number | null; min_redeem_coins: number }

export const DEFAULT_RULES: CoinRules = { enabled: false, coins_per_100: 10, coin_value_paise: 100, hold_days: 7, expiry_days: null, min_redeem_coins: 1 };

/** Checks rules a Main Retailer typed in. */
export function rulesProblem(r: CoinRules): string | null {
  const whole = [r.coins_per_100, r.coin_value_paise, r.hold_days, r.min_redeem_coins, r.expiry_days ?? 0];
  if (!whole.every(Number.isInteger)) return 'Use whole numbers';
  if (r.coins_per_100 < 1 || r.coins_per_100 > 1000) return 'Coins per ₹100 must be between 1 and 1000';
  if (r.coin_value_paise < 1 || r.coin_value_paise > 10000) return 'One coin must be worth between 1 paisa and ₹100';
  // the reward on a ₹100 sale is coins_per_100 x coin_value_paise paise; above ₹25 (a quarter) it is almost always a typing mistake
  if (r.coins_per_100 * r.coin_value_paise > 2500) return 'The reward is more than 25% of the sale. Lower the coins per ₹100 or the coin value.';
  if (r.hold_days < 0 || r.hold_days > 60) return 'Hold days must be between 0 and 60';
  if (r.expiry_days != null && (r.expiry_days < 7 || r.expiry_days > 1095)) return 'Coins can expire after 7 to 1095 days, or never';
  if (r.min_redeem_coins < 1 || r.min_redeem_coins > 100000) return 'Minimum coins to spend must be between 1 and 100000';
  return null;
}

export interface CoinLine { line_total_paise: number; coin_eligible: boolean | number | null }

/**
 * Coins on an order: only coin-eligible lines count; an order discount is spread over the lines by value, so the eligible
 * part carries its share of it. Delivery fee never counts. Coins are rounded down.
 */
export function coinsFor(lines: CoinLine[], discountPaise: number, coinsPer100: number): { base: number; coins: number } {
  const gross = lines.reduce((t, l) => t + Math.max(0, l.line_total_paise), 0);
  const eligible = lines.reduce((t, l) => t + (l.coin_eligible ? Math.max(0, l.line_total_paise) : 0), 0);
  if (gross <= 0 || eligible <= 0 || coinsPer100 <= 0) return { base: 0, coins: 0 };
  const discount = Math.min(Math.max(0, discountPaise), gross);
  const base = eligible - Math.round((discount * eligible) / gross);
  // base is paise: rupees x coins_per_100 / 100 = paise x coins_per_100 / 10000
  return { base, coins: Math.floor((base * coinsPer100) / 10000) };
}

/** After refunds on goods worth `goods`, the coins that still stand (in proportion, rounded down). */
export function coinsAfterRefund(originalCoins: number, goodsPaise: number, refundedPaise: number): number {
  if (goodsPaise <= 0) return 0;
  const kept = Math.max(0, goodsPaise - Math.max(0, refundedPaise));
  return Math.floor((originalCoins * kept) / goodsPaise);
}

/** The rupee value of some coins, in paise. */
export const coinValue = (coins: number, valuePaise: number) => Math.max(0, coins) * Math.max(0, valuePaise);

export interface Lot { id: number; coins: number; expired_coins: number; expires_at: Date | null }

/**
 * First in, first out: coins spent (reserved or redeemed) use up the oldest available lots first. Whatever is left unspent in a
 * lot past its expiry date expires. Returns how many more coins expire in each lot, and the balance that is left to spend
 * (negative when refunds took back coins that were already spent).
 */
export function expireFifo(lots: Lot[], spent: number, now: Date): { expire: { id: number; coins: number }[]; balance: number } {
  const ordered = [...lots].sort((a, b) => a.id - b.id);
  let spendLeft = Math.max(0, spent);
  let usableAll = 0;
  const expire: { id: number; coins: number }[] = [];
  for (const l of ordered) {
    const usable = Math.max(0, l.coins - l.expired_coins);
    const used = Math.min(usable, spendLeft);
    spendLeft -= used;
    const rest = usable - used;
    if (rest > 0 && l.expires_at && l.expires_at.getTime() <= now.getTime()) { expire.push({ id: l.id, coins: rest }); usableAll += used; }
    else usableAll += usable;
  }
  // spending beyond every lot (after a refund took coins back) shows as a negative balance
  return { expire, balance: usableAll - Math.max(0, spent) };
}
