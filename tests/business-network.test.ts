import request from 'supertest';
import bcrypt from 'bcryptjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../scripts/migrate';
import { createApp } from '../src/app';
import { exec, pool, q1 } from '../src/db/pool';

/*
 * Business Network, phase 1, end to end: Ramesh (Main Retailer) adds Ganesh as a Sub Retailer. Ganesh's customer buys a ₹1,000
 * charger at Ramesh's shop: Ganesh earns 100 coins (10 per ₹100), spendable only at Ramesh's counter, and no network commission is charged.
 */
const app = createApp();
let n = 0;
const phone = () => String(9500000000 + ++n);
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const login = async (p: string) => (await request(app).post('/api/v1/auth/login').send({ phone: p, password: 'password123' }).expect(200)).body.access_token as string;

async function admin() {
  const p = phone();
  await exec(pool, "INSERT INTO users (role, phone, name, password_hash) VALUES ('admin',?,?,?)", [p, 'Admin', await bcrypt.hash('password123', 4)]);
  return login(p);
}
async function distributor() {
  const p = phone();
  const r = await request(app).post('/api/v1/auth/register').send({ role: 'distributor', phone: p, email: `bn${p}@c.test`, name: 'Owner', password: 'password123', business_name: 'Dist ' + p }).expect(201);
  return { id: r.body.id as number, token: r.body.access_token as string };
}
async function liveRetailer() {
  const plan = (await request(app).post('/api/v1/admin/retailer-plans').set(auth(a)).send({ name: 'BN ' + ++n, days: 30, price: '500', commission_new: 10 }).expect(201)).body;
  const p = phone();
  const sale = (await request(app).post('/api/v1/sales/sell').set(auth(d.token)).send({ plan_id: plan.id, retailer: { name: 'Shop Owner', phone: p, shop_name: 'Store ' + p, pincode: '221106', password: 'password123' }, method: 'cash' }).expect(201)).body;
  await request(app).post(`/api/v1/admin/subscription-sales/${sale.id}/confirm`).set(auth(a)).expect(200);
  const token = await login(p);
  const s = (await request(app).get('/api/v1/store/me').set(auth(token)).expect(200)).body;
  return { id: sale.retailer_id as number, phone: p, token, code: s.store_code as string };
}
async function addSub(main: { token: string }) {
  const p = phone();
  const r = (await request(app).post('/api/v1/store/subs').set(auth(main.token)).send({ name: 'Ganesh', phone: p, shop_name: 'Ganesh Kirana', pincode: '221106', password: 'password123' }).expect(201)).body;
  const token = await login(p);
  return { id: r.id as number, phone: p, token, code: r.store_code as string };
}
async function customer(storeCode: string) {
  const p = phone();
  const r = await request(app).post('/api/v1/customer/register').send({ name: 'Cust ' + p, phone: p, password: 'password123', address: '1 Main Road', pincode: '221106', store_code: storeCode }).expect(201);
  return { id: r.body.id as number, token: r.body.access_token as string };
}
const product = async (r: { token: string }, over: object = {}) =>
  (await request(app).post('/api/v1/store/products').set(auth(r.token)).send({ name: 'Charger ' + ++n, price: '1000', stock_qty: 50, category: 'Mobile', ...over }).expect(201)).body.id as number;
async function deliveredOrder(c: { token: string }, seller: { id: number; token: string }, productId: number, qty = 1) {
  const o = (await request(app).post('/api/v1/customer/orders').set(auth(c.token)).send({ retailer_id: seller.id, items: [{ product_id: productId, qty }], payment_method: 'cod', address: '12 Park Street' }).expect(201)).body;
  await request(app).post(`/api/v1/store/orders/${o.id}/transition`).set(auth(seller.token)).send({ to: 'accepted' }).expect(200);
  await request(app).post(`/api/v1/store/orders/${o.id}/transition`).set(auth(seller.token)).send({ to: 'delivered' }).expect(200);
  return o.id as number;
}
const coinsOn = (main: { token: string }, over: object = {}) =>
  request(app).put('/api/v1/store/coins/rules').set(auth(main.token)).send({ enabled: true, coins_per_100: 10, coin_value: '1', hold_days: 0, expiry_days: null, min_redeem_coins: 1, ...over });
const myCoins = async (sub: { token: string }) => (await request(app).get('/api/v1/store/main-retailer').set(auth(sub.token)).expect(200)).body;

let a: string; let d: { id: number; token: string };
beforeAll(async () => {
  await migrate(true);
  a = await admin(); d = await distributor();
  await request(app).put('/api/v1/admin/settings').set(auth(a)).send({ company_upi_id: 'aayme@okaxis', company_payee: 'AAYME' }).expect(200);
  await request(app).put('/api/v1/admin/network/settings').set(auth(a)).send({ enabled: true, total_pct: 4, owner_pct: 1.5, hold_days: 0, min_payout: '10', min_order: '0' }).expect(200);
});
afterAll(async () => { await pool.end(); });

