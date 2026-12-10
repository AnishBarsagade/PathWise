/**
 * Jest per-file database isolation.
 *
 * Runs before every test file (setupFilesAfterEnv), so dbService resolves
 * DATABASE_PATH to a throwaway file inside a unique temp directory. This keeps
 * the real data/pathwise.db untouched even when a suite clears history or
 * persists optimization runs.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pathwise-jest-'));
const tempDbPath = path.join(tempDir, 'pathwise.test.db');
const realDbPath = path.resolve(__dirname, '../../data/pathwise.db');

// Defensive guard: never allow a test run to resolve to the real database.
if (path.resolve(tempDbPath) === realDbPath) {
  throw new Error(`Refusing to run tests against the real database: ${realDbPath}`);
}

process.env.DATABASE_PATH = tempDbPath;

afterAll(() => {
  try {
    // Lazy module: requiring it does not open a connection unless a test did.
    require('../src/services/dbService').closeDb();
  } catch (_) {
    // Test may have failed before loading the module; nothing to close.
  }

  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch (_) {
    // Best-effort cleanup; a leftover temp directory is harmless.
  }
});
