import request from 'supertest';
import bcrypt from 'bcryptjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../scripts/migrate';
import { createApp } from '../src/app';
import { exec, pool, q1 } from '../src/db/pool';

/*
 * Business admin (Phase 4): disputes, holds, hierarchy changes, listing take-downs, fraud signals and reports.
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
  const r = await request(app).post('/api/v1/auth/register').send({ role: 'distributor', phone: p, email: `ba${p}@c.test`, name: 'Owner', password: 'password123', business_name: 'Dist ' + p }).expect(201);
  return { id: r.body.id as number, token: r.body.access_token as string };
}
async function shop() {
  const plan = (await request(app).post('/api/v1/admin/retailer-plans').set(auth(a)).send({ name: 'BA ' + ++n, days: 30, price: '500', commission_new: 10 }).expect(201)).body;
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
  await request(app).put('/api/v1/admin/incentives/settings').set(auth(a)).send({ hold_days: 0, min_payout: '1' }).expect(200);
});
afterAll(async () => { await pool.end(); });

const newLead = (s: { token: string }, id: number, phone: string) =>
  request(app).post(`/api/v1/store/offers/${id}/leads`).set(auth(s.token)).send({ kind: 'lead', customer_name: 'Ravi', customer_phone: phone, consent: true }).expect(201).then((r) => r.body.id as number);

describe('disputes', () => {
  it('a partner claims a lead the owner marked not sold; the admin awards it and the owner is charged', async () => {
    const ramesh = await shop(); const mohan = await shop();
    const { id } = await promote(ramesh); await join(mohan, id);
    const lead = await newLead(mohan, id, '9877000001');
    await request(app).post(`/api/v1/store/leads/${lead}/status`).set(auth(ramesh.token)).send({ status: 'lost' }).expect(200);
    expect((await request(app).post('/api/v1/store/disputes').set(auth(mohan.token)).send({ kind: 'lead', ref_id: lead, message: 'short' })).status).toBe(400);
    const dsp = (await request(app).post('/api/v1/store/disputes').set(auth(mohan.token)).send({ kind: 'lead', ref_id: lead, message: 'Customer told me he bought it from the shop' }).expect(201)).body;
    expect((await request(app).post('/api/v1/store/disputes').set(auth(mohan.token)).send({ kind: 'lead', ref_id: lead, message: 'Customer told me he bought it again' })).status).toBe(409);
    // another shop cannot claim this lead
    const other = await shop();
    expect((await request(app).post('/api/v1/store/disputes').set(auth(other.token)).send({ kind: 'lead', ref_id: lead, message: 'Not my lead but trying anyway' })).status).toBe(404);
    const detail = (await request(app).get(`/api/v1/admin/business/disputes/${dsp.id}`).set(auth(a)).expect(200)).body;
    expect(detail.history.entry).toMatchObject({ id: lead, status: 'lost' });
    await request(app).post(`/api/v1/admin/business/disputes/${dsp.id}/resolve`).set(auth(a)).send({ status: 'resolved', resolution: 'Bill seen, lead was sold', action: 'award_lead' }).expect(200);
    expect((await q1<any>(pool, 'SELECT status FROM promotion_leads WHERE id = ?', [lead]))!.status).toBe('won');
    expect((await request(app).get('/api/v1/store/incentives/summary').set(auth(ramesh.token)).expect(200)).body.dues.owed).toBe(100);
    expect((await request(app).get('/api/v1/store/disputes').set(auth(ramesh.token)).expect(200)).body.disputes[0]).toMatchObject({ status: 'resolved', mine: false });
  });
});

describe('holds', () => {
  it('a held partner keeps earning but nothing matures until the hold is lifted', async () => {
    const ramesh = await shop(); const mohan = await shop();
    const { id } = await promote(ramesh); await join(mohan, id);
    await request(app).post(`/api/v1/admin/business/retailers/${mohan.id}/hold`).set(auth(a)).send({ reason: 'Checking leads' }).expect(200);
    const lead = await newLead(mohan, id, '9877000002');
    await request(app).post(`/api/v1/store/leads/${lead}/status`).set(auth(ramesh.token)).send({ status: 'won' }).expect(200);
    const pay = (await request(app).post('/api/v1/store/incentives/dues/payments').set(auth(ramesh.token)).send({ amount: '100', utr: 'UTRBA' + n + '01' }).expect(201)).body;
    await request(app).post(`/api/v1/admin/incentives/dues-payments/${pay.id}/confirm`).set(auth(a)).expect(200);
    let w = (await request(app).get('/api/v1/store/incentives/summary').set(auth(mohan.token)).expect(200)).body.wallet;
    expect(w).toMatchObject({ available: 0, held: 100 });
    await request(app).delete(`/api/v1/admin/business/retailers/${mohan.id}/hold`).set(auth(a)).expect(200);
    w = (await request(app).get('/api/v1/store/incentives/summary').set(auth(mohan.token)).expect(200)).body.wallet;
    expect(w).toMatchObject({ available: 100, held: 0 });
  });
});

describe('hierarchy and listings', () => {
  it('an admin moves a store under a Main Retailer and frees it again, on the record', async () => {
    const main = await shop(); const child = await shop();
    await request(app).put(`/api/v1/admin/business/retailers/${child.id}/parent`).set(auth(a)).send({ parent_code: main.code, reason: 'Same owner, asked by phone' }).expect(200);
    expect((await request(app).get(`/api/v1/admin/business/retailers/${child.id}`).set(auth(a)).expect(200)).body).toMatchObject({ role: 'sub', parent: { id: main.id } });
    expect((await request(app).put(`/api/v1/admin/business/retailers/${main.id}/parent`).set(auth(a)).send({ parent_code: child.code, reason: 'Loop should fail' })).status).toBe(409);
    await request(app).put(`/api/v1/admin/business/retailers/${child.id}/parent`).set(auth(a)).send({ parent_code: null, reason: 'Owner split the shops' }).expect(200);
    const r = (await request(app).get(`/api/v1/admin/business/retailers/${child.id}`).set(auth(a)).expect(200)).body;
    expect(r.role).toBe('main'); expect(r.history.map((h: any) => h.action)).toEqual(['removed', 'linked']);
  });

  it('a listing taken down by the admin cannot be switched back on by the retailer', async () => {
    const s = await shop();
    const pid = (await request(app).post('/api/v1/store/products').set(auth(s.token)).send({ name: 'Fake brand', price: '100', stock_qty: 5 }).expect(201)).body.id;
    await request(app).post(`/api/v1/admin/business/listings/${pid}/hide`).set(auth(a)).send({ reason: 'Counterfeit brand' }).expect(200);
    expect((await request(app).put(`/api/v1/store/products/${pid}`).set(auth(s.token)).send({ is_active: true })).status).toBe(409);
    await request(app).post(`/api/v1/admin/business/listings/${pid}/unhide`).set(auth(a)).expect(200);
    await request(app).put(`/api/v1/store/products/${pid}`).set(auth(s.token)).send({ is_active: true }).expect(200);
  });
});

describe('fraud signals and reports', () => {
  it('flags a partner giving its own number, and reports by pincode and performance', async () => {
    const ramesh = await shop(); const mohan = await shop();
    const { id } = await promote(ramesh); await join(mohan, id);
    await newLead(mohan, id, mohan.phone);
    const flags = (await request(app).get('/api/v1/admin/business/fraud').set(auth(a)).expect(200)).body.flags;
    expect(flags.find((f: any) => f.type === 'self_lead' && f.retailers.some((r: any) => r.id === mohan.id))).toMatchObject({ severity: 'high' });
    const pins = (await request(app).get('/api/v1/admin/business/pincodes').set(auth(a)).expect(200)).body.pincodes;
    expect(pins.find((p: any) => p.pincode === '221106').leads).toBeGreaterThanOrEqual(1);
    const perf = (await request(app).get('/api/v1/admin/business/performance').set(auth(a)).expect(200)).body;
    expect(perf.partners.map((p: any) => p.id)).toContain(mohan.id);
    expect((await request(app).get('/api/v1/admin/business/overview').set(auth(a)).expect(200)).body.active_promotions).toBeGreaterThanOrEqual(1);
  });

  it('the cron endpoint needs the secret; alerts go once a day', async () => {
    expect((await request(app).get('/api/v1/cron/business-alerts')).status).toBe(401);
    const first = (await request(app).post('/api/v1/admin/business/alerts/run').set(auth(a)).expect(200)).body.sent;
    const again = (await request(app).post('/api/v1/admin/business/alerts/run').set(auth(a)).expect(200)).body.sent;
    expect(Object.values(again).reduce((t: number, v: any) => t + Number(v), 0)).toBe(0);
    expect(first).toBeTypeOf('object');
  });
});
