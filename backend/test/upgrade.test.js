const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
require('./helpers');
const { pool } = require('../src/db');

const schema = readFileSync(path.join(__dirname, '../src/db/schema.sql'), 'utf8');
after(() => pool.end());

test('a database of the first version is upgraded, and nothing is lost', async () => {
  const client = await pool.connect();
  try {
    await client.query('DROP SCHEMA IF EXISTS old_version CASCADE; CREATE SCHEMA old_version; SET search_path TO old_version, public');
    await client.query(`
      CREATE TABLE users (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), email VARCHAR(255) UNIQUE NOT NULL, password_hash VARCHAR(255) NOT NULL,
        name VARCHAR(255) NOT NULL, api_key VARCHAR(64) UNIQUE NOT NULL, created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW());
      CREATE TABLE payment_intents (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), merchant_id UUID REFERENCES users(id) ON DELETE CASCADE,
        idempotency_key VARCHAR(255) UNIQUE, amount INTEGER NOT NULL CHECK (amount > 0), currency VARCHAR(3) NOT NULL DEFAULT 'INR',
        status VARCHAR(30) NOT NULL DEFAULT 'created', created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW());
      CREATE INDEX idx_payment_intents_idempotency ON payment_intents(idempotency_key);
      CREATE TABLE refunds (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), payment_intent_id UUID REFERENCES payment_intents(id) ON DELETE CASCADE,
        amount INTEGER NOT NULL, reason VARCHAR(255), status VARCHAR(20) NOT NULL DEFAULT 'pending', created_at TIMESTAMPTZ DEFAULT NOW());
      INSERT INTO users (email, password_hash, name, api_key) VALUES ('a@example.test','x','A','a'), ('b@example.test','x','B','b');
      INSERT INTO payment_intents (merchant_id, idempotency_key, amount, status) SELECT id, 'order-1', 1000, 'refunded' FROM users WHERE name = 'A';
      INSERT INTO payment_intents (merchant_id, idempotency_key, amount, status) SELECT id, 'order-2', 1000, 'refunded' FROM users WHERE name = 'A';
      INSERT INTO refunds (payment_intent_id, amount, status) SELECT id, CASE idempotency_key WHEN 'order-1' THEN 300 ELSE 1000 END, 'succeeded' FROM payment_intents;
    `);

    await client.query(schema);
    await client.query(schema); // every start runs it again

    const { rows } = await client.query('SELECT idempotency_key, status, amount_refunded FROM payment_intents ORDER BY 1');
    assert.deepEqual(rows, [
      { idempotency_key: 'order-1', status: 'captured', amount_refunded: 300 },
      { idempotency_key: 'order-2', status: 'refunded', amount_refunded: 1000 },
    ]);
    // Merchant B may use the key that merchant A already has.
    await client.query("INSERT INTO payment_intents (merchant_id, idempotency_key, amount) SELECT id, 'order-1', 5 FROM users WHERE name = 'B'");
  } finally {
    await client.query('RESET search_path; DROP SCHEMA IF EXISTS old_version CASCADE');
    client.release();
  }
});
