const crypto = require('crypto');
const dbHelper = require('./database');
const os = require('os');

// Ensure table exists on load
async function initReporterDB() {
  const query = `
    CREATE TABLE IF NOT EXISTS runtime_error_logs (
      id SERIAL PRIMARY KEY,
      severity VARCHAR(20) DEFAULT 'ERROR',
      faculty_id INTEGER,
      bot_id VARCHAR(50),
      user_telegram_id VARCHAR(50),
      operation VARCHAR(100),
      error_signature VARCHAR(255),
      error_message TEXT,
      stack_trace TEXT,
      full_context JSONB,
      first_occurrence TIMESTAMP DEFAULT NOW(),
      last_occurrence TIMESTAMP DEFAULT NOW(),
      occurrence_count INTEGER DEFAULT 1,
      resolved BOOLEAN DEFAULT FALSE,
      resolved_by VARCHAR(100),
      resolved_at TIMESTAMP,
      notes TEXT,
      notification_sent BOOLEAN DEFAULT FALSE,
      created_at TIMESTAMP DEFAULT NOW()
    );
  `;
  try {
    await dbHelper.safeInitQuery(query, [], { optional: true });
  } catch (e) {
    console.error('Failed to initialize runtime_error_logs table', e);
  }
}

// In-memory tracker for active timeouts to send notifications after 60s
const activeTimers = new Map();

// In-memory circular history for users
const userHistoryMap = new Map();

function logUserOperation(chatId, operationObj) {
  if (!chatId) return;
  if (!userHistoryMap.has(chatId)) {
    userHistoryMap.set(chatId, []);
  }
  const history = userHistoryMap.get(chatId);
  history.push({
    timestamp: new Date().toISOString(),
    ...operationObj
  });
  if (history.length > 10) {
    history.shift();
  }
}

function getUserHistory(chatId) {
  if (!chatId) return [];
  return userHistoryMap.get(chatId) || [];
}

function createSignature(context) {
  const parts = [
    context.Function_Name || '',
    context.Operation || '',
    context.Error_Type || '',
    context.Error_Message || ''
  ];
  return crypto.createHash('sha256').update(parts.join('|')).digest('hex');
}

