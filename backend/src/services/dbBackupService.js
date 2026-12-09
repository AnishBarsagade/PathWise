const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const dbService = require('./dbService');

const DEFAULT_BACKUP_DIR = path.resolve(__dirname, '../../../data/backups');

function getTableCounts(database) {
  const tables = database
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all();

  const counts = {};
  for (const { name } of tables) {
    const escaped = name.replace(/"/g, '""');
    counts[name] = database.prepare(`SELECT COUNT(*) AS count FROM "${escaped}"`).get().count;
  }
  return counts;
}

function inspectDatabase(filePath) {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Database file not found: ${resolved}`);
  }

  const database = new Database(resolved, { readonly: true });
  try {
    const integrityRows = database.pragma('integrity_check');
    const integrity = integrityRows.map((r) => r.integrity_check).join(', ');
    const tables = getTableCounts(database);
    const stat = fs.statSync(resolved);

    return {
      path: resolved,
      sizeBytes: stat.size,
      integrity,
      ok: integrity === 'ok',
      tables,
    };
  } finally {
    database.close();
  }
}

function formatTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return [
    date.getUTCFullYear(),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate()),
    '-',
    pad(date.getUTCHours()),
    pad(date.getUTCMinutes()),
    pad(date.getUTCSeconds()),
  ].join('');
}

async function createBackup({
  sourcePath = dbService.dbPath,
  backupDir = DEFAULT_BACKUP_DIR,
  outputPath = null,
  label = 'manual',
} = {}) {
  const resolvedSource = path.resolve(sourcePath);
  if (!fs.existsSync(resolvedSource)) {
    throw new Error(`Source database not found: ${resolvedSource}`);
  }

  const safeLabel = String(label || 'manual').replace(/[^a-zA-Z0-9_-]/g, '-');
  const resolvedDest = outputPath
    ? path.resolve(outputPath)
    : path.join(path.resolve(backupDir), `pathwise-backup-${formatTimestamp()}-${safeLabel}.db`);

  fs.mkdirSync(path.dirname(resolvedDest), { recursive: true });

  const sourceDb = new Database(resolvedSource, { readonly: true });
  try {
    await sourceDb.backup(resolvedDest);
  } finally {
    sourceDb.close();
  }

  const sourceStats = inspectDatabase(resolvedSource);
  const backupStats = inspectDatabase(resolvedDest);

  if (!backupStats.ok) {
    throw new Error(`Backup integrity check failed: ${backupStats.integrity}`);
  }

  const countsMatch = JSON.stringify(sourceStats.tables) === JSON.stringify(backupStats.tables);
  if (!countsMatch) {
    throw new Error('Backup verification failed: table row counts do not match source database.');
  }

  return {
    backupPath: resolvedDest,
    sourcePath: resolvedSource,
    sourceStats,
    backupStats,
    verified: true,
  };
}

function removeWalSidecars(dbFilePath) {
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = `${dbFilePath}${suffix}`;
    if (fs.existsSync(sidecar)) {
      fs.unlinkSync(sidecar);
    }
  }
}

async function restoreBackup({
  backupPath,
  targetPath = dbService.dbPath,
  backupDir = DEFAULT_BACKUP_DIR,
  createSafetyBackup = true,
} = {}) {
  if (!backupPath) {
    throw new Error('backupPath is required for database restoration.');
  }

  const resolvedBackup = path.resolve(backupPath);
  const resolvedTarget = path.resolve(targetPath);

  const backupStats = inspectDatabase(resolvedBackup);
  if (!backupStats.ok) {
    throw new Error(`Refusing to restore corrupt backup (${backupStats.integrity}): ${resolvedBackup}`);
  }

  if (path.resolve(dbService.dbPath) === resolvedTarget) {
    dbService.closeDb();
  }

  let safetyBackupPath = null;
  if (createSafetyBackup && fs.existsSync(resolvedTarget)) {
    const safety = await createBackup({
      sourcePath: resolvedTarget,
      backupDir,
      label: 'pre-restore',
    });
    safetyBackupPath = safety.backupPath;
  }

  fs.mkdirSync(path.dirname(resolvedTarget), { recursive: true });

  // Remove existing target & WAL/SHM sidecars before writing clean restored DB
  removeWalSidecars(resolvedTarget);
  if (fs.existsSync(resolvedTarget)) {
    fs.unlinkSync(resolvedTarget);
  }

  const sourceBackupDb = new Database(resolvedBackup, { readonly: true });
  try {
    await sourceBackupDb.backup(resolvedTarget);
  } finally {
    sourceBackupDb.close();
  }

  const restoredStats = inspectDatabase(resolvedTarget);
  if (!restoredStats.ok) {
    throw new Error(`Restored database failed integrity check: ${restoredStats.integrity}`);
  }

  const countsMatch = JSON.stringify(backupStats.tables) === JSON.stringify(restoredStats.tables);
  if (!countsMatch) {
    throw new Error('Restore verification failed: table row counts do not match backup.');
  }

  return {
    backupPath: resolvedBackup,
    targetPath: resolvedTarget,
    safetyBackupPath,
    backupStats,
    restoredStats,
    verified: true,
  };
}

function listBackups(backupDir = DEFAULT_BACKUP_DIR) {
  const resolvedDir = path.resolve(backupDir);
  if (!fs.existsSync(resolvedDir)) {
    return [];
  }

  return fs
    .readdirSync(resolvedDir)
    .filter((name) => name.endsWith('.db'))
    .map((name) => {
      const fullPath = path.join(resolvedDir, name);
      const stat = fs.statSync(fullPath);
      return {
        name,
        path: fullPath,
        sizeBytes: stat.size,
        modifiedAt: stat.mtime.toISOString(),
      };
    })
    .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
}

module.exports = {
  DEFAULT_BACKUP_DIR,
  inspectDatabase,
  createBackup,
  restoreBackup,
  listBackups,
};
