import request from 'supertest';
import bcrypt from 'bcryptjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../scripts/migrate';
import { createApp } from '../src/app';
import { exec, pool, q1 } from '../src/db/pool';

/*
 * Partner incentives, end to end: Ramesh promotes a phone; Mohan joins and shares his code. A customer orders in the app with
 * Mohan's code, the order is delivered and paid: Mohan earns ₹500 a unit. Ramesh pays his dues, the hold passes, Mohan withdraws.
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
  const r = await request(app).post('/api/v1/auth/register').send({ role: 'distributor', phone: p, email: `pi${p}@c.test`, name: 'Owner', password: 'password123', business_name: 'Dist ' + p }).expect(201);
  return { id: r.body.id as number, token: r.body.access_token as string };
}
async function shop() {
  const plan = (await request(app).post('/api/v1/admin/retailer-plans').set(auth(a)).send({ name: 'PI ' + ++n, days: 30, price: '500', commission_new: 10 }).expect(201)).body;
  const p = phone();
  const sale = (await request(app).post('/api/v1/sales/sell').set(auth(d.token)).send({ plan_id: plan.id, retailer: { name: 'Owner ' + p, phone: p, shop_name: 'Shop ' + p, pincode: '221106', password: 'password123' }, method: 'cash' }).expect(201)).body;
  await request(app).post(`/api/v1/admin/subscription-sales/${sale.id}/confirm`).set(auth(a)).expect(200);
  const token = await login(p);
  const s = (await request(app).get('/api/v1/store/me').set(auth(token)).expect(200)).body;
  return { id: sale.retailer_id as number, phone: p, token, code: s.store_code as string };
}
async function customer(storeCode: string) {
  const p = phone();
  const r = await request(app).post('/api/v1/customer/register').send({ name: 'Cust ' + p, phone: p, password: 'password123', address: '1 Main Road', pincode: '221106', store_code: storeCode }).expect(201);
  return { id: r.body.id as number, phone: p, token: r.body.access_token as string };
}
async function promote(owner: { token: string }, over: object = {}) {
  const productId = (await request(app).post('/api/v1/store/products').set(auth(owner.token)).send({ name: 'Phone ' + ++n, price: '15000', stock_qty: 50, category: 'Mobile' }).expect(201)).body.id as number;
  const id = (await request(app).post('/api/v1/store/promotions').set(auth(owner.token)).send({
    title: 'Phone', store_product_id: productId, price: '15000', allow_lead: true, allow_direct: true, lead_incentive: '100', sale_incentive: '500', lead_valid_days: 15, valid_days: 30, target_method: 'same', ...over,
  }).expect(201)).body.id as number;
  return { id, productId };
}
async function join(s: { token: string }, id: number) {
  const o = (await request(app).get(`/api/v1/store/offers/${id}`).set(auth(s.token)).expect(200)).body;
  return (await request(app).post(`/api/v1/store/offers/${id}/accept`).set(auth(s.token)).send({ version_id: o.terms.id, agree: true }).expect(200)).body.referral_code as string;
}
const order = (c: { token: string }, sellerId: number, productId: number, qty: number, referral_code?: string) =>
  request(app).post('/api/v1/customer/orders').set(auth(c.token)).send({ retailer_id: sellerId, items: [{ product_id: productId, qty }], payment_method: 'cod', address: '12 Park Street', referral_code });
const move = (owner: { token: string }, id: number, to: string) => request(app).post(`/api/v1/store/orders/${id}/transition`).set(auth(owner.token)).send({ to }).expect(200);
const summary = async (s: { token: string }) => (await request(app).get('/api/v1/store/incentives/summary').set(auth(s.token)).expect(200)).body;

let a: string; let d: { id: number; token: string };
beforeAll(async () => {
  await migrate(true);
  a = await admin(); d = await distributor();
  await request(app).put('/api/v1/admin/settings').set(auth(a)).send({ company_upi_id: 'aayme@okaxis', company_payee: 'AAYME' }).expect(200);
  await request(app).put('/api/v1/admin/incentives/settings').set(auth(a)).send({ hold_days: 0, min_payout: '100' }).expect(200);
});
afterAll(async () => { await pool.end(); });

describe('direct sale through a referral code', () => {
  it('earns per unit once delivered and paid, waits for the owner to pay, then is withdrawn to UPI', async () => {
    const ramesh = await shop(); const mohan = await shop();
    const { id, productId } = await promote(ramesh);
    const code = await join(mohan, id);
    const c = await customer(ramesh.code);
    const o = (await order(c, ramesh.id, productId, 2, code).expect(201)).body;
    expect((await summary(mohan)).wallet.open_orders).toBe(1);
    await move(ramesh, o.id, 'accepted'); await move(ramesh, o.id, 'delivered');
    const owner = (await request(app).get(`/api/v1/store/orders/${o.id}`).set(auth(ramesh.token)).expect(200)).body;
    expect(owner.partner).toMatchObject({ via: 'referral_code', incentive: 1000, status: 'earned' });

    // not withdrawable until Ramesh pays the ₹1,000 he owes
    let s = await summary(mohan);
    expect(s.wallet).toMatchObject({ pending: 1000, available: 0 });
    expect((await summary(ramesh)).dues).toMatchObject({ owed: 1000, outstanding: 1000 });
    expect((await request(app).post('/api/v1/store/incentives/payouts').set(auth(mohan.token)).send({ kind: 'upi', upi_id: 'mohan@okaxis' })).status).toBe(409);

    const pay = (await request(app).post('/api/v1/store/incentives/dues/payments').set(auth(ramesh.token)).send({ amount: '1000', utr: 'UTR' + n + '0001' }).expect(201)).body;
    await request(app).post(`/api/v1/admin/incentives/dues-payments/${pay.id}/confirm`).set(auth(a)).expect(200);
    s = await summary(mohan);
    expect(s.wallet).toMatchObject({ pending: 0, available: 1000, withdrawable: 1000 });

    const p = (await request(app).post('/api/v1/store/incentives/payouts').set(auth(mohan.token)).send({ kind: 'upi', upi_id: 'mohan@okaxis' }).expect(201)).body;
    expect(p).toMatchObject({ amount: 1000, status: 'requested' });
    await request(app).post(`/api/v1/admin/incentives/payouts/${p.id}/paid`).set(auth(a)).send({ reference: 'REF' + n + '0001' }).expect(200);
    expect((await summary(mohan)).wallet).toMatchObject({ available: 0, withdrawn: 1000 });
  });

  it('a code for another shop, or an order without the promoted product, earns nothing', async () => {
    const ramesh = await shop(); const mohan = await shop(); const other = await shop();
    const { id } = await promote(ramesh);
    const code = await join(mohan, id);
    const otherProduct = (await request(app).post('/api/v1/store/products').set(auth(other.token)).send({ name: 'Case', price: '200', stock_qty: 5 }).expect(201)).body.id;
    const c = await customer(other.code);
    const o = (await order(c, other.id, otherProduct, 1, code).expect(201)).body;
    expect(await q1(pool, 'SELECT 1 FROM order_attributions WHERE order_id = ?', [o.id])).toBeNull();
  });

  it('cancelled orders earn nothing; a refund shrinks the incentive; a full refund reverses it', async () => {
    const ramesh = await shop(); const mohan = await shop();
    const { id, productId } = await promote(ramesh);
    const code = await join(mohan, id);
    const c = await customer(ramesh.code);
    const cancelled = (await order(c, ramesh.id, productId, 1, code).expect(201)).body;
    await request(app).post(`/api/v1/customer/orders/${cancelled.id}/cancel`).set(auth(c.token)).expect(200);
    expect((await q1<any>(pool, 'SELECT status FROM order_attributions WHERE order_id = ?', [cancelled.id]))!.status).toBe('cancelled');

    const o = (await order(c, ramesh.id, productId, 2, code).expect(201)).body;
    await move(ramesh, o.id, 'accepted'); await move(ramesh, o.id, 'delivered');
    await request(app).post(`/api/v1/store/orders/${o.id}/refund`).set(auth(ramesh.token)).send({ amount: '15000', reason: 'One returned' }).expect(200);
    expect(Number((await q1<any>(pool, 'SELECT amount_paise FROM partner_incentives WHERE order_id = ?', [o.id]))!.amount_paise)).toBe(50000);
    await request(app).post(`/api/v1/store/orders/${o.id}/refund`).set(auth(ramesh.token)).send({ amount: '15000', reason: 'Both returned' }).expect(200);
    expect((await q1<any>(pool, 'SELECT amount_paise, status FROM partner_incentives WHERE order_id = ?', [o.id]))).toMatchObject({ amount_paise: 0, status: 'reversed' });
  });
});

describe('leads', () => {
  it('a lead marked sold goes into the wallet; an app order on the same lead never pays twice', async () => {
    const ramesh = await shop(); const mohan = await shop();
    const { id, productId } = await promote(ramesh);
    await join(mohan, id);
    const c = await customer(ramesh.code);
    const lead = (await request(app).post(`/api/v1/store/offers/${id}/leads`).set(auth(mohan.token)).send({ kind: 'lead', customer_name: 'Ravi', customer_phone: c.phone, consent: true }).expect(201)).body;
    // the customer orders in the app without a code: the open lead brings the order to Mohan
    const o = (await order(c, ramesh.id, productId, 1).expect(201)).body;
    expect((await q1<any>(pool, 'SELECT source, lead_id FROM order_attributions WHERE order_id = ?', [o.id]))).toMatchObject({ source: 'lead', lead_id: lead.id });
    await move(ramesh, o.id, 'accepted'); await move(ramesh, o.id, 'delivered');
    expect((await q1<any>(pool, 'SELECT status FROM promotion_leads WHERE id = ?', [lead.id]))!.status).toBe('won');
    expect((await summary(mohan)).wallet.pending).toBe(100);
    expect((await request(app).post(`/api/v1/store/leads/${lead.id}/status`).set(auth(ramesh.token)).send({ status: 'won' })).status).toBe(409);
    expect(Number((await q1<any>(pool, 'SELECT COUNT(*) n FROM partner_incentives WHERE lead_id = ?', [lead.id]))!.n)).toBe(1);
  });

  it('app credit pays the partner’s own dues; an admin can reverse a disputed incentive', async () => {
    const ramesh = await shop(); const mohan = await shop();
    const r1 = await promote(ramesh); await join(mohan, r1.id);
    const m1 = await promote(mohan); await join(ramesh, m1.id);
    // Mohan earns ₹100 on Ramesh's offer, and owes Ramesh ₹100 on his own
    const l1 = (await request(app).post(`/api/v1/store/offers/${r1.id}/leads`).set(auth(mohan.token)).send({ kind: 'lead', customer_name: 'A', customer_phone: '9822222222', consent: true }).expect(201)).body;
    const l2 = (await request(app).post(`/api/v1/store/offers/${m1.id}/leads`).set(auth(ramesh.token)).send({ kind: 'lead', customer_name: 'B', customer_phone: '9833333333', consent: true }).expect(201)).body;
    await request(app).post(`/api/v1/store/leads/${l1.id}/status`).set(auth(ramesh.token)).send({ status: 'won' }).expect(200);
    await request(app).post(`/api/v1/store/leads/${l2.id}/status`).set(auth(mohan.token)).send({ status: 'won' }).expect(200);
    const pay = (await request(app).post('/api/v1/store/incentives/dues/payments').set(auth(ramesh.token)).send({ amount: '100', utr: 'UTR' + n + '0002' }).expect(201)).body;
    await request(app).post(`/api/v1/admin/incentives/dues-payments/${pay.id}/confirm`).set(auth(a)).expect(200);
    expect((await summary(mohan)).wallet.available).toBe(100);
    await request(app).post('/api/v1/store/incentives/payouts').set(auth(mohan.token)).send({ kind: 'app_credit' }).expect(201);
    expect((await summary(mohan)).dues.outstanding).toBe(0);
    expect((await summary(ramesh)).wallet.available).toBe(100);         // Mohan's wallet payment freed Ramesh's incentive

    const l3 = (await request(app).post(`/api/v1/store/offers/${r1.id}/leads`).set(auth(mohan.token)).send({ kind: 'lead', customer_name: 'C', customer_phone: '9844444444', consent: true }).expect(201)).body;
    await request(app).post(`/api/v1/store/leads/${l3.id}/status`).set(auth(ramesh.token)).send({ status: 'won' }).expect(200);
    const row = (await q1<any>(pool, 'SELECT id FROM partner_incentives WHERE lead_id = ?', [l3.id]))!;
    await request(app).post(`/api/v1/admin/incentives/${row.id}/reverse`).set(auth(a)).send({ reason: 'Customer says no purchase' }).expect(200);
    expect((await summary(ramesh)).dues.outstanding).toBe(0);
  });
});
