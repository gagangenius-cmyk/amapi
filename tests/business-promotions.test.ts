import request from 'supertest';
import bcrypt from 'bcryptjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../scripts/migrate';
import { createApp } from '../src/app';
import { exec, pool, q1 } from '../src/db/pool';

/*
 * Business Promotions, end to end: Ramesh promotes a ₹15,000 smartphone to shops around him; Mohan joins, brings a lead, the sale
 * closes and Mohan's incentive is fixed by the terms he accepted, even after Ramesh lowers it for later partners.
 */
const app = createApp();
let n = 0;
const phone = () => String(9600000000 + ++n);
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const login = async (p: string) => (await request(app).post('/api/v1/auth/login').send({ phone: p, password: 'password123' }).expect(200)).body.access_token as string;

async function admin() {
  const p = phone();
  await exec(pool, "INSERT INTO users (role, phone, name, password_hash) VALUES ('admin',?,?,?)", [p, 'Admin', await bcrypt.hash('password123', 4)]);
  return login(p);
}
async function distributor() {
  const p = phone();
  const r = await request(app).post('/api/v1/auth/register').send({ role: 'distributor', phone: p, email: `bp${p}@c.test`, name: 'Owner', password: 'password123', business_name: 'Dist ' + p }).expect(201);
  return { id: r.body.id as number, token: r.body.access_token as string };
}
async function shop(pincode: string, category?: string) {
  const plan = (await request(app).post('/api/v1/admin/retailer-plans').set(auth(a)).send({ name: 'BP ' + ++n, days: 30, price: '500', commission_new: 10 }).expect(201)).body;
  const p = phone();
  const sale = (await request(app).post('/api/v1/sales/sell').set(auth(d.token)).send({ plan_id: plan.id, retailer: { name: 'Owner ' + p, phone: p, shop_name: 'Shop ' + p, pincode, password: 'password123' }, method: 'cash' }).expect(201)).body;
  await request(app).post(`/api/v1/admin/subscription-sales/${sale.id}/confirm`).set(auth(a)).expect(200);
  const token = await login(p);
  await request(app).get('/api/v1/store/me').set(auth(token)).expect(200);
  if (category) await request(app).post('/api/v1/store/products').set(auth(token)).send({ name: 'Item ' + ++n, price: '100', stock_qty: 5, category }).expect(201);
  return { id: sale.retailer_id as number, phone: p, token };
}
const offer = (over: object = {}) => ({
  title: 'Smartphone X', mrp: '17000', price: '15000', allow_lead: true, allow_direct: true, lead_incentive: '100', sale_incentive: '500',
  stock_units: 100, warranty: 'Manufacturer warranty', return_policy: 'Owner policy', lead_valid_days: 15, valid_days: 30, target_method: 'same', ...over,
});
const offersFor = async (s: { token: string }) => (await request(app).get('/api/v1/store/offers').set(auth(s.token)).expect(200)).body;
async function join(s: { token: string }, id: number) {
  const o = (await request(app).get(`/api/v1/store/offers/${id}`).set(auth(s.token)).expect(200)).body;
  return (await request(app).post(`/api/v1/store/offers/${id}/accept`).set(auth(s.token)).send({ version_id: o.terms.id, agree: true }).expect(200)).body as { referral_code: string; qr_text: string };
}
const lead = (s: { token: string }, id: number, over: object = {}) =>
  request(app).post(`/api/v1/store/offers/${id}/leads`).set(auth(s.token)).send({ kind: 'lead', customer_name: 'Ravi', customer_phone: '9811111111', need: 'Wants EMI', consent: true, ...over });

let a: string; let d: { id: number; token: string };
beforeAll(async () => {
  await migrate(true);
  a = await admin(); d = await distributor();
  await exec(pool, "INSERT INTO pincode_directory (pincode, district, state) VALUES ('221106','Varanasi','Uttar Pradesh'), ('221108','Varanasi','Uttar Pradesh'), ('226001','Lucknow','Uttar Pradesh'), ('800001','Patna','Bihar')");
});
afterAll(async () => { await pool.end(); });

