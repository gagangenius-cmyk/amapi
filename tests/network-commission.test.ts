import request from 'supertest';
import bcrypt from 'bcryptjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../scripts/migrate';
import { createApp } from '../src/app';
import { exec, pool, q1 } from '../src/db/pool';

/*
 * Customer network commission, end to end: Ramesh brings a customer, the customer buys ₹1,000 of groceries at Ganesh's store,
 * Ganesh owes ₹40 (Ramesh ₹15, AAYME ₹25), Ganesh pays, Ramesh withdraws, a later refund is recovered.
 */
const app = createApp();
let n = 0;
const phone = () => String(9400000000 + ++n);
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const login = async (p: string) => (await request(app).post('/api/v1/auth/login').send({ phone: p, password: 'password123' }).expect(200)).body.access_token as string;

async function admin() {
  const p = phone();
  await exec(pool, "INSERT INTO users (role, phone, name, password_hash) VALUES ('admin',?,?,?)", [p, 'Admin', await bcrypt.hash('password123', 4)]);
  return login(p);
}
async function distributor() {
  const p = phone();
  const r = await request(app).post('/api/v1/auth/register').send({ role: 'distributor', phone: p, email: `nd${p}@c.test`, name: 'Owner', password: 'password123', business_name: 'Dist ' + p }).expect(201);
  return { id: r.body.id as number, token: r.body.access_token as string };
}
async function liveRetailer(a: string, d: { token: string }, subscribe = true) {
  const plan = (await request(app).post('/api/v1/admin/retailer-plans').set(auth(a)).send({ name: 'Net ' + ++n, days: 30, price: '500', commission_new: 10 }).expect(201)).body;
  const p = phone();
  const sale = (await request(app).post('/api/v1/sales/sell').set(auth(d.token)).send({ plan_id: plan.id, retailer: { name: 'Shop Owner', phone: p, shop_name: 'Store ' + p, pincode: '400001', password: 'password123' }, method: 'cash' }).expect(201)).body;
  if (subscribe) await request(app).post(`/api/v1/admin/subscription-sales/${sale.id}/confirm`).set(auth(a)).expect(200);
  const token = await login(p);
  const s = (await request(app).get('/api/v1/store/me').set(auth(token)).expect(200)).body;
  return { id: sale.retailer_id as number, phone: p, token, code: s.store_code as string };
}
async function customer(over: object = {}) {
  const p = phone();
  const r = await request(app).post('/api/v1/customer/register').send({ name: 'Cust ' + p, phone: p, password: 'password123', address: '1 Main Road', pincode: '400001', lat: 19.07, lng: 72.87, ...over }).expect(201);
  return { id: r.body.id as number, token: r.body.access_token as string, phone: p };
}
const product = async (r: { token: string }, over: object = {}) =>
  (await request(app).post('/api/v1/store/products').set(auth(r.token)).send({ name: 'Atta ' + ++n, price: '1000', stock_qty: 50, category: 'Grocery', ...over }).expect(201)).body.id as number;
async function deliveredOrder(c: { token: string }, seller: { id: number; token: string }, productId: number, qty = 1) {
  const o = (await request(app).post('/api/v1/customer/orders').set(auth(c.token)).send({ retailer_id: seller.id, items: [{ product_id: productId, qty }], payment_method: 'cod', address: '12 Park Street' }).expect(201)).body;
  await request(app).post(`/api/v1/store/orders/${o.id}/transition`).set(auth(seller.token)).send({ to: 'accepted' }).expect(200);
  await request(app).post(`/api/v1/store/orders/${o.id}/transition`).set(auth(seller.token)).send({ to: 'delivered' }).expect(200);
  return o.id as number;
}
const summary = async (r: { token: string }) => (await request(app).get('/api/v1/store/network/summary').set(auth(r.token)).expect(200)).body;
const settings = (a: string, body: object) => request(app).put('/api/v1/admin/network/settings').set(auth(a)).send(body);

let a: string; let d: { id: number; token: string };
beforeAll(async () => {
  await migrate(true);
  a = await admin(); d = await distributor();
  await request(app).put('/api/v1/admin/settings').set(auth(a)).send({ company_upi_id: 'aayme@okaxis', company_payee: 'AAYME' }).expect(200);
});
afterAll(async () => { await pool.end(); });

