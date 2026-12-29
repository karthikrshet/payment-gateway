const crypto = require('crypto');
const { query } = require('../db');
const { checkWebhookUrl } = require('./url');

const RETRY_DELAYS_MS = [
  5_000,      // 1st retry: 5s
  30_000,     // 2nd retry: 30s
  300_000,    // 3rd retry: 5 min
  1_800_000,  // 4th retry: 30 min
  3_600_000,  // 5th retry: 1 hour
];
const TIMEOUT_MS = 10_000;
/** Longer than a delivery can take. If the server dies on the way, the event is due again after this. */
const LEASE_SECONDS = 60;
const BATCH = 10;

// Sign webhook payload (HMAC-SHA256, Stripe-style)
function signPayload(secret, payload, timestamp = Math.floor(Date.now() / 1000)) {
  const signature = crypto.createHmac('sha256', secret).update(`${timestamp}.${payload}`).digest('hex');
  return `t=${timestamp},v1=${signature}`;
}

/**
 * Writes one row per matching endpoint with the caller's own transaction. If that
 * transaction is rolled back, the event never existed and nobody is told about it.
 */
async function queueEvent(client, merchantId, eventType, paymentData) {
  const { rows } = await client.query(
    'SELECT id FROM webhook_endpoints WHERE merchant_id = $1 AND is_active = TRUE AND $2 = ANY(events)',
    [merchantId, eventType]
  );
  for (const endpoint of rows) {
    const id = crypto.randomUUID();
    const payload = {
      id: `evt_${id}`,
      type: eventType,
      created: Math.floor(Date.now() / 1000),
      data: { object: paymentData },
    };
    await client.query(
      `INSERT INTO webhook_events (id, endpoint_id, payment_intent_id, event_type, payload, status, max_attempts, next_retry_at)
       VALUES ($1,$2,$3,$4,$5,'pending',$6,NOW())`,
      [id, endpoint.id, paymentData.id, eventType, JSON.stringify(payload), RETRY_DELAYS_MS.length + 1]
    );
  }
}

/** Takes due events. SKIP LOCKED and the lease keep two workers from sending the same one. */
async function claimDue() {
  const { rows } = await query(
    `UPDATE webhook_events we
     SET next_retry_at = NOW() + make_interval(secs => $1), updated_at = NOW()
     FROM webhook_endpoints wep
     WHERE wep.id = we.endpoint_id AND we.id IN (
       SELECT id FROM webhook_events
       WHERE status IN ('pending','retrying') AND (next_retry_at IS NULL OR next_retry_at <= NOW())
       ORDER BY created_at
       LIMIT $2
       FOR UPDATE SKIP LOCKED
     )
     RETURNING we.id, we.attempts, we.payload, we.event_type, wep.url, wep.secret`,
    [LEASE_SECONDS, BATCH]
  );
  return rows;
}

async function send(event) {
  const body = JSON.stringify(event.payload);
  try {
    const url = await checkWebhookUrl(event.url); // again: the name may point elsewhere by now
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Webhook-Signature': signPayload(event.secret, body),
        'X-Webhook-Event': event.event_type,
        'X-Webhook-Delivery': event.id,
      },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await response.text().catch(() => '');
    return { ok: response.ok, code: response.status, body: text.slice(0, 2000) };
  } catch (err) {
    return { ok: false, code: null, body: err.message };
  }
}

async function deliver(event) {
  const result = await send(event);
  const attempts = event.attempts + 1;
  const delay = RETRY_DELAYS_MS[attempts - 1];
  const status = result.ok ? 'delivered' : delay === undefined ? 'failed' : 'retrying';
  await query(
    `UPDATE webhook_events
     SET status=$1::text, attempts=$2, last_response_code=$3, last_response_body=$4,
         delivered_at = CASE WHEN $1::text = 'delivered' THEN NOW() END,
         next_retry_at = CASE WHEN $1::text = 'retrying' THEN NOW() + make_interval(secs => $5) END,
         updated_at=NOW()
     WHERE id=$6`,
    [status, attempts, result.code, result.body, (delay ?? 0) / 1000, event.id]
  );
}

/** Sends everything that is due now. */
async function deliverDue() {
  for (;;) {
    const events = await claimDue();
    if (!events.length) return;
    await Promise.all(events.map(deliver));
  }
}

let running = null;
let again = false;

/** Starts a delivery run in the background, at most one per process. */
function deliverSoon() {
  if (running) {
    again = true;
    return running;
  }
  running = deliverDue()
    .catch((err) => console.error('Webhook delivery error:', err.message))
    .finally(() => {
      running = null;
      if (again) {
        again = false;
        deliverSoon();
      }
    });
  return running;
}

/** Waits until no delivery run is active. */
async function idle() {
  while (running) await running;
}

function startDeliveryWorker(intervalMs = 5_000) {
  deliverSoon(); // events that were due while the server was down
  const timer = setInterval(deliverSoon, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

module.exports = { queueEvent, deliverSoon, deliverDue, idle, startDeliveryWorker, signPayload, RETRY_DELAYS_MS };
