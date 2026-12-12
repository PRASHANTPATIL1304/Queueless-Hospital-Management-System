const config = require('./config');
const app = require('./app');
const { initializeSchema } = require('./db/schema');
const { seedDatabase } = require('./db/seed');
const { startReminderScheduler } = require('./services/reminderScheduler');

async function bootstrap() {
  await initializeSchema();
  await seedDatabase({ force: false });

  app.listen(config.port, () => {
    console.log(`QueueLess Hospital Management System running on http://localhost:${config.port}`);
    startReminderScheduler();
  });
}

bootstrap().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