describe('Sub Retailers', () => {
  it('a Main Retailer adds a Sub Retailer, who gets their own login and a live shop on the Main Retailer plan', async () => {
    const ramesh = await liveRetailer();
    const ganesh = await addSub(ramesh);
    const me = (await request(app).get('/api/v1/store/me').set(auth(ganesh.token)).expect(200)).body;
    expect(me.live).toBe(true);
    expect(me.network).toMatchObject({ role: 'sub', parent: { id: ramesh.id }, plan_via: 'main_retailer' });
    expect((await request(app).get('/api/v1/store/me').set(auth(ramesh.token)).expect(200)).body.network).toMatchObject({ role: 'main', sub_count: 1 });
    const list = (await request(app).get('/api/v1/store/subs').set(auth(ramesh.token)).expect(200)).body;
    expect(list.subs.map((s: any) => s.id)).toEqual([ganesh.id]);
  });

  it('only one level: a Sub Retailer cannot add Sub Retailers; a phone that has an account is refused', async () => {
    const ramesh = await liveRetailer();
    const ganesh = await addSub(ramesh);
    expect((await request(app).post('/api/v1/store/subs').set(auth(ganesh.token)).send({ name: 'X', phone: phone(), shop_name: 'X Shop', pincode: '221106', password: 'password123' })).status).toBe(403);
    expect((await request(app).post('/api/v1/store/subs').set(auth(ramesh.token)).send({ name: 'X', phone: ganesh.phone, shop_name: 'X Shop', pincode: '221106', password: 'password123' })).body.code ?? 'PHONE_TAKEN').toBe('PHONE_TAKEN');
  });

  it("another shop cannot see or change someone else's Sub Retailer", async () => {
    const ramesh = await liveRetailer(); const other = await liveRetailer();
    const ganesh = await addSub(ramesh);
    expect((await request(app).get(`/api/v1/store/subs/${ganesh.id}`).set(auth(other.token))).status).toBe(404);
    expect((await request(app).post(`/api/v1/store/subs/${ganesh.id}/password`).set(auth(other.token)).send({ password: 'newpassword1' })).status).toBe(404);
  });
});

