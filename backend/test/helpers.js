process.env.AUTH_SUCCESS_RATE ??= '1';
process.env.DB_NAME ??= 'gateway_test';

const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { pool, initDB, query } = require('../src/db');
const { createApp } = require('../src/app');
const webhooks = require('../src/webhooks/service');

async function listen(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

/** The real app on a free port, with the real database. */
async function startGateway() {
  await initDB();
  const { server, url } = await listen(createApp({ rateLimitMax: 100_000, log: false }));

  async function call(method, path, { as, body, key, headers = {} } = {}) {
    const response = await fetch(`${url}/api${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(as && { Authorization: `Bearer ${as.token}` }),
        ...(key && { 'Idempotency-Key': key }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }

  async function merchant(name = 'Shop') {
    const { body } = await call('POST', '/auth/register', {
      body: { name, email: `${randomUUID()}@example.test`, password: 'long-enough-1' },
    });
    return { ...body.user, token: body.token };
  }

  async function captured(as, amount = 10_000) {
    const { body } = await call('POST', '/payments', { as, body: { amount } });
    await call('POST', `/payments/${body.id}/authorize`, { as });
    await call('POST', `/payments/${body.id}/capture`, { as });
    return body.id;
  }

  async function stop() {
    await webhooks.idle();
    await new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
    await pool.end();
  }

  return { call, merchant, captured, stop, query };
}

/** A merchant's server that notes every webhook. `answer` decides the status of each. */
async function startReceiver(answer = () => 200) {
  const received = [];
  const { server, url } = await listen((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      received.push({ headers: req.headers, raw, body: JSON.parse(raw) });
      res.writeHead(answer(received.length)).end('ok');
    });
  });
  server.unref(); // a failed test must not keep the process alive
  return { url, received, stop: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }) };
}

module.exports = { startGateway, startReceiver };