describe('targeting', () => {
  it('a same-pincode offer reaches shops in that pincode only, and never its owner', async () => {
    const ramesh = await shop('221106'); const mohan = await shop('221106'); const far = await shop('221108');
    expect((await request(app).post('/api/v1/store/promotions/estimate').set(auth(ramesh.token)).send({ target_method: 'same' }).expect(200)).body.count).toBeGreaterThanOrEqual(1);
    const { id } = (await request(app).post('/api/v1/store/promotions').set(auth(ramesh.token)).send(offer()).expect(201)).body;
    expect((await offersFor(mohan)).offers.map((o: any) => o.id)).toContain(id);
    expect((await offersFor(far)).offers.map((o: any) => o.id)).not.toContain(id);
    expect((await offersFor(ramesh)).offers.map((o: any) => o.id)).not.toContain(id);
    expect((await request(app).get(`/api/v1/store/offers/${id}`).set(auth(far.token))).status).toBe(404);
  });

  it('district and state', async () => {
    const ramesh = await shop('221106'); const varanasi = await shop('221108'); const lucknow = await shop('226001'); const patna = await shop('800001');
    const dist = (await request(app).post('/api/v1/store/promotions').set(auth(ramesh.token)).send(offer({ target_method: 'district' })).expect(201)).body.id;
    const state = (await request(app).post('/api/v1/store/promotions').set(auth(ramesh.token)).send(offer({ target_method: 'state' })).expect(201)).body.id;
    expect((await offersFor(varanasi)).offers.map((o: any) => o.id)).toEqual(expect.arrayContaining([dist, state]));
    const lk = (await offersFor(lucknow)).offers.map((o: any) => o.id);
    expect(lk).toContain(state); expect(lk).not.toContain(dist);
    expect((await offersFor(patna)).offers.map((o: any) => o.id)).not.toContain(state);
  });

  it('category: only shops selling those categories see it', async () => {
    const ramesh = await shop('221106'); const mobileShop = await shop('221106', 'Mobile & Tech'); const kirana = await shop('221106', 'Grocery');
    const { id } = (await request(app).post('/api/v1/store/promotions').set(auth(ramesh.token)).send(offer({ categories: ['Mobile & Tech'] })).expect(201)).body;
    expect((await offersFor(mobileShop)).offers.map((o: any) => o.id)).toContain(id);
    expect((await offersFor(kirana)).offers.map((o: any) => o.id)).not.toContain(id);
  });
});

