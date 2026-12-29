const { httpError } = require('./errors');

const MAX_AMOUNT = 2_147_483_647; // PostgreSQL INTEGER

/** Money is a whole number of paise. "12.5", "1e3" and -5 are refused, never rounded. */
function parseAmount(value, field = 'amount') {
  const amount = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (!Number.isInteger(amount) || amount <= 0 || amount > MAX_AMOUNT) {
    throw httpError(400, `${field} must be a positive whole number, in paise`);
  }
  return amount;
}

function parseCurrency(value = 'INR') {
  if (typeof value !== 'string' || !/^[A-Za-z]{3}$/.test(value)) {
    throw httpError(400, 'currency must be a three-letter code');
  }
  return value.toUpperCase();
}

function parseIdempotencyKey(value) {
  if (value === undefined || value === '') return null;
  if (typeof value !== 'string' || value.length > 255) {
    throw httpError(400, 'Idempotency-Key must be at most 255 characters');
  }
  return value;
}

function parsePage({ limit = 20, offset = 0 } = {}) {
  const page = { limit: Number(limit), offset: Number(offset) };
  if (!Number.isInteger(page.limit) || page.limit < 1 || page.limit > 100) {
    throw httpError(400, 'limit must be between 1 and 100');
  }
  if (!Number.isInteger(page.offset) || page.offset < 0) {
    throw httpError(400, 'offset must be 0 or more');
  }
  return page;
}

module.exports = { parseAmount, parseCurrency, parseIdempotencyKey, parsePage };
