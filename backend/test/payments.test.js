const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { startGateway } = require('./helpers');

let gateway;
let shop;
before(async () => { gateway = await startGateway(); shop = await gateway.merchant(); });
after(() => gateway.stop());

const create = (options) => gateway.call('POST', '/payments', { as: shop, body: { amount: 5_000 }, ...options });

test('a payment goes from created to refunded and leaves a trail', async () => {
  const id = await gateway.captured(shop, 7_500);
  const refund = await gateway.call('POST', `/payments/${id}/refund`, { as: shop, body: {} });
  assert.equal(refund.body.payment.status, 'refunded');
  assert.equal(refund.body.refund.amount, 7_500);

  const { body } = await gateway.call('GET', `/payments/${id}`, { as: shop });
  assert.deepEqual(body.audit_trail.map((entry) => entry.to_status), ['created', 'authorized', 'captured', 'refunded']);
});

test('steps cannot be skipped or repeated', async () => {
  const { body } = await create();
  assert.equal((await gateway.call('POST', `/payments/${body.id}/capture`, { as: shop })).status, 409);
  assert.equal((await gateway.call('POST', `/payments/${body.id}/refund`, { as: shop, body: {} })).status, 409);
  await gateway.call('POST', `/payments/${body.id}/authorize`, { as: shop });
  assert.equal((await gateway.call('POST', `/payments/${body.id}/authorize`, { as: shop })).status, 409);
});

test('capturing twice at the same moment captures once', async () => {
  const { body } = await create();
  await gateway.call('POST', `/payments/${body.id}/authorize`, { as: shop });
  const answers = await Promise.all(Array.from({ length: 8 }, () => gateway.call('POST', `/payments/${body.id}/capture`, { as: shop })));
  assert.equal(answers.filter((a) => a.status === 200).length, 1);
  assert.equal(answers.filter((a) => a.status === 409).length, 7);
});

test('amounts that are not whole, positive paise are refused', async () => {
  for (const amount of [undefined, 0, -5, 12.5, '12.5', '1e3', 'abc', true, [5], 3_000_000_000]) {
    assert.equal((await create({ body: { amount } })).status, 400, `amount ${JSON.stringify(amount)}`);
  }
});

test('the same key returns the same payment', async () => {
  const key = randomUUID();
  const first = await create({ key });
  const second = await create({ key });
  assert.equal(first.status, 201);
  assert.equal(second.status, 200);
  assert.equal(second.body.id, first.body.id);
  assert.equal(second.body._idempotent, true);
});

test('twenty requests with one key at the same moment make one payment', async () => {
  const key = randomUUID();
  const answers = await Promise.all(Array.from({ length: 20 }, () => create({ key })));
  assert.equal(new Set(answers.map((a) => a.body.id)).size, 1);
  assert.equal(answers.filter((a) => a.status === 201).length, 1);
  assert.equal(answers.filter((a) => a.status === 200).length, 19);
});

test('two merchants can use the same key and never see each other’s payment', async () => {
  const other = await gateway.merchant('Other shop');
  const key = 'order-1';
  const mine = await create({ key, body: { amount: 5_000, customer_email: 'private@example.test' } });
  const theirs = await create({ as: other, key, body: { amount: 900 } });
  assert.equal(theirs.status, 201);
  assert.notEqual(theirs.body.id, mine.body.id);
  assert.equal(theirs.body.amount, 900);
  assert.equal(theirs.body.customer_email, null);
});

test('a key that is reused for another amount is refused', async () => {
  const key = randomUUID();
  await create({ key });
  assert.equal((await create({ key, body: { amount: 9_999 } })).status, 422);
});

test('a payment of another merchant is not found', async () => {
  const other = await gateway.merchant('Other shop');
  const id = await gateway.captured(shop);
  assert.equal((await gateway.call('GET', `/payments/${id}`, { as: other })).status, 404);
  assert.equal((await gateway.call('POST', `/payments/${id}/refund`, { as: other, body: {} })).status, 404);
});

test('partial refunds add up, and never to more than was paid', async () => {
  const id = await gateway.captured(shop, 10_000);
  const refund = (amount) => gateway.call('POST', `/payments/${id}/refund`, { as: shop, body: { amount } });

  const first = await refund(4_000);
  assert.equal(first.body.payment.status, 'captured');
  assert.equal(first.body.payment.amount_refunded, 4_000);
  assert.equal((await refund(6_001)).status, 400);
  assert.equal((await refund(-1)).status, 400);
  assert.equal((await refund(6_000)).body.payment.status, 'refunded');
  assert.equal((await refund(1)).status, 409);
});

test('a refund that is sent again with its key is paid once', async () => {
  const id = await gateway.captured(shop, 10_000);
  const key = randomUUID();
  const refund = (amount) => gateway.call('POST', `/payments/${id}/refund`, { as: shop, key, body: { amount } });
  const [first, second] = [await refund(3_000), await refund(3_000)];
  assert.equal(second.body.refund.id, first.body.refund.id);
  assert.equal(second.body.payment.amount_refunded, 3_000);
  assert.equal((await refund(2_000)).status, 422);
});

test('refunds at the same moment cannot take out more than was paid', async () => {
  const id = await gateway.captured(shop, 10_000);
  const answers = await Promise.all(Array.from({ length: 6 }, () => gateway.call('POST', `/payments/${id}/refund`, { as: shop, body: { amount: 4_000 } })));
  assert.equal(answers.filter((a) => a.status === 200).length, 2);
  const { body } = await gateway.call('GET', `/payments/${id}`, { as: shop });
  assert.equal(body.amount_refunded, 8_000);
});

test('the totals count what is really left', async () => {
  const fresh = await gateway.merchant('Fresh shop');
  const id = await gateway.captured(fresh, 10_000);
  await gateway.captured(fresh, 2_000);
  await gateway.call('POST', `/payments/${id}/refund`, { as: fresh, body: { amount: 2_500 } });
  const { body } = await gateway.call('GET', '/payments/stats', { as: fresh });
  assert.equal(Number(body.total_captured_amount), 9_500);
  assert.equal(Number(body.total_refunded_amount), 2_500);
});

test('lists are paged, and wrong pages are refused', async () => {
  const { body } = await gateway.call('GET', '/payments?limit=2&status=captured', { as: shop });
  assert.ok(body.data.length <= 2);
  for (const bad of ['limit=0', 'limit=abc', 'limit=5000', 'offset=-1', 'status=nope']) {
    assert.equal((await gateway.call('GET', `/payments?${bad}`, { as: shop })).status, 400, bad);
  }
});
