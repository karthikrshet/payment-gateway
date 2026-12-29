const { createHash } = require('crypto');
const { query, withTransaction } = require('../db');
const { authSuccessRate } = require('../config');
const { httpError } = require('../lib/errors');
const { parseAmount, parsePage } = require('../lib/validate');
const webhooks = require('../webhooks/service');

// State machine: allowed transitions
const ALLOWED_TRANSITIONS = {
  created: ['authorized', 'failed', 'cancelled'],
  authorized: ['captured', 'failed', 'cancelled'],
  captured: ['refunded'],
  refunded: [],
  failed: [],
  cancelled: [],
};

const STATUSES = Object.keys(ALLOWED_TRANSITIONS);

const canTransition = (from, to) => ALLOWED_TRANSITIONS[from]?.includes(to) ?? false;

const hashRequest = (request) => createHash('sha256').update(JSON.stringify(request)).digest('hex');

/** The same key with a different request is a bug in the caller. Answering it would hide that. */
function assertSameRequest(stored, hash) {
  if (stored.request_hash && stored.request_hash !== hash) {
    throw httpError(422, 'This Idempotency-Key was already used with a different request');
  }
}

/** Runs `work` in a transaction. Webhooks it queued are sent only after the commit. */
async function change(work) {
  const result = await withTransaction(work);
  webhooks.deliverSoon();
  return result;
}

async function lockPayment(client, id, merchantId) {
  const { rows } = await client.query(
    'SELECT * FROM payment_intents WHERE id = $1 AND merchant_id = $2 FOR UPDATE',
    [id, merchantId]
  );
  if (!rows.length) throw httpError(404, 'Payment intent not found');
  return rows[0];
}

function assertTransition(intent, to, verb) {
  if (!canTransition(intent.status, to)) {
    throw httpError(409, `Cannot ${verb} payment in status '${intent.status}'`);
  }
}

const audit = (client, id, event, from, to, metadata = {}) =>
  client.query(
    `INSERT INTO audit_logs (payment_intent_id, event, from_status, to_status, metadata)
     VALUES ($1,$2,$3,$4,$5)`,
    [id, event, from, to, JSON.stringify(metadata)]
  );

async function createPaymentIntent({ merchantId, idempotencyKey = null, ...request }) {
  const { amount, currency, description, customerEmail, customerName, metadata } = request;
  const hash = hashRequest([amount, currency, description ?? null, customerEmail ?? null, customerName ?? null, metadata ?? {}]);

  return change(async (client) => {
    // The unique index decides who wins when the same key arrives twice at once.
    // The loser waits here until the winner has committed, then reads its payment.
    const { rows } = await client.query(
      `INSERT INTO payment_intents
         (merchant_id, idempotency_key, request_hash, amount, currency, description, customer_email, customer_name, metadata, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'created')
       ON CONFLICT (merchant_id, idempotency_key) DO NOTHING
       RETURNING *`,
      [merchantId, idempotencyKey, hash, amount, currency, description, customerEmail, customerName, JSON.stringify(metadata || {})]
    );

    if (!rows.length) {
      const existing = await client.query(
        'SELECT * FROM payment_intents WHERE merchant_id = $1 AND idempotency_key = $2',
        [merchantId, idempotencyKey]
      );
      assertSameRequest(existing.rows[0], hash);
      return { data: existing.rows[0], idempotent: true };
    }

    const intent = rows[0];
    await audit(client, intent.id, 'payment.created', null, 'created');
    await webhooks.queueEvent(client, merchantId, 'payment.created', intent);
    return { data: intent, idempotent: false };
  });
}

async function authorizePayment(id, merchantId) {
  return change(async (client) => {
    const intent = await lockPayment(client, id, merchantId);
    assertTransition(intent, 'authorized', 'authorize');

    const authorized = Math.random() < authSuccessRate; // simulated bank
    const status = authorized ? 'authorized' : 'failed';
    const failureReason = authorized ? null : 'Insufficient funds (simulated)';

    const { rows } = await client.query(
      `UPDATE payment_intents SET status=$1, authorized_at=$2, failure_reason=$3, updated_at=NOW()
       WHERE id=$4 RETURNING *`,
      [status, authorized ? new Date() : null, failureReason, id]
    );
    await audit(client, id, `payment.${status}`, intent.status, status, { failureReason });
    await webhooks.queueEvent(client, merchantId, `payment.${status}`, rows[0]);
    return rows[0];
  });
}

