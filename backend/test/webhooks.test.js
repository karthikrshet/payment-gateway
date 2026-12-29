const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { startGateway, startReceiver } = require('./helpers');
const { withTransaction } = require('../src/db');
const webhooks = require('../src/webhooks/service');
const { checkWebhookUrl, isPrivate } = require('../src/webhooks/url');

let gateway;
before(async () => { gateway = await startGateway(); });
after(() => gateway.stop());

async function shopWithReceiver(answer) {
  const shop = await gateway.merchant();
  const receiver = await startReceiver(answer);
  const { body: endpoint } = await gateway.call('POST', '/webhooks/endpoints', { as: shop, body: { url: receiver.url } });
  return { shop, receiver, endpoint };
}

const events = async (shop) => (await gateway.call('GET', '/webhooks/events', { as: shop })).body;

test('every step of a payment arrives once, with a signature that can be checked', async () => {
  const { shop, receiver, endpoint } = await shopWithReceiver();
  await gateway.captured(shop);
  await webhooks.idle();

  assert.deepEqual(receiver.received.map((r) => r.body.type).sort(), ['payment.authorized', 'payment.captured', 'payment.created']);
  assert.equal(new Set(receiver.received.map((r) => r.body.id)).size, 3);
  for (const { headers, raw } of receiver.received) {
    const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(headers['x-webhook-signature']);
    assert.equal(v1, createHmac('sha256', endpoint.secret).update(`${t}.${raw}`).digest('hex'));
  }
  await receiver.stop();
});

test('a change that is rolled back tells nobody', async () => {
  const { shop, receiver } = await shopWithReceiver();
  const { body: payment } = await gateway.call('POST', '/payments', { as: shop, body: { amount: 100 } });
  await webhooks.idle();
  await assert.rejects(withTransaction(async (client) => {
    await webhooks.queueEvent(client, shop.id, 'payment.captured', payment);
    throw new Error('the database went away');
  }));
  await webhooks.deliverDue();
  assert.deepEqual(receiver.received.map((r) => r.body.type), ['payment.created']);
  await receiver.stop();
});

test('an event that fails is tried again later, and then arrives', async () => {
  const { shop, receiver } = await shopWithReceiver((n) => (n === 1 ? 500 : 200));
  await gateway.call('POST', '/payments', { as: shop, body: { amount: 100 } });
  await webhooks.idle();

  let [event] = await events(shop);
  assert.equal(event.status, 'retrying');
  assert.equal(event.last_response_code, 500);
  await webhooks.deliverDue();
  assert.equal(receiver.received.length, 1, 'not before its time');

  await gateway.query('UPDATE webhook_events SET next_retry_at = NOW() WHERE id = $1', [event.id]);
  await webhooks.deliverDue();
  [event] = await events(shop);
  assert.equal(event.status, 'delivered');
  assert.equal(event.attempts, 2);
  await receiver.stop();
});

test('after the last try an event has failed, and can be sent again by hand', async () => {
  let up = false;
  const { shop, receiver } = await shopWithReceiver(() => (up ? 200 : 503));
  await gateway.call('POST', '/payments', { as: shop, body: { amount: 100 } });
  await webhooks.idle();
  for (let i = 0; i < webhooks.RETRY_DELAYS_MS.length; i += 1) {
    const [event] = await events(shop);
    await gateway.query('UPDATE webhook_events SET next_retry_at = NOW() WHERE id = $1', [event.id]);
    await webhooks.deliverDue();
  }
  const [event] = await events(shop);
  assert.equal(event.status, 'failed');
  assert.equal(event.attempts, webhooks.RETRY_DELAYS_MS.length + 1);

  up = true;
  assert.equal((await gateway.call('POST', `/webhooks/events/${event.id}/retry`, { as: shop })).status, 200);
  await webhooks.idle();
  assert.equal((await events(shop))[0].status, 'delivered');
  await receiver.stop();
});

test('several workers at once send an event once', async () => {
  const { shop, receiver } = await shopWithReceiver();
  const { body: payment } = await gateway.call('POST', '/payments', { as: shop, body: { amount: 100 } });
  await webhooks.idle();
  await withTransaction((client) => webhooks.queueEvent(client, shop.id, 'payment.captured', payment));
  await Promise.all(Array.from({ length: 6 }, () => webhooks.deliverDue()));
  assert.equal(receiver.received.filter((r) => r.body.type === 'payment.captured').length, 1);
  await receiver.stop();
});

test('in production, a webhook cannot reach into the own network', async () => {
  const strict = { allowPrivate: false };
  for (const url of [
    'https://127.0.0.1/', 'https://10.1.2.3/', 'https://169.254.169.254/latest/meta-data', 'https://[::1]/',
    'https://[::ffff:127.0.0.1]/', 'https://2130706433/', 'https://localhost/', 'http://93.184.215.14/',
    'ftp://example.com/', 'https://user:pass@93.184.215.14/', 'nonsense',
  ]) {
    await assert.rejects(checkWebhookUrl(url, strict), { status: 400 }, url);
  }
  await checkWebhookUrl('https://93.184.215.14/hook', strict);
  assert.equal(isPrivate('8.8.8.8'), false);
});

test('unknown event names are refused', async () => {
  const shop = await gateway.merchant();
  const { status } = await gateway.call('POST', '/webhooks/endpoints', { as: shop, body: { url: 'http://127.0.0.1:9/', events: ['payment.everything'] } });
  assert.equal(status, 400);
});
