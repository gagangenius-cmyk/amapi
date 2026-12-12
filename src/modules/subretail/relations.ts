import { Conn, q1 } from '../../db/pool';
import { currentSubscription } from '../retailerSales/retailerSales.routes';

/*
 * Who is under whom in the Business Network (one level only). Kept free of other network code so the store,
 * the network commission and the coins can all use it without importing each other.
 */

/** The Main Retailer this retailer sits under, if any. */
export async function parentOf(c: Conn, retailerId: number): Promise<number | null> {
  const r = await q1<any>(c, 'SELECT parent_retailer_id FROM retailer_relationships WHERE child_retailer_id = ?', [retailerId]);
  return r ? Number(r.parent_retailer_id) : null;
}

export async function subCount(c: Conn, retailerId: number): Promise<number> {
  return Number((await q1<any>(c, 'SELECT COUNT(*) n FROM retailer_relationships WHERE parent_retailer_id = ?', [retailerId]))!.n);
}

/**
 * Whether a retailer's AAYME plan is on: their own subscription, or (for a Sub Retailer, who is free) their Main Retailer's.
 * Returns which of the two it is, for screens that explain it.
 */
export async function planStatus(c: Conn, retailerId: number): Promise<{ active: boolean; via: 'own' | 'main_retailer' | null }> {
  if (await currentSubscription(c, retailerId)) return { active: true, via: 'own' };
  const parent = await parentOf(c, retailerId);
  if (parent && (await currentSubscription(c, parent))) return { active: true, via: 'main_retailer' };
  return { active: false, via: null };
}

export const planActive = async (c: Conn, retailerId: number) => (await planStatus(c, retailerId)).active;
