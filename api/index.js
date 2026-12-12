const app = require('../src/app');
const { initializeSchema } = require('../src/db/schema');
const { seedDatabase } = require('../src/db/seed');

let readyPromise = null;

function ensureInitialized() {
  if (!readyPromise) {
    readyPromise = (async () => {
      await initializeSchema();
      await seedDatabase({ force: false });
    })().catch((err) => {
      readyPromise = null;
      throw err;
    });
  }
  return readyPromise;
}

module.exports = async (req, res) => {
  await ensureInitialized();
  return app(req, res);
};
