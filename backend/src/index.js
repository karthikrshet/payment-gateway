const { port } = require('./config');
const { initDB } = require('./db');
const { createApp } = require('./app');
const { startDeliveryWorker } = require('./webhooks/service');

async function start() {
  try {
    await initDB();
    startDeliveryWorker();
    createApp().listen(port, () => {
      console.log(`Payment gateway API on http://localhost:${port}/api`);
    });
  } catch (err) {
    console.error('Failed to start server:', err);
    process.exit(1);
  }
}

start();
