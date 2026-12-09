const fs = require('fs');
const dbService = require('../src/services/dbService');

module.exports = async () => {
  dbService.closeDb();
  const tempDir = process.env.PATHWISE_TEST_DB_DIR;
  if (tempDir && fs.existsSync(tempDir)) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
};
