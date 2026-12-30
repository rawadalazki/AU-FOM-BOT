// Run against an isolated PostgreSQL engine. Never connect to a configured service.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { Readable } = require('node:stream');
for (const name of Object.keys(process.env)) {
  if (/^(DATABASE_URL|S3_|REDIS_URL|TELEGRAM_|INITIAL_ADMIN_|BACKUP_|WEBHOOK_)/.test(name)) delete process.env[name];
}
Object.assign(process.env, {
  NODE_ENV: 'test', LOG_LEVEL: 'silent', INITIAL_ADMIN_USERNAME: 'local_test',
  INITIAL_ADMIN_PASSWORD: 'local_test_password', BACKUP_ENCRYPTION_KEY: 'aa'.repeat(32)
});
const db = require('./database');
const bot = require('./bot-manager');
const inbox = require('./src/inbox');
const server = require('./server');
const backup = require('./backup').backupService;
const compressor = require('./src/backup/backup-compressor');
const storage = require('./src/backup/backup-storage');

test('language changes render the current menu without a duplicate welcome', async t => {
  const faculty = { id: 1, telegram_token: 'mock', welcome_ar: 'أهلاً', welcome_en: 'Welcome' };
  const user = { id: 1, language: 'en', current_menu_id: null };
  const menu = { id: 2, parent_id: null, title_ar: 'ملفات', title_en: 'Files' };
  t.mock.method(db, 'getFacultyById', async () => faculty);
  t.mock.method(db, 'getMenusByFaculty', async () => [menu]);
  t.mock.method(db, 'getBotUser', async () => user);
  t.mock.method(db, 'getAdminRole', async () => null);
  t.mock.method(db, 'updateUserActivity', async () => {});
  t.mock.method(db.pool, 'query', async () => ({rows: []}));
  t.mock.method(db, 'upsertBotUser', async (...args) => {
    user.language = args[4];
    return user;
  });
  const service = await bot.getBotService(1);
  const sent = [];
  service.apiCall = async (method, payload) => {
    if (method === 'sendMessage') sent.push(payload);
    return {ok: true};
  };
  async function select(lang) {
    sent.length = 0;
    await service.handleCallbackQuery({id: 'test', data: 'lang_' + lang,
      from: {first_name: 'Test'}, message: {chat: {id: 42}, message_id: 7}});
    assert.equal(user.language, lang);
  }
  const guide = {"ar":"👇 اضغط زر البدء\n⏳ وانتظر ٣٠ ثانية للتشغيل","en":"👇 Press Start\n⏳ Wait 30 seconds for the bot to start"};
  const welcome = lang => faculty['welcome_' + lang] + '\n\n' + guide[lang];
  for (const lang of ['ar', 'en']) {
    await select(lang);
    assert.deepEqual(sent.map(p => p.text), [welcome(lang)]);
    const hint = sent[0].reply_markup.input_field_placeholder;
    assert.equal(hint, lang === 'ar' ? 'اضغط البدء وانتظر ٣٠ ث' : 'Tap Start, wait 30s');
    assert.ok(hint.length <= 22);
    assert.equal(sent[0].reply_markup.keyboard[0][0].text, lang === 'ar' ? '\u200F📁 ملفات' : '\u200E📁 Files');
  }
  faculty.welcome_button_url = 'https://example.org';
  faculty.welcome_button_text = 'Link';
  await select('ar');
  assert.equal(sent.filter(p => p.text === welcome('ar')).length, 1);
  assert.equal(sent[0].reply_markup.inline_keyboard[0][0].url, faculty.welcome_button_url);
  assert.ok(sent[1].reply_markup.keyboard);
  user.current_menu_id = 2;
  await select('en');
  assert.deepEqual(sent.map(p => p.text), ['Files']);
});

test('delete only the matching cold start notice after successful menu delivery', async t => {
  const faculty = { id: 1, telegram_token: 'mock', welcome_ar: 'مرحباً' };
  t.mock.method(db, 'getFacultyById', async () => faculty);
  t.mock.method(db, 'getMenusByFaculty', async () => []);
  t.mock.method(db, 'getBotUser', async () => ({id: 1, language: 'ar'}));
  for (const name of ['getAdminRole','getAdminState','updateUserActivity','updateBotUserMenu']) {
    t.mock.method(db, name, async () => null);
  }
  t.mock.method(db.pool, 'query', async () => ({rows: []}));
  const svc = await bot.getBotService(1);
  const message = { text: '/start', chat: {type: 'private', id: 11}, from: {id: 11} };
  const calls = [];
  let ok = true;
  svc.apiCall = async (method, payload) => {
    calls.push([method,payload.message_id]);
    if (payload.text === '⏳ جارٍ تجهيز القائمة…') return {ok:true,result:{message_id:77}};
    return {ok, error_code: ok ? undefined : 403, result:{message_id:99}};
  };
  await svc.handleUpdate({message});
  assert.deepEqual(calls.splice(0), [['sendMessage',undefined]]);
  await svc.handleUpdate({message,coldStart:true});
  assert.deepEqual(calls.splice(0), [['sendMessage',undefined],['sendMessage',undefined],['deleteMessage',77]]);
  ok = false;
  await svc.handleUpdate({message,coldStart:true});
  assert.deepEqual(calls.splice(0), [['sendMessage',undefined],['sendMessage',undefined]]);
});

