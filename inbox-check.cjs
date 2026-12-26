// Run only against the fresh database created by the local test harness.
const assert = require('node:assert/strict');
const {setTimeout: delay} = require('node:timers/promises');
const db = require('./database');
const bot = require('./bot-manager');
const monitor = require('./src/monitoring/monitor');
const {createInbox} = require('./src/inbox');

module.exports = async function checkInbox(faculty) {
  const workers = [createInbox(4),createInbox(4)];
  const original = bot.handleWebhookUpdate;
  const observe = monitor.onIncomingUpdate;
  const active = new Set(), completed = new Map(), violations = [];
  let peak=0;
  const input = [];
  for(let user=1;user<=24;user++) {
    // Interleave private messages, buttons and another chat from the same user.
    for(const n of [3,1,2]) {
      const from={id:user}, chat={id:n===3 ? 1000+user : user};
      const event = n===2 ? {callback_query:{from,message:{chat}}} : {message:{from,chat}};
      input.push({update_id:100000+user*10+n,...event});
    }
  }
  try {
    monitor.onIncomingUpdate=async()=>{};
    bot.handleWebhookUpdate=async (_,event)=>{
      const user=(event.message || event.callback_query).from.id;
      if(active.has(user)) violations.push(user);
      active.add(user);
      peak=Math.max(peak,active.size);
      await delay(5+user%5);
      const sequence=completed.get(user)||[];
      sequence.push(event.update_id%10);
      completed.set(user,sequence);
      active.delete(user);
    };
    await Promise.all(input.flatMap(event=>workers.map(w=>w.enqueue(faculty,event))));
    await Promise.all(workers.map(w=>w.drain()));
    await Promise.all(input.map(event=>workers[0].enqueue(faculty,event)));
    await workers[0].drain();
    assert.deepEqual(violations,[]);
    assert.equal(completed.size,24);
    for(const sequence of completed.values()) assert.deepEqual(sequence,[1,2,3]);
    assert.ok(peak>=2 && peak<=8);
    // A failed job waiting for retry blocks the later message, not unrelated users.
    const msg = (update_id,user,chat) => ({update_id,message:{from:{id:user},chat:{id:chat}}});
    const seen=[];
    bot.handleWebhookUpdate=async (_,e)=>{seen.push(e.update_id);};
    for (const e of [msg(101001,41,44),msg(101002,42,44),msg(101003,43,43)]) await workers[0].enqueue(faculty,e);
    await db.runQuery("UPDATE telegram_inbox SET attempts=1,available_at=now()+interval '1 minute' WHERE faculty_id=$1 AND update_id=101001",[faculty]);
    await workers[1].drain();
    assert.deepEqual(seen,[101003]);
    await db.runQuery("UPDATE telegram_inbox SET available_at=now() WHERE faculty_id=$1 AND update_id=101001",[faculty]);
    await workers[0].drain();
    assert.deepEqual(seen,[101003,101001,101002]);
    // A stopped worker loses ownership. The stale token must not acknowledge the next lease.
    await workers[0].enqueue(faculty,msg(101004,49,49));
    const {claim}=require('./src/inbox-sql');
    const old=(await db.runQuery(claim,[1])).rows[0];
    await workers[1].drain();
    assert.equal(seen.length,3);
    await db.runQuery("UPDATE telegram_inbox SET available_at=now()-interval '1 second' WHERE lease_id=$1",[old.lease_id]);
    await workers[1].drain();
    assert.deepEqual(seen,[101003,101001,101002,101004]);
    assert.equal((await db.runQuery('SELECT * FROM telegram_inbox WHERE lease_id=$1',[old.lease_id])).rows.length,0);
    return {users:completed.size,unique:72,submissions:216,peak,violations:violations.length};
  } finally {
    await Promise.all(workers.map(w=>w.stop()));
    bot.handleWebhookUpdate=original;
    monitor.onIncomingUpdate=observe;
  }
};
