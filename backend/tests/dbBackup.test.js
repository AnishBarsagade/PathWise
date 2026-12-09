const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const {
  inspectDatabase,
  createBackup,
  restoreBackup,
  listBackups,
} = require('../src/services/dbBackupService');

describe('Database Backup & Restoration Service', () => {
  let tempDir;
  let liveDbPath;
  let backupDir;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pathwise-db-backup-test-'));
    liveDbPath = path.join(tempDir, 'pathwise.db');
    backupDir = path.join(tempDir, 'backups');

    const db = new Database(liveDbPath);
    db.pragma('journal_mode = WAL');
    db.exec(`
      CREATE TABLE vehicles (
        vehicle_id TEXT PRIMARY KEY,
        model TEXT NOT NULL
      );
      CREATE TABLE deliveries (
        delivery_id TEXT PRIMARY KEY,
        weight REAL NOT NULL
      );
      INSERT INTO vehicles (vehicle_id, model) VALUES ('V001', 'Ace EV'), ('V002', 'Zor Grand');
      INSERT INTO deliveries (delivery_id, weight) VALUES ('D001', 120), ('D002', 85);
    `);
    // Keep WAL file active with another transaction before closing
    db.prepare("INSERT INTO deliveries (delivery_id, weight) VALUES ('D003', 45)").run();
    db.close();
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('creates a verified standalone SQLite backup including WAL data', async () => {
    const result = await createBackup({
      sourcePath: liveDbPath,
      backupDir,
      label: 'unit',
    });

    expect(result.verified).toBe(true);
    expect(fs.existsSync(result.backupPath)).toBe(true);
    expect(result.backupStats.ok).toBe(true);
    expect(result.backupStats.tables).toEqual({
      deliveries: 3,
      vehicles: 2,
    });

    const backups = listBackups(backupDir);
    expect(backups).toHaveLength(1);
    expect(backups[0].path).toBe(result.backupPath);
  });

  it('restores a backup cleanly after data loss and creates a pre-restore safety backup', async () => {
    const backup = await createBackup({
      sourcePath: liveDbPath,
      backupDir,
      label: 'snapshot',
    });

    // Simulate destructive mutation / data deletion on live DB
    const db = new Database(liveDbPath);
    db.pragma('journal_mode = WAL');
    db.exec('DELETE FROM deliveries; DELETE FROM vehicles;');
    db.close();

    expect(inspectDatabase(liveDbPath).tables).toEqual({
      deliveries: 0,
      vehicles: 0,
    });

    const restored = await restoreBackup({
      backupPath: backup.backupPath,
      targetPath: liveDbPath,
      backupDir,
    });

    expect(restored.verified).toBe(true);
    expect(restored.safetyBackupPath).not.toBeNull();
    expect(fs.existsSync(restored.safetyBackupPath)).toBe(true);
    expect(restored.restoredStats.ok).toBe(true);
    expect(restored.restoredStats.tables).toEqual({
      deliveries: 3,
      vehicles: 2,
    });

    // Confirm restored rows are actually readable
    const checkDb = new Database(liveDbPath, { readonly: true });
    const rows = checkDb.prepare('SELECT delivery_id FROM deliveries ORDER BY delivery_id').all();
    checkDb.close();
    expect(rows.map((r) => r.delivery_id)).toEqual(['D001', 'D002', 'D003']);
  });

  it('rejects restoration when the backup file is missing or corrupt', async () => {
    await expect(
      restoreBackup({
        backupPath: path.join(backupDir, 'nonexistent.db'),
        targetPath: liveDbPath,
        backupDir,
      })
    ).rejects.toThrow('Database file not found');

    const corruptPath = path.join(backupDir, 'corrupt.db');
    fs.mkdirSync(backupDir, { recursive: true });
    fs.writeFileSync(corruptPath, 'not a valid sqlite database');

    await expect(
      restoreBackup({
        backupPath: corruptPath,
        targetPath: liveDbPath,
        backupDir,
      })
    ).rejects.toThrow();

    // Original live DB must remain untouched
    expect(inspectDatabase(liveDbPath).tables).toEqual({
      deliveries: 3,
      vehicles: 2,
    });
  });
});
