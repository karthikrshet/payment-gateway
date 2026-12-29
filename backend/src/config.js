require('dotenv').config();

const isProduction = process.env.NODE_ENV === 'production';

function jwtSecret() {
  const secret = process.env.JWT_SECRET;
  if (secret) return secret;
  if (isProduction) throw new Error('JWT_SECRET must be set in production');
  return 'dev_only_jwt_secret';
}

function successRate() {
  const rate = Number(process.env.AUTH_SUCCESS_RATE ?? 0.9);
  if (!(rate >= 0 && rate <= 1)) throw new Error('AUTH_SUCCESS_RATE must be between 0 and 1');
  return rate;
}

module.exports = {
  port: Number(process.env.PORT) || 5000,
  jwtSecret: jwtSecret(),
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',
  /** Share of simulated authorizations that succeed, 0 to 1. */
  authSuccessRate: successRate(),
  /** Webhooks may only reach private addresses outside production, unless this is set. */
  allowPrivateWebhooks: process.env.ALLOW_PRIVATE_WEBHOOKS
    ? process.env.ALLOW_PRIVATE_WEBHOOKS === 'true'
    : !isProduction,
};
