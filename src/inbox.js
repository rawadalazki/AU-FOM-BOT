const delivery = require('./delivery');
const db = require('../database');
const bot = require('../bot-manager');
const monitor = require('./monitoring/monitor');
const logger = require('../logger');
const { claim } = require('./inbox-sql');

const configured = Number(process.env.TELEGRAM_CONCURRENCY);
const concurrency = Number.isInteger(configured) && configured > 0 ? Math.min(configured, 32) : 12;

async function processJob(job) {
  const { faculty_id, update_id, payload, attempts, lease_id } = job;
  const owner = [faculty_id, update_id, lease_id];
  const where = 'WHERE faculty_id=$1 AND update_id=$2 AND lease_id=$3';
  const heartbeat = setInterval(() => {
    db.runQuery("UPDATE telegram_inbox SET available_at=now()+interval '5 minutes' " + where, owner)
      .catch(err => logger.error({err, faculty_id, update_id}, 'Inbox lease renewal failed'));
  }, 60000);
  heartbeat.unref();
  try {
    try {
      const stats = await delivery.measure(job, () =>
        bot.handleWebhookUpdate(faculty_id, payload, 'update-' + update_id));
      job.stats = stats;
      if (attempts === 1) void monitor.onIncomingUpdate(faculty_id,payload,stats)
        .catch(()=>logger.warn('Monitor failed'));
    } catch (err) {
      logger.error({faculty_id, attempts}, 'Telegram delivery failed');
      if (attempts >= 3) void delivery.alert(faculty_id,'فشل معالجة تحديث بشكل متكرر').catch(()=>{});
      await db.runQuery(`UPDATE telegram_inbox SET lease_id=NULL,
        available_at=now()+$4 * interval '1 second' ${where}`, [...owner, 2 ** attempts]);
      return;
    }
    // Retry an acknowledgement independently, without repeating the bot handler.
    for (let i=0; ; i++) {
      try {
        const result = await db.runQuery(`WITH ack AS (UPDATE telegram_inbox SET payload=NULL,
          lease_id=NULL,available_at=now() ${where} RETURNING faculty_id,update_id)
          INSERT INTO bot_activity(faculty_id,update_id,stats) SELECT faculty_id,update_id,$4::jsonb FROM ack
          ON CONFLICT DO NOTHING`, [...owner,JSON.stringify(job.stats)]);
        if (!result.rowCount) logger.warn({faculty_id, update_id}, 'Inbox lease no longer owned');
        return;
      } catch (err) {
        if (i === 2) throw err;
        await new Promise(resolve => setTimeout(resolve, 100 * (i+1)));
      }
    }
  } finally { clearInterval(heartbeat); }
}

function createInbox(limit = concurrency) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 32) throw Error('Invalid inbox concurrency');
  const active = new Set();
  let timer, cleanup, wake, running, requested = false, stopping = false;

  async function enqueue(faculty, update) {
    const result = await db.runQuery(`INSERT INTO telegram_inbox(faculty_id,update_id,payload)
      VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [faculty, update.update_id, JSON.stringify(update)]);
    // Coalesce webhooks arriving together so the database can sort and claim a batch.
    if (result.rowCount && timer && !wake) wake = setTimeout(() => {
      wake = null;
      if (timer) drain();
    }, 10);
  }

  async function pump() {
    while (!stopping) {
      requested = false;
      const slots = limit - active.size;
      if (slots) {
        const { rows } = await db.runQuery(claim, [slots]);
        for (const job of rows) {
          const task = processJob(job)
            .catch(err => logger.error({err, update_id:job.update_id}, 'Inbox worker failed'))
            .finally(() => { active.delete(task); notify(); });
          active.add(task);
        }
      }
      if (requested) continue;
      if (!active.size) break;
      // A completion or incoming webhook can refill slots without a batch barrier.
      await new Promise(resolve => { resume = resolve; });
    }
  }

  let resume;
  function notify() {
    requested = true;
    if (resume) {
      const resolve = resume;
      resume = null;
      resolve();
    }
  }

  function drain() {
    if (stopping) return running;
    if (running) { notify(); return running; }
    running = pump().catch(err => logger.error({err}, 'Telegram inbox error'))
      .finally(() => {
        running = null;
        if (requested && timer && !stopping) drain();
      });
    return running;
  }

  function prune() {
    db.runQuery("DELETE FROM telegram_inbox WHERE payload IS NULL AND available_at < now()-interval '7 days'")
      .catch(err => logger.warn({err}, 'Inbox cleanup failed'));
  }
  function start() {
    if (timer) return;
    stopping = false;
    timer = setInterval(drain, 3000);
    cleanup = setInterval(prune, 86400000);
    timer.unref();
    cleanup.unref();
    drain();
    prune();
  }
  async function stop() {
    stopping = true;
    clearInterval(timer);
    clearInterval(cleanup);
    clearTimeout(wake);
    timer = cleanup = wake = null;
    notify();
    await running;
    await Promise.allSettled([...active]);
  }
  return { enqueue, start, stop, drain, concurrency:limit };
}

module.exports = { ...createInbox(), createInbox };