describe('customer ownership', () => {
  it('belongs to the store whose QR they joined by; a later QR scan does not change it', async () => {
    const ramesh = await liveRetailer(a, d); const ganesh = await liveRetailer(a, d);
    const c = await customer({ store_code: ramesh.code });
    await request(app).post('/api/v1/customer/scan').set(auth(c.token)).send({ code: ganesh.code }).expect(200);
    expect((await q1<any>(pool, 'SELECT owner_retailer_id, source FROM customer_owners WHERE customer_id = ?', [c.id]))).toMatchObject({ owner_retailer_id: ramesh.id, source: 'qr_signup' });
  });
  it('without a QR: the retailer who added the phone first owns them; ordering from a store does not claim them', async () => {
    const ramesh = await liveRetailer(a, d); const ganesh = await liveRetailer(a, d);
    const p = phone();
    await request(app).post('/api/v1/store/customers').set(auth(ramesh.token)).send({ name: 'Walk In', phone: p }).expect(201);
    await request(app).post('/api/v1/store/customers').set(auth(ganesh.token)).send({ name: 'Walk In', phone: p }).expect(201);
    const c = (await request(app).post('/api/v1/customer/register').send({ name: 'Walk In', phone: p, password: 'password123' }).expect(201)).body;
    expect((await q1<any>(pool, 'SELECT owner_retailer_id, source FROM customer_owners WHERE customer_id = ?', [c.id]))).toMatchObject({ owner_retailer_id: ramesh.id, source: 'retailer_added' });
  });
  it('an admin can move a customer, with a reason, and it is on the record', async () => {
    const ramesh = await liveRetailer(a, d); const ganesh = await liveRetailer(a, d);
    const c = await customer({ store_code: ramesh.code });
    expect((await request(app).put(`/api/v1/admin/network/owners/${c.id}`).set(auth(a)).send({ store_code: ganesh.code, reason: 'x' })).status).toBe(400);   // reason too short
    await request(app).put(`/api/v1/admin/network/owners/${c.id}`).set(auth(a)).send({ store_code: ganesh.code, reason: 'Customer moved, both shops agreed' }).expect(200);
    const view = (await request(app).get('/api/v1/admin/network/owners').query({ phone: c.phone }).set(auth(a)).expect(200)).body;
    expect(view.owner.retailer_id).toBe(ganesh.id);
    expect(view.history).toHaveLength(1);
  });
});

