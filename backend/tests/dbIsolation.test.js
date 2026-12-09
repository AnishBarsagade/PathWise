const path = require('path');
const os = require('os');
const fs = require('fs');
const dbService = require('../src/services/dbService');

describe('Test Database Isolation & Production Safeguards', () => {
  it('routes all Jest test database operations away from data/pathwise.db', () => {
    const activePath = path.resolve(dbService.dbPath);
    const prodPath = path.resolve(dbService.defaultDbPath);
    const tmpRoot = path.resolve(os.tmpdir());

    expect(activePath).not.toBe(prodPath);
    expect(activePath.startsWith(tmpRoot)).toBe(true);
  });

  it('refuses clearHistory() if dbPath ever resolves to defaultDbPath', () => {
    const childScript = `
      delete process.env.DATABASE_PATH;
      delete process.env.JEST_WORKER_ID;
      process.env.NODE_ENV = 'development';
      const dbService = require('./src/services/dbService');
      try {
        dbService.clearHistory();
        process.exit(1);
      } catch (err) {
        if (err.message.includes('Refusing to run clearHistory()')) {
          process.exit(0);
        }
        console.error(err);
        process.exit(2);
      }
    `;
    const { execFileSync } = require('child_process');
    execFileSync(process.execPath, ['-e', childScript], {
      cwd: path.resolve(__dirname, '..'),
      stdio: 'pipe',
    });
  });

  it('keeps the production database untouched during test runs', () => {
    const prodPath = path.resolve(dbService.defaultDbPath);
    if (fs.existsSync(prodPath)) {
      expect(path.resolve(dbService.dbPath)).not.toBe(prodPath);
    }
  });
});
