import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {mkdtemp,mkdir,readFile,rm} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {createServer,request} from 'node:https';
import {tmpdir} from 'node:os';
import {join,resolve,isAbsolute} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {applyMigrations,applicationRoleGrants,controlPlaneRoleGrants,createPostgresPool} from '../../server/persistence/index.js';
import {createControlRepository} from '../../server/production/controlRepository.js';
import {createSessionService} from '../../server/production/sessionService.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createProductionApp} from '../../server/production/app.js';

// Opt-in release evidence, not a mock and not part of the default unit glob.
// Run against a disposable loopback PostgreSQL service and a built production
// bundle. The fixture creates its own random database and least-privilege roles.
const root=fileURLToPath(new URL('../../',import.meta.url));
const CSV_SOURCE='browser-golden';
const PERSON='external_key,display_name,first_name,last_name\nbrowser-person,Casey Example,Casey,Example\n';
const ORG='external_key,display_name,legal_name\nbrowser-org,Example Harbor Foundation,Example Harbor Foundation Inc\n';
const BAD_PERSON=PERSON+'browser-person,Another Example,Another,Example\n';
const originOf=url=>new URL(url).origin;
const ident=value=>{assert.match(value,/^[a-z_][a-z0-9_]{0,62}$/);return `"${value}"`;};

function dbConfiguration(){
 const value=process.env.WIMBLO_BROWSER_PG_URL;
 assert.ok(value,'Set WIMBLO_BROWSER_PG_URL to a disposable loopback PostgreSQL service; this release gate never silently skips.');
 const base=new URL(value);
 assert.equal(base.hostname,'127.0.0.1','Refusing a non-loopback database');
 assert.ok(['postgres:','postgresql:'].includes(base.protocol));
 assert.ok(base.username&&base.password&&base.pathname.length>1&&base.port,'Explicit disposable database credentials and port required');
 assert.equal(base.search,'','Connection option overrides are forbidden');assert.equal(base.hash,'');
 return base;
}

function httpsGet(base,cert,path,actor=null){
 return new Promise((resolve,reject)=>{
  const req=request(base+path,{ca:cert,method:'GET',headers:actor?{Cookie:`wimblo_session=${actor.token}`}:{}},res=>{
   const chunks=[];res.on('data',chunk=>chunks.push(chunk));res.on('end',()=>resolve({status:res.statusCode,contentType:res.headers['content-type'],body:Buffer.concat(chunks).toString('utf8')}));
  });req.setTimeout(10000,()=>req.destroy(new Error('Fixture readiness timed out')));req.on('error',reject);req.end();
 });
}

