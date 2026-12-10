import http from 'http';
import { AddressInfo } from 'net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type * as Sms from '../src/services/sms';

// A fake MSG91 over real HTTP: proves the request we send (URL, auth header, template, number, code), not just that we call it.
let server: http.Server;
let reply: { status: number; body: string } = { status: 200, body: '{"type":"success","message":"ok"}' };
const received: { url?: string; headers: http.IncomingHttpHeaders; body: any }[] = [];
let sendOtpSms: typeof Sms.sendOtpSms;
let testSmsOutbox: typeof Sms.testSmsOutbox;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => { received.push({ url: req.url, headers: req.headers, body: JSON.parse(raw) }); res.writeHead(reply.status, { 'Content-Type': 'application/json' }); res.end(reply.body); });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  ({ sendOtpSms, testSmsOutbox } = await import('../src/services/sms.js'));
});
afterAll(async () => {
  delete process.env.MSG91_AUTH_KEY; delete process.env.MSG91_OTP_TEMPLATE; delete process.env.MSG91_BASE_URL; delete process.env.MSG91_OTP_VAR;
  await new Promise<void>((r) => server.close(() => r()));
});

describe('OTP by SMS (MSG91 flow)', () => {
  it('is captured in the test outbox when no provider is configured', async () => {
    await sendOtpSms('9876543210', '123456');
    expect(testSmsOutbox.at(-1)).toEqual({ to: '9876543210', code: '123456' });
  });

  it('posts the template, the number with 91 in front, and the code under the template variable', async () => {
    process.env.MSG91_AUTH_KEY = 'key-1'; process.env.MSG91_OTP_TEMPLATE = 'tpl-9'; process.env.MSG91_OTP_VAR = 'OTP';
    process.env.MSG91_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await sendOtpSms('9876543210', '654321');
    const r = received.at(-1)!;
    expect(r.url).toBe('/api/v5/flow');
    expect(r.headers.authkey).toBe('key-1');
    expect(r.body).toEqual({ template_id: 'tpl-9', short_url: '0', recipients: [{ mobiles: '919876543210', OTP: '654321' }] });
  });

  it('throws when MSG91 refuses, even with HTTP 200 and type "error"', async () => {
    reply = { status: 200, body: '{"type":"error","message":"Invalid template"}' };
    await expect(sendOtpSms('9876543210', '111111')).rejects.toThrow(/MSG91/);
    reply = { status: 401, body: '{"message":"Unauthorized"}' };
    await expect(sendOtpSms('9876543210', '111111')).rejects.toThrow(/401/);
  });

  it('refuses something that is not a mobile number', async () => {
    await expect(sendOtpSms('12', '111111')).rejects.toThrow(/mobile/);
  });
});
