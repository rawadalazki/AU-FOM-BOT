const prefs = require('./notification-settings');
const db = require('../database');
const { AsyncLocalStorage } = require('node:async_hooks');
const { createHash } = require('node:crypto');
const context = new AsyncLocalStorage();
const run = (...args) => db.runQuery(...args);
const warn = () => console.warn('[delivery] database or notification worker unavailable');
const duration = 900;
let timer, running, scanning, summaryTimer;

async function init() {
  await run(`CREATE TABLE IF NOT EXISTS bot_activity(
    faculty_id integer REFERENCES faculties(id) ON DELETE CASCADE,
    update_id bigint, finished timestamptz NOT NULL DEFAULT now(),
    reported boolean DEFAULT false, stats jsonb NOT NULL, PRIMARY KEY(faculty_id,update_id))`);
  await run(`CREATE TABLE IF NOT EXISTS bot_outbox (
    id bigserial PRIMARY KEY, faculty_id integer NOT NULL REFERENCES faculties(id) ON DELETE CASCADE,
    chat_id text NOT NULL, kind text NOT NULL, method text NOT NULL, body jsonb NOT NULL,
    due timestamptz NOT NULL DEFAULT now(), created timestamptz NOT NULL DEFAULT now(),
    attempts integer NOT NULL DEFAULT 0, dedup text UNIQUE, locked_until timestamptz)`);
  await run('CREATE INDEX IF NOT EXISTS bot_outbox_chat ON bot_outbox(faculty_id,chat_id,id)');
  await run('CREATE INDEX IF NOT EXISTS bot_activity_time ON bot_activity(finished)');
  const changed = await run(`WITH first_run AS (
    INSERT INTO system_settings(key,value) VALUES ('pause_live_monitor_v1','true')
    ON CONFLICT DO NOTHING RETURNING key)
    UPDATE faculties SET monitoring_enabled=false, forward_user_messages=false
    WHERE EXISTS(SELECT 1 FROM first_run) RETURNING id,slug`);
  if (changed.rows.length) {
    const cache = require('../cache');
    await cache.del('faculties:all');
    for (const f of changed.rows) {
      await cache.del('faculty:id:'+f.id);
      await cache.del('faculty:slug:'+f.slug);
    }
    console.info('[delivery] live monitoring paused; summaries enabled');
  }
  const {rows} = await run("SELECT faculty_id,chat_id,max(due) until_at FROM bot_outbox WHERE due>now() GROUP BY 1,2");
  for (const row of rows) cooldown.set(row.faculty_id+':'+row.chat_id, +new Date(row.until_at));
}
function count(key) {
  const stat = context.getStore();
  if (stat) stat[key] = (stat[key] || 0) + 1;
}
function measure(job, work) {
  const from = job.payload.message?.from || job.payload.callback_query?.from;
  const stats = {errors:Math.max(0,job.attempts-1),user:from?.id ? createHash('sha256').update(job.faculty_id+':'+from.id).digest('hex') : null};
  const started = Date.now();
  return context.run(stats, async () => {
    await work();
    stats.ms = Date.now() - started;
    return stats;
  });
}

const cooldown = new Map();
const remaining = (faculty,chat) => Math.max(0, Math.ceil(((cooldown.get(faculty+':'+chat)||0)-Date.now())/1000));
function pause(faculty,chat,seconds) {
  const key = faculty+':'+chat;
  cooldown.set(key,Math.max(cooldown.get(key)||0,Date.now()+seconds*1000));
}

async function enqueue(faculty,kind,method,body,delay=0,key=null) {
  const chat = body.chat_id;
  const wait = Math.max(delay,remaining(faculty,chat));
  await run(`INSERT INTO bot_outbox(faculty_id,chat_id,kind,method,body,due,dedup)
    VALUES($1,$2,$3,$4,$5,now()+$6*interval '1 second',$7)
    ON CONFLICT DO NOTHING`,[faculty,String(chat),kind,method,JSON.stringify(body),wait,key]);
  if (!wait && timer && kind==='critical') void tick();
}