test('local integration', async t => {
  const pg = new PGlite();
  const statements = [];
  const client = {
    async query(q, args) {
      const sql = typeof q === 'string' ? q : q.text;
      statements.push(sql);
      const result = await pg.query(sql, args || q.values || []);
      return { ...result, rowCount: result.affectedRows };
    },
    release() {}
  };
  db.pool.connect = async () => client;
  db.pool.query = client.query;
  t.after(async () => {
    await inbox.stop();
    await require("./error-reporter").flushPendingNotifications();
    server.close();
    await pg.close();
    await db.pool.end();
  });
  await db.initDb();
  await require('./error-reporter').initReporterDB();
  await require('./translation-service').initDb();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + server.address().port;
  await t.test('uncached probes and Cloudflare-forwarded webhooks', async () => {
    for (const path of ['/health','/ready']) {
      const res = await fetch(url+path);
      assert.equal(res.status,200);
      assert.match(res.headers.get('cache-control'),/no-store/);
      assert.equal((await res.json()).status,'ok');
    }
    const fac = await db.createFaculty('Probe','Probe','probe');
    const endpoint = url+'/api/telegram/webhook/'+fac;
    const headers = {'Content-Type':'application/json','X-Forwarded-Proto':'https'};
    const opts = {method:'POST',headers,body:JSON.stringify({update_id:901})};
    assert.equal((await fetch(endpoint,opts)).status,403);
    headers['X-Telegram-Bot-Api-Secret-Token']=bot.getWebhookSecret(fac);
    for(let i=0;i<2;i++) assert.equal((await fetch(endpoint,opts)).status,200);
    assert.equal((await db.runQuery('SELECT update_id FROM telegram_inbox WHERE faculty_id=$1',[fac])).rows.length,1);
    await db.deleteFaculty(fac);
  });
  const login = await fetch(url + '/api/auth/login', { method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({ username:'local_test', password:'local_test_password' }) });
  assert.equal(login.status, 200, await login.text());
  const cookie = login.headers.get('set-cookie').split(';')[0];
  await t.test('unchanged dashboard assets return an empty 304', async () => {
    const first = await fetch(url+'/app.js');
    assert.equal(first.status,200);
    const etag = first.headers.get('etag');
    assert.ok(etag);
    const bytes = (await first.arrayBuffer()).byteLength;
    assert.ok(bytes > 0);
    assert.equal(Number(first.headers.get('content-length')),bytes);
    const next = await fetch(url+'/app.js',{headers:{'If-None-Match':etag}});
    assert.equal(next.status,304);
    assert.equal((await next.arrayBuffer()).byteLength,0);
  });
  await t.test('dashboard query counts and attachment ordering', async t => {
    const fac = await db.createFaculty('Performance','الأداء','perf');
    await db.runQuery(`INSERT INTO menus (faculty_id,title_en,title_ar,reply_type,sort_order)
      SELECT $1,n::text,n::text,'file',n FROM generate_series(1,100) n`, [fac]);
    const menus = await db.getMenusByFaculty(fac);
    await db.runQuery(`INSERT INTO menu_files(menu_id,telegram_file_id,file_name,sort_order)
      VALUES ($1,'b','second',2),($1,'a','first',1)`, [menus[0].id]);
    const measure = async (path,pattern) => {
      statements.length = 0;
      const res = await fetch(url+path,{headers:{cookie}});
      assert.equal(res.status,200);
      const data = await res.json();
      const queries = statements.filter(sql => pattern.test(sql)).length;
      t.diagnostic(path + ' queries: ' + queries);
      return {data,queries};
    };
    const list = await measure('/api/menus?faculty_id='+fac,/FROM (menus|menu_files)\b/i);
    assert.equal(list.data.length,100);
    assert.deepEqual(list.data[0].files.map(f=>f.file_name),['first','second']);
    assert.deepEqual(list.data[1].files,[]);
    const tree = await require('./menu-builder').buildMenuTree(fac);
    assert.equal(tree.length,100);
    assert.equal(tree[0].file_count,2);
    const faculties = await measure('/api/faculties',/FROM faculties\b/i);
    assert.equal(faculties.data.find(f=>f.id===fac).bot_status,'Unknown');
    await db.deleteFaculty(fac);
    assert.equal(list.queries,2);
    assert.equal(faculties.queries,1);
  });
  const send = async (path, body, method='POST') => {
    const form = body instanceof FormData;
    const res = await fetch(url + path, { method, headers: form ? { cookie } : { cookie, 'Content-Type':'application/json' },
      body: form ? body : JSON.stringify(body) });
    const data = await res.json();
    assert.ok(res.ok, JSON.stringify(data));
    return data;
  };
  const id = await db.createFaculty('Test','اختبار','test');
  await t.test('delivery isolation, monitoring pause, reports and delayed retries', async sub => {
    const d = require('./src/delivery');
    const faculty = await db.createFaculty('Queue','اختبار','queue-test');
    const sql = (s,a=[])=>db.runQuery(s,[faculty,...a]);
    await sql("INSERT INTO admins(faculty_id,chat_id,role) VALUES($1,'501','OWNER'),($1,'502','DEPUTY_ADMIN'),($1,'503','SUB_ADMIN')");
    await db.runQuery("DELETE FROM system_settings WHERE key='pause_live_monitor_v1'");
    await sql('UPDATE faculties SET monitoring_enabled=true,forward_user_messages=true WHERE id=$1');
    await d.init();
    const flags=async()=> (await sql('SELECT monitoring_enabled,forward_user_messages FROM faculties WHERE id=$1')).rows[0];
    assert.deepEqual(await flags(),{monitoring_enabled:false,forward_user_messages:false});
    await sql('UPDATE faculties SET monitoring_enabled=true WHERE id=$1');
    await d.init();
    assert.equal((await flags()).monitoring_enabled,true);
    await sql('UPDATE faculties SET monitoring_enabled=false WHERE id=$1');
    const calls=[];
    sub.mock.method(bot,'getBotService',async()=>({_rawApiCall:async(method,body)=>{
      calls.push(body);
      return body.chat_id==='999' ? {ok:false,error_code:429,parameters:{retry_after:1603}} : {ok:true};
    }}));
    await d.enqueue(faculty,'reply','sendMessage',{chat_id:'999',text:'retry'});
    await d.enqueue(faculty,'reply','sendMessage',{chat_id:'888',text:'student'});
    await d.pump();
    assert.ok(calls.some(c=>c.text==='student'));
    assert.ok(d.remaining(faculty,'999')>1500);
    assert.equal(d.remaining(faculty,'888'),0);
    await d.alert(faculty,'critical-test');
    await d.alert(faculty,'critical-test');
    await d.pump();
    assert.equal(calls.filter(c=>c.text.includes('critical-test')).length,1);
    await sql(`INSERT INTO bot_activity(faculty_id,update_id,finished,stats)
      VALUES($1,1,now()-interval '16 minutes','{"user":"private","buttons":2,"ms":100,"files":1}')`);
    await d.report();
    await d.report();
    await d.pump();
    const summaries=calls.filter(c=>c.text.includes('نشاط البوت'));
    assert.deepEqual(summaries.map(s=>s.chat_id).sort(),['501','502']);
    assert.ok(!summaries[0].text.includes('private'));
    assert.match(summaries[0].text,/الأزرار: 2/);
    assert.ok(Number((await d.snapshot()).postponed)>=1);
    assert.ok(Number((await d.snapshot()).deferred)>=1);
    await sql("INSERT INTO telegram_inbox(faculty_id,update_id,payload,attempts) VALUES($1,1,'{}',10),($1,2,'{}',2)");
    const metrics = await d.snapshot();
    assert.equal(Number(metrics.exhausted),1);
    assert.equal(Number(metrics.retrying),1);
    await require('./error-reporter').reportRuntimeError({Faculty_ID:faculty,Severity:'CRITICAL',
      Error_Type:'TestFailure',Telegram_User_ID:'private',Message_Text:'secret-message',
      Telegram_Update:{text:'secret-message'},Error_Message:'secret-message'});
    const logs=await sql("SELECT * FROM runtime_error_logs WHERE faculty_id=$1");
    assert.ok(logs.rows.length);
    assert.doesNotMatch(JSON.stringify(logs.rows),/secret-message|private/);
    await d.pump();
    assert.ok(calls.some(c=>c.text.includes('خطأ حرج')));
    await sql('DELETE FROM faculties WHERE id=$1');
  });
  await t.test('monitoring modes, permissions, summary opt-out and block deduplication', async () => {
    const id=await db.createFaculty('Controls','اللوحة','controls');
    const prefs=require('./src/notification-settings');
    const monitor=require('./src/monitoring/monitor');
    const sql=(q,args=[])=>db.runQuery(q,[id,...args]);
    await sql("INSERT INTO admins(faculty_id,chat_id,role) VALUES($1,'11','OWNER'),($1,'12','DEPUTY_ADMIN'),($1,'13','SUB_ADMIN')");
    const svc={facultyId:id,apiCall:async(m,p)=>p};
    const panel=(a,user='11')=>prefs.panel(svc,user,'ar',a);
    const english=await prefs.panel(svc,'11','en');
    assert.match(english.text,/15-minute/);
    assert.ok(english.reply_markup.inline_keyboard.flat().some(b=>b.callback_data==='prefs:no'));
    assert.deepEqual((await prefs.recipients(id)).sort(),['11','12']);
    await panel('no','13'); assert.equal(await prefs.enabled(id),true);
    await panel('no','12'); assert.equal(await prefs.enabled(id),false);
    await panel('yes'); assert.equal(await prefs.enabled(id),true);
    const msg={message:{from:{id:99,first_name:'أحمد',last_name:'علي',username:'example_student'},text:'/start'}};
    const live=async()=> (await sql("SELECT * FROM bot_outbox WHERE faculty_id=$1 AND kind='live'")).rows;
    await panel('new'); await monitor.onIncomingUpdate(id,msg,{fresh:1});
    assert.equal((await live()).length,0);
    await panel('start'); await monitor.onIncomingUpdate(id,msg,{});
    assert.equal((await live()).length,0);
    await monitor.onIncomingUpdate(id,msg,{fresh:1});
    assert.equal((await live()).length,1);
    await panel('blocked');
    await db.upsertBotUser(id,'telegram','99','tester','ar');
    await monitor.block(id,99); await monitor.block(id,99);
    assert.equal((await live()).length,1);
    await panel('events'); await monitor.onIncomingUpdate(id,msg,{});
    assert.equal((await live()).length,0);
    await panel('all'); await monitor.onIncomingUpdate(id,msg,{});
    assert.equal((await live()).length,1);
    const notice=(await live())[0].body;
    assert.equal(notice.chat_id,'11');
    assert.match(notice.text,/أحمد علي/);
    function checkProfile(body,name,id) {
      const [link]=body.entities;
      assert.equal(link.type,'text_link');
      assert.equal(link.url,'tg://user?id='+id);
      assert.equal(body.text.slice(link.offset,link.offset+link.length),name);
    }
    checkProfile(notice,'أحمد علي',99);
    assert.match(notice.text,/@example_student/);
    assert.match(notice.text,/المعرّف: 99/);
    assert.match(notice.text,/المحتوى: \/start/);
    await monitor.onIncomingUpdate(id,{callback_query:{from:{id:98,first_name:'سارة 🌸 <&>'},data:'lang_ar'}});
    const noHandle=(await live()).find(r=>r.body.text.includes('سارة')).body;
    assert.match(noHandle.text,/لا يوجد اسم مستخدم/);
    assert.match(noHandle.text,/المعرّف: 98/);
    checkProfile(noHandle,'سارة 🌸 <&>',98);
    await panel('stop'); assert.equal((await live()).length,0);
    assert.equal(await prefs.enabled(id),true);
    await sql("DELETE FROM faculties WHERE id=$1");
  });
  await t.test('individual inline edits keep sibling buttons, protect against stale saves and allow cancel', async()=>{
    const editor=require('./src/inline-editor');
    const fac=await db.createFaculty('Buttons','أزرار','buttons');
    await db.runQuery("INSERT INTO admins(faculty_id,chat_id,role) VALUES($1,'91','OWNER')",[fac]);
    const mid=await db.createMenu(fac,null,'Tools','أدوات','text');
    const calls=[];
    const svc={facultyId:fac,apiCall:async(m,p)=>calls.push(p),sendAdminMenuDetails:async()=>{},translateArToEn:async v=>v};
    const save=(st,txt)=>editor.save(svc,'91','ar',st,txt);
    const press=data=>editor.select(svc,'91','ar',data);
    const read=async()=>JSON.parse((await db.getMenuById(mid)).inline_buttons);
    const button=index=>calls.at(-1).reply_markup.inline_keyboard.flat()[index].callback_data;
    await save({menuId:mid,action:'awaiting_inline_btn_ar'},'أول - https://example.org/a-b\nثان - @example');
    const list=await read();
    await press('ib:'+mid+':clear');
    assert.equal((await read()).length,2);
    await press(button(1));
    assert.equal((await read()).length,2);
    assert.equal(list.length,2);
    await press('ib:'+mid+':list'); await press(button(0)); await press(button(2));
    const state=await db.getAdminState(fac,'91');
    assert.equal(state.field,'url');
    await save(state,'https://example.org/new');
    await save(state,'https://example.org/stale');
    assert.equal((await read())[0].url,'https://example.org/new');
    assert.deepEqual((await read())[1],list[1]);
    await press('ib:'+mid+':list'); await press(button(0)); await press(button(1));
    await save(await db.getAdminState(fac,'91'),'English');
    assert.equal((await read())[0].text_en,'English');
    assert.equal((await read())[0].text_ar,'أول');
    await press('ib:'+mid+':list'); await press(button(0)); await press(button(0));
    await save(await db.getAdminState(fac,'91'),'/cancel');
    assert.equal((await read())[0].text_ar,'أول');
    await press('ib:'+mid+':list'); await press(button(0)); await press(button(3));
    assert.equal((await read()).length,2);
    await press(button(0));
    assert.deepEqual(await read(),[list[1]]);
    await db.runQuery('DELETE FROM menus WHERE faculty_id=$1',[fac]);
    await db.runQuery('DELETE FROM faculties WHERE id=$1',[fac]);
  });
  await t.test('block subscription preserves the active endpoint and pending updates',async sub=>{
    const monitor=require('./src/monitoring/monitor');
    const before=[process.env.WEBHOOK_URL,process.env.WEBHOOK_SECRET];
    const url='https://example.test/api/telegram/webhook/1';
    const calls=[];
    let allowed=['message','callback_query'];
    sub.mock.method(db,'getFaculties',async()=>[{id:1,telegram_token:'mock',bot_enabled:1}]);
    sub.mock.method(bot,'getBotService',async()=>({apiCall:async(method,body)=>{
      if(method==='getWebhookInfo') return {ok:true,result:{url,allowed_updates:allowed}};
      calls.push(body);allowed=body.allowed_updates;return {ok:true};
    }}));
    try {
      process.env.WEBHOOK_URL='https://example.test';process.env.WEBHOOK_SECRET='test';
      await monitor.syncSubscriptions();
      await monitor.syncSubscriptions();
      assert.equal(calls.length,1);
      assert.equal(calls[0].url,url);
      assert.equal(calls[0].drop_pending_updates,false);
      assert.deepEqual(allowed,['message','callback_query','my_chat_member']);
    } finally {
      ['WEBHOOK_URL','WEBHOOK_SECRET'].forEach((key,i)=>{
        if(before[i]===undefined) delete process.env[key];else process.env[key]=before[i];
      });
    }
  });
  const parent = await db.createMenu(id,null,'Root','جذر','submenu');
  let child;
  await t.test('nested menus via HTTP', async () => {
    const body = new FormData();
    for (const [k,v] of Object.entries({faculty_id:id,parent_id:parent,title_en:'Child',title_ar:'فرع',reply_type:'file',row_index:3})) body.append(k,v);
    child = (await send('/api/menus',body)).id;
    assert.equal((await db.getMenuById(child)).parent_id,parent);
    await send('/api/menus/'+child,body,'PUT');
    await db.addMenuFile(child,'first','one','text/plain',1);
    await db.addMenuFile(child,'second','two','text/plain',2);
  });
  await t.test('multipart cleanup on rejected parent', async () => {
    const fs = require('node:fs');
    const folder = require('node:os').tmpdir();
    const marker = require('node:crypto').randomUUID()+'.txt';
    const body = new FormData();
    body.append('faculty_id',id);
    body.append('parent_id','999999');
    body.append('file',new Blob(['sample']),marker);
    body.append('file',new Blob(['other']),marker);
    const res = await fetch(url+'/api/menus',{method:'POST',headers:{cookie},body});
    assert.equal(res.status,400);
    assert.ok(!fs.readdirSync(folder).some(name=>name.endsWith(marker)));
  });
  await t.test('isolation and rollback', async () => {
    await db.setAdminState(id,'12',{action:'one'});
    await db.setAdminState(id+1,'12',{action:'two'});
    assert.equal((await db.getAdminState(id,'12')).action,'one');
    await assert.rejects(db.transaction(async () => {
      await db.createFaculty('temp','temp','temp');
      throw Error('abort');
    }), /abort/);
    assert.equal(await db.getFacultyBySlug('temp'),undefined);
  });
  await t.test('duplicate with attachments and admin',async () => {
    bot.getFileStreamFromTelegram = async () => Readable.from(['sample']);
    bot.uploadFileToTelegram = async (_,req,path,name) => ({telegram_file_id:'copy-'+name});
    const copy = await send('/api/faculties/'+id+'/duplicate',{name_en:'Copy',name_ar:'نسخة',slug:'copy',telegram_token:'mock',admin_chat_id:'42'});
    const menus = await db.getMenusByFaculty(copy.id);
    assert.equal(menus.length,2);
    const item = menus.find(m=>m.parent_id);
    assert.equal(item.row_index,3);
    assert.equal((await db.getMenuFiles(item.id)).length,2);
    assert.equal((await db.getAdminsByFaculty(copy.id))[0].chat_id,'42');
  });
  await t.test('Telegram rate-limit retry respects retry_after', async sub => {
    const fac = await db.getFacultyBySlug('copy');
    const service = await bot.getBotService(fac.id);
    let calls=0;
    service._rawApiCall = async () => ++calls===1
      ? {ok:false,error_code:429,parameters:{retry_after:1}} : {ok:true};
    const d = require('./src/delivery');
    sub.mock.method(bot,'getBotService',async()=>service);
    const start = performance.now();
    const res = await service.apiCall('sendMessage',{chat_id:42});
    assert.equal(res.queued,true);
    assert.equal(calls,1);
    assert.equal((await service.apiCall('sendMessage',{chat_id:43})).ok,true);
    assert.equal(calls,2);
    await d.pump();
    assert.equal(calls,2);
    await new Promise(resolve=>setTimeout(resolve,1050));
    await d.pump();
    assert.equal(calls,3);
    assert.ok(performance.now()-start >= 990);
    const metrics = await (await fetch(url+'/metrics')).text();
    assert.match(metrics,/fombot_outbox_pending 0/);
  });
  await t.test('live activity toggles in both locales', async () => {
    const fac = await db.getFacultyBySlug('copy');
    const svc = await bot.getBotService(fac.id);
    const sent=[];
    svc.apiCall = async (method, body) => { sent.push(body); return {ok:true}; };
    for (const lang of ['en','ar']) {
      const before = (await db.getFacultyById(fac.id)).forward_user_messages;
      const text = require('./src/localization').t(lang,'BTN_LIVE_ACTIVITY');
      await svc.handleAdminStateMessage('42',{text},lang,{action:'managing_config'});
      assert.equal((await db.getFacultyById(fac.id)).forward_user_messages,!before);
      assert.ok(sent.at(-1).reply_markup.keyboard.flat().some(button=>button.text===text));
    }
  });
  await t.test('failed attachment transfer rolls back the copy', async () => {
    const original = bot.uploadFileToTelegram;
    let path;
    bot.uploadFileToTelegram = async (_, req, tmp) => { path = tmp; throw Error('test transfer failure'); };
    try {
      await assert.rejects(send('/api/faculties/'+id+'/duplicate', {
        name_en:'Partial',name_ar:'ناقص',slug:'partial',telegram_token:'mock',admin_chat_id:'42'
      }), /test transfer failure/);
      assert.equal(await db.getFacultyBySlug('partial'), undefined);
      assert.ok(path);
      assert.equal(require('node:fs').existsSync(path),false);
    } finally { bot.uploadFileToTelegram = original; }
  });
  await t.test('cached maintenance, slug, menu files and recursive removal', async () => {
    const cache = require('./cache');
    const saved = {...cache};
    const values = new Map();
    Object.assign(cache,{get:k=>values.get(k),set:(k,v)=>values.set(k,v),del:k=>values.delete(k)});
    try {
      const fac = await db.createFaculty('Cache','بيانات','cache');
      await db.getFacultyById(fac);
      await db.getFacultyBySlug('cache');
      await db.updateFacultyMaintenanceMode(fac,true);
      assert.equal((await db.getFacultyBySlug('cache')).bot_maintenance_mode,true);
      await db.updateFaculty(fac,'Cache','بيانات','changed',null,'44',null,null,0);
      assert.equal(await db.getFacultyBySlug('cache'),undefined);
      assert.equal(await db.getAdminRole(fac,'44'),'OWNER');
      await db.updateAdminChatId(fac,'45');
      assert.equal(await db.getAdminRole(fac,'44'),null);
      assert.equal(await db.getAdminRole(fac,'45'),'OWNER');
      const root = await db.createMenu(fac,null,'r','ر','submenu');
      const leaf = await db.createMenu(fac,root,'l','ل','file');
      await db.getMenuById(leaf);
      await db.getMenusByFaculty(fac);
      const file = await db.addMenuFile(leaf,'new','f','text/plain',1);
      assert.equal((await db.getMenuById(leaf)).telegram_file_id,'new');
      await db.deleteMenuFile(file);
      assert.equal((await db.getMenuById(leaf)).telegram_file_id,null);
      await db.deleteMenu(root);
      assert.equal(await db.getMenuById(leaf),undefined);
      await db.deleteFaculty(fac);
    } finally { Object.assign(cache,saved); }
  });
  await t.test('two workers preserve order, deduplicate and recover leases', async () => {
    await require('./inbox-check.cjs')(id);
  });
  await t.test('durable Telegram deduplication', async () => {
    let calls=0;
    bot.handleWebhookUpdate = async () => { calls++; };
    await inbox.enqueue(id,{update_id:111});
    await inbox.drain();
    await inbox.enqueue(id,{update_id:111});
    await inbox.drain();
    assert.equal(calls,1);
  });
  await t.test('inbox continues after 50 updates before the next poll', async () => {
    await db.runQuery(`INSERT INTO telegram_inbox(faculty_id,update_id,payload)
      SELECT $1,n,jsonb_build_object('update_id',n) FROM generate_series(200,250) n`, [id]);
    const seen = new Set();
    const monitor = require('./src/monitoring/monitor');
    const original = monitor.onIncomingUpdate;
    const handler = bot.handleWebhookUpdate;
    let timeout;
    try {
      monitor.onIncomingUpdate = async () => {};
      await new Promise((resolve,reject) => {
        timeout = setTimeout(()=>reject(Error('Batch did not resume')),2500);
        bot.handleWebhookUpdate = async (_,update) => {
          seen.add(update.update_id);
          if (seen.size === 51) resolve();
        };
        inbox.start();
      });
    } finally {
      clearTimeout(timeout);
      await inbox.stop();
      monitor.onIncomingUpdate = original;
      bot.handleWebhookUpdate = handler;
    }
  });
  await t.test('snapshot, incomplete archive rejection and restore',async () => {
    await db.runQuery("UPDATE faculties SET welcome_ar='',welcome_en=NULL WHERE id=$1",[id]);
    await db.runQuery("INSERT INTO translations_cache(hash_key,text_original,target_lang,text_translated) SELECT n::text,'x','en','y' FROM generate_series(1,270) n");
    const files = await compressor.decompress(await compressor.compress(backup._dumpDatabase()));
    assert.ok(files['translations_cache.1.json']);
    const manifest = JSON.parse(files['manifest.json']);
    await db.runQuery("UPDATE faculties SET welcome_ar='after' WHERE id=$1",[id]);
    await db.runQuery('CREATE TABLE bot_memberships (id SERIAL PRIMARY KEY, faculty_id INTEGER REFERENCES faculties(id))');
    await db.runQuery('INSERT INTO bot_memberships(faculty_id) VALUES ($1)',[id]);
    await assert.rejects(backup._restoreDatabase({...files,'menus.0.json':null},manifest), /Missing batch/);
    assert.equal((await db.getFacultyById(id)).welcome_ar,'after');
    const bad = structuredClone(manifest);
    bad.tables.find(t=>t.name==='menus').rows++;
    await assert.rejects(backup._restoreDatabase(files,bad),/Row count mismatch/);
    const broken = JSON.parse(files['menus.0.json']);
    broken[0].faculty_id = -1;
    await assert.rejects(backup._restoreDatabase({...files,'menus.0.json':Buffer.from(JSON.stringify(broken))},manifest), /foreign key/i);
    assert.equal((await db.getFacultyById(id)).welcome_ar,'after');
    await backup._restoreDatabase(files,manifest);
    assert.equal((await db.runQuery('SELECT faculty_id FROM bot_memberships')).rows[0].faculty_id,id);
    assert.equal((await db.runQuery('SELECT count(*)::int AS n FROM admin_sessions')).rows[0].n,0);
    const previous = structuredClone(manifest);
    const table = previous.tables.find(t=>t.name==='telegram_inbox');
    table.columns = table.columns.filter(c=>c!=='lease_id');
    const oldFiles = {...files};
    for (let i=0;i<table.parts;i++){
      const key='telegram_inbox.'+i+'.json';
      const rows=JSON.parse(files[key]);
      for (const row of rows) delete row.lease_id;
      oldFiles[key]=Buffer.from(JSON.stringify(rows));
    }
    await backup._restoreDatabase(oldFiles,previous);
    const restored = await db.getFacultyById(id);
    assert.equal(restored.welcome_ar,'');
    assert.equal(restored.welcome_en,null);
    assert.equal((await db.getMenuFiles(child)).length,2);
    assert.ok(await db.createFaculty('Next','تالي','next'));
  });
  await t.test('encrypted backup roundtrip with local storage', async () => {
    let bytes;
    Object.assign(storage,{isAvailable:()=>true,upload:async(k,b)=>{bytes=b;},download:async()=>bytes,list:async()=>[]});
    const result = await backup.createBackup('manual');
    assert.ok(result.success,result.error);
    await db.runQuery('DELETE FROM bot_memberships');
    const restored = await backup.restoreBackup(result.key);
    assert.ok(restored.success,restored.error);
    assert.equal((await db.runQuery('SELECT faculty_id FROM bot_memberships')).rows[0].faculty_id,id);
    await db.runQuery('DROP TABLE bot_memberships');
    await db.setSystemSetting('last_auto_backup_at',new Date().toISOString());
    assert.equal((await backup.createBackup('scheduler')).skipped,true);
  });
  await t.test('fixed-window fallback and Redis interface',async () => {
    const {rateLimit} = require('./rate-limiter');
    const cache = require('./cache');
    const original = {...cache};
    let n=0;
    try {
      for (const enabled of [false,true]) {
        cache.isActive = () => enabled;
        cache.incrementWindow = async (k,ms) => { assert.equal(ms,60000); return ++n; };
        const req = {headers:{},socket:{remoteAddress:'local-test'}};
        const res = {writeHead(status){this.status=status;},end(){}};
        for(let i=0;i<100;i++) assert.equal(await rateLimit(req,res),true);
        assert.equal(await rateLimit(req,res),false);
        assert.equal(res.status,429);
      }
    } finally { Object.assign(cache,original); }
  });
  await t.test('legacy CSV archive and incomplete manifest',async () => {
    const tables = ['faculties','menus','menu_files','announcements','announcement_messages','bot_users','bot_users_log',
      'admin_states','admin_users','admin_sessions','admin_audit_log','admins'];
    const manifest = { version:'1.0.0', tables:tables.map((name,i)=>({name,rows:i?0:1,hasData:!i})) };
    const files = {'faculties.csv':Buffer.from('id,name_en,name_ar,slug\n333,"A, B",كلية,legacy\n')};
    await assert.rejects(backup._restoreDatabase(files,{...manifest,tables:manifest.tables.slice(1)}),/Incomplete/);
    await backup._restoreDatabase(files,manifest);
    assert.equal((await db.getFacultyById(333)).name_en,'A, B');
  });
});
test('persistent user menus ignore unsolicited input before forwarding and preserve admin uploads', async t => {
  let admin = false, registered = true, language = 'ar';
  const faculty = {id: 1, telegram_token:'mock', welcome_ar:'مرحبا', forward_user_messages:true};
  const menus = [{id:2,parent_id:null,title_ar:'ملفات',title_en:'Files'},
    {id:3,parent_id:null,title_ar:'مخفي',title_en:'Hidden',is_hidden:true}];
  const events = [];
  t.mock.method(db,'getFacultyById',async()=>faculty);
  t.mock.method(db,'getBotUser',async()=>registered ? {id:1,language,current_menu_id:null} : null);
  t.mock.method(db,'getAdminRole',async()=>admin ? 'OWNER' : null);
  t.mock.method(db,'getAdminState',async()=>admin ? {action:'upload'} : null);
  t.mock.method(db,'getMenusByFaculty',async()=>menus);
  t.mock.method(db,'getAdminsByFaculty',async()=>[{role:'OWNER',chat_id:12}]);
  t.mock.method(db,'updateUserActivity',async()=>events.push('activity'));
  t.mock.method(db,'updateBotUserMenu',async()=>{});
  t.mock.method(db.pool,'query',async()=>({rows:[]}));
  const svc = await bot.getBotService(1);
  t.mock.method(svc,'apiCall',async(method,p)=>{events.push(method === 'sendMessage' ? p : method);return {ok:true}});
  t.mock.method(svc,'processMenuClick',async(c,u,m)=>events.push(m.id));
  t.mock.method(svc,'searchFiles',async(c,q)=>events.push(q));
  t.mock.method(svc,'handleAdminStateMessage',async(c,m)=>events.push(m.document.file_id));
  const send = data=>svc.handleMessage({chat:{id:42,type:'private'},from:{id:42}, ...data});
  for (const data of [{text:'hello'},{text:'مخفي'},{photo:[{}]},{document:{},caption:'Files'},{text:'/unknown'}]) await send(data);
  registered=false;
  await send({text:'hello'});
  assert.deepEqual(events,[]);
  registered=true;
  await send({text:'/start'});
  assert.equal(events.at(-1).reply_markup.is_persistent,true);
  const displayed = events.at(-1).reply_markup.keyboard[0][0].text;
  assert.equal(displayed,'\u200F📁 ملفات');
  await send({text:displayed});
  assert.equal(events.at(-1),2);
  await send({text:'ملفات'});
  assert.equal(events.at(-1),2);
  language = 'en';
  await send({text:'/start'});
  const english = events.at(-1).reply_markup.keyboard[0][0].text;
  assert.equal(english,'\u200E📁 Files');
  for (const text of [english,'Files']) {
    await send({text});
    assert.equal(events.at(-1),2);
  }
  t.mock.method(svc,'handleBackNavigation',async()=>events.push('back'));
  await send({text:'\u200E🔙 Back'});
  assert.equal(events.at(-1),'back');
  await send({text:'\u200E🏠 Home'});
  assert.equal(events.at(-1).reply_markup.keyboard[0][0].text,english);
  language = 'ar';
  menus.push({id:9,parent_id:null,title_ar:'روابط وتواصل📎'},
             {id:8,parent_id:null,title_ar:'روابط وتواصل📞'});
  await send({text:'/start'});
  const choices = events.at(-1).reply_markup.keyboard.flat();
  for (const [label,id] of [['🔗 روابط وتواصل',8],['🔗 روابط وتواصل (2)',9]]) {
    const choice = choices.find(b=>b.text === '\u200F'+label);
    await send({text:choice.text});
    assert.equal(events.at(-1),id);
  }
  await send({text:'بحث تشريح'});
  assert.equal(events.at(-1),'تشريح');
  admin=true;
  await send({document:{file_id:'uploaded'}});
  assert.equal(events.at(-1),'uploaded');
  await svc.sendMenu('42',null,'ar');
  assert.equal(events.at(-1).reply_markup.is_persistent,undefined);
  assert.equal(events.at(-1).reply_markup.keyboard.at(-1)[0].text,'\u200F⚙️ لوحة تحكم المشرفين');
});

