import assert from 'node:assert/strict';
import dns from 'node:dns';
import test from 'node:test';
import nodemailer from 'nodemailer';
import { reminderApi } from './fixtures/whatsapp-api.mjs';
import { startFakeSmtp } from './fixtures/fake-smtp-server.mjs';
import { upsertWorkspaceSmtp } from '../server/repositories/smtpSettings.ts';

const workspaceId = 'ws_legacy';
const scope = { workspaceId };
const host = 'relay.synthetic.invalid';
const message = { to: ['recipient@synthetic.invalid'], subject: 'Synthetic SMTP', text: 'Local test' };
const store = (f, port, secure = false) => upsertWorkspaceSmtp(f.db, workspaceId, {
  host, port, secure, user: 'synthetic', pass: 'synthetic', from: 'sender@synthetic.invalid',
});

test('approved internal hostname connects to its checked address for send and verify', async (t) => {
  const fake = await startFakeSmtp(t);
  const resolve4 = t.mock.method(dns.promises, 'resolve4', async name => {
    assert.equal(name, host);
    return ['127.0.0.1'];
  });
  const resolve6 = t.mock.method(dns.promises, 'resolve6', async () => []);
  await reminderApi(async f => {
    store(f, fake.port);
    assert.equal(f.mailer.isConfigured(scope), true);
    assert.equal(resolve4.mock.callCount(), 0);
    assert.equal((await f.mailer.verify(scope)).ok, true);
    assert.equal((await f.mailer.sendAsWorkspace(message, scope)).status, 'sent');
    assert.equal(fake.messages.length, 1);
    assert.equal(resolve4.mock.callCount(), 2);
    assert.equal(resolve6.mock.callCount(), 2);
  }, undefined, { SMTP_ALLOWED_HOSTS: host, SMTP_ALLOW_PLAINTEXT_HOSTS: host });
});

test('a fresh numeric destination reaches the transport with the configured TLS identity', async (t) => {
  let address = '2001:4860::1';
  t.mock.method(dns.promises, 'resolve4', async () => {
    throw Object.assign(new Error('No A records'), { code: 'ENODATA' });
  });
  t.mock.method(dns.promises, 'resolve6', async () => [address]);
  const seen = [];
  t.mock.method(nodemailer, 'createTransport', options => {
    seen.push(options);
    return { verify: async () => true, sendMail: async () => ({ accepted: message.to, rejected: [] }) };
  });
  await reminderApi(async f => {
    store(f, 465, true);
    assert.equal((await f.mailer.verify(scope)).ok, true);
    address = '2606:4700::1';
    store(f, 587);
    await f.mailer.send(message, scope);
    assert.deepEqual(seen.map(option => [option.host, option.tls.servername, option.secure, option.requireTLS]), [
      ['2001:4860::1', host, true, true], ['2606:4700::1', host, false, true],
    ]);
  });
});

test('SMTP transport is never created after a refused or expired address resolution', async (t) => {
  const transport = t.mock.method(nodemailer, 'createTransport', () => assert.fail('unexpected transport'));
  let resolveAddress = async () => ['8.8.8.8', '127.0.0.1'];
  t.mock.method(dns.promises, 'resolve4', () => resolveAddress());
  let resolveIpv6 = async () => [];
  t.mock.method(dns.promises, 'resolve6', () => resolveIpv6());
  await reminderApi(async f => {
    store(f, 587);
    await assert.rejects(f.mailer.send(message, scope), { code: 'smtp_destination_not_allowed' });
    resolveAddress = async () => ['8.8.8.8'];
    resolveIpv6 = async () => { throw Object.assign(new Error('unavailable'), { code: 'SERVFAIL' }); };
    await assert.rejects(f.mailer.send(message, scope), { code: 'smtp_connection_failed' });
    resolveIpv6 = async () => ['not-an-ip'];
    assert.equal((await f.mailer.verify(scope)).ok, false);
    resolveIpv6 = async () => [];
    let finish;
    resolveAddress = () => new Promise(resolve => { finish = resolve; });
    await assert.rejects(f.mailer.send(message, scope, { deadlineMs: 20 }), { code: 'smtp_timeout' });
    finish(['8.8.8.8']);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(transport.mock.callCount(), 0);
  });
});