async function owner(faculty) {
  const {rows} = await run(`SELECT coalesce((SELECT chat_id FROM admins WHERE faculty_id=f.id AND role='OWNER' ORDER BY id LIMIT 1),
    nullif(f.admin_chat_id::text,'')) AS chat FROM faculties f WHERE id=$1`,[faculty]);
  return rows[0]?.chat;
}
async function alert(faculty,reason) {
  const chat = await owner(faculty);
  if (!chat) return;
  const slot = Math.floor(Date.now()/300000);
  await enqueue(faculty,'critical','sendMessage',{chat_id:chat,text:'🚨 تنبيه حرج • '+reason},
    0,'alert:'+faculty+':'+reason+':'+slot);
}

async function snapshot() {
  const {rows} = await run(`SELECT
    (SELECT count(*) FROM telegram_inbox WHERE payload IS NOT NULL) AS pending,
    (SELECT count(*) FROM telegram_inbox WHERE payload IS NOT NULL AND lease_id IS NOT NULL) AS leased,
    (SELECT count(*) FROM telegram_inbox WHERE payload IS NOT NULL AND lease_id IS NULL AND attempts>=10) AS exhausted,
    (SELECT count(*) FROM telegram_inbox WHERE payload IS NOT NULL AND lease_id IS NULL AND attempts BETWEEN 1 AND 9) AS retrying,
    (SELECT count(*) FROM bot_outbox WHERE kind<>'done' AND due>now()) AS deferred,
    (SELECT count(*) FROM bot_outbox WHERE kind<>'done') AS postponed,
    count(distinct stats->>'user') AS users,coalesce(sum((stats->>'errors')::int),0) AS errors,
    coalesce(round(avg((stats->>'ms')::numeric)),0) AS latency
    FROM bot_activity WHERE finished > now()-interval '15 minutes'`);
  return rows[0];
}

async function report() {
  const {rows} = await run(`SELECT faculty_id, floor(extract(epoch from finished)/900)::bigint AS slot,
    count(*) AS total,count(distinct stats->>'user') AS users,
    sum(coalesce((stats->>'fresh')::int,0)) AS fresh,
    sum(coalesce((stats->>'buttons')::int,0)) AS buttons,
    sum(coalesce((stats->>'files')::int,0)) AS files,
    sum(coalesce((stats->>'errors')::int,0)) AS errors,
    round(avg((stats->>'ms')::numeric)) AS latency
    FROM bot_activity WHERE NOT reported AND finished < to_timestamp(floor(extract(epoch from now())/900)*900)
    GROUP BY 1,2 ORDER BY 2 LIMIT 100`);
  for (const r of rows) {
    const id = r.faculty_id, end = (+r.slot+1)*duration;
    const chats = await prefs.enabled(id) ? await prefs.recipients(id) : [];
    const faculty = await db.getFacultyById(id);
    const {rows:[q]} = await run('SELECT count(*) AS pending FROM telegram_inbox WHERE faculty_id=$1 AND payload IS NOT NULL',[id]);
    const time = stamp => new Date(stamp*1000).toISOString().slice(11,16);
    const text = [
      '📊 نشاط البوت • '+(faculty?.name_ar || faculty?.name_en || 'نشاط البوت')+' • '+time(end-duration)+' – '+time(end)+' UTC',
      '👥 المستخدمون النشطون: '+r.users,
      '🆕 المستخدمون الجدد: '+r.fresh,
      '📥 التحديثات: '+r.total,
      '🔘 ضغطات الأزرار: '+r.buttons,
      '📁 الملفات المرسلة: '+r.files,
      '⏱ متوسط المعالجة: '+r.latency+' ms',
      '📥 قيد المعالجة حالياً: '+q.pending,
      '⚠️ أخطاء الإرسال والمعالجة: '+r.errors
    ].join('\n');
    for (const chat of chats)
      await enqueue(id,'summary','sendMessage',{chat_id:chat,text,disable_notification:true},0,'summary:'+id+':'+r.slot+':'+chat);
    await run('UPDATE bot_activity SET reported=true WHERE faculty_id=$1 AND finished>=to_timestamp($2) AND finished<to_timestamp($3)',[id,end-duration,end]);
  }
  await run("DELETE FROM bot_activity WHERE finished<now()-interval '24 hours'");
  await run("DELETE FROM bot_outbox WHERE kind='done' AND created<now()-interval '1 day'");
  for (const [k,v] of cooldown) if (v<=Date.now()) cooldown.delete(k);
}

