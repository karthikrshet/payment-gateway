const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { startGateway } = require('./helpers');

let gateway;
before(async () => { gateway = await startGateway(); });
after(() => gateway.stop());

test('every payment and webhook route needs a login', async () => {
  for (const [method, path] of [['GET', '/payments'], ['POST', '/payments'], ['GET', '/payments/stats'], ['GET', '/webhooks/endpoints'], ['GET', '/webhooks/events'], ['GET', '/auth/me']]) {
    assert.equal((await gateway.call(method, path, method === 'POST' ? { body: {} } : {})).status, 401, `${method} ${path}`);
  }
});

test('an API key works, a wrong one does not', async () => {
  const shop = await gateway.merchant();
  assert.equal((await gateway.call('GET', '/payments', { headers: { 'X-Api-Key': shop.api_key } })).status, 200);
  assert.equal((await gateway.call('GET', '/payments', { headers: { 'X-Api-Key': 'pk_wrong' } })).status, 401);
});

test('a taken email address is refused, without details from the database', async () => {
  const shop = await gateway.merchant();
  const { status, body } = await gateway.call('POST', '/auth/register', { body: { name: 'B', email: shop.email, password: 'long-enough-1' } });
  assert.equal(status, 409);
  assert.deepEqual(Object.keys(body), ['error']);
});

test('an id that is not an id is a mistake of the caller', async () => {
  const shop = await gateway.merchant();
  assert.equal((await gateway.call('GET', '/payments/not-an-id', { as: shop })).status, 400);
});

test('production does not start without a JWT secret', () => {
  assert.throws(
    () => execFileSync(process.execPath, ['-e', "require('./src/config')"], {
      cwd: `${__dirname}/..`, stdio: 'pipe', env: { PATH: process.env.PATH, NODE_ENV: 'production', JWT_SECRET: '' },
    }),
    /JWT_SECRET must be set/
  );
});