async function fixture(t){
 const configUrl=dbConfiguration();
 const stamp=`${process.pid}_${Date.now().toString(36)}_${randomUUID().slice(0,8)}`.toLowerCase();
 const db=`wimblo_browser_${stamp}`,tenantRole=`wimblo_bt_${stamp}`,controlRole=`wimblo_bc_${stamp}`,password='disposable-browser-fixture-only';
 const localUrl=(name,user,password)=>{const url=new URL(configUrl);url.pathname=`/${name}`;if(user)url.username=user;if(password)url.password=password;return url.toString();};
 const admin=createPostgresPool({connectionString:configUrl.toString(),acquireAttempts:1,connectionTimeoutMs:3000}),pools=[admin],tlsDir=await mkdtemp(join(tmpdir(),'wimblo-browser-tls-'));
 let server;const created={db:false,tenant:false,control:false};
 t.after(async()=>{
  if(server?.listening){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  for(const pool of pools.slice(1).reverse())await pool.end().catch(()=>{});
  try{await admin.withAdminSession(async session=>{
   if(created.db){await session.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()',[db]);await session.query(`DROP DATABASE ${ident(db)}`);}
   if(created.tenant)await session.query(`DROP ROLE ${ident(tenantRole)}`);
   if(created.control)await session.query(`DROP ROLE ${ident(controlRole)}`);
  });}finally{await admin.end();await rm(tlsDir,{recursive:true,force:true});}
 });
 await admin.withAdminSession(async session=>{
  await session.query(`CREATE ROLE ${ident(tenantRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${password}'`);created.tenant=true;
  await session.query(`CREATE ROLE ${ident(controlRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${password}'`);created.control=true;
  await session.query(`CREATE DATABASE ${ident(db)}`);created.db=true;
 });
 const owner=createPostgresPool({connectionString:localUrl(db),max:2}),tenantPool=createPostgresPool({connectionString:localUrl(db,tenantRole,password),max:4}),controlPool=createPostgresPool({connectionString:localUrl(db,controlRole,password),max:4});
 pools.push(owner,tenantPool,controlPool);
 await owner.withAdminSession(async session=>{await applyMigrations(session);for(const sql of applicationRoleGrants(tenantRole))await session.query(sql);for(const sql of controlPlaneRoleGrants(controlRole))await session.query(sql);});
 const clock=()=>new Date(),control=createControlRepository({pool:controlPool,clock}),sessions=createSessionService({repository:control,clock:Date.now}),modules=createModuleService({tenantPool,clock});
 async function newTenant(name){
  const tenantId=randomUUID();
  await owner.withAdminSession(session=>session.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,$2,'north-america','us-east-1','us-east-1')",[tenantId,name]));
  return tenantId;
 }
 async function actor(tenantId,role){
  const identityId=randomUUID(),identity=await control.createIdentity({identityId,email:`browser-${identityId}@example.invalid`,displayName:`Synthetic ${role}`,passwordHash:'synthetic-adaptive-hash'});
  const membership=await control.createMembership({membershipId:randomUUID(),tenantId,identityId,role}),issued=await sessions.issue({identity,membership,mfaVerifiedAt:new Date(),recentAuthenticatedAt:new Date()});
  return {tenantId,identityId,role,token:issued.token,csrfToken:issued.csrfToken};
 }
 const a=await newTenant('Synthetic Harbor'),b=await newTenant('Synthetic Other');
 const ownerA=await actor(a,'owner'),adminA=await actor(a,'admin'),viewerA=await actor(a,'viewer'),ownerB=await actor(b,'owner');
 for(const user of [ownerA,ownerB])await modules.enable({tenantId:user.tenantId,code:'core',expectedVersion:0,reason:'Browser golden fixture',actorIdentityId:user.identityId});
 // Real local HTTPS avoids bypassing production secure-cookie/origin policy.
 const keyPath=join(tlsDir,'localhost-key.pem'),certPath=join(tlsDir,'localhost-cert.pem');
 execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-sha256','-nodes','-days','1','-subj','/CN=127.0.0.1','-addext','subjectAltName=IP:127.0.0.1','-keyout',keyPath,'-out',certPath],{stdio:'ignore'});
 const [key,cert]=await Promise.all([readFile(keyPath),readFile(certPath)]);
 server=createServer({key,cert});server.listen(0,'127.0.0.1');await once(server,'listening');
 const base=`https://127.0.0.1:${server.address().port}`;
 const config={root,processRole:'web',appOrigin:base,cookieName:'wimblo_session',mfaEncryptionKey:'ab'.repeat(32),sessionSecret:'disposable-browser-session-secret-at-least-32-bytes',network:{trustedProxyCidrs:['127.0.0.1/32']},limits:{dbPoolMax:4,jobConcurrency:2,jobLeaseMs:30_000},http:{host:'127.0.0.1',port:server.address().port}};
 const app=createProductionApp({config,tenantPool,controlPool,clock,log:()=>{}});server.on('request',app);
 const query=(sql,values)=>owner.withAdminSession(session=>session.query(sql,values)).then(result=>result.rows);
 return {base,cert,ownerA,adminA,viewerA,ownerB,query};
}

test('browser fixture serves built production UI and real scoped session', {timeout:60000}, async t=>{
 const f=await fixture(t),entry=await httpsGet(f.base,f.cert,'/');
 assert.equal(entry.status,200);assert.match(entry.contentType,/text\/html/);
 const moduleSource=entry.body.match(/<script\b[^>]*src="(\/assets\/[^"]+\.js)"/)?.[1];assert.ok(moduleSource,'Run npm run build for the production bundle before the browser gate.');
 const bundle=await httpsGet(f.base,f.cert,moduleSource);assert.equal(bundle.status,200);assert.match(bundle.contentType,/javascript/);
 assert.equal((await httpsGet(f.base,f.cert,'/api/auth/me')).status,401);
 for(const actor of [f.ownerA,f.adminA,f.viewerA,f.ownerB]){
  const r=await httpsGet(f.base,f.cert,'/api/auth/me',actor);assert.equal(r.status,200);
  const body=JSON.parse(r.body);assert.equal(body.membership.tenantId,actor.tenantId);assert.equal(body.membership.role,actor.role);assert.equal(body.identity.identityId,actor.identityId);assert.equal(body.csrfToken,actor.csrfToken);
 }
 t.diagnostic('Real production HTTPS assets + two tenant memberships, owner/admin/viewer scoped sessions verified (no browser assertion in fixture test).');
});

async function browserModule(){
 const entry=process.env.WIMBLO_BROWSER_PLAYWRIGHT;
 assert.ok(entry,'Set WIMBLO_BROWSER_PLAYWRIGHT to the pinned playwright-core module path on a browser-capable runner.');
 const {chromium}=await import(isAbsolute(entry)?pathToFileURL(entry).href:entry);
 return chromium;
}
async function capture(page,name){
 const dir=process.env.WIMBLO_BROWSER_EVIDENCE_DIR;
 if(dir){await mkdir(resolve(dir),{recursive:true});await page.screenshot({path:join(resolve(dir),name+'.png'),fullPage:true});}
}
const VISIBLE={state:'visible',timeout:15000};
const navHeading=(page,name)=>page.getByRole('heading',{name,exact:true});
const enabled=async(page,button)=>button.and(page.locator('button:not(:disabled)')).waitFor(VISIBLE);
async function pressButton(page,button){await enabled(page,button);await button.press('Enter');}
async function browserPage(browser,f,actor,viewport,mobile=false){
 const context=await browser.newContext({viewport,ignoreHTTPSErrors:true,reducedMotion:'reduce',...(mobile?{isMobile:true,hasTouch:true,deviceScaleFactor:1}:{})});
 await context.addCookies([{name:'wimblo_session',value:actor.token,url:f.base,secure:true,httpOnly:true,sameSite:'Lax'}]);
 const page=await context.newPage(),errors=[];page.on('pageerror',error=>errors.push(error.name));
 await page.goto(f.base,{waitUntil:'domcontentloaded'});
 await navHeading(page,'Today’s operating brief').waitFor(VISIBLE);
 assert.equal(await page.getByText('Synthetic evaluation',{exact:true}).count(),0,'Evaluation bundle is not an acceptable production browser run.');
 if(mobile){const toggle=page.getByRole('button',{name:'Open navigation'});await toggle.press('Enter');await page.getByRole('navigation').waitFor(VISIBLE);}
 await page.getByRole('navigation').getByRole('button',{name:'People & organizations',exact:true}).press('Enter');
 await navHeading(page,'People & organizations').waitFor(VISIBLE);
 return {context,page,errors};
}
async function mutation(page,path,action,status){
 const pending=page.waitForResponse(response=>originOf(response.url())===originOf(page.url())&&new URL(response.url()).pathname===path&&response.request().method()==='POST',{timeout:20000});
 await action();
 const response=await pending;
 assert.equal(response.status(),status,`Unexpected ${path} status`);
 return response.json();
}
async function selectCsv(page,kind,csv){
 const form=page.getByRole('form',{name:'Prepare constituent import'});
 await form.getByLabel('Record type').selectOption(kind);
 await form.getByLabel('Source system').fill(CSV_SOURCE);
 await form.getByLabel('CSV file').setInputFiles({name:`${kind}.csv`,mimeType:'text/csv',buffer:Buffer.from(csv)});
 const preview=form.getByRole('button',{name:'Preview file'});
 await enabled(page,preview);
 return mutation(page,'/api/crm/imports/preview',()=>pressButton(page,preview),201).then(data=>data.batch);
}
async function applyCsv(page,batch){
 const button=page.getByRole('button',{name:'Apply reviewed import'});
 const confirm=page.getByRole('checkbox',{name:/I reviewed the proposed counts/});await confirm.waitFor(VISIBLE);
 assert.equal(await button.isDisabled(),true,'Apply must require explicit confirmation after preview');
 await confirm.press('Space');
 assert.equal(await confirm.isChecked(),true,'Keyboard confirmation failed');
 const data=await mutation(page,`/api/crm/imports/${batch.batchId}/commit`,()=>pressButton(page,button),200);
 await navHeading(page,'Import complete').waitFor(VISIBLE);
 assert.equal(data.batch.batchId,batch.batchId);assert.equal(data.batch.status,'committed');
 return data.batch;
}
async function reviewAndReverse(page,batch,{previous=false}={}){
 const reviewAction=previous?page.getByRole('button',{name:'Review previous import',exact:true}):page.getByRole('button',{name:'Review this batch for reversal'});
 if(previous)await page.getByLabel('Import batch ID').fill(batch.batchId);
 const result=await mutation(page,`/api/crm/imports/${batch.batchId}/reversal/review`,()=>pressButton(page,reviewAction),200);
 assert.equal(result.review.batchId,batch.batchId);assert.equal(result.review.reversedCount,1);
 await page.getByText(/eligible for retirement/).waitFor(VISIBLE);
 const apply=page.getByRole('button',{name:'Apply reviewed reversal',exact:true}),reason=page.getByLabel('Reason for reversal'),confirm=page.getByRole('checkbox',{name:/I reviewed this batch and want to retire exactly these records/});
 assert.equal(await apply.isDisabled(),true);
 await reason.fill('Golden browser review; retire test record.');
 assert.equal(await apply.isDisabled(),true,'A reason alone is not confirmation');
 await confirm.press('Space');assert.equal(await confirm.isChecked(),true);
 await capture(page,`review-${batch.entityType}`);
 const reversed=await mutation(page,`/api/crm/imports/${batch.batchId}/reversal/apply`,()=>pressButton(page,apply),200);
 await navHeading(page,'Reversal confirmed').waitFor(VISIBLE);
 assert.equal(reversed.reversal.batchId,batch.batchId);assert.equal(reversed.reversal.reversedCount,1);
 await capture(page,`reversed-${batch.entityType}`);
 return reversed.reversal;
}
async function persisted(f,actor,batch){
 const mappings=await f.query('SELECT target_subject_id,entity_type,target_version FROM crm_import_source_mappings WHERE tenant_id=$1 AND last_batch_id=$2',[actor.tenantId,batch.batchId]);
 assert.equal(mappings.length,1);assert.equal(mappings[0].entity_type,batch.entityType);assert.equal(Number(mappings[0].target_version),1,'Original mapping keeps its historical version');
 const target=mappings[0].target_subject_id;
 const rows=await f.query('SELECT status,version,import_retired_at FROM parties WHERE tenant_id=$1 AND party_id=$2',[actor.tenantId,target]);
 assert.equal(rows.length,1,'Reversal must preserve the constituent');
 const ledger=await f.query('SELECT actor_identity_id,reversed_count FROM crm_import_reversals WHERE tenant_id=$1 AND batch_id=$2',[actor.tenantId,batch.batchId]);
 const audit=await f.query("SELECT action,actor_identity_id FROM party_events WHERE tenant_id=$1 AND target_id=$2 AND action='import.reversed'",[actor.tenantId,target]);
 assert.equal(rows[0].status,'inactive');assert.ok(rows[0].import_retired_at);assert.equal(Number(rows[0].version),2);
 assert.equal(ledger.length,1);assert.equal(Number(ledger[0].reversed_count),1);assert.equal(ledger[0].actor_identity_id,actor.identityId);
 assert.deepEqual(audit,[{action:'import.reversed',actor_identity_id:actor.identityId}]);
 assert.equal((await f.query('SELECT COUNT(*)::int AS count FROM crm_import_source_mappings WHERE tenant_id=$1',[f.ownerB.tenantId]))[0].count,0);
}

test('headed production browser W01 desktop + mobile, keyboard review/retire and viewer boundary', {timeout:180000}, async t=>{
 const chromium=await browserModule();
 // Headed by default. CI runs under Xvfb; a headless local probe is explicit.
 const browser=await chromium.launch({headless:process.env.WIMBLO_BROWSER_HEADLESS==='1',...(process.env.WIMBLO_BROWSER_EXECUTABLE?{executablePath:process.env.WIMBLO_BROWSER_EXECUTABLE}:{})});
 try{
  const f=await fixture(t);
  let desktopBatch;
  const desktop=await browserPage(browser,f,f.ownerA,{width:1440,height:900});
  try{
   const {page}=desktop;await page.getByRole('button',{name:'Import CSV',exact:true}).press('Enter');
   await navHeading(page,'Import constituent records').waitFor(VISIBLE);
   const invalid=await selectCsv(page,'people',BAD_PERSON);assert.equal(invalid.invalidCount,1);
   await page.getByText(/Fix the invalid rows/).waitFor(VISIBLE);
   assert.equal(await page.getByRole('button',{name:'Apply reviewed import'}).isDisabled(),true);
   assert.equal((await f.query('SELECT COUNT(*)::int AS count FROM parties WHERE tenant_id=$1',[f.ownerA.tenantId]))[0].count,0);
   const preview=await selectCsv(page,'people',PERSON);assert.equal(preview.insertedCount,1);assert.equal(preview.invalidCount,0);
   assert.equal((await f.query('SELECT COUNT(*)::int AS count FROM parties WHERE tenant_id=$1',[f.ownerA.tenantId]))[0].count,0);
   const batch=await applyCsv(page,preview);assert.equal(batch.insertedCount,1);desktopBatch=batch;
   await capture(page,'desktop-import-complete');
   await reviewAndReverse(page,batch);await persisted(f,f.ownerA,batch);
   assert.deepEqual(desktop.errors,[],'Uncaught desktop browser errors');
   t.diagnostic('Desktop 1440×900 · owner · invalid duplicate refuses apply; keyboard confirmation and real preview/apply/reversal persisted once with audit and mapping.');
  }finally{await desktop.context.close();}

  const mobile=await browserPage(browser,f,f.adminA,{width:390,height:844},true);
  try{
   const {page}=mobile;await page.getByRole('button',{name:'Import CSV',exact:true}).press('Enter');
   const preview=await selectCsv(page,'organizations',ORG);assert.equal(preview.insertedCount,1);assert.equal(preview.invalidCount,0);
   const batch=await applyCsv(page,preview);
   await page.getByRole('button',{name:'Return to directory',exact:true}).press('Enter');
   await page.getByRole('button',{name:'Import CSV',exact:true}).press('Enter');
   await reviewAndReverse(page,batch,{previous:true});await persisted(f,f.adminA,batch);
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1),true,'Mobile workspace has horizontal page overflow');
   // Reload the page, then independently review the same ID: receipt recovery
   // must show that it was already reversed and offer no second mutation.
   await page.reload({waitUntil:'domcontentloaded'});
   await navHeading(page,'People & organizations').waitFor(VISIBLE);
   await page.getByRole('button',{name:'Import CSV',exact:true}).press('Enter');
   await page.getByLabel('Import batch ID').fill(batch.batchId);
   const saved=await mutation(page,`/api/crm/imports/${batch.batchId}/reversal/review`,()=>pressButton(page,page.getByRole('button',{name:'Review previous import',exact:true})),200);
   assert.equal(saved.review.reversal.batchId,batch.batchId);
   await navHeading(page,'Reversal confirmed').waitFor(VISIBLE);
   assert.equal(await page.getByRole('button',{name:'Apply reviewed reversal',exact:true}).count(),0);
   assert.deepEqual(mobile.errors,[],'Uncaught mobile browser errors');
   t.diagnostic('Mobile 390×844 · admin · previous batch reopened and retired by keyboard; immutable saved receipt reviewed again.');
  }finally{await mobile.context.close();}

  const other=await browserPage(browser,f,f.ownerB,{width:1440,height:900});
  try{
   const {page}=other;await page.getByRole('button',{name:'Import CSV',exact:true}).press('Enter');
   await page.getByLabel('Import batch ID').fill(desktopBatch.batchId);
   const denied=await mutation(page,`/api/crm/imports/${desktopBatch.batchId}/reversal/review`,()=>pressButton(page,page.getByRole('button',{name:'Review previous import',exact:true})),404);
   assert.deepEqual(denied,{error:'Request was refused.',code:'REQUEST_REFUSED'});
   await page.getByText('The batch was not found in this organization.').waitFor(VISIBLE);
   assert.equal(await page.getByRole('button',{name:'Apply reviewed reversal',exact:true}).count(),0);
   assert.equal((await f.query('SELECT COUNT(*)::int AS count FROM crm_import_reversals WHERE tenant_id=$1',[f.ownerB.tenantId]))[0].count,0);
   assert.deepEqual(other.errors,[]);
   t.diagnostic('Cross-tenant owner · another tenant’s batch ID returns 404; no details or mutation controls exposed.');
  }finally{await other.context.close();}

  const viewer=await browserPage(browser,f,f.viewerA,{width:1440,height:900});
  try{
   assert.equal(await viewer.page.getByRole('button',{name:'Import CSV',exact:true}).count(),0);
   assert.equal(await viewer.page.getByRole('heading',{name:'Reverse a previous import'}).count(),0);
   await capture(viewer.page,'viewer-directory');
   assert.deepEqual(viewer.errors,[]);
   t.diagnostic('Viewer 1440×900 · read-only directory exposes neither import nor reversal. Server role/tenant denial is covered independently by PostgreSQL API tests.');
  }finally{await viewer.context.close();}
 }finally{await browser.close();}
});