describe('partners and leads', () => {
  it('Mohan joins, brings a lead, the sale closes: he earns the incentive he accepted, even after it is lowered', async () => {
    const ramesh = await shop('221106'); const mohan = await shop('221106');
    const { id } = (await request(app).post('/api/v1/store/promotions').set(auth(ramesh.token)).send(offer()).expect(201)).body;
    const j = await join(mohan, id);
    expect(j.referral_code).toMatch(/^[A-Z2-9]{8}$/);
    expect(j.qr_text).toContain(`aayme_ref%3D${j.referral_code}`);
    const l = (await lead(mohan, id).expect(201)).body;
    // Ramesh lowers the lead incentive: a new version, which Mohan has not accepted
    expect((await request(app).put(`/api/v1/store/promotions/${id}`).set(auth(ramesh.token)).send(offer({ lead_incentive: '50' })).expect(200)).body.new_version).toBe(true);
    expect((await request(app).get(`/api/v1/store/offers/${id}`).set(auth(mohan.token)).expect(200)).body.partnership.new_terms).toBe(true);
    await request(app).post(`/api/v1/store/leads/${l.id}/status`).set(auth(ramesh.token)).send({ status: 'contacted' }).expect(200);
    expect((await request(app).post(`/api/v1/store/leads/${l.id}/status`).set(auth(ramesh.token)).send({ status: 'won', sale_amount: '15000' }).expect(200)).body.incentive).toBe(100);
    const mine = (await request(app).get('/api/v1/store/leads/mine').set(auth(mohan.token)).expect(200)).body;
    expect(mine.totals).toMatchObject({ earned: 100, won: 1 });
    // a closed lead cannot be changed again
    expect((await request(app).post(`/api/v1/store/leads/${l.id}/status`).set(auth(ramesh.token)).send({ status: 'lost' })).status).toBe(409);
  });

  it('one live lead per customer per offer: another shop cannot claim the same customer', async () => {
    const ramesh = await shop('221106'); const mohan = await shop('221106'); const sharma = await shop('221106');
    const { id } = (await request(app).post('/api/v1/store/promotions').set(auth(ramesh.token)).send(offer()).expect(201)).body;
    await join(mohan, id); await join(sharma, id);
    const first = (await lead(mohan, id, { customer_phone: '9822222222' }).expect(201)).body;
    const dup = await lead(sharma, id, { customer_phone: '9822222222' });
    expect(dup.status).toBe(409);
    expect(dup.body.error.message).not.toContain('Shop');            // never names the other shop
    // once that lead is closed without a sale, another shop may bring the customer
    await request(app).post(`/api/v1/store/leads/${first.id}/status`).set(auth(ramesh.token)).send({ status: 'lost' }).expect(200);
    await lead(sharma, id, { customer_phone: '9822222222' }).expect(201);
  });

  it('a lead needs the customer’s consent and a joined partner; an expired lead frees the customer', async () => {
    const ramesh = await shop('221106'); const mohan = await shop('221106'); const sharma = await shop('221106');
    const { id } = (await request(app).post('/api/v1/store/promotions').set(auth(ramesh.token)).send(offer()).expect(201)).body;
    expect((await lead(mohan, id)).status).toBe(403);                 // not joined yet
    await join(mohan, id); await join(sharma, id);
    expect((await lead(mohan, id, { consent: false })).status).toBe(400);
    const l = (await lead(mohan, id, { customer_phone: '9833333333' }).expect(201)).body;
    await exec(pool, 'UPDATE promotion_leads SET expires_at = UTC_TIMESTAMP() - INTERVAL 1 MINUTE WHERE id = ?', [l.id]);
    await lead(sharma, id, { customer_phone: '9833333333' }).expect(201);
    expect((await q1<any>(pool, 'SELECT status FROM promotion_leads WHERE id = ?', [l.id])).status).toBe('expired');
  });

  it('joining needs the terms the partner saw: a change in between makes them look again', async () => {
    const ramesh = await shop('221106'); const mohan = await shop('221106');
    const { id } = (await request(app).post('/api/v1/store/promotions').set(auth(ramesh.token)).send(offer()).expect(201)).body;
    const seen = (await request(app).get(`/api/v1/store/offers/${id}`).set(auth(mohan.token)).expect(200)).body.terms.id;
    await request(app).put(`/api/v1/store/promotions/${id}`).set(auth(ramesh.token)).send(offer({ sale_incentive: '400' })).expect(200);
    expect((await request(app).post(`/api/v1/store/offers/${id}/accept`).set(auth(mohan.token)).send({ version_id: seen, agree: true })).status).toBe(409);
  });

  it('a lead-only offer refuses direct orders; a paused offer takes no leads', async () => {
    const ramesh = await shop('221106'); const mohan = await shop('221106');
    const { id } = (await request(app).post('/api/v1/store/promotions').set(auth(ramesh.token)).send(offer({ allow_direct: false, sale_incentive: null })).expect(201)).body;
    await join(mohan, id);
    expect((await lead(mohan, id, { kind: 'direct' })).status).toBe(409);
    await request(app).post(`/api/v1/store/promotions/${id}/status`).set(auth(ramesh.token)).send({ status: 'paused' }).expect(200);
    expect((await lead(mohan, id)).status).toBe(409);
  });

  it('a Sub Retailer can also be a business partner of its own Main Retailer', async () => {
    const ramesh = await shop('221106');
    const p = phone();
    await request(app).post('/api/v1/store/subs').set(auth(ramesh.token)).send({ name: 'Ganesh', phone: p, shop_name: 'Ganesh Kirana', pincode: '221106', password: 'password123' }).expect(201);
    const ganesh = { token: await login(p) };
    const { id } = (await request(app).post('/api/v1/store/promotions').set(auth(ramesh.token)).send(offer()).expect(201)).body;
    await join(ganesh, id);
    await lead(ganesh, id, { customer_phone: '9844444444' }).expect(201);
  });
});

describe('customer referral link', () => {
  it('opens the offer without showing the partner incentive, and "I’m interested" makes a lead for that partner', async () => {
    const ramesh = await shop('221106'); const mohan = await shop('221106');
    const { id } = (await request(app).post('/api/v1/store/promotions').set(auth(ramesh.token)).send(offer()).expect(201)).body;
    const j = await join(mohan, id);
    const cp = phone();
    const c = (await request(app).post('/api/v1/customer/register').send({ name: 'Cust', phone: cp, password: 'password123' }).expect(201)).body;
    expect((await request(app).post('/api/v1/customer/scan').set(auth(c.access_token)).send({ code: j.qr_text }).expect(200)).body).toEqual({ type: 'promotion', referral_code: j.referral_code });
    const view = (await request(app).get(`/api/v1/customer/promo/${j.referral_code}`).set(auth(c.access_token)).expect(200)).body;
    expect(view).toMatchObject({ title: 'Smartphone X', running: true, terms: { price: 15000 } });
    expect(JSON.stringify(view)).not.toMatch(/incentive/);
    await request(app).post(`/api/v1/customer/promo/${j.referral_code}/interest`).set(auth(c.access_token)).send({ need: 'Black colour' }).expect(201);
    expect(await q1<any>(pool, 'SELECT source, partner_retailer_id, customer_phone FROM promotion_leads WHERE promotion_id = ? AND customer_phone = ?', [id, cp])).toMatchObject({ source: 'customer_link', partner_retailer_id: mohan.id });
    expect((await request(app).post(`/api/v1/customer/promo/${j.referral_code}/interest`).set(auth(c.access_token)).send({})).status).toBe(409);
  });
});
