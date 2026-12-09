const fs = require('fs');
const os = require('os');
const path = require('path');

module.exports = async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pathwise-jest-'));
  process.env.PATHWISE_TEST_DB_DIR = tempDir;
  process.env.DATABASE_PATH = path.join(tempDir, 'pathwise-test.db');
};