describe('coins', () => {
  it("the Sub Retailer's customer buys ₹1,000 at the Main Retailer: 100 coins, and no network commission", async () => {
    const ramesh = await liveRetailer(); await coinsOn(ramesh).expect(200);
    const ganesh = await addSub(ramesh);
    const c = await customer(ganesh.code);
    const order = await deliveredOrder(c, ramesh, await product(ramesh));
    expect(await q1(pool, 'SELECT 1 FROM network_commissions WHERE order_id = ?', [order])).toBeFalsy();
    const w = (await myCoins(ganesh)).wallets[0];
    expect(w).toMatchObject({ current: true, wallet: { available: 100, pending: 0, earned: 100 } });
    expect(w.wallet.available_value).toBe(100);
  });

  it('products marked as not earning coins earn none; coins are off until the Main Retailer switches them on', async () => {
    const ramesh = await liveRetailer();
    const ganesh = await addSub(ramesh);
    const c = await customer(ganesh.code);
    await deliveredOrder(c, ramesh, await product(ramesh));            // coins not switched on yet
    await coinsOn(ramesh).expect(200);
    await deliveredOrder(c, ramesh, await product(ramesh, { coin_eligible: false }));
    expect((await myCoins(ganesh)).wallets).toHaveLength(0);
  });

  it('coins are spent with a one-time code at the Main Retailer counter, never twice', async () => {
    const ramesh = await liveRetailer(); await coinsOn(ramesh).expect(200);
    const ganesh = await addSub(ramesh);
    await deliveredOrder(await customer(ganesh.code), ramesh, await product(ramesh));
    const r = (await request(app).post('/api/v1/store/main-retailer/coins/reserve').set(auth(ganesh.token)).send({ coins: 60 }).expect(201)).body;
    expect(r.code).toMatch(/^\d{6}$/);
    expect((await request(app).post('/api/v1/store/main-retailer/coins/reserve').set(auth(ganesh.token)).send({ coins: 50 })).status).toBe(409);   // only 40 left
    // another Main Retailer cannot take this code
    const other = await liveRetailer();
    expect((await request(app).get(`/api/v1/store/coins/redeem/${r.code}`).set(auth(other.token))).status).toBe(404);
    expect((await request(app).get(`/api/v1/store/coins/redeem/${r.code}`).set(auth(ramesh.token)).expect(200)).body).toMatchObject({ coins: 60, value: 60, holder_shop: 'Ganesh Kirana' });
    await request(app).post('/api/v1/store/coins/redeem').set(auth(ramesh.token)).send({ code: r.code, note: 'Bill 42' }).expect(200);
    expect((await request(app).post('/api/v1/store/coins/redeem').set(auth(ramesh.token)).send({ code: r.code })).status).toBe(404);
    expect((await myCoins(ganesh)).wallets[0].wallet).toMatchObject({ available: 40, redeemed: 60, reserved: 0 });
  });

  it('a cancelled code gives the coins back', async () => {
    const ramesh = await liveRetailer(); await coinsOn(ramesh).expect(200);
    const ganesh = await addSub(ramesh);
    await deliveredOrder(await customer(ganesh.code), ramesh, await product(ramesh));
    const r = (await request(app).post('/api/v1/store/main-retailer/coins/reserve').set(auth(ganesh.token)).send({ coins: 30 }).expect(201)).body;
    expect((await myCoins(ganesh)).wallets[0].wallet).toMatchObject({ available: 70, reserved: 30 });
    await request(app).post(`/api/v1/store/main-retailer/coins/reserve/${r.id}/cancel`).set(auth(ganesh.token)).expect(200);
    expect((await myCoins(ganesh)).wallets[0].wallet).toMatchObject({ available: 100, reserved: 0 });
  });

  it('a refund takes the coins back; coins already spent show as owed back', async () => {
    const ramesh = await liveRetailer(); await coinsOn(ramesh).expect(200);
    const ganesh = await addSub(ramesh);
    const order = await deliveredOrder(await customer(ganesh.code), ramesh, await product(ramesh));
    const r = (await request(app).post('/api/v1/store/main-retailer/coins/reserve').set(auth(ganesh.token)).send({ coins: 60 }).expect(201)).body;
    await request(app).post('/api/v1/store/coins/redeem').set(auth(ramesh.token)).send({ code: r.code }).expect(200);
    await request(app).post(`/api/v1/store/orders/${order}/refund`).set(auth(ramesh.token)).send({ amount: '1000', reason: 'Returned' }).expect(200);
    expect((await myCoins(ganesh)).wallets[0].wallet).toMatchObject({ available: 0, to_recover: 60, reversed: 100 });
  });

  it('coins are held for the returns window first', async () => {
    const ramesh = await liveRetailer(); await coinsOn(ramesh, { hold_days: 7 }).expect(200);
    const ganesh = await addSub(ramesh);
    await deliveredOrder(await customer(ganesh.code), ramesh, await product(ramesh));
    expect((await myCoins(ganesh)).wallets[0].wallet).toMatchObject({ pending: 100, available: 0 });
    expect((await request(app).post('/api/v1/store/main-retailer/coins/reserve').set(auth(ganesh.token)).send({ coins: 1 })).status).toBe(409);
  });

  it("the Sub Retailer's customer buying at an unrelated shop pays the normal network commission, not coins", async () => {
    const ramesh = await liveRetailer(); await coinsOn(ramesh).expect(200);
    const other = await liveRetailer(); await coinsOn(other).expect(200);
    const ganesh = await addSub(ramesh);
    const order = await deliveredOrder(await customer(ganesh.code), other, await product(other));
    expect(await q1(pool, 'SELECT 1 FROM coin_earnings WHERE order_id = ?', [order])).toBeFalsy();
    // the Sub Retailer earns as owner because its plan comes from the Main Retailer
    expect(await q1<any>(pool, 'SELECT owner_status FROM network_commissions WHERE order_id = ?', [order])).toMatchObject({ owner_status: 'available' });
  });

  it('after the link ends, coins already earned can still be spent there, and new orders earn none', async () => {
    const ramesh = await liveRetailer(); await coinsOn(ramesh).expect(200);
    const ganesh = await addSub(ramesh);
    const c = await customer(ganesh.code);
    await deliveredOrder(c, ramesh, await product(ramesh));
    await request(app).delete(`/api/v1/store/subs/${ganesh.id}`).set(auth(ramesh.token)).send({ reason: 'Closed the shop' }).expect(200);
    await deliveredOrder(c, ramesh, await product(ramesh));
    const w = (await myCoins(ganesh)).wallets[0];
    expect(w).toMatchObject({ current: false, wallet: { available: 100, earned: 100 } });
    await request(app).post('/api/v1/store/main-retailer/coins/reserve').set(auth(ganesh.token)).send({ coins: 10, parent_id: ramesh.id }).expect(201);
  });
});

describe('services', () => {
  it('a service has no stock: it can be ordered whatever the stock says', async () => {
    const ramesh = await liveRetailer();
    const id = await product(ramesh, { name: 'Phone repair', kind: 'service', stock_qty: 0 });
    const c = await customer(ramesh.code);
    const view = (await request(app).get(`/api/v1/customer/stores/${ramesh.id}/products`).set(auth(c.token)).expect(200)).body.products.find((p: any) => p.id === id);
    expect(view).toMatchObject({ kind: 'service', in_stock: true });
    await deliveredOrder(c, ramesh, id, 3);
  });
});
