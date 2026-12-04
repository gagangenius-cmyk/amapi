import request from 'supertest';
import bcrypt from 'bcryptjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../scripts/migrate';
import { createApp } from '../src/app';
import { exec, pool, q1 } from '../src/db/pool';

/*
 * Store pictures put up by whoever onboarded the retailer: their distributor, the distributor's employee who looks after them,
 * or the company employee who brought in that distributor. Anyone else is turned away.
 */
const app = createApp();
let n = 0;
const phone = () => String(9500000000 + ++n);
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const login = async (p: string) => (await request(app).post('/api/v1/auth/login').send({ phone: p, password: 'password123' }).expect(200)).body.access_token as string;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const send = (path: string, token: string) => request(app).post(`/api/v1/store-helper${path}`).set(auth(token)).set('Content-Type', 'image/png').send(PNG);

async function user(role: string, extra: Record<string, unknown> = {}) {
  const p = phone();
  const cols = ['role', 'phone', 'name', 'password_hash', ...Object.keys(extra)];
  const r = await exec(pool, `INSERT INTO users (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`, [role, p, role + ' ' + p, await bcrypt.hash('password123', 4), ...Object.values(extra)]);
  return { id: r.insertId as number, token: await login(p) };
}
async function distributor(createdBy: number | null = null) {
  const p = phone();
  const r = await request(app).post('/api/v1/auth/register').send({ role: 'distributor', phone: p, email: `sh${p}@c.test`, name: 'Owner', password: 'password123', business_name: 'Dist ' + p }).expect(201);
  if (createdBy) await exec(pool, 'UPDATE users SET created_by = ? WHERE id = ?', [createdBy, r.body.id]);
  return { id: r.body.id as number, token: r.body.access_token as string };
}
async function employee(d: { token: string }) {
  const p = phone();
  await request(app).post('/api/v1/distributor/employees').set(auth(d.token)).send({ phone: p, name: 'Sales ' + p, password: 'password123' }).expect(201);
  const id = (await q1<any>(pool, 'SELECT id FROM users WHERE phone = ?', [p]))!.id as number;
  return { id, token: await login(p) };
}
async function retailerBy(token: string) {
  const p = phone();
  const r = await request(app).post('/api/v1/distributor/retailer-accounts').set(auth(token)).send({ phone: p, name: 'Shop Owner', password: 'password123', shop_name: 'Shop ' + p, pincode: '135001' }).expect(201);
  return { id: r.body.id as number, token: await login(p) };
}

let staff: { id: number; token: string }; let otherStaff: { id: number; token: string };
let d: { id: number; token: string }; let other: { id: number; token: string };
let emp: { id: number; token: string }; let emp2: { id: number; token: string };
let shop: { id: number; token: string };
beforeAll(async () => {
  await migrate(true);
  staff = await user('company_employee'); otherStaff = await user('company_employee');
  d = await distributor(staff.id); other = await distributor();
  emp = await employee(d); emp2 = await employee(d);
  shop = await retailerBy(emp.token);   // onboarded by the employee, so it sits under them
});
afterAll(async () => { await pool.end(); });

describe('who may put up pictures for a retailer', () => {
  it('the employee who onboarded them, their distributor, and the company employee who brought that distributor in', async () => {
    for (const t of [emp.token, d.token, staff.token]) {
      const r = await send(`/${shop.id}/photo`, t).expect(201);
      expect(r.body.photo_url).toMatch(/^\/api\/v1\/media\/[a-f0-9]{40}$/);
    }
    // three photos, the first one is the cover
    const row = await q1<any>(pool, 'SELECT photo_by FROM retailer_stores WHERE retailer_id = ?', [shop.id]);
    expect(row.photo_by).toBe(emp.id);
    const view = (await request(app).get(`/api/v1/store-helper/${shop.id}`).set(auth(d.token)).expect(200)).body;
    expect(view.store.photos).toHaveLength(3);
    await send(`/${shop.id}/photo`, d.token).expect(201);
    await send(`/${shop.id}/photo`, d.token).expect(409);   // at most 4
  });

  it('nobody else: another employee of the same distributor, another distributor, another company employee', async () => {
    for (const t of [emp2.token, other.token, otherStaff.token]) await send(`/${shop.id}/photo`, t).expect(403);
  });

  it('lists only the retailers each helper looks after', async () => {
    const mine = (await request(app).get('/api/v1/store-helper/retailers').set(auth(emp.token)).expect(200)).body.retailers.map((r: any) => r.id);
    expect(mine).toContain(shop.id);
    const theirs = (await request(app).get('/api/v1/store-helper/retailers').set(auth(emp2.token)).expect(200)).body.retailers.map((r: any) => r.id);
    expect(theirs).not.toContain(shop.id);
    const staffList = (await request(app).get('/api/v1/store-helper/retailers').set(auth(staff.token)).expect(200)).body.retailers.map((r: any) => r.id);
    expect(staffList).toContain(shop.id);
  });

  it('product photos and offer banners go on the retailer\'s own items, and customers see the shop photo', async () => {
    const pid = (await request(app).post('/api/v1/store/products').set(auth(shop.token)).send({ name: 'Apple', price: '190', stock_qty: 10 }).expect(201)).body.id;
    const added = await send(`/${shop.id}/products/${pid}/images`, emp.token).expect(201);
    expect(added.body.images).toHaveLength(1);
    expect((await q1<any>(pool, 'SELECT uploaded_by FROM store_product_images WHERE product_id = ?', [pid])).uploaded_by).toBe(emp.id);
    const own = (await request(app).get('/api/v1/store/products').set(auth(shop.token)).expect(200)).body.products.find((p: any) => p.id === pid);
    expect(own.image_url).toBe(added.body.images[0].url);

    const offer = (await request(app).post('/api/v1/store/offers').set(auth(shop.token)).send({ title: 'Winter offer' }).expect(201)).body;
    expect((await send(`/${shop.id}/offers/${offer.id}/image`, d.token).expect(201)).body.image_url).toBeTruthy();

    // someone else's product cannot be reached through this retailer
    const otherShop = await retailerBy(emp2.token);
    const otherPid = (await request(app).post('/api/v1/store/products').set(auth(otherShop.token)).send({ name: 'Pear', price: '90', stock_qty: 1 }).expect(201)).body.id;
    await send(`/${shop.id}/products/${otherPid}/images`, emp.token).expect(404);

    const view = (await request(app).get(`/api/v1/store-helper/${shop.id}`).set(auth(emp.token)).expect(200)).body;
    expect(view.store.photo_url).toBeTruthy();
    expect(view.products[0].images).toHaveLength(1);
    const me = (await request(app).get('/api/v1/store/me').set(auth(shop.token)).expect(200)).body;
    expect(me.store.photo_url).toBe(view.store.photo_url);
    await request(app).get(me.store.photo_url).expect(200).expect('Content-Type', 'image/png');
  });

  it('the retailer can reorder and remove shop photos themselves', async () => {
    const before = (await request(app).get('/api/v1/store/me').set(auth(shop.token)).expect(200)).body.store.photos;
    const last = before[before.length - 1];
    const cover = (await request(app).post(`/api/v1/store/me/photo/${last.id}/cover`).set(auth(shop.token)).expect(200)).body;
    expect(cover.photo_url).toBe(last.url);
    for (const p of before) await request(app).delete(`/api/v1/store/me/photo/${p.id}`).set(auth(shop.token)).expect(200);
    const after = (await request(app).get('/api/v1/store/me').set(auth(shop.token)).expect(200)).body.store;
    expect(after.photos).toHaveLength(0);
    expect(after.photo_url).toBeNull();
  });
});
