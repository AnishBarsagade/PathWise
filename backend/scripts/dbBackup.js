#!/usr/bin/env node
const path = require('path');
const {
  DEFAULT_BACKUP_DIR,
  inspectDatabase,
  createBackup,
  restoreBackup,
  listBackups,
} = require('../src/services/dbBackupService');
const dbService = require('../src/services/dbService');

function parseArgs(argv) {
  const [command = 'help', ...rest] = argv;
  const options = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = rest[i + 1];
      if (!next || next.startsWith('--')) {
        options[key] = true;
      } else {
        options[key] = next;
        i += 1;
      }
    }
  }
  return { command, options };
}

async function main() {
  const { command, options } = parseArgs(process.argv.slice(2));

  switch (command) {
    case 'backup': {
      const result = await createBackup({
        sourcePath: options.source || dbService.dbPath,
        backupDir: options.dir || DEFAULT_BACKUP_DIR,
        outputPath: options.out || null,
        label: options.label || 'cli',
      });
      console.log(JSON.stringify({
        action: 'backup',
        verified: result.verified,
        sourcePath: result.sourcePath,
        backupPath: result.backupPath,
        sizeBytes: result.backupStats.sizeBytes,
        integrity: result.backupStats.integrity,
        tables: result.backupStats.tables,
      }, null, 2));
      break;
    }

    case 'restore': {
      const backupFile = options.file || options.backup;
      if (!backupFile) {
        throw new Error('Missing required flag: --file <path-to-backup.db>');
      }
      const result = await restoreBackup({
        backupPath: backupFile,
        targetPath: options.target || dbService.dbPath,
        backupDir: options.dir || DEFAULT_BACKUP_DIR,
        createSafetyBackup: options['no-safety-backup'] ? false : true,
      });
      console.log(JSON.stringify({
        action: 'restore',
        verified: result.verified,
        backupPath: result.backupPath,
        targetPath: result.targetPath,
        safetyBackupPath: result.safetyBackupPath,
        integrity: result.restoredStats.integrity,
        tables: result.restoredStats.tables,
      }, null, 2));
      break;
    }

    case 'verify': {
      const file = options.file || dbService.dbPath;
      const stats = inspectDatabase(file);
      console.log(JSON.stringify({ action: 'verify', ...stats }, null, 2));
      if (!stats.ok) {
        process.exitCode = 1;
      }
      break;
    }

    case 'list': {
      const dir = options.dir || DEFAULT_BACKUP_DIR;
      const backups = listBackups(dir);
      console.log(JSON.stringify({ action: 'list', backupDir: path.resolve(dir), backups }, null, 2));
      break;
    }

    default: {
      console.log([
        'Usage:',
        '  node scripts/dbBackup.js backup [--source <db>] [--out <file>] [--label <tag>]',
        '  node scripts/dbBackup.js restore --file <backup.db> [--target <db>] [--no-safety-backup]',
        '  node scripts/dbBackup.js verify [--file <db>]',
        '  node scripts/dbBackup.js list [--dir <backupDir>]',
      ].join('\n'));
      if (command !== 'help') {
        process.exitCode = 1;
      }
    }
  }
}

main().catch((err) => {
  console.error(`[dbBackup] Error: ${err.message}`);
  process.exit(1);
});
