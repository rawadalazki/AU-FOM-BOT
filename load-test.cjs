// Local-only benchmark. FOM_BENCH_BIN points to the PostgreSQL bin directory.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const {execFileSync} = require('node:child_process');
const {Worker,isMainThread,parentPort,workerData} = require('node:worker_threads');
const {randomBytes} = require('node:crypto');
const {setTimeout: wait} = require('node:timers/promises');
const {performance} = require('node:perf_hooks');
const now = () => performance.now();
const sustained = process.argv.includes('--sustained');
const returning = process.argv.includes('--returning');
const parallel = process.argv.includes('--parallel');
const apiDelay = Number(process.env.FOM_BENCH_LATENCY || 100);
const dbDelay = Number(process.env.FOM_BENCH_DB_MS || 0);
const stats = values => {
  const sorted = values.slice().sort((a,b)=>a-b);
  const p = n => sorted.length ? Math.ceil(sorted[Math.ceil(sorted.length*n)-1]) : null;
  return {p50:p(.5),p95:p(.95),p99:p(.99),max:p(1)};
};
async function main(){
  const bin = process.env.FOM_BENCH_BIN;
  if (!bin) throw Error('Set FOM_BENCH_BIN to a PostgreSQL bin directory');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'fom-load-'));
  const dir = path.join(tmp,'pg'), pw = path.join(tmp,'pw');
  const password = randomBytes(24).toString('hex');
  fs.writeFileSync(pw,password+'\n',{mode:0o600});
  const run = (name,...args)=>execFileSync(path.join(bin,name+'.exe'),args,{windowsHide:true,encoding:'utf8',timeout:60000});
  const version = run('initdb','--version').trim();
  try {run('initdb','-D',dir,'-U','bench','--pwfile='+pw,'-A','scram-sha-256','--no-locale','-E','UTF8');}
  finally {fs.unlinkSync(pw);}
  const port = 52000+Math.floor(Math.random()*10000);
  const ctl = (...args)=>execFileSync(path.join(bin,'pg_ctl.exe'),['-D',dir,'-w',...args],{windowsHide:true,stdio:'ignore',timeout:60000});
  ctl('start','-l',path.join(tmp,'postgres.log'),'-o','-h 127.0.0.1 -p '+port);
  let db,server,inbox,worker;
  try {
    for(const k of Object.keys(process.env)) if(/^(PG|REDIS_|S3_|BACKUP_|TELEGRAM_|INITIAL_ADMIN_|WEBHOOK_)/.test(k)) delete process.env[k];
    Object.assign(process.env,{DATABASE_URL:'postgres://bench:'+password+'@127.0.0.1:'+port+'/postgres',NODE_ENV:'test',LOG_LEVEL:'silent',BACKUP_ENABLED:'false',WEBHOOK_SECRET:randomBytes(24).toString('hex')});
    db=require('./database');
    server=require('./server');
    inbox=require('./src/inbox');
    const bot=require('./bot-manager');
    await db.initDb();
    await require('./error-reporter').initReporterDB();
    await require('./translation-service').initDb();
    const id=await db.createFaculty('Load','Load','load');
    await db.runQuery("UPDATE faculties SET telegram_token='fake',bot_enabled=1,notify_new_user=false WHERE id=$1",[id]);
    const root=await db.createMenu(id,null,'Courses','Courses','submenu');
    if(returning) await db.runQuery(`INSERT INTO bot_users(faculty_id,platform,chat_id,username,language)
      SELECT $1,'telegram',n::text,'Sample','ar' FROM generate_series(10000,15000) n`,[id]);
    await db.runQuery(`INSERT INTO menus (faculty_id,parent_id,title_en,title_ar,reply_type,reply_content_en,reply_content_ar)
      SELECT $1,$2,n::text,n::text,'text',repeat('x',100),repeat('x',100) FROM generate_series(1,99) n`,[id,root]);
    const leaf=(await db.getMenusByFaculty(id)).find(m=>m.parent_id===root).id;
    const proto=Object.getPrototypeOf(await bot.getBotService(id));
    // Keep real routing, DB, inbox and bot logic. No outgoing network calls.
    const replies={};
    proto.apiCall=async(method,payload)=>{
      await wait(apiDelay);
      if(method==='sendMessage') replies[payload.chat_id]=now();
      return {ok:true,result:{message_id:1,username:'local'}};
    };
    require('node:https').request=()=>{throw Error('External requests disabled')};
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const checks=parallel?await require('./inbox-check.cjs')(id):undefined;
    // Sensitivity test only. Hold a real connection during the added query latency.
    if (dbDelay) db.pool.query = async (...args) => {
      const client = await db.pool.connect();
      try { await wait(dbDelay); return await client.query(...args); }
      finally { client.release(); }
    };
    inbox.start();
    const report={version,node:process.version,cpus:os.availableParallelism(),date:new Date(),apiDelay,dbDelay,returning,concurrency:inbox.concurrency,checks,rows:[]};
    const parallelFile='load-parallel-'+(returning?'returning-':'new-')+apiDelay+(dbDelay?'-db'+dbDelay:'')+'.json';
    const log=console.log;
    console.log=()=>{};
    const record = row=>{
      report.rows.push(row);
      fs.writeFileSync(parallel?parallelFile:returning?'load-returning-'+apiDelay+'.json':sustained?'load-sustained.json':'load-results.json',JSON.stringify(report,null,2));
      log(JSON.stringify(row));
    };
    log(version);
    worker=new Worker(__filename,{workerData:{id,root,leaf,sustained,returning,parallel,port:server.address().port,secret:bot.getWebhookSecret(id)}});
    await new Promise((resolve,reject)=>{
      worker.on('error',reject);
      worker.on('message',async msg=>{
        try {
          if(msg.done) return resolve();
          if(msg.kind==='telegram'){
            const start=Date.now();
            while(msg.starts.some(([key])=>!replies[key]) && Date.now()-start<20000) await wait(25);
            const times=msg.starts.filter(([key])=>replies[key]).map(([key,time])=>replies[key]-time);
            msg.reply={...stats(times),missing:msg.users-times.length};
            delete msg.starts;
          }
          record(msg);
          worker.postMessage(true);
        } catch(e){reject(e);}
      });
    });
  } finally {
    try {
      if(worker) await worker.terminate();
      if(server) {server.close();server.closeAllConnections();}
      if(inbox) await inbox.stop();
      if(db) await db.pool.end();
    } finally {ctl('stop','-m','fast');}
  }
}
async function load(){
  const {port,id,root,leaf,secret}=workerData;
  const {Agent,request}=require('node:http');
  // Retire idle sockets before the local HTTP server closes its keep-alive window.
  const agent=new Agent({keepAlive:true,timeout:3000,maxSockets:1200,maxFreeSockets:150});
  let uid=10000;
  async function stage(kind,users,rounds,pace){
    const base=uid; uid+=users;
    const times=[],starts=[],errors={},late=[];
    const start=now();
    await Promise.all(Array.from({length:users},async(_,i)=>{
      const user=base+i;
      const tg=kind==='telegram';
      for(let j=0;j<rounds;j++){
        const due=start+pace*(j+i/users);
        if(due>now()) await wait(due-now());
        const action=j%4;
        const body=JSON.stringify(tg?{update_id:user,message:{message_id:user,chat:{id:user,type:'private'},from:{id:user,first_name:'Test'},text:'/start'}}:
          {faculty_slug:'load',chat_id:String(user),language:'ar',menu_id:action===1?root:leaf});
        const headers={'content-type':'application/json','content-length':Buffer.byteLength(body),'x-forwarded-for':'192.0.'+Math.floor(user/250)%250+'.'+(user%250+1)};
        if(tg) headers['x-telegram-bot-api-secret-token']=secret;
        const url=tg?'/api/telegram/webhook/'+id:'/api/chat/'+(action?'select':'start');
        const sent=now();
        if(pace) late.push(Math.max(0,sent-due));
        if(tg) starts.push([user,sent]);
        try{
          await new Promise((resolve,reject)=>{
            const req=request({host:'127.0.0.1',port,agent,path:url,method:'POST',headers},res=>{
              let data='';
              res.on('data',c=>data+=c);
              res.on('error',reject);
              res.on('end',()=>{
                try{
                  if(res.statusCode!==200) throw Error('HTTP '+res.statusCode);
                  const r=JSON.parse(data);
                  if(!(tg?r.ok:action<2?r.menus?.length:r.reply_content_en)) throw Error('bad response');
                  resolve();
                }catch(e){reject(e);}
              });
            });
            req.setTimeout(8000,()=>req.destroy(Error('timeout')));
            req.on('error',reject);
            req.end(body);
          });
          times.push(now()-sent);
        }catch(e){errors[e.message]=(errors[e.message]||0)+1;}
      }
    }));
    const elapsed=now()-start;
    const result={kind,users,rounds,pace,ok:times.length,errors,ms:Math.round(elapsed),rps:Math.round(times.length*1000/elapsed),...stats(times)};
    if(pace) result.scheduleLagP95=stats(late).p95;
    if(kind!=='warmup'){
      if(kind==='telegram')result.starts=starts;
      await new Promise(resolve=>{parentPort.once('message',resolve);parentPort.postMessage(result);});
    }
    return result;
  }
  await stage('warmup',10,4,0);
  if(workerData.parallel){
    for(let i=0;i<3;i++){
      for(const n of [1,4,5,8,10,12,15,20,24,30,36,40,48,50,80,100]) await stage('telegram',n,1,0);
    }
    if(!workerData.returning) {
      for(const n of [60,90,120,200,300])await stage('telegram',n,1,10000);
    }
    agent.destroy();
    parentPort.postMessage({done:true});
    return;
  }
  if(workerData.returning){
    for (const n of [1,2,4,5,8,10,20]) await stage('telegram',n,1,0);
    agent.destroy();
    parentPort.postMessage({done:true});
    return;
  }
  if(workerData.sustained){
    for(let i=0;i<3;i++) for(const n of [100,150,200,250]) await stage('burst',n,5,0);
    for(const n of [600,800,1000]) {
      const r=await stage('paced',n,n===800?30:10,2000);
      if(r.p95>600 || r.ok<n*r.rounds)break;
    }
    for(const n of [4,5,10,20]) await stage('telegram',n,1,0);
    for(const n of [60,90,120]) await stage('telegram',n,1,10000);
    agent.destroy();
    parentPort.postMessage({done:true});
    return;
  }
  for(const n of [10,25,50,100,200,400,800]){
    const r=await stage('burst',n,4,0);
    if(r.p95>1600||r.ok<n*4)break;
  }
  for(const n of [50,100,200,400,800,1200,1600]){
    const r=await stage('paced',n,4,2000);
    if(r.p95>1000||r.ok<n*4)break;
  }
  for(const n of [1,4,5,8,10,20,50])await stage('telegram',n,1,0);
  agent.destroy();
  parentPort.postMessage({done:true});
}
(isMainThread?main():load()).catch(err=>{console.error(err.message);process.exitCode=1;});

