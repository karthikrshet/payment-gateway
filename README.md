# PayGateway

[![CI](https://github.com/karthikrshet/payment-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/karthikrshet/payment-gateway/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A small payment gateway to learn from: an API in the style of Stripe, PostgreSQL, signed webhooks and a React dashboard. **It is a simulation. The bank is a random number, and no real money moves.**

The interesting part is what happens when things go wrong at the same moment. The tests run against a real PostgreSQL and check these cases:

| What goes wrong | What happens |
| --- | --- |
| The same request arrives 20 times at once | One payment. The other 19 get the same one back |
| Two merchants use the same `Idempotency-Key` | Two payments. A key belongs to its merchant |
| A key is used again for another amount | `422`. It is a bug in the caller, so it is not hidden |
| Six refunds of 40% at once | Two succeed. Never more goes back than was paid |
| A capture is rolled back | No webhook says that it happened |
| The merchant's server is down | Five more tries, then the event can be sent again by hand |
| Several workers look for due webhooks | Each event is sent by one of them |
| A webhook URL points into the own network | Refused in production |

## Start

With Docker:

```bash
git clone https://github.com/karthikrshet/payment-gateway.git
cd payment-gateway
docker compose up --build
```

The dashboard is on <http://localhost:3000>, the API on <http://localhost:5000/api>.

Without Docker you need Node.js 22 and PostgreSQL 14 or newer:

```bash
cd backend && cp .env.example .env && npm install && npm run dev
cd frontend && npm install && npm start
```

## Test

```bash
createdb gateway_test
cd backend && DB_HOST=localhost DB_PASSWORD=password npm test
```

## How it works

```text
created ──▶ authorized ──▶ captured ──▶ refunded
   │                         ▲  │
   └──▶ failed               └──┘ partial refund
```

- **One step at a time.** Every change locks the payment (`SELECT … FOR UPDATE`), checks the state machine and writes to the audit log, in one transaction.
- **Idempotency is decided by the database.** A unique index on merchant and key picks the winner. There is no cache that could disagree, and it still works after a restart and with several servers.
- **Webhooks use an outbox.** The event is saved in the same transaction as the payment. A worker sends it after the commit, claims events with `FOR UPDATE SKIP LOCKED`, and tries again after 5 s, 30 s, 5 min, 30 min and 1 h.
- **Partial refunds add up.** The payment stays `captured` until everything is paid back.
- **Money is a whole number of paise.** `12.5` or `"1e3"` is refused, not rounded.

A webhook can arrive twice if the server dies between sending and noting it. Use its `id` to notice that. To check the signature, compare `v1` in `X-Webhook-Signature: t=…,v1=…` with the HMAC-SHA256 of `{t}.{raw body}`, using the secret of the endpoint.

## API

Send `Authorization: Bearer <token>` or `X-Api-Key: <key>`.

| | | |
| --- | --- | --- |
| `POST` | `/api/auth/register`, `/api/auth/login` | Account and token |
| `POST` | `/api/payments` | New payment. Takes an `Idempotency-Key` |
| `GET` | `/api/payments`, `/api/payments/:id` | List, or one with its trail |
| `POST` | `/api/payments/:id/authorize`, `/capture` | Next step |
| `POST` | `/api/payments/:id/refund` | All that is left, or `amount`. Takes an `Idempotency-Key` |
| `GET` | `/api/payments/stats` | Totals |
| `GET` `POST` `DELETE` | `/api/webhooks/endpoints` | Where webhooks go |
| `GET` | `/api/webhooks/events` | What was sent |
| `POST` | `/api/webhooks/events/:id/retry` | Send a failed event again |

## What is missing

This is not ready for real payments. API keys are stored as they are and not as a hash, there is one key per merchant, no settlement and no double-entry ledger. A webhook host is checked before sending, but the connection is not pinned to the checked address. [InvarPay](https://github.com/karthikrshet/InvarPay) goes further with ledgers, settlements and recovery.

## License

[MIT](LICENSE)
