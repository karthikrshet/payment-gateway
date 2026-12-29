// Global error handler. Database details stay in the log and never reach the client.
const errorHandler = (err, req, res, next) => {
  if (err.code === '23505') return res.status(409).json({ error: 'Duplicate resource' });
  if (err.code === '23503') return res.status(400).json({ error: 'Referenced resource not found' });
  if (err.code === '22P02') return res.status(400).json({ error: 'Invalid identifier' });

  const status = err.status || err.statusCode || 500;
  if (status >= 500) console.error('Error:', err);
  res.status(status).json({ error: status >= 500 ? 'Internal server error' : err.message });
};

const requestLogger = (req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    console.log(`${req.method} ${req.path} ${res.statusCode} - ${Date.now() - start}ms`);
  });
  next();
};

module.exports = { errorHandler, requestLogger };