function escapeMarkdown(text) {
  if (!text) return '';
  // Telegram Markdown needs these escaped
  return String(text).replace(/[_*[\]()~`>#+\-=|{}.!]/g, '\\$&');
}

function determineSeverity(ctx) {
  if (ctx.Severity) return ctx.Severity;
  
  const msg = (ctx.Error_Message || '').toLowerCase();
  const type = (ctx.Error_Type || '').toLowerCase();
  
  if (type === 'uncaughtexception' || type === 'unhandledrejection' || msg.includes('out of memory') || msg.includes('heap') || msg.includes('startup failure') || msg.includes('database unavailable') || msg.includes('pool corruption')) {
    return 'CRITICAL';
  }
  if (msg.includes('timeout') || msg.includes('translation') || msg.includes('optional file')) {
    return 'WARNING';
  }
  if (msg.includes('mistake') || msg.includes('validation')) {
    return 'INFO';
  }
  
  return 'ERROR';
}

function appendSystemMetrics(ctx) {
  const mem = process.memoryUsage();
  ctx.Server_Info = {
    Node_Version: process.version,
    Memory_RSS: Math.round(mem.rss / 1024 / 1024) + ' MB',
    Memory_Heap_Used: Math.round(mem.heapUsed / 1024 / 1024) + ' MB',
    Memory_Heap_Total: Math.round(mem.heapTotal / 1024 / 1024) + ' MB',
    Memory_External: Math.round(mem.external / 1024 / 1024) + ' MB',
    Memory_ArrayBuffers: Math.round(mem.arrayBuffers / 1024 / 1024) + ' MB',
    Process_Uptime: Math.round(process.uptime()) + 's',
    Timestamp: new Date().toISOString(),
    NODE_ENV: process.env.NODE_ENV || 'development',
    Render_Service: process.env.RENDER_SERVICE_NAME || 'N/A',
    Render_Region: process.env.RENDER_REGION || 'N/A',
    Commit_SHA: process.env.RENDER_GIT_COMMIT || 'N/A'
  };

  try {
    if (dbHelper.pool && typeof dbHelper.pool.totalCount === 'number') {
      ctx.Server_Info.DB_Total_Clients = dbHelper.pool.totalCount;
      ctx.Server_Info.DB_Idle_Clients = dbHelper.pool.idleCount;
      ctx.Server_Info.DB_Waiting_Clients = dbHelper.pool.waitingCount;
    }
  } catch (e) {
    // Ignore pool metric errors
  }
}

/**
 * Main entry point for reporting any runtime error
 */
async function reportRuntimeError(errorContext) {
  try {
    // Never persist arbitrary request bodies, chat identifiers or user history.
    const source = errorContext;
    errorContext = {};
    for (const field of ['Severity','Faculty_ID','Error_Type','Function_Name','File_Name','Operation','Line_Number']) {
      if (source[field] !== undefined) errorContext[field] = source[field];
    }
    errorContext.Severity = determineSeverity(source);
    errorContext.Error_Message = String(source.Error_Type || 'Runtime error').slice(0,80);
    errorContext.Stack_Trace = String(source.Stack_Trace || '').split('\n')
      .filter(line => /^\s+at /.test(line) && !line.includes('://')).slice(0,8).join('\n');
    appendSystemMetrics(errorContext);
    
    // Parse stack trace for source/line
    if (errorContext.Stack_Trace) {
      const match = errorContext.Stack_Trace.match(/at\s+(.*?)\s+\((.*?):(\d+):(\d+)\)/) || errorContext.Stack_Trace.match(/at\s+(.*?):(\d+):(\d+)/);
      if (match) {
        errorContext.Source_File = match[2] || match[1];
        errorContext.Line_Number = match[3] || match[2];
        if (!errorContext.Function_Name) {
           errorContext.Function_Name = match.length > 4 ? match[1] : 'anonymous';
        }
      }
    }

    const signature = createSignature(errorContext);
    const severity = determineSeverity(errorContext);
    errorContext.Severity = severity;

    // Find active unnotified log for this signature
    const { rows } = await dbHelper.runQuery(`
      SELECT * FROM runtime_error_logs 
      WHERE error_signature = $1 AND notification_sent = false
    `, [signature]);

    let logId;
    let isFirst = false;

    if (rows.length > 0) {
      logId = rows[0].id;
      const ctx = rows[0].full_context || {};
      const users = ctx.Affected_Users || [];
      if (errorContext.Telegram_User_ID && !users.includes(errorContext.Telegram_User_ID)) {
        users.push(errorContext.Telegram_User_ID);
      }
      errorContext.Affected_Users = users;
      // Overwrite the most recent context
      
      await dbHelper.runQuery(`
        UPDATE runtime_error_logs 
        SET occurrence_count = occurrence_count + 1, 
            last_occurrence = NOW(),
            full_context = $1
        WHERE id = $2
      `, [JSON.stringify(errorContext), logId]);
    } else {
      isFirst = true;
      const fullContext = { ...errorContext, Affected_Users: errorContext.Telegram_User_ID ? [errorContext.Telegram_User_ID] : [] };
      const res = await dbHelper.runQuery(`
        INSERT INTO runtime_error_logs (
          severity, faculty_id, bot_id, user_telegram_id, operation, error_signature, error_message, stack_trace, full_context, first_occurrence, last_occurrence, occurrence_count
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW(), NOW(), 1) RETURNING id
      `, [
        severity, 
        errorContext.Faculty_ID || null, 
        errorContext.Bot_ID || null, 
        errorContext.Telegram_User_ID || null,
        errorContext.Operation || 'Unknown',
        signature,
        errorContext.Error_Message || 'Unknown',
        errorContext.Stack_Trace || '',
        JSON.stringify(fullContext)
      ]);
      logId = res.rows[0].id;
    }

    if (severity === 'CRITICAL') {
      await sendAggregatedReport(logId);
      return;
    }
    if (isFirst && errorContext.Faculty_ID && !activeTimers.has(logId)) {
      const timer = setTimeout(() => sendAggregatedReport(logId), 60000);
      timer.unref();
      activeTimers.set(logId, timer);
    }
  } catch (e) {
    console.error('CRITICAL: Failed to log runtime error to DB');
  }
}

async function sendAggregatedReport(logId) {
  activeTimers.delete(logId);
  try {
    const { rows } = await dbHelper.runQuery(`
      UPDATE runtime_error_logs 
      SET notification_sent = true 
      WHERE id = $1 AND notification_sent = false
      RETURNING *
    `, [logId]);

    if (rows.length === 0) return; // Already sent or deleted
    const log = rows[0];
    if (log.severity !== 'CRITICAL') return;
    const ids = log.faculty_id ? [log.faculty_id] :
      (await dbHelper.runQuery('SELECT id FROM faculties WHERE bot_enabled=1')).rows.map(row=>row.id);
    for (const id of ids) await require('./src/delivery').alert(id,'خطأ حرج في تشغيل البوت');

  } catch {
    await dbHelper.runQuery('UPDATE runtime_error_logs SET notification_sent=false WHERE id=$1',[logId]).catch(()=>{});
    console.warn('Error notification postponed');
  }
}

// Recovers any unsent error notifications due to app restart
async function recoverUnsentReports() {
  try {
    const { rows } = await dbHelper.runQuery(`
      SELECT id FROM runtime_error_logs 
      WHERE notification_sent = false AND (faculty_id IS NOT NULL OR severity='CRITICAL')
      AND last_occurrence < NOW() - INTERVAL '1 minute'
    `);
    for (const row of rows) {
      await sendAggregatedReport(row.id);
    }
  } catch(e) {
    console.error('Failed to recover unsent error reports', e);
  }
}

async function flushPendingNotifications() {
  const logIds = Array.from(activeTimers.keys());
  for (const logId of logIds) {
    clearTimeout(activeTimers.get(logId));
    await sendAggregatedReport(logId);
  }
}

module.exports = { reportRuntimeError, recoverUnsentReports, flushPendingNotifications, logUserOperation, getUserHistory, initReporterDB };
