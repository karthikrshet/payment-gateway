-- =============================================
-- Payment Gateway Database Schema
-- =============================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- Users / Merchants table
CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email VARCHAR(255) UNIQUE NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  name VARCHAR(255) NOT NULL,
  api_key VARCHAR(64) UNIQUE NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Payment Intents (core payment lifecycle)
CREATE TABLE IF NOT EXISTS payment_intents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id UUID REFERENCES users(id) ON DELETE CASCADE,
  idempotency_key VARCHAR(255),                    -- Unique per merchant, see the index below
  request_hash CHAR(64),                           -- To notice a key that is reused for another request
  amount INTEGER NOT NULL CHECK (amount > 0),      -- Amount in smallest currency unit (paise)
  amount_refunded INTEGER NOT NULL DEFAULT 0 CHECK (amount_refunded >= 0 AND amount_refunded <= amount),
  currency VARCHAR(3) NOT NULL DEFAULT 'INR',
  status VARCHAR(30) NOT NULL DEFAULT 'created'
    CHECK (status IN ('created', 'authorized', 'captured', 'refunded', 'failed', 'cancelled')),
  description TEXT,
  customer_email VARCHAR(255),
  customer_name VARCHAR(255),
  metadata JSONB DEFAULT '{}',
  failure_reason TEXT,
  authorized_at TIMESTAMPTZ,
  captured_at TIMESTAMPTZ,
  refunded_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Refunds table
CREATE TABLE IF NOT EXISTS refunds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_intent_id UUID REFERENCES payment_intents(id) ON DELETE CASCADE,
  idempotency_key VARCHAR(255),
  request_hash CHAR(64),
  amount INTEGER NOT NULL CHECK (amount > 0),
  reason VARCHAR(255),
  status VARCHAR(20) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'succeeded', 'failed')),
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Webhook Endpoints registered by merchants
CREATE TABLE IF NOT EXISTS webhook_endpoints (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id UUID REFERENCES users(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  events TEXT[] DEFAULT ARRAY['payment.created','payment.authorized','payment.captured','payment.refunded','payment.failed'],
  is_active BOOLEAN DEFAULT TRUE,
  secret VARCHAR(64) NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Webhook Events delivery log
CREATE TABLE IF NOT EXISTS webhook_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  endpoint_id UUID REFERENCES webhook_endpoints(id) ON DELETE CASCADE,
  payment_intent_id UUID REFERENCES payment_intents(id) ON DELETE CASCADE,
  event_type VARCHAR(100) NOT NULL,
  payload JSONB NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'delivered', 'failed', 'retrying')),
  attempts INTEGER DEFAULT 0,
  max_attempts INTEGER DEFAULT 5,
  next_retry_at TIMESTAMPTZ,
  last_response_code INTEGER,
  last_response_body TEXT,
  delivered_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Audit Log for all state transitions
CREATE TABLE IF NOT EXISTS audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_intent_id UUID REFERENCES payment_intents(id) ON DELETE CASCADE,
  event VARCHAR(100) NOT NULL,
  from_status VARCHAR(30),
  to_status VARCHAR(30),
  metadata JSONB DEFAULT '{}',
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Upgrades a database that was created before these columns existed. Each step is safe to repeat.
ALTER TABLE payment_intents ADD COLUMN IF NOT EXISTS request_hash CHAR(64);
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'payment_intents' AND column_name = 'amount_refunded'
  ) THEN
    ALTER TABLE payment_intents ADD COLUMN amount_refunded INTEGER NOT NULL DEFAULT 0
      CHECK (amount_refunded >= 0 AND amount_refunded <= amount);
    UPDATE payment_intents pi SET amount_refunded = r.total
    FROM (SELECT payment_intent_id, SUM(amount)::int AS total FROM refunds WHERE status = 'succeeded' GROUP BY 1) r
    WHERE r.payment_intent_id = pi.id;
    -- A partial refund used to close the payment. What was not paid back is still captured.
    UPDATE payment_intents SET status = 'captured' WHERE status = 'refunded' AND amount_refunded < amount;
  END IF;
END $$;
ALTER TABLE refunds ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(255);
ALTER TABLE refunds ADD COLUMN IF NOT EXISTS request_hash CHAR(64);
-- The key used to be unique across all merchants.
ALTER TABLE payment_intents DROP CONSTRAINT IF EXISTS payment_intents_idempotency_key_key;
DROP INDEX IF EXISTS idx_payment_intents_idempotency;

-- One payment per key and merchant, one refund per key and payment
CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_intents_merchant_key ON payment_intents(merchant_id, idempotency_key);
CREATE UNIQUE INDEX IF NOT EXISTS uq_refunds_payment_key ON refunds(payment_intent_id, idempotency_key);

-- Indexes for performance
CREATE INDEX IF NOT EXISTS idx_payment_intents_merchant ON payment_intents(merchant_id);
CREATE INDEX IF NOT EXISTS idx_payment_intents_status ON payment_intents(status);
CREATE INDEX IF NOT EXISTS idx_webhook_events_status ON webhook_events(status);
CREATE INDEX IF NOT EXISTS idx_webhook_events_next_retry ON webhook_events(next_retry_at) WHERE status IN ('pending', 'retrying');
CREATE INDEX IF NOT EXISTS idx_audit_logs_payment ON audit_logs(payment_intent_id);
