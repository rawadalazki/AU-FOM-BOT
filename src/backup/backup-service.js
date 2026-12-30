/**
 * backup-service.js — Core BackupService for the FOMbot platform.
 *
 * Responsibilities:
 *   - Create backups (Data export → compress → encrypt → upload to R2)
 *   - Restore from any available backup
 *   - List available backups (metadata only, no URLs)
 *   - Delete individual backups
 *   - Enforce retention policy (keep latest 5)
 *   - Schedule automatic backups every 24 hours
 *
 * New archives contain batches of typed JSON records and a manifest.
 * The optional pg_dump schema file is for reference only. Legacy archives use CSV.
 */

'use strict';

const logger = require('../../logger');
const dbHelper = require('../../database');
const { backupPool: pool } = dbHelper;
const crypto = require('./backup-crypto');
const compressor = require('./backup-compressor');
const storage = require('./backup-storage');

const MAX_BACKUPS = 5;

/**
 * Tables in FK-safe insertion order.
 * Restore inserts in this order; truncate reverses it.
 */
const LEGACY_TABLES = [
  'faculties',
  'menus',
  'menu_files',
  'announcements',
  'announcement_messages',
  'bot_users',
  'bot_users_log',
  'admin_states',
  'admin_users',
  'admin_sessions',
  'admin_audit_log',
  'admins'
];

const TABLE_ORDER = [...LEGACY_TABLES, 'system_settings', 'runtime_error_logs', 'translations_cache', 'telegram_inbox'];
const LOCK_ID = 13784612;
async function hasMemberships(client) {
  const { rows } = await client.query("SELECT to_regclass('public.bot_memberships') IS NOT NULL AS present");
  return rows[0].present;
}

