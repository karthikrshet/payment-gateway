const express = require('express');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const routes = require('./routes');
const { errorHandler, requestLogger } = require('./middleware');

function createApp({ rateLimitMax = 200, log = true } = {}) {
  const app = express();
  app.set('trust proxy', 1);

  app.use(cors({ origin: process.env.FRONTEND_URL || 'http://localhost:3000', credentials: true }));
  app.use(express.json({ limit: '100kb' }));
  if (log) app.use(requestLogger);

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    next();
  });

  app.use('/api', rateLimit({
    windowMs: 15 * 60 * 1000,
    max: rateLimitMax,
    message: { error: 'Too many requests, please try again later.' },
  }));
  app.use('/api', routes);
  app.use(errorHandler);
  return app;
}

module.exports = { createApp };