test('Arabic menu labels use one icon, RTL direction and distinct choices', () => {
  const {button,labels} = require('./src/menu-labels');
  for (const [raw,expected] of [
    ['📚📚ملفات  كلية الطب البشري📚📚','📚 ملفات كلية الطب البشري'],
    [' معلومات  جامعيّة 🏫','🏛️ معلومات جامعيّة'],
    ['معلومات الكلية📝','📝 معلومات الكلية'],
    ['روابط وتواصل 📞📎','🔗 روابط وتواصل'],
    ['👩‍⚕️  سنة  1 📘','👩‍⚕️ سنة 1'],
    ['🔙 عودة','🔙 عودة']
  ]) {
    const value = button(raw,'ar');
    assert.equal(value,'\u200F'+expected);
    assert.equal(button(value,'ar'),value);
  }
  const names = labels([{id:4,title_ar:'روابط وتواصل📞'},{id:7,title_ar:'روابط وتواصل📎'}],'ar');
  assert.equal(names.get(7),'\u200F🔗 روابط وتواصل (2)');
});

test('English keyboard uses LTR, single emoji, stable labels and clean spaces', () => {
  const {button,labels} = require('./src/menu-labels');
  for (const [raw,expected] of [
    ['📚📚Faculty of  Medicine Files 📚','📚 Faculty of Medicine Files'],
    ['\u200FUniversity Information 🏫','🏛️ University Information'],
    ['Faculty Information📝','📝 Faculty Information'],
    [' Links & Contact 📞📎','🔗 Links & Contact'],
    ['🛠️ Admin Panel','⚙️ Admin Panel'],
    ['👩‍⚕️  Year   2 📘','👩‍⚕️ Year 2']
  ]) {
    const value = button(raw,'en');
    assert.equal(value,'\u200E'+expected);
    assert.equal(button(value,'en'),value);
  }
  const names = labels([{id:7,title_en:'Links & Contact📎'},{id:4,title_en:'Links & Contact📞'}],'en');
  assert.equal(names.get(7),'\u200E🔗 Links & Contact (2)');
  assert.equal(button('Hidden','en',true),'\u200E🙈 Hidden');
});