describe('cross-store commission', () => {
  it('Ramesh’s customer buys ₹1,000 at Ganesh: Ganesh owes ₹40, Ramesh earns ₹15, AAYME ₹25; Ramesh’s own sale is free', async () => {
    await settings(a, { enabled: true, total_pct: 4, owner_pct: 1.5, hold_days: 0, min_payout: '10', min_order: '0' }).expect(200);
    const ramesh = await liveRetailer(a, d); const ganesh = await liveRetailer(a, d);
    const c = await customer({ store_code: ramesh.code });

    // same store: nothing
    await deliveredOrder(c, ramesh, await product(ramesh));
    expect((await summary(ramesh)).dues.owed).toBe('0.00');

    // the seller sees the commission on the order before accepting
    const pid = await product(ganesh);
    const o = (await request(app).post('/api/v1/customer/orders').set(auth(c.token)).send({ retailer_id: ganesh.id, items: [{ product_id: pid, qty: 1 }], payment_method: 'upi', address: '12 Park' })).body;
    const view = (await request(app).get(`/api/v1/store/orders/${o.id}`).set(auth(ganesh.token)).expect(200)).body;
    expect(view.network).toMatchObject({ commission_pct: [4], commission: null });

    // delivered but not paid yet (UPI): no commission; paid → charged exactly once
    await request(app).post(`/api/v1/store/orders/${o.id}/transition`).set(auth(ganesh.token)).send({ to: 'accepted' }).expect(200);
    await request(app).post(`/api/v1/store/orders/${o.id}/transition`).set(auth(ganesh.token)).send({ to: 'delivered' }).expect(200);
    expect(await q1(pool, 'SELECT id FROM network_commissions WHERE order_id = ?', [o.id])).toBeUndefined();
    await request(app).post(`/api/v1/store/orders/${o.id}/mark-paid`).set(auth(ganesh.token)).send({ upi_ref: 'UPI123456' }).expect(200);
    await request(app).post(`/api/v1/store/orders/${o.id}/mark-paid`).set(auth(ganesh.token)).send({}).expect(200);
    const nc = (await q1<any>(pool, 'SELECT * FROM network_commissions WHERE order_id = ?', [o.id]))!;
    expect([Number(nc.total_paise), Number(nc.owner_paise), Number(nc.company_paise)]).toEqual([4000, 1500, 2500]);

    // Ramesh: pending until Ganesh pays (hold is 0 days here)
    let r = await summary(ramesh);
    expect(r.my_customers).toBe(1);
    expect(r.earnings).toMatchObject({ pending: '15.00', available: '0.00', cross_store_orders: 1 });
    const g = await summary(ganesh);
    expect(g.dues).toMatchObject({ owed: '40.00', outstanding: '40.00' });
    expect(g.pay_to.upi_link).toContain('am=40.00');

    // Ganesh pays more than due → refused; pays ₹40 → admin confirms → Ramesh's ₹15 becomes available
    expect((await request(app).post('/api/v1/store/network/dues/payments').set(auth(ganesh.token)).send({ amount: '50', utr: 'UTR' + n + 'ABCDEF' })).status).toBe(409);
    const pay = (await request(app).post('/api/v1/store/network/dues/payments').set(auth(ganesh.token)).send({ amount: '40', utr: 'UTR' + n + 'GHIJKL' }).expect(201)).body;
    await request(app).post(`/api/v1/admin/network/dues-payments/${pay.id}/confirm`).set(auth(a)).expect(200);
    r = await summary(ramesh);
    expect(r.earnings).toMatchObject({ pending: '0.00', available: '15.00', withdrawable: '15.00' });

    // withdraw → admin pays → withdrawn
    const out = (await request(app).post('/api/v1/store/network/payouts').set(auth(ramesh.token)).send({ upi_id: 'ramesh@okhdfc' }).expect(201)).body;
    expect(out.amount).toBe('15.00');
    expect((await request(app).post('/api/v1/store/network/payouts').set(auth(ramesh.token)).send({ upi_id: 'ramesh@okhdfc' })).status).toBe(409);
    await request(app).post(`/api/v1/admin/network/payouts/${out.id}/paid`).set(auth(a)).send({ reference: 'NEFT998877' }).expect(200);
    expect((await summary(ramesh)).earnings).toMatchObject({ withdrawn: '15.00', available: '0.00' });

    // a half refund after the payout: commission halves, ₹7.50 is to be recovered from Ramesh's next payout
    await request(app).post(`/api/v1/store/orders/${o.id}/refund`).set(auth(ganesh.token)).send({ amount: '500', reason: 'Damaged pack' }).expect(200);
    expect((await request(app).post(`/api/v1/store/orders/${o.id}/refund`).set(auth(ganesh.token)).send({ amount: '600', reason: 'Too much' })).status).toBe(409);
    r = await summary(ramesh);
    expect(r.earnings).toMatchObject({ to_recover: '7.50', reversed: '7.50' });
    expect((await summary(ganesh)).dues).toMatchObject({ owed: '20.00', credit: '20.00', outstanding: '0.00' });

    // the company view adds up
    const adm = (await request(app).get('/api/v1/admin/network/summary').set(auth(a)).expect(200)).body;
    expect(Number(adm.cross_store_orders)).toBeGreaterThanOrEqual(1);
  });

  it('commission base excludes GST and the delivery fee; a full refund before payout reverses the owner share', async () => {
    await settings(a, { enabled: true, total_pct: 4, owner_pct: 1.5, hold_days: 7 }).expect(200);
    const ramesh = await liveRetailer(a, d); const ganesh = await liveRetailer(a, d);
    const c = await customer({ store_code: ramesh.code });
    const oid = await deliveredOrder(c, ganesh, await product(ganesh, { price: '1180', gst_rate_bps: 1800 }));
    const nc = (await q1<any>(pool, 'SELECT * FROM network_commissions WHERE order_id = ?', [oid]))!;
    expect(Number(nc.base_paise)).toBe(100000);
    expect(Number(nc.total_paise)).toBe(4000);
    await request(app).post(`/api/v1/store/orders/${oid}/refund`).set(auth(ganesh.token)).send({ amount: '1180', reason: 'Returned' }).expect(200);
    expect((await q1<any>(pool, 'SELECT owner_status, total_paise FROM network_commissions WHERE order_id = ?', [oid]))).toMatchObject({ owner_status: 'reversed', total_paise: 0 });
  });

  it('category rates apply; an owner without an active plan earns nothing and the seller pays only the company share', async () => {
    await settings(a, { enabled: true, total_pct: 4, owner_pct: 1.5 }).expect(200);
    await request(app).put('/api/v1/admin/network/rates').set(auth(a)).send({ category: 'Mobiles', total_pct: 2, owner_pct: 0.5 }).expect(200);
    expect((await request(app).put('/api/v1/admin/network/rates').set(auth(a)).send({ category: 'Bad', total_pct: 2, owner_pct: 3 })).status).toBe(400);
    const ramesh = await liveRetailer(a, d); const ganesh = await liveRetailer(a, d);
    const c = await customer({ store_code: ramesh.code });
    const oid = await deliveredOrder(c, ganesh, await product(ganesh, { category: 'mobiles', price: '10000', stock_qty: 5 }));
    expect((await q1<any>(pool, 'SELECT total_paise, owner_paise FROM network_commissions WHERE order_id = ?', [oid]))).toMatchObject({ total_paise: 20000, owner_paise: 5000 });

    await exec(pool, "UPDATE retailer_subscriptions SET status = 'expired' WHERE retailer_id = ?", [ramesh.id]);
    const oid2 = await deliveredOrder(c, ganesh, await product(ganesh));
    expect((await q1<any>(pool, 'SELECT total_paise, owner_paise, owner_status FROM network_commissions WHERE order_id = ?', [oid2]))).toMatchObject({ total_paise: 2500, owner_paise: 0, owner_status: 'forfeited' });
  });

  it('switched off: no network orders', async () => {
    await settings(a, { enabled: false }).expect(200);
    const ramesh = await liveRetailer(a, d); const ganesh = await liveRetailer(a, d);
    const c = await customer({ store_code: ramesh.code });
    const oid = await deliveredOrder(c, ganesh, await product(ganesh));
    expect(await q1(pool, 'SELECT id FROM network_commissions WHERE order_id = ?', [oid])).toBeUndefined();
    await settings(a, { enabled: true }).expect(200);
  });
});