async function capturePayment(id, merchantId) {
  return change(async (client) => {
    const intent = await lockPayment(client, id, merchantId);
    assertTransition(intent, 'captured', 'capture');

    const { rows } = await client.query(
      `UPDATE payment_intents SET status='captured', captured_at=NOW(), updated_at=NOW()
       WHERE id=$1 RETURNING *`,
      [id]
    );
    await audit(client, id, 'payment.captured', intent.status, 'captured');
    await webhooks.queueEvent(client, merchantId, 'payment.captured', rows[0]);
    return rows[0];
  });
}

/**
 * Refunds all that is left, or a part of it. The payment stays `captured` until every
 * paisa is back, so a second partial refund is possible and the books stay right.
 */
async function refundPayment(id, merchantId, { amount, reason, idempotencyKey = null } = {}) {
  const asked = amount === undefined || amount === null || amount === '' ? null : parseAmount(amount);
  const hash = hashRequest([asked, reason ?? null]);

  return change(async (client) => {
    const intent = await lockPayment(client, id, merchantId);

    if (idempotencyKey) {
      const { rows } = await client.query(
        'SELECT * FROM refunds WHERE payment_intent_id = $1 AND idempotency_key = $2',
        [id, idempotencyKey]
      );
      if (rows.length) {
        assertSameRequest(rows[0], hash);
        return { payment: intent, refund: rows[0] };
      }
    }

    assertTransition(intent, 'refunded', 'refund');
    const left = intent.amount - intent.amount_refunded;
    const refundAmount = asked ?? left;
    if (refundAmount > left) {
      throw httpError(400, `At most ${left} can still be refunded`);
    }

    const refund = await client.query(
      `INSERT INTO refunds (payment_intent_id, idempotency_key, request_hash, amount, reason, status)
       VALUES ($1,$2,$3,$4,$5,'succeeded') RETURNING *`,
      [id, idempotencyKey, hash, refundAmount, reason || 'requested_by_customer']
    );

    const status = refundAmount === left ? 'refunded' : 'captured';
    const updated = await client.query(
      `UPDATE payment_intents
       SET status=$1, amount_refunded = amount_refunded + $2, refunded_at=NOW(), updated_at=NOW()
       WHERE id=$3 RETURNING *`,
      [status, refundAmount, id]
    );
    await audit(client, id, 'payment.refunded', intent.status, status, { refundAmount, reason });
    await webhooks.queueEvent(client, merchantId, 'payment.refunded', { ...updated.rows[0], refund: refund.rows[0] });
    return { payment: updated.rows[0], refund: refund.rows[0] };
  });
}

async function getPaymentIntent(id, merchantId) {
  const { rows } = await query(
    `SELECT pi.*,
       (SELECT json_agg(r.* ORDER BY r.created_at) FROM refunds r WHERE r.payment_intent_id = pi.id) as refunds,
       (SELECT json_agg(al.* ORDER BY al.created_at) FROM audit_logs al WHERE al.payment_intent_id = pi.id) as audit_trail
     FROM payment_intents pi
     WHERE pi.id = $1 AND pi.merchant_id = $2`,
    [id, merchantId]
  );
  if (!rows.length) throw httpError(404, 'Payment intent not found');
  return rows[0];
}

async function listPaymentIntents(merchantId, { status, ...page } = {}) {
  const { limit, offset } = parsePage(page);
  if (status && !STATUSES.includes(status)) throw httpError(400, `status must be one of ${STATUSES.join(', ')}`);

  const where = status ? 'merchant_id = $1 AND status = $2' : 'merchant_id = $1';
  const values = status ? [merchantId, status] : [merchantId];
  const [data, total] = await Promise.all([
    query(
      `SELECT * FROM payment_intents WHERE ${where} ORDER BY created_at DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      [...values, limit, offset]
    ),
    query(`SELECT COUNT(*) FROM payment_intents WHERE ${where}`, values),
  ]);
  return { data: data.rows, total: Number(total.rows[0].count), limit, offset };
}

async function getStats(merchantId) {
  const { rows } = await query(
    `SELECT
       COUNT(*) FILTER (WHERE status = 'created') as created,
       COUNT(*) FILTER (WHERE status = 'authorized') as authorized,
       COUNT(*) FILTER (WHERE status = 'captured') as captured,
       COUNT(*) FILTER (WHERE status = 'refunded') as refunded,
       COUNT(*) FILTER (WHERE status = 'failed') as failed,
       COUNT(*) as total,
       COALESCE(SUM(amount - amount_refunded) FILTER (WHERE status = 'captured'), 0) as total_captured_amount,
       COALESCE(SUM(amount_refunded), 0) as total_refunded_amount
     FROM payment_intents
     WHERE merchant_id = $1`,
    [merchantId]
  );
  return rows[0];
}

module.exports = {
  canTransition,
  createPaymentIntent, authorizePayment, capturePayment, refundPayment,
  getPaymentIntent, listPaymentIntents, getStats,
};