class BackupService {
  async _withLock(work) {
    const client = await pool.connect();
    let locked = false;
    try {
      locked = (await client.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK_ID])).rows[0].ok;
      if (!locked) return { success: false, error: 'Backup operation in progress' };
      return await work();
    } finally {
      let discard = false;
      if (locked) {
        try { await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]); }
        catch { discard = true; }
      }
      client.release(discard);
    }
  }

  async createBackup(triggeredBy = 'scheduler') {
    return this._withLock(async () => {
      if (triggeredBy === 'scheduler') {
        const last = await dbHelper.getSystemSetting('last_auto_backup_at');
        const hours = Number(await dbHelper.getSystemSetting('backup_interval_hours', 24));
        // Replicas share a schedule boundary, including the daily 03:00 UTC offset.
        const period = hours * 3600000;
        const offset = hours === 24 ? 10800000 : 0;
        const boundary = Math.floor((Date.now() - offset) / period) * period + offset;
        if (!period || (last && Date.parse(last) >= boundary)) {
          return { success: true, skipped: true };
        }
      }
      const result = await this._createBackup(triggeredBy);
      if (triggeredBy === 'scheduler' && result.success) {
        if (!await dbHelper.setSystemSetting('last_auto_backup_at', new Date().toISOString())) {
          logger.warn('Backup uploaded but the scheduler timestamp could not be saved');
        }
      }
      return result;
    });
  }

  async restoreBackup(key) {
    return this._withLock(() => this._restoreBackup(key));
  }

  constructor() {
    this._timerId = null;
    this._isRunning = false;
  }

  // ─── CREATE BACKUP ───────────────────────────────────────────

  /**
   * Full backup pipeline: dump → compress → encrypt → upload → cleanup.
   * @param {string} [triggeredBy='scheduler'] — Who initiated the backup
   * @returns {Promise<{success: boolean, key?: string, error?: string}>}
   */
  async _createBackup(triggeredBy) {
    if (this._isRunning) {
      logger.warn('[Backup] A backup operation is already in progress, skipping');
      return { success: false, error: 'Backup already in progress' };
    }

    this._isRunning = true;
    const startTime = Date.now();

    try {
      // Pre-flight checks
      if (!storage.isAvailable()) {
        throw new Error('R2 storage is not configured');
      }

      const encryptionKey = process.env.BACKUP_ENCRYPTION_KEY;
      if (!encryptionKey) {
        throw new Error('BACKUP_ENCRYPTION_KEY is not set');
      }

      logger.info({ triggeredBy }, '[Backup] Starting backup...');

      // Only a batch of raw rows and the compressed archive are retained during export.
      const compressed = await compressor.compress(this._dumpDatabase());

      // Step 3: Encrypt
      const encrypted = crypto.encrypt(compressed, encryptionKey);
      logger.info({ encryptedSize: encrypted.length }, '[Backup] Encrypted');

      // Step 4: Upload to R2
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const source = triggeredBy === 'scheduler' ? 'auto' : 'manual';
      const key = `${storage.BACKUP_PREFIX}fombot-backup-${source}-${timestamp}.enc`;
      await storage.upload(key, encrypted);

      // Step 5: Cleanup old backups
      await this.cleanup();

      const durationMs = Date.now() - startTime;
      logger.info({ key, durationMs, triggeredBy }, '[Backup] Backup completed successfully');

      // Log automatic backups to the admin_audit_log (system action)
      if (triggeredBy === 'scheduler') {
        try {
          await dbHelper.logAdminAction(null, 'create_backup', 'backups', key, 'system');
        } catch (logErr) {
          logger.error({ err: logErr }, '[Backup] Failed to log automatic backup to audit log');
        }
      }

      return { success: true, key };
    } catch (err) {
      logger.error({ err, triggeredBy }, '[Backup] Backup failed');
      return { success: false, error: err.message };
    } finally {
      this._isRunning = false;
    }
  }

  async *_dumpDatabase() {
    const manifest = { version: '2.0.0', created_at: new Date().toISOString(), tables: [] };
    // 1. Export schema using pg_dump (schema-only)
    try {
      const { execFile } = require('node:child_process');
      const util = require('node:util');
      const execPromise = util.promisify(execFile);
      
      if (process.env.DATABASE_URL) {
        const target = new URL(pool.options.connectionString);
        const password = decodeURIComponent(target.password);
        target.password = '';
        if (target.searchParams.get('sslmode') === 'verify-full' && !target.searchParams.has('sslrootcert')) {
          target.searchParams.set('sslrootcert', 'system');
        }
        const { stdout } = await execPromise('pg_dump', ['-s', '--no-password', target.toString()], {
          windowsHide: true, env: { ...process.env, PGPASSWORD: password }, timeout: 60000
        });
        yield ['schema.sql', Buffer.from(stdout)];
        logger.info('[Backup] Exported database schema via pg_dump');
      }
    } catch (err) {
      logger.warn('[Backup] pg_dump unavailable, using table metadata');
    }

    const client = await pool.connect();
    let committed = false;
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const tables = await hasMemberships(client) ? [...TABLE_ORDER, 'bot_memberships'] : TABLE_ORDER;
      for (const table of tables) {
        const { fields } = await client.query(`SELECT * FROM "${table}" LIMIT 0`);
        const meta = { name: table, columns: fields.map(f => f.name), rows: 0, parts: 0 };
        await client.query(`DECLARE backup_rows CURSOR FOR SELECT row_to_json(t)::text AS line FROM "${table}" t`);
        for (;;) {
          const { rows } = await client.query('FETCH 250 FROM backup_rows');
          if (!rows.length) break;
          const part = '[' + rows.map(row => row.line).join(',') + ']';
          yield [table + '.' + meta.parts++ + '.json', Buffer.from(part)];
          meta.rows += rows.length;
        }
        await client.query('CLOSE backup_rows');
        manifest.tables.push(meta);
      }
      await client.query('COMMIT');
      committed = true;
      yield ['manifest.json', Buffer.from(JSON.stringify(manifest))];
    } finally {
      if (!committed) await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  }

  async _restoreBackup(backupKey) {
    if (this._isRunning) {
      return { success: false, error: 'A backup operation is already in progress' };
    }

    this._isRunning = true;
    const startTime = Date.now();

    try {
      const encryptionKey = process.env.BACKUP_ENCRYPTION_KEY;
      if (!encryptionKey) {
        throw new Error('BACKUP_ENCRYPTION_KEY is not set');
      }

      logger.info({ backupKey }, '[Backup] Starting restore...');

      // Step 1: Download from R2
      const encrypted = await storage.download(backupKey);
      logger.info({ size: encrypted.length }, '[Backup] Downloaded encrypted backup');

      // Step 2: Decrypt
      const compressed = crypto.decrypt(encrypted, encryptionKey);
      logger.info({ size: compressed.length }, '[Backup] Decrypted');

      // Step 3: Decompress
      const dataMap = await compressor.decompress(compressed);
      logger.info({ files: Object.keys(dataMap) }, '[Backup] Decompressed');

      // Step 4: Parse manifest
      if (!dataMap['manifest.json']) {
        throw new Error('Backup archive is missing manifest.json');
      }
      const manifest = JSON.parse(dataMap['manifest.json'].toString('utf8'));

      // Step 5: Restore tables in a transaction
      const tablesRestored = await this._restoreDatabase(dataMap, manifest);

      const durationMs = Date.now() - startTime;
      logger.info({ tablesRestored, durationMs }, '[Backup] Restore completed successfully');

      return { success: true, tablesRestored };
    } catch (err) {
      logger.error({ err, backupKey }, '[Backup] Restore failed');
      return { success: false, error: err.message };
    } finally {
      this._isRunning = false;
    }
  }

  /**
   * Restore all tables from the backup data within a transaction.
   */
  async _restoreDatabase(dataMap, manifest) {
    const legacy = manifest.version === '1.0.0';
    if (!legacy && manifest.version !== '2.0.0') throw new Error('Unsupported backup version');
    const archivedMembers = !legacy && Array.isArray(manifest.tables) &&
      manifest.tables.some(t => t.name === 'bot_memberships');
    const tablesRestored = legacy ? LEGACY_TABLES :
      archivedMembers ? [...TABLE_ORDER, 'bot_memberships'] : TABLE_ORDER;
    if (!Array.isArray(manifest.tables) || manifest.tables.length !== tablesRestored.length) throw new Error('Incomplete manifest');
    const entries = new Map(manifest.tables.map(t => [t.name, t]));
    for (const table of tablesRestored) {
      const t = entries.get(table);
      if (!t || t.error || !Number.isSafeInteger(t.rows) || t.rows < 0) throw new Error('Invalid entry: ' + table);
      if (legacy) {
        if (t.hasData !== (t.rows > 0) || (t.rows && !dataMap[table + '.csv'])) throw new Error('Incomplete CSV: ' + table);
      } else {
        if (t.parts !== Math.ceil(t.rows / 250)) throw new Error('Invalid batch count: ' + table);
        for (let i = 0; i < t.parts; i++) {
          if (!dataMap[table + '.' + i + '.json']) throw new Error('Missing batch: ' + table);
        }
      }
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Validate types and counts in temporary tables before replacing any live data.
      for (const table of tablesRestored) {
        const t = entries.get(table);
        const stage = 'stage_' + table;
        await client.query(`CREATE TEMP TABLE "${stage}" (LIKE "${table}" INCLUDING DEFAULTS) ON COMMIT DROP`);
        if (legacy && t.rows) {
          await this._restoreTableFromCsv(client, stage, dataMap[table + '.csv'].toString('utf8'));
        } else if (!legacy) {
          const { fields } = await client.query(`SELECT * FROM "${table}" LIMIT 0`);
          const columns = [...t.columns];
          // Pre-parallel inbox archives did not record transient worker ownership.
          if (table === 'telegram_inbox' && !columns.includes('lease_id')) columns.push('lease_id');
          if (JSON.stringify(fields.map(f => f.name).sort()) !== JSON.stringify(columns.sort())) {
            throw new Error('Incompatible schema: ' + table);
          }
          for (let i = 0; i < t.parts; i++) {
            const json = dataMap[table + '.' + i + '.json'].toString('utf8');
            await client.query(`INSERT INTO "${stage}" SELECT * FROM json_populate_recordset(NULL::"${table}", $1::json)`, [json]);
          }
        }
        const { rows } = await client.query(`SELECT count(*) AS n FROM "${stage}"`);
        if (Number(rows[0].n) !== t.rows) throw new Error('Row count mismatch: ' + table);
      }
      await client.query('LOCK TABLE telegram_inbox IN ACCESS EXCLUSIVE MODE');
      if ((await client.query('SELECT 1 FROM telegram_inbox WHERE payload IS NOT NULL LIMIT 1')).rows.length) {
        throw new Error('Drain pending Telegram updates before restoring');
      }
      // Old archives predate the inbox. Preserve receipts for retained faculties.
      if (legacy) await client.query('CREATE TEMP TABLE stage_telegram_inbox (LIKE telegram_inbox) ON COMMIT DROP');
      await client.query("UPDATE stage_telegram_inbox SET lease_id=NULL, attempts=GREATEST(0,attempts-1), available_at=now() WHERE lease_id IS NOT NULL");
      await client.query(`DELETE FROM stage_telegram_inbox s USING telegram_inbox i
        WHERE i.faculty_id=s.faculty_id AND i.update_id=s.update_id`);
      await client.query(`INSERT INTO stage_telegram_inbox SELECT i.* FROM telegram_inbox i
        JOIN stage_faculties f ON f.id=i.faculty_id`);
      const targets = legacy ? [...tablesRestored, 'telegram_inbox'] : [...tablesRestored];
      // Older archives omitted this dependent table. Carry live rows through
      // the transaction, keeping FK enforcement and aborting on any mismatch.
      const preserveMembers = !archivedMembers && await hasMemberships(client);
      if (preserveMembers) {
        await client.query('LOCK TABLE public.bot_memberships IN ACCESS EXCLUSIVE MODE');
        await client.query('CREATE TEMP TABLE saved_members ON COMMIT DROP AS SELECT * FROM public.bot_memberships');
        targets.push('bot_memberships');
      }
      await client.query('LOCK TABLE bot_outbox IN ACCESS EXCLUSIVE MODE');
      if ((await client.query("SELECT 1 FROM bot_outbox WHERE kind<>'done' LIMIT 1")).rows.length)
        throw new Error('Drain pending Telegram deliveries before restoring');
      targets.push('bot_activity','bot_outbox');
      await client.query('TRUNCATE ' + targets.join(', ') + ' RESTART IDENTITY');
      for (const table of tablesRestored) {
        if (table === 'admin_sessions') continue;
        await client.query(`INSERT INTO "${table}" SELECT * FROM "stage_${table}"`);
      }
      if (preserveMembers) await client.query('INSERT INTO public.bot_memberships SELECT * FROM saved_members');
      if (legacy) await client.query('INSERT INTO telegram_inbox SELECT i.* FROM stage_telegram_inbox i JOIN faculties f ON f.id=i.faculty_id');
      await this._resetSequences(client, targets);
      await client.query('COMMIT');
      require('../../translation-service').memoryCache.clear();

      // Clear all caches
      try {
        const cache = require('../../cache');
        await cache.flush();
        logger.info('[Backup] Cache flushed after restore');
      } catch (e) {
        logger.warn('[Backup] Could not flush cache (non-critical)');
      }

      return tablesRestored;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Parse CSV data and insert rows into the specified table.
   * @returns {number} — Number of rows inserted
   */
  async _restoreTableFromCsv(client, table, csvData) {
    const lines = this._parseCsvLines(csvData);
    if (lines.length < 2) return 0; // Header only or empty

    const headers = lines[0];
    if (headers.some(h => !/^[a-z_][a-z0-9_]*$/.test(h))) throw new Error('Invalid CSV headers');
    const columnList = headers.map(h => `"${h}"`).join(', ');
    let insertCount = 0;

    for (let i = 1; i < lines.length; i++) {
      const values = lines[i];
      if (values.length !== headers.length) {
        throw new Error('CSV column count mismatch: ' + table);
      }

      const placeholders = values.map((_, idx) => `$${idx + 1}`).join(', ');
      // V1 did not distinguish NULL from empty text. Preserve its previous interpretation.
      const params = values.map(v => v === '' ? null : v);

      try {
        await client.query(
          `INSERT INTO "${table}" (${columnList}) VALUES (${placeholders})`,
          params
        );
        insertCount++;
      } catch (insertErr) {
        throw insertErr;
      }
    }

    return insertCount;
  }

  /**
   * Parse CSV text into an array of arrays (rows of fields).
   * Handles quoted fields with commas, newlines, and escaped quotes.
   */
  _parseCsvLines(csvText) {
    const result = [];
    let current = [];
    let field = '';
    let inQuotes = false;
    let i = 0;

    while (i < csvText.length) {
      const char = csvText[i];

      if (inQuotes) {
        if (char === '"') {
          if (i + 1 < csvText.length && csvText[i + 1] === '"') {
            // Escaped quote
            field += '"';
            i += 2;
          } else {
            // End of quoted field
            inQuotes = false;
            i++;
          }
        } else {
          field += char;
          i++;
        }
      } else {
        if (char === '"' && field === '') {
          // Start of quoted field
          inQuotes = true;
          i++;
        } else if (char === ',') {
          current.push(field);
          field = '';
          i++;
        } else if (char === '\n' || (char === '\r' && i + 1 < csvText.length && csvText[i + 1] === '\n')) {
          current.push(field);
          field = '';
          if (current.some(f => f !== '')) {
            result.push(current);
          }
          current = [];
          i += (char === '\r') ? 2 : 1;
        } else if (char === '\r') {
          current.push(field);
          field = '';
          if (current.some(f => f !== '')) {
            result.push(current);
          }
          current = [];
          i++;
        } else {
          field += char;
          i++;
        }
      }
    }

    if (inQuotes) throw new Error('Unterminated quoted CSV value');
    // Handle last field/line
    if (field !== '' || current.length > 0) {
      current.push(field);
      if (current.some(f => f !== '')) {
        result.push(current);
      }
    }

    return result;
  }

  /**
   * Reset PostgreSQL sequences after restoring data so that
   * new INSERTs get the correct next ID.
   */
  async _resetSequences(client, tables) {
    for (const table of tables) {
      try {
        // Find all serial/identity columns and reset their sequences
        const { rows: seqInfo } = await client.query(`
          SELECT column_name, pg_get_serial_sequence('"${table}"', column_name) AS seq
          FROM information_schema.columns
          WHERE table_name = $1
            AND table_schema = 'public'
            AND column_default LIKE 'nextval%'
        `, [table]);

        for (const { column_name, seq } of seqInfo) {
          if (seq) {
            await client.query(`SELECT setval($1::regclass, COALESCE((SELECT MAX("${column_name}") FROM "${table}"), 0) + 1, false)`, [seq]);
          }
        }
      } catch (e) {
        throw e;
      }
    }
  }

  // ─── LIST BACKUPS ─────────────────────────────────────────────

  /**
   * List all available backups. Returns metadata only — never download URLs.
   * @returns {Promise<Array<{id: string, key: string, size: number, createdAt: string}>>}
   */
  async listBackups() {
    try {
      const objects = await storage.list();

      return objects.map(obj => ({
        id: obj.key.replace(storage.BACKUP_PREFIX, '').replace('.enc', ''),
        key: obj.key,
        size: obj.size,
        sizeHuman: this._formatBytes(obj.size),
        createdAt: obj.lastModified.toISOString()
      }));
    } catch (err) {
      logger.error({ err }, '[Backup] Failed to list backups');
      return [];
    }
  }

  // ─── DELETE BACKUP ────────────────────────────────────────────

  /**
   * Delete a specific backup by its R2 key.
   * @param {string} backupKey — Full R2 object key
   * @returns {Promise<{success: boolean, error?: string}>}
   */
  async deleteBackup(backupKey) {
    try {
      await storage.remove(backupKey);
      return { success: true };
    } catch (err) {
      logger.error({ err, backupKey }, '[Backup] Failed to delete backup');
      return { success: false, error: err.message };
    }
  }

  // ─── CLEANUP (RETENTION) ──────────────────────────────────────

  /**
   * Enforce retention policy: keep only the latest MAX_BACKUPS, delete the rest.
   * @returns {Promise<number>} — Number of backups deleted
   */
  async cleanup() {
    try {
      const objects = await storage.list(); // Already sorted newest-first
      let deleted = 0;

      if (objects.length > MAX_BACKUPS) {
        const toDelete = objects.slice(MAX_BACKUPS);
        for (const obj of toDelete) {
          await storage.remove(obj.key);
          deleted++;
          logger.info({ key: obj.key }, '[Backup] Deleted old backup (retention policy)');
        }
      }

      if (deleted > 0) {
        logger.info({ deleted, kept: MAX_BACKUPS }, '[Backup] Retention cleanup completed');
      }

      return deleted;
    } catch (err) {
      logger.error({ err }, '[Backup] Retention cleanup failed');
      return 0;
    }
  }

  // ─── SCHEDULER ────────────────────────────────────────────────

  /**
   * Start the automatic backup scheduler based on system settings.
   */
  async startScheduler() {
    const enabled = process.env.BACKUP_ENABLED !== 'false';

    if (!enabled) {
      logger.info('[Backup] Automatic backups DISABLED (BACKUP_ENABLED == false)');
      return;
    }

    if (!storage.isAvailable()) {
      logger.warn('[Backup] Cannot start scheduler — R2 storage not configured');
      return;
    }

    if (!process.env.BACKUP_ENCRYPTION_KEY) {
      logger.warn('[Backup] Cannot start scheduler — BACKUP_ENCRYPTION_KEY not set');
      return;
    }

    // Default to 24 hours if not set
    const rawInterval = await dbHelper.getSystemSetting('backup_interval_hours', 24);
    const intervalHours = parseInt(rawInterval, 10);

    if (isNaN(intervalHours) || intervalHours <= 0) {
      logger.info('[Backup] Automatic backups are DISABLED via system settings.');
      return;
    }

    logger.info(`[Backup] Automatic backups ENABLED (interval: ${intervalHours}h, retention: ${MAX_BACKUPS})`);

    // ── Overdue check (critical for platforms like Render that kill timers on sleep) ──
    // On every server start, check if a backup is overdue and run it immediately.
    const lastBackupStr = await dbHelper.getSystemSetting('last_auto_backup_at', null);
    const now = Date.now();
    const intervalMs = intervalHours * 60 * 60 * 1000;

    if (lastBackupStr) {
      const lastBackupMs = new Date(lastBackupStr).getTime();
      const elapsed = now - lastBackupMs;

      if (elapsed >= intervalMs) {
        logger.info(`[Backup] Backup is OVERDUE (last: ${new Date(lastBackupMs).toISOString()}, elapsed: ${Math.round(elapsed / 3600000)}h, interval: ${intervalHours}h). Running NOW.`);
        try {

        await this.createBackup('scheduler');
        } catch (err) {
          logger.error({ err }, '[Backup] Overdue backup failed');
        }
      } else {
        logger.info(`[Backup] Last backup was ${Math.round(elapsed / 60000)} minutes ago. Not yet overdue.`);
      }
    } else {
      // No backup has ever been taken — run one now
      logger.info('[Backup] No previous automatic backup found. Running first backup NOW.');
      try {

        await this.createBackup('scheduler');
      } catch (err) {
        logger.error({ err }, '[Backup] First automatic backup failed');
      }
    }

    await this._scheduleNext(intervalHours);
  }

  /**
   * Stop the automatic backup scheduler.
   */
  stopScheduler() {
    if (this._timerId) {
      clearTimeout(this._timerId);
      this._timerId = null;
      logger.info('[Backup] Scheduler stopped');
    }
  }

  /**
   * Update the backup schedule dynamically.
   * @param {number} hours 
   */
  async updateSchedule(hours) {
    this.stopScheduler();
    
    if (hours === 0) {
      logger.info('[Backup] Automatic backups have been DISABLED via updateSchedule.');
      return;
    }
    
    logger.info(`[Backup] Schedule updated to every ${hours}h`);
    await this._scheduleNext(hours);
  }

  /**
   * Schedule the next backup run based on interval.
   */
  async _scheduleNext(intervalHours) {
    if (!intervalHours || intervalHours <= 0) return;

    const now = new Date();
    const next = new Date(now);
    let delayMs = 0;

    if (intervalHours === 24) {
      next.setUTCHours(3, 0, 0, 0); // 03:00 UTC daily for 24h interval
      if (now >= next) {
        next.setUTCDate(next.getUTCDate() + 1);
      }
      delayMs = next.getTime() - now.getTime();
    } else {
      // Use epoch modulo to ensure predictable, stable schedule across server restarts.
      // e.g. for 12h interval, it will ALWAYS schedule for 00:00 UTC and 12:00 UTC.
      const intervalMs = intervalHours * 60 * 60 * 1000;
      const timeSinceLastInterval = now.getTime() % intervalMs;
      delayMs = intervalMs - timeSinceLastInterval;
      next.setTime(now.getTime() + delayMs);
    }

    logger.info(`[Backup] Next automatic backup scheduled in ${Math.round(delayMs / 60000)} minutes (at ${next.toISOString()})`);

    this._nextScheduledTime = next.getTime();

    this._timerId = setTimeout(async () => {
      try {
        const result = await this.createBackup('scheduler');
        if (!result.success) logger.warn({ error: result.error }, 'Scheduled backup skipped or failed');
      } catch (err) {
        logger.error({ err }, '[Backup] Scheduled backup failed unexpectedly');
      }

      // Always reschedule the next backup, even if this one failed
      try {
        const latestInterval = await dbHelper.getSystemSetting('backup_interval_hours', 24);
        await this._scheduleNext(latestInterval);
      } catch (err) {
        logger.error({ err }, '[Backup] Failed to reschedule next backup, retrying in 1 hour');
        await this._scheduleNext(1); // Fallback: retry in 1 hour
      }
    }, delayMs);

    // Prevent the timer from keeping the Node.js process alive
    if (this._timerId.unref) {
      this._timerId.unref();
    }
  }

  // ─── HELPERS ──────────────────────────────────────────────────

  /**
   * Format bytes into a human-readable string.
   */
  _formatBytes(bytes) {
    if (bytes === 0) return '0 B';
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(1024));
    return (bytes / Math.pow(1024, i)).toFixed(1) + ' ' + sizes[i];
  }

  /**
   * Get the timestamp of the next scheduled backup (or null if disabled).
   */
  getNextScheduledBackupMs() {
    if (!this._timerId) return null;
    return this._nextScheduledTime || null;
  }

  /**
   * Check if the backup system is fully configured and ready.
   */
  isConfigured() {
    return storage.isAvailable() && !!process.env.BACKUP_ENCRYPTION_KEY;
  }
}

module.exports = BackupService;
