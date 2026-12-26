const test = require('node:test');
const assert = require('node:assert/strict');
const {Client} = require('pg');
const {databaseOptions,checkEnvironment} = require('./src/deployment');

test('backup client uses signed bucket paths and supports an R2-compatible object cycle', async t=>{
  let object;
  const seen=[];
  const key='backups/fixture.enc';
  const server=require('node:http').createServer(async(req,res)=>{
    const url=new URL(req.url,'http://localhost');
    seen.push([req.method,url.pathname,!!req.headers.authorization]);
    if(req.method==='PUT'){
      const chunks=[];
      for await(const chunk of req) chunks.push(chunk);
      object=Buffer.concat(chunks);
      res.end();
    }else if(req.method==='DELETE'){
      object=null;
      res.writeHead(204).end();
    }else if(url.searchParams.has('list-type')){
      res.setHeader('Content-Type','application/xml');
      res.end(`<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>${key}</Key><Size>4</Size><LastModified>2026-01-01T00:00:00Z</LastModified></Contents></ListBucketResult>`);
    }else res.end(object);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.close();server.closeAllConnections();});
  Object.assign(process.env,{NODE_ENV:'test',LOG_LEVEL:'silent',S3_ENDPOINT:'http://127.0.0.1:'+server.address().port,
    S3_BUCKET:'fixture', S3_REGION:'auto', S3_ACCESS_KEY:'local', S3_SECRET_KEY:'local'});
  const store=require('./src/backup/backup-storage');
  await store.upload(key,Buffer.from('data'));
  assert.equal((await store.list())[0].key,key);
  assert.equal((await store.download(key)).toString(),'data');
  await store.remove(key);
  assert.equal(object,null);
  assert.deepEqual(seen.map(x=>x[0]),['PUT','GET','GET','DELETE']);
  assert.ok(seen.every(([,path,signed])=>path.startsWith('/fixture') && signed));
  assert.equal(seen[0][1],'/fixture/'+key);
});

const config = {
  NODE_ENV:'production',
  DATABASE_URL:'postgresql://test:sample@ep-demo-pooler.us-east-1.aws.neon.tech/app?sslmode=require&channel_binding=require',
  WEBHOOK_URL:'https://bot.example.org/',
  WEBHOOK_SECRET:'fixture-only'
};

test('Neon pooled queries and direct backup sessions verify TLS', () => {
  for (const direct of [false,true]) {
    const options = databaseOptions(config,direct);
    const client = new Client(options);
    assert.equal(client.host, 'ep-demo'+(direct?'':'-pooler')+'.us-east-1.aws.neon.tech');
    assert.equal(client.database,'app');
    assert.equal(new URL(options.connectionString).searchParams.get('sslmode'),'verify-full');
    assert.ok(client.ssl);
    assert.notEqual(client.ssl.rejectUnauthorized,false);
    assert.ok(client.enableChannelBinding);
    assert.equal(options.max,direct?2:10);
  }
  const local={DATABASE_URL:'postgres://localhost/demo'};
  assert.equal(databaseOptions(local,true).connectionString,local.DATABASE_URL);
  assert.throws(()=>databaseOptions({...config,DATABASE_POOL_MAX:1}),/DATABASE_POOL_MAX/);
});

test('public HTTPS origin and webhook secret are checked before serving',()=>{
  const env = {...config};
  checkEnvironment(env);
  assert.equal(env.WEBHOOK_URL,'https://bot.example.org');
  for(const url of ['http://bot.example.org','https://bot.example.org/api','https://bot.example.org/?q=test']) {
    assert.throws(()=>checkEnvironment({...config,WEBHOOK_URL:url}),/WEBHOOK_URL/);
  }
  assert.throws(()=>checkEnvironment({...config,WEBHOOK_SECRET:''}),/WEBHOOK_SECRET/);
});

test('R2 is optional and enabled backups require a key and credentials',()=>{
  checkEnvironment({...config,BACKUP_ENABLED:'false'});
  assert.throws(()=>checkEnvironment({...config,BACKUP_ENABLED:'true'}),/S3_ENDPOINT/);
  const env = {...config,BACKUP_ENABLED:'true',S3_ENDPOINT:'https://demo.r2.cloudflarestorage.com',
    S3_BUCKET:'fixture', S3_ACCESS_KEY:'test',S3_SECRET_KEY:'test', BACKUP_ENCRYPTION_KEY:'ab'.repeat(32)};
  checkEnvironment(env);
  assert.throws(()=>checkEnvironment({...env,BACKUP_ENCRYPTION_KEY:'short'}),/BACKUP_ENCRYPTION_KEY/);
});