async function finish(row) {
  if (row.dedup) {
    await run("UPDATE bot_outbox SET kind='done',body='{}',locked_until=NULL WHERE id=$1",[row.id]);
  } else await run('DELETE FROM bot_outbox WHERE id=$1',[row.id]);
}
async function retry(row,delay) {
  await run("UPDATE bot_outbox SET locked_until=NULL,due=now()+$2*interval '1 second' WHERE id=$1",[row.id,delay]);
}
async function deliver(row) {
  const {faculty_id:id,chat_id:chat,kind,body,method} = row;
  if (Date.now()-new Date(row.created).getTime()>86400000) return finish(row);
  const wait = remaining(id,chat);
  if (wait) return retry(row,wait);
  let result;
  try {
    if (kind==='summary') {
      if (!await prefs.enabled(id) || !(await prefs.recipients(id)).includes(chat)) return finish(row);
    } else if (kind!=='reply' && String(await owner(id))!==chat) return finish(row);
    if (kind==='live') {
      const fac = await db.getFacultyById(id);
      if (!fac?.monitoring_enabled || Date.now()-new Date(row.created).getTime()>60000) return finish(row);
    }
    const bot = await require('../bot-manager').getBotService(id);
    if (!bot) return finish(row);
    result = await bot._rawApiCall(method,body);
    if (kind==='live' && result.error_code===400 && body.entities?.length) {
      // Preserve the notice if Telegram refuses the profile mention.
      const {entities,...plain}=body;
      result = await bot._rawApiCall(method,plain);
    }
  } catch {
    result = {error_code:503};
  }

  if (result.error_code===429) {
    const delay = Math.max(1,Number(result.parameters?.retry_after)||1);
    console.warn('[delivery] rate limited',kind,'seconds',delay);
    pause(id,chat,delay);
    return retry(row,delay);
  }
  if (!result.ok && result.error_code>=500 && row.attempts<5) return retry(row,2**row.attempts);
  if (result.ok && ['summary','critical'].includes(kind)) console.info('[delivery] delivered',kind,'faculty',id);
  if (!result.ok) console.warn('[delivery] final failure',kind,result.error_code);
  if (!result.ok && result.error_code>=500 && kind!=='critical')
    void alert(id,'تعذر تسليم رسالة بعد عدة محاولات').catch(warn);
  return finish(row);
}

// Claim at most one job per chat. No network request holds a database transaction.
async function pump() {
  const {rows} = await run(`WITH heads AS (
    SELECT DISTINCT ON (faculty_id,chat_id) id,faculty_id,chat_id,locked_until,
      CASE kind WHEN 'critical' THEN 0 WHEN 'reply' THEN 1 WHEN 'summary' THEN 2 ELSE 3 END AS priority
    FROM bot_outbox WHERE kind<>'done' AND due<=now()
    ORDER BY faculty_id,chat_id,priority,id
  ), candidates AS (
    SELECT o.id FROM bot_outbox o JOIN heads h USING(id)
    WHERE NOT EXISTS (SELECT 1 FROM bot_outbox a WHERE a.faculty_id=o.faculty_id
      AND a.chat_id=o.chat_id AND a.locked_until>now())
    ORDER BY h.priority,o.id LIMIT 6 FOR UPDATE OF o SKIP LOCKED
  ) UPDATE bot_outbox SET locked_until=now()+interval '60 seconds',attempts=attempts+1
    WHERE id IN (SELECT id FROM candidates) RETURNING *`);
  await Promise.all(rows.map(deliver));
}
function tick() {
  if (!running) running = pump().catch(warn).finally(()=>{running=null;});
  return running;
}
async function scan() {
  if (scanning) return;
  scanning = report().catch(warn).finally(()=>{scanning=null;});
  await scanning;
}
function start() {
  if (timer) return;
  timer=setInterval(tick,1200);
  summaryTimer=setInterval(scan,30000);
  void scan();
  void tick();
}
async function stop() {
  clearInterval(timer); clearInterval(summaryTimer); timer=null;
  await Promise.allSettled([running,scanning]);
}
module.exports={init,start,stop,enqueue,alert,measure,count,pause,remaining,report,pump,snapshot};
