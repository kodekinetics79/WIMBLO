import {execFile} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {promisify} from 'node:util';
import {request as httpsRequest} from 'node:https';
import {totp} from '../../server/mfa.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';
import {PERSISTENCE_CODES as C,createPostgresPool} from '../../server/persistence/index.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createCrmReportingService} from '../../server/production/crmReportingService.js';
import {createCrmReportScheduleService} from '../../server/production/crmReportScheduleService.js';

const root=fileURLToPath(new URL('../../',import.meta.url));
const actor=(account,actorRole='owner')=>({tenantId:account.tenantId,actorRole,actorIdentityId:account[actorRole].identityId});
const definition={dataset:'parties',columns:['displayName'],filters:[],sort:{field:'displayName',direction:'asc'}};

function scheduleClient(origin){
 // The isolated harness generates a self-signed certificate for this single loopback listener.
 assert.equal(new URL(origin).hostname,'127.0.0.1');
 const call=(path,body,headers={})=>new Promise((resolve,reject)=>{
  const req=httpsRequest(origin+path,{method:body?'POST':'GET',rejectUnauthorized:false,
   headers:{Origin:origin,'Content-Type':'application/json',...headers}},res=>{
   let raw='';
   res.setEncoding('utf8');
   res.on('data',data=>{raw+=data;});
   res.on('end',()=>{
    try{resolve({status:res.statusCode,data:JSON.parse(raw),cookie:res.headers['set-cookie']?.[0]?.split(';')[0]});}
    catch{reject(new Error('Expected JSON from '+path+' with HTTP '+res.statusCode));}
   });
  });
  req.on('error',reject);
  req.end(body?JSON.stringify(body):undefined);
 });
 async function loginAs({email,password,secret}){
  const challenge=await call('/api/auth/login',{email,password});
  assert.equal(challenge.data.mfaRequired,true);
  const login=await call('/api/auth/mfa/verify',{challengeToken:challenge.data.challengeToken,code:totp(secret)});
  assert.equal(login.status,200);
  return {Cookie:login.cookie,'X-CSRF-Token':login.data.csrfToken};
 }
 return {call,loginAs};
}

// Each child runs one production poll against the disposable database. The
// temporary login inherits only the harness runtime grants; no owner URL is passed.
async function restartWorkerTwice({fixture,base,tenantId,now,runtime}){
 assert.match(runtime,/^wimblo_browser_t_[a-z0-9_]+$/);
 const role='schedule_worker_'+randomBytes(12).toString('hex');
 const url=new URL(base);
 url.username=role;
 url.password=randomBytes(24).toString('hex');
 const sql=text=>fixture.withAdminSession(s=>s.query(text));
 const source=`
  import {createPostgresPool} from './server/persistence/index.js';
  import {createJobRepository} from './server/production/jobRepository.js';
  import {createModuleService} from './server/production/moduleService.js';
  import {createCrmReportScheduleService} from './server/production/crmReportScheduleService.js';
  import {runWorker} from './server/production/worker.js';
  const tenantPool=createPostgresPool({connectionString:process.env.FIXTURE_URL,max:2,acquireAttempts:1});
  try{
   const moduleService=createModuleService({tenantPool});
   const service=createCrmReportScheduleService({tenantPool,moduleService,clock:()=>new Date(Number(process.env.DUE_MS))});
   const stop=new AbortController();
   await runWorker({repository:createJobRepository({tenantPool}),handlers:{'platform.noop':async()=>{}},
    signal:stop.signal,tenantIds:[process.env.TENANT],sleepFn:async()=>stop.abort(),
    reportScheduleService:{runDue:async input=>console.log(JSON.stringify(await service.runDue(input)))}
   });
  }finally{await tenantPool.end();}
 `;
 await sql(`CREATE ROLE "${role}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS IN ROLE "${runtime}" PASSWORD '${url.password}'`);
 try{
  for(const ready of [1,0]){
   const {stdout,stderr}=await promisify(execFile)(process.execPath,['--input-type=module','-e',source],{
    cwd:root,timeout:20000,env:{FIXTURE_URL:url.toString(),TENANT:tenantId,DUE_MS:String(now)}
   });
   assert.ok(stdout.trim(),stderr);
   assert.deepEqual(JSON.parse(stdout),{ready,failed:0});
  }
 }finally{await sql(`DROP ROLE "${role}"`);}
}

test('Core scheduled preparation uses current access and durable private results',async t=>{
 const {tenantPool,accounts,database,origin,grantMembership}=await createProductionHarness(root,cleanup=>t.after(cleanup));
 const owner=actor(accounts.desktop),viewer=actor(accounts.desktop,'viewer'),other=actor(accounts.mobile);
 const {tenantId}=owner;
 const base=localDatabaseUrl();base.pathname='/'+database;
 const fixture=createPostgresPool({connectionString:base.toString(),max:1,acquireAttempts:1});
 t.after(()=>fixture.end());
 const moduleService=createModuleService({tenantPool});
 const reports=createCrmReportingService({tenantPool,moduleService});
 let now=Date.now();
 const clock=()=>new Date(now);
 const worker=()=>createCrmReportScheduleService({tenantPool,moduleService,clock});
 const service=worker();
 const saved=await reports.saveReport({...owner,name:'Scheduled people',definition});
 const request=(report=saved)=>({...owner,reportId:report.reportId,reportVersion:report.version,dueAt:new Date(now+60000).toISOString()});
 const query=(text,values=[],tenant=tenantId)=>tenantPool.withTransaction(tenant,s=>s.query(text,values));
 const stored=async id=>(await query('SELECT * FROM crm_report_schedules WHERE schedule_id=$1',[id])).rows[0];
 const run=()=>worker().runDue({tenantId});

 await t.test('invalid times, caps, stale versions and denied actors leave no work',async()=>{
  for(const dueAt of ['invalid',clock().toISOString(),new Date(now-1000).toISOString()]){
   await assert.rejects(()=>service.createSchedule({...request(),dueAt}),{code:C.INVALID});
  }
  for(const limit of [0,101]){
   await assert.rejects(()=>service.listSchedules({...owner,limit}),{code:C.INVALID});
   await assert.rejects(()=>service.runDue({tenantId,limit}),{code:C.INVALID});
  }
  await assert.rejects(()=>service.createSchedule({...request(),reportVersion:2}),{code:C.CONFLICT});
  await assert.rejects(()=>service.createSchedule({...request(),...viewer}),{code:C.ISOLATION});
  await assert.rejects(()=>service.createSchedule({...request(),...other}),{code:C.NOT_FOUND});
  assert.deepEqual(await service.listSchedules(owner),{schedules:[],hasMore:false});
  assert.equal((await query('SELECT * FROM crm_report_schedules')).rowCount,0);
 });

 await t.test('cancellation is terminal and other tenants cannot inspect or change a pending schedule',async()=>{
  const {schedule}=await service.createSchedule(request());
  const {scheduleId}=schedule;
  assert.equal(schedule.status,'pending');
  assert.equal(schedule.version,1);
  await assert.rejects(()=>service.readResult({...owner,scheduleId}),{code:C.CONFLICT});
  await assert.rejects(()=>service.cancelSchedule({...other,scheduleId}),{code:C.NOT_FOUND});
  assert.deepEqual(await service.listSchedules(other),{schedules:[],hasMore:false});
  assert.equal((await query('SELECT * FROM crm_report_schedules WHERE schedule_id=$1',[scheduleId],other.tenantId)).rowCount,0);
  assert.equal((await query("UPDATE crm_report_schedules SET status='cancelled',version=2,completed_at=now() WHERE schedule_id=$1",[scheduleId],other.tenantId)).rowCount,0);
  const cancelled=await service.cancelSchedule({...owner,scheduleId});
  assert.equal(cancelled.schedule.status,'cancelled');
  await assert.rejects(()=>service.cancelSchedule({...owner,scheduleId}),{code:C.CONFLICT});
  now+=60000;
  assert.deepEqual(await run(),{ready:0,failed:0});
  const row=await stored(scheduleId);
  assert.equal(row.status,'cancelled');
  assert.equal(row.result,null);
  assert.equal(row.version,2);
 });

 await t.test('two competing workers and a fresh service prepare one bounded snapshot at the deadline',async()=>{
  const {schedule:{scheduleId}}=await service.createSchedule(request());
  const insert=`INSERT INTO parties(tenant_id,party_id,party_type,display_name)
   SELECT $1,gen_random_uuid(),'person',$2::text||lpad(i::text,4,'0') FROM generate_series(1,$3::int) i`;
  await query(insert,[tenantId,'Person ',1001]);
  await query(insert,[other.tenantId,'Foreign ',1],other.tenantId);
  now+=59999;
  assert.deepEqual(await run(),{ready:0,failed:0});
  now++;
  const attempts=await Promise.all([run(),run()]);
  assert.deepEqual(attempts.map(r=>r.ready).sort(),[0,1]);
  assert.ok(attempts.every(r=>r.failed===0));
  const row=await stored(scheduleId);
  assert.equal(row.status,'ready');
  assert.equal(row.version,2);
  assert.ok(row.completed_at);
  assert.equal(row.result.truncated,true);
  assert.deepEqual(Object.keys(row.result).sort(),['dataset','rows','truncated']);
  assert.deepEqual(row.result.rows,Array.from({length:1000},(_,i)=>({displayName:'Person '+String(i+1).padStart(4,'0')})));
  await query(insert,[tenantId,'Added after preparation ',1]);
  assert.deepEqual(await run(),{ready:0,failed:0});
  assert.deepEqual(await stored(scheduleId),row);
  assert.deepEqual((await worker().readResult({...owner,scheduleId})).result,{...row.result,columns:definition.columns});
  await assert.rejects(()=>service.cancelSchedule({...owner,scheduleId}),{code:C.CONFLICT});
  await assert.rejects(()=>service.readResult({...other,scheduleId}),{code:C.NOT_FOUND});
  await assert.rejects(()=>service.readResult({...viewer,scheduleId}),{code:C.ISOLATION});
  const page=await service.listSchedules({...owner,limit:1});
  assert.equal(page.hasMore,true);
  assert.equal(page.schedules.length,1);
  assert.ok(!Object.hasOwn(page.schedules[0],'result'));
 });

 await t.test('a changed saved report cannot run under an earlier reviewed version',async()=>{
  const report=await reports.saveReport({...owner,name:'Versioned',definition});
  const {schedule:previous}=await service.createSchedule(request(report));
  now+=60000;
  assert.deepEqual(await run(),{ready:1,failed:0});
  const {schedule:{scheduleId}}=await service.createSchedule(request(report));
  await reports.updateReport({...owner,reportId:report.reportId,expectedVersion:report.version,name:'Changed',definition:{...definition,columns:['status']}});
  now+=60000;
  assert.deepEqual(await run(),{ready:0,failed:1});
  const row=await stored(scheduleId);
  assert.equal(row.status,'failed');
  assert.equal(row.result,null);
  await assert.rejects(()=>service.readResult({...owner,scheduleId}),{code:C.CONFLICT});
  await assert.rejects(()=>service.readResult({...owner,scheduleId:previous.scheduleId}),{code:C.CONFLICT});
 });

 await t.test('revoked dataset access blocks preparation and previously prepared results',async()=>{
  const command={tenantId,code:'sales',reason:'Test scheduled report authorization'};
  const enabled=await moduleService.enable({...command,expectedVersion:0});
  const sales=await reports.saveReport({...owner,name:'Leads',definition:{dataset:'leads',columns:['status'],filters:[]}});
  const {schedule:ready}=await service.createSchedule(request(sales));
  now+=60000;
  assert.deepEqual(await run(),{ready:1,failed:0});
  assert.deepEqual((await service.readResult({...owner,scheduleId:ready.scheduleId})).result.rows,[]);
  const {schedule:queued}=await service.createSchedule(request(sales));
  const retiring=await moduleService.beginRetirement({...command,expectedVersion:enabled.version,dependencyReview:true,exportReview:true});
  await moduleService.disable({...command,expectedVersion:retiring.version});
  await assert.rejects(()=>service.createSchedule(request(sales)),{code:C.ISOLATION});
  await assert.rejects(()=>service.readResult({...owner,scheduleId:ready.scheduleId}),{code:C.ISOLATION});
  now+=60000;
  assert.deepEqual(await run(),{ready:0,failed:1});
  assert.equal((await stored(queued.scheduleId)).result,null);
 });

 await t.test('each admin sees only their own work and demotion blocks previously authorized requests',async()=>{
  const admin={tenantId,actorIdentityId:other.actorIdentityId,actorRole:'admin'};
  await grantMembership({tenantId,identityId:admin.actorIdentityId,role:'admin'});
  const {schedule:ready}=await service.createSchedule({...request(),...admin});
  now+=60000;
  assert.deepEqual(await run(),{ready:1,failed:0});
  assert.equal((await service.readResult({...admin,scheduleId:ready.scheduleId})).result.rows.length,1000);
  await assert.rejects(()=>service.readResult({...owner,scheduleId:ready.scheduleId}),{code:C.NOT_FOUND});
  const {schedule:pending}=await service.createSchedule({...request(),...admin});
  await assert.rejects(()=>service.cancelSchedule({...owner,scheduleId:pending.scheduleId}),{code:C.NOT_FOUND});
  assert.deepEqual((await service.listSchedules(admin)).schedules.map(s=>s.scheduleId).sort(),[pending.scheduleId,ready.scheduleId].sort());
  await assert.rejects(()=>service.listSchedules({...owner,cursor:pending.scheduleId}),{code:C.NOT_FOUND});
  const demoted=await fixture.withAdminSession(s=>s.query("UPDATE wimblo_platform.memberships SET role='viewer',version=version+1 WHERE tenant_id=$1 AND identity_id=$2",[tenantId,admin.actorIdentityId]));
  assert.equal(demoted.rowCount,1);
  await assert.rejects(()=>service.readResult({...admin,scheduleId:ready.scheduleId}),{code:C.ISOLATION});
  await assert.rejects(()=>service.createSchedule({...request(),...admin}),{code:C.ISOLATION});
  now+=60000;
  assert.deepEqual(await run(),{ready:0,failed:1});
  const row=await stored(pending.scheduleId);
  assert.equal(row.status,'failed');
  assert.equal(row.result,null);
 });

 await t.test('a suspended global identity cannot prepare or reopen reports even with an active membership',async()=>{
  const {schedule:previous}=await service.createSchedule(request());
  now+=60000;
  assert.deepEqual(await run(),{ready:1,failed:0});
  const {schedule:pending}=await service.createSchedule(request());
  const identityStatus=status=>fixture.withAdminSession(s=>s.query('UPDATE wimblo_platform.global_identities SET status=$1 WHERE identity_id=$2',[status,owner.actorIdentityId]));
  await identityStatus('suspended');
  try{
   now+=60000;
   assert.deepEqual(await run(),{ready:0,failed:1});
   assert.equal((await stored(pending.scheduleId)).result,null);
   await assert.rejects(()=>service.readResult({...owner,scheduleId:previous.scheduleId}),{code:C.ISOLATION});
  }finally{await identityStatus('active');}
 });

 await t.test('interrupted preparation rolls back and separate worker processes retry and restart safely',async()=>{
  const {schedule:{scheduleId}}=await service.createSchedule(request());
  now+=60000;
  let staged=false;
  const interrupted=createCrmReportScheduleService({clock,moduleService,tenantPool:{
   withTenantSession:tenantPool.withTenantSession,
   withTransaction:(tenant,fn)=>tenantPool.withTransaction(tenant,async session=>{
    await fn(session);
    const {rows:[row]}=await session.query('SELECT status FROM crm_report_schedules WHERE schedule_id=$1',[scheduleId]);
    staged=row.status==='ready';
    throw new Error('Interrupted before commit');
   })
  }});
  await assert.rejects(()=>interrupted.runDue({tenantId}),/Interrupted before commit/);
  assert.equal(staged,true);
  const pending=await stored(scheduleId);
  assert.equal(pending.status,'pending');
  assert.equal(pending.result,null);
  assert.equal(pending.version,1);
  const {rows:[{runtime}]}=await query('SELECT current_user AS runtime');
  await restartWorkerTwice({fixture,base,tenantId,now,runtime});
  const retried=await stored(scheduleId);
  assert.equal(retried.version,2);
  assert.equal(retried.status,'ready');
 });

 await t.test('concurrent cancellation and due preparation finish without deadlock and only one wins',{timeout:20000},async()=>{
  for(let attempt=0;attempt<4;attempt++){
   const {schedule:{scheduleId}}=await service.createSchedule(request());
   now+=60000;
   const cancel=()=>service.cancelSchedule({...owner,scheduleId});
   const operations=attempt%2?[run(),cancel()]:[cancel(),run()];
   const settled=await Promise.allSettled(operations);
   const [work,cancellation]=attempt%2?settled:settled.reverse();
   if(work.status==='rejected')throw work.reason;
   const final=await stored(scheduleId);
   assert.equal(final.version,2);
   if(cancellation.status==='fulfilled'){
    assert.equal(cancellation.value.schedule.status,'cancelled');
    assert.deepEqual(work.value,{ready:0,failed:0});
    assert.equal(final.status,'cancelled');
    assert.equal(final.result,null);
   }else{
    assert.equal(cancellation.reason.code,C.CONFLICT);
    assert.equal(cancellation.reason.detail?.pgCode,undefined,'a PostgreSQL deadlock is not an application conflict');
    assert.deepEqual(work.value,{ready:1,failed:0});
    assert.equal(final.status,'ready');
    assert.equal(final.result.rows.length,1000);
   }
   assert.deepEqual(await run(),{ready:0,failed:0});
  }
 });

 await t.test('PostgreSQL guards terminal insertion, schedule identity, prepared output and retained history',async()=>{
  const {schedule:{scheduleId}}=await service.createSchedule(request());
  const refused=(sql,values)=>assert.rejects(()=>query(sql,values),e=>['23514','42501'].includes(e.detail?.pgCode));
  await refused(`INSERT INTO crm_report_schedules(tenant_id,schedule_id,report_id,report_version,owner_identity_id,due_at,status,created_at,updated_at,completed_at,version)
     SELECT tenant_id,gen_random_uuid(),report_id,report_version,owner_identity_id,due_at,'cancelled',created_at,updated_at,updated_at,2
     FROM crm_report_schedules WHERE schedule_id=$1`,[scheduleId]);
  const oversized={dataset:'parties',rows:Array(1001).fill({displayName:'Too many rows'}),truncated:true};
  await refused(`UPDATE crm_report_schedules SET status='ready',result=$2::jsonb,version=2,completed_at=due_at,updated_at=due_at
     WHERE schedule_id=$1`,[scheduleId,JSON.stringify(oversized)]);
  await refused("UPDATE crm_report_schedules SET owner_identity_id=$2,status='cancelled',version=2,completed_at=now() WHERE schedule_id=$1",[scheduleId,viewer.actorIdentityId]);
  now+=60000;
  assert.deepEqual(await run(),{ready:1,failed:0});
  const before=await stored(scheduleId);
  await refused(`UPDATE crm_report_schedules SET result=jsonb_set(result,'{rows}','[]'::jsonb) WHERE schedule_id=$1`,[scheduleId]);
  await refused('DELETE FROM crm_report_schedules WHERE schedule_id=$1',[scheduleId]);
  await refused('TRUNCATE crm_report_schedules');
  assert.deepEqual(await stored(scheduleId),before);
 });

 await t.test('production HTTPS routes use the authenticated owner, require CSRF and return the prepared rows',async()=>{
  const {call,loginAs}=scheduleClient(origin);
  const headers=await loginAs(accounts.desktop.owner);
  const path='/api/crm/report-schedules';
  const payload={reportId:saved.reportId,reportVersion:saved.version,dueAt:request().dueAt};
  assert.equal((await call(path,payload,{Cookie:headers.Cookie})).status,403);
  assert.equal((await call(path,{...payload,tenantId:other.tenantId},headers)).status,400);
  const [created,retried]=await Promise.all([call(path,payload,headers),call(path,payload,headers)]);
  assert.equal(retried.status,201);
  assert.deepEqual(retried.data,created.data);
  const matches=await query(`SELECT schedule_id FROM crm_report_schedules WHERE tenant_id=$1 AND owner_identity_id=$2
    AND report_id=$3 AND report_version=$4 AND due_at=$5`,[tenantId,owner.actorIdentityId,payload.reportId,payload.reportVersion,payload.dueAt]);
  assert.deepEqual(matches.rows,[{schedule_id:created.data.schedule.scheduleId}]);
  assert.equal(created.status,201);
  const {scheduleId}=created.data.schedule;
  assert.equal((await stored(scheduleId)).owner_identity_id,owner.actorIdentityId);
  const list=await call(path,null,headers);
  assert.equal(list.status,200);
  assert.ok(list.data.schedules.some(row=>row.scheduleId===scheduleId&&row.status==='pending'));
  const resultPath=path+'/'+scheduleId+'/result';
  assert.equal((await call(resultPath,null,headers)).status,409);
  now+=60000;
  assert.deepEqual(await run(),{ready:1,failed:0});
  const prepared=await call(resultPath,null,headers);
  assert.equal(prepared.status,200);
  assert.deepEqual(prepared.data.result,{...(await stored(scheduleId)).result,columns:definition.columns});
  const secondRequest={...payload,dueAt:request().dueAt};
  const next=await call(path,secondRequest,headers);
  assert.equal(next.status,201);
  const cancelled=await call(path+'/'+next.data.schedule.scheduleId+'/cancel',{},headers);
  assert.equal(cancelled.status,200);
  assert.equal(cancelled.data.schedule.status,'cancelled');
  const replay=await call(path,secondRequest,headers);
  assert.equal(replay.status,201);
  assert.deepEqual(replay.data,cancelled.data);
  now+=60000;
  assert.deepEqual(await run(),{ready:0,failed:0});
 });

 await t.test('private pages preserve every tied series run, older results and pending controls after 100 newer runs',async()=>{
  const {schedule:oldest}=await service.createSchedule(request());
  now+=60000;
  assert.deepEqual(await run(),{ready:1,failed:0});
  const {schedule:pending}=await service.createSchedule(request());
  now+=1000;
  const added=[];
  for(let i=0;i<9;i++){
   const {schedules}=await service.createSchedule({...request(),dueAt:new Date(now+86400000*(1+i*12)).toISOString(),recurrence:{frequency:'daily',count:12}});
   added.push(...schedules.map(row=>row.scheduleId));
  }
  const first=await service.listSchedules({...owner,limit:100});
  assert.equal(first.schedules.length,100);
  assert.equal(first.nextCursor,first.schedules.at(-1).scheduleId);
  assert.deepEqual(first.schedules.map(row=>row.scheduleId),added.sort().slice(0,100));
  await assert.rejects(()=>service.listSchedules({...other,cursor:first.nextCursor}),{code:C.NOT_FOUND});
  await assert.rejects(()=>service.listSchedules({...owner,cursor:'invalid'}),{code:C.INVALID});
  now+=1000;
  const {schedule:recent}=await service.createSchedule(request());
  const last=await service.listSchedules({...owner,limit:100,cursor:first.nextCursor});
  assert.equal(last.hasMore,false);
  assert.deepEqual(last.schedules.slice(0,8).map(row=>row.scheduleId),added.slice(100));
  assert.ok(!last.schedules.some(row=>row.scheduleId===recent.scheduleId));
  assert.ok(last.schedules.some(row=>row.scheduleId===oldest.scheduleId&&row.status==='ready'));
  assert.ok(last.schedules.some(row=>row.scheduleId===pending.scheduleId&&row.status==='pending'));
  assert.equal((await service.readResult({...owner,scheduleId:oldest.scheduleId})).schedule.status,'ready');
  assert.equal((await service.cancelSchedule({...owner,scheduleId:pending.scheduleId})).schedule.status,'cancelled');
 });
});

test('Core recurring schedules persist private, bounded UTC series over HTTPS',async t=>{
 const {tenantPool,accounts,origin,grantMembership}=await createProductionHarness(root,cleanup=>t.after(cleanup),{includeStaff:true});
 const owner=actor(accounts.desktop),{tenantId}=owner;
 const moduleService=createModuleService({tenantPool});
 const reports=createCrmReportingService({tenantPool,moduleService});
 const saved=await reports.saveReport({...owner,name:'Recurring people',definition});
 const {call,loginAs}=scheduleClient(origin);
 const headers=await loginAs(accounts.desktop.owner);
 const path='/api/crm/report-schedules';
 const post=(body,as=headers)=>call(path,body,as);
 const input=(dueAt,frequency,count)=>({reportId:saved.reportId,reportVersion:saved.version,dueAt,recurrence:{frequency,count}});
 const year=new Date().getUTCFullYear()+1;
 const at=monthDay=>year+'-'+monthDay+'T23:57:03.123Z';
 const monthly=input(at('01-31'),'monthly',4);
 const february=new Date(Date.UTC(year,2,0)).getUTCDate();
 const dates=[at('01-31'),at('02-'+february),at('03-31'),at('04-30')];

 const staff=await loginAs(accounts.desktop.staff);
 const other=await loginAs(accounts.mobile.owner);
 const cancel=(row,as=headers,body={})=>call(path+'/'+row.scheduleId+'/cancel-series',body,as);
 const rows=async(tenant=tenantId)=>tenantPool.withTenantSession(tenant,async session=>
  (await session.query('SELECT * FROM crm_report_schedules WHERE report_id=$1 ORDER BY due_at',[saved.reportId])).rows);
 const worker=dueAt=>createCrmReportScheduleService({tenantPool,moduleService,clock:()=>new Date(dueAt)});
 function verifySeries({schedule,schedules},frequency,dates){
  assert.deepEqual(schedule,schedules[0]);
  assert.match(schedule.seriesId,/^[0-9a-f-]{36}$/);
  assert.equal(new Set(schedules.map(row=>row.scheduleId)).size,dates.length);
  assert.deepEqual(schedules.map(row=>row.dueAt),dates);
  for(const [index,row] of schedules.entries()){
   assert.equal(row.reportId,saved.reportId);
   assert.equal(row.reportVersion,saved.version);
   assert.equal(row.seriesId,schedule.seriesId);
   assert.equal(row.seriesIndex,index+1);
   assert.equal(row.seriesCount,dates.length);
   assert.equal(row.frequency,frequency);
   assert.equal(row.status,'pending');
   assert.equal(Object.hasOwn(row,'result'),false);
  }
 }

 await t.test('invalid rules, stale versions, missing CSRF, staff and a foreign owner leave no occurrences',async()=>{
  for(const recurrence of [{frequency:'daily',count:1},{frequency:'weekly',count:13},
   {frequency:'monthly',count:2.5},{frequency:'hourly',count:3},{frequency:'weekly',count:2,ownerIdentityId:owner.actorIdentityId}]){
   assert.equal((await post({...monthly,recurrence})).status,400);
  }
  assert.equal((await post({...monthly,reportVersion:saved.version+1})).status,409);
  assert.equal((await post(monthly,{Cookie:headers.Cookie})).status,403);
  assert.equal((await post(monthly,staff)).status,403);
  assert.equal((await post(monthly,other)).status,404);
  assert.deepEqual(await rows(),[]);
 });

 const [created,retried]=await Promise.all([post(monthly),post(monthly)]);
 assert.equal(created.status,201);
 assert.equal(retried.status,201);
 assert.deepEqual(retried.data,created.data);
 verifySeries(created.data,'monthly',dates);
 const {schedule,schedules}=created.data;
 const pending=await rows();
 assert.equal(pending.length,4);
 for(const [index,row] of pending.entries()){
  assert.equal(row.owner_identity_id,owner.actorIdentityId);
  assert.equal(row.series_id,schedule.seriesId);
  assert.equal(row.series_index,index+1);
  assert.equal(row.series_count,4);
  assert.equal(row.frequency,'monthly');
  assert.equal(row.schedule_id,schedules[index].scheduleId);
  assert.equal(new Date(row.due_at).toISOString(),dates[index]);
 }

 await t.test('only the requester can list, read and cancel the series',async()=>{
  const admin={tenantId,actorRole:'admin',actorIdentityId:accounts.mobile.viewer.identityId};
  await grantMembership({tenantId,identityId:admin.actorIdentityId,role:'admin'});
  const asAdmin=worker(monthly.dueAt);
  const adminRequest={...admin,scheduleId:schedule.scheduleId};
  assert.deepEqual(await asAdmin.listSchedules(admin),{schedules:[],hasMore:false});
  await assert.rejects(()=>asAdmin.cancelSeries(adminRequest),{code:C.NOT_FOUND});
  await assert.rejects(()=>asAdmin.readResult(adminRequest),{code:C.NOT_FOUND});
  assert.deepEqual(await rows(accounts.mobile.tenantId),[]);
  assert.equal((await cancel(schedule,other)).status,404);
  assert.equal((await cancel(schedule,staff)).status,403);
  assert.equal((await cancel(schedule,{Cookie:headers.Cookie})).status,403);
  assert.equal((await cancel(schedule,headers,{seriesId:schedule.seriesId})).status,400);
  assert.deepEqual(await rows(),pending);
 });

 await t.test('overlapping rules and single runs never combine or partially insert',async()=>{
  const single={reportId:saved.reportId,reportVersion:saved.version,dueAt:at('05-03')};
  const once=await post(single);
  assert.equal(once.status,201);
  assert.equal((await cancel(once.data.schedule)).status,409);
  const before=await rows();
  assert.equal((await post(input(at('05-01'),'daily',3))).status,409);
  assert.equal((await post(input(at('01-31'),'monthly',3))).status,409);
  assert.equal((await post({...single,dueAt:dates[1]})).status,409);
  assert.deepEqual(await rows(),before);
 });

 await t.test('series cancellation preserves prepared data, skips future runs and survives retries',async()=>{
  await tenantPool.withTransaction(tenantId,s=>s.query(
   "INSERT INTO parties(tenant_id,party_id,party_type,display_name) VALUES($1,gen_random_uuid(),'person','Snapshot person')",[tenantId]));
  assert.deepEqual(await worker(dates[0]).runDue({tenantId}),{ready:1,failed:0});
  const ready=(await rows())[0];
  assert.equal(ready.status,'ready');
  assert.deepEqual(ready.result.rows,[{displayName:'Snapshot person'}]);
  const resultPath=path+'/'+schedule.scheduleId+'/result';
  assert.equal((await call(resultPath,null,other)).status,404);
  assert.equal((await call(resultPath,null,staff)).status,403);
  const cancelled=await cancel(schedules[1]);
  assert.equal(cancelled.status,200);
  assert.deepEqual(cancelled.data,{cancelledCount:3});
  const after=await rows();
  assert.deepEqual(after[0],ready);
  assert.deepEqual(after.map(row=>row.status),['ready','cancelled','cancelled','cancelled','pending']);
  assert.ok(after.slice(1,4).every(row=>row.result===null&&row.version===2));
  const repeated=await cancel(schedules[1]);
  assert.equal(repeated.status,200);
  assert.deepEqual(repeated.data,{cancelledCount:0});
  const replay=await post(monthly);
  assert.equal(replay.status,201);
  assert.deepEqual(replay.data.schedules.map(row=>row.scheduleId),schedules.map(row=>row.scheduleId));
  assert.deepEqual(replay.data.schedules.map(row=>row.status),['ready','cancelled','cancelled','cancelled']);
  assert.deepEqual(await worker(dates.at(-1)).runDue({tenantId}),{ready:0,failed:0});
  assert.deepEqual(await rows(),after);
  const prepared=await call(resultPath,null,headers);
  assert.equal(prepared.status,200);
  assert.deepEqual(prepared.data.result,{...ready.result,columns:definition.columns});
  const listed=await call(path,null,headers);
  assert.equal(listed.status,200);
  const group=listed.data.schedules.filter(row=>row.seriesId===schedule.seriesId).sort((a,b)=>a.seriesIndex-b.seriesIndex);
  assert.deepEqual(group,replay.data.schedules);
  assert.ok(group.every(row=>!Object.hasOwn(row,'result')));
 });

 let juneSeriesId;
 await t.test('daily and weekly limits include the first run and keep UTC time across month boundaries',async()=>{
  const daily=await post(input(at('06-25'),'daily',12));
  assert.equal(daily.status,201);
  juneSeriesId=daily.data.schedule.seriesId;
  verifySeries(daily.data,'daily',Array.from({length:12},(_,i)=>new Date(Date.parse(at('06-25'))+i*86400000).toISOString()));
  const weekly=await post(input(at('08-29'),'weekly',2));
  assert.equal(weekly.status,201);
  verifySeries(weekly.data,'weekly',[at('08-29'),at('09-05')]);
  assert.notEqual(weekly.data.schedule.seriesId,daily.data.schedule.seriesId);
 });

 await t.test('competing overlapping series leave exactly the complete winning group',async()=>{
  const attempts=await Promise.all([
   post(input(at('11-01'),'daily',3)),post(input(at('11-03'),'weekly',2))
  ]);
  assert.deepEqual(attempts.map(r=>r.status).sort(),[201,409]);
  const winner=attempts.find(r=>r.status===201).data;
  const stored=(await rows()).filter(row=>new Date(row.due_at).toISOString()>=at('11-01'));
  assert.deepEqual(stored.map(row=>row.schedule_id),winner.schedules.map(row=>row.scheduleId));
  assert.equal(stored.length,winner.schedule.frequency==='daily'?3:2);
  assert.ok(stored.every(row=>row.series_id===winner.schedule.seriesId));
 });

 await t.test('an edit invalidates retry, prepared result access and only due occurrences of the stale report',async()=>{
  await reports.updateReport({...owner,reportId:saved.reportId,expectedVersion:saved.version,
   name:'Edited recurring report',definition:{...definition,columns:['status']}});
  assert.equal((await post(monthly)).status,409);
  assert.equal((await call(path+'/'+schedule.scheduleId+'/result',null,headers)).status,409);
  // The isolated one-off and the first daily occurrence are due, but subsequent dates are not.
  assert.deepEqual(await worker(at('06-25')).runDue({tenantId}),{ready:0,failed:2});
  // November's race can also produce a daily series. Check the exact June series and all future runs.
  const stored=await rows(),daily=stored.filter(row=>row.series_id===juneSeriesId);
  assert.ok(stored.filter(row=>new Date(row.due_at).toISOString()>at('06-25')).every(row=>row.status==='pending'&&row.version===1));
  assert.equal(daily.length,12);
  assert.equal(daily[0].status,'failed');
  assert.equal(daily[0].result,null);
  assert.ok(daily.slice(1).every(row=>row.status==='pending'&&row.version===1));
 });
});

test('a report that keeps hitting statement_timeout cannot starve later schedules; a lost connection burns nothing',{timeout:120000},async t=>{
 const {tenantPool,accounts,database}=await createProductionHarness(root,cleanup=>t.after(cleanup));
 const owner=actor(accounts.desktop),{tenantId}=owner;
 const base=localDatabaseUrl();base.pathname='/'+database;
 const fixture=createPostgresPool({connectionString:base.toString(),max:2,acquireAttempts:1});
 t.after(()=>fixture.end());
 const moduleService=createModuleService({tenantPool});
 const reports=createCrmReportingService({tenantPool,moduleService});
 await moduleService.enable({tenantId,code:'sales',expectedVersion:0,reason:'Slow report fixture',actorIdentityId:owner.actorIdentityId});
 const leads=await reports.saveReport({...owner,name:'Slow leads',definition:{dataset:'leads',columns:['status'],filters:[]}});
 const parties=await reports.saveReport({...owner,name:'People',definition});
 let now=Date.now(),kill=false;
 const clock=()=>new Date(now);
 const timed={withTenantSession:tenantPool.withTenantSession,
  withTransaction:(tenant,fn)=>tenantPool.withTransaction(tenant,async session=>{
   await session.query("SET LOCAL statement_timeout='500ms'");
   return fn(!kill?session:{...session,query:async(sql,values)=>{
    if(!sql.includes('FROM leads'))return session.query(sql,values);
    const {rows:[{pid}]}=await session.query('SELECT pg_backend_pid() AS pid');
    await fixture.withAdminSession(s=>s.query('SELECT pg_terminate_backend($1)',[pid]));
    return session.query(sql,values);
   }});
  })};
 const service=createCrmReportScheduleService({tenantPool:timed,moduleService,clock});
 const schedule=async report=>{
  const {schedule:{scheduleId}}=await service.createSchedule({...owner,reportId:report.reportId,reportVersion:report.version,dueAt:new Date(now+60000).toISOString()});
  now+=1000;
  return scheduleId;
 };
 const slow=await schedule(leads),healthy=await schedule(parties);
 now+=120000;
 const status=async id=>(await tenantPool.withTransaction(tenantId,s=>s.query('SELECT status FROM crm_report_schedules WHERE schedule_id=$1',[id]))).rows[0].status;
 const poll=()=>service.runDue({tenantId,limit:1});

 kill=true;
 for(let attempt=0;attempt<6;attempt++)await poll().catch(error=>assert.equal(error.code,C.UNAVAILABLE));
 kill=false;
 assert.equal(await status(slow),'pending');
 assert.equal(await status(healthy),'ready');

 const next=await schedule(parties);
 now+=120000;
 let release,locked;
 const held=new Promise(resolve=>{release=resolve;});
 const taken=new Promise(resolve=>{locked=resolve;});
 const blocker=fixture.withAdminSession(async s=>{
  await s.query('BEGIN');await s.query('LOCK TABLE leads IN ACCESS EXCLUSIVE MODE');locked();
  await held;await s.query('ROLLBACK');
 });
 await taken;
 try{
  // The never-failed row goes first even though the slow one is older.
  assert.deepEqual(await poll(),{ready:1,failed:0});
  assert.equal(await status(next),'ready');
  // A lock wait, a slow database and an admin cancel all raise 57014, so it never fails a schedule.
  for(let round=0;round<6;round++){
   await assert.rejects(poll,e=>e.detail?.pgCode==='57014');
   assert.deepEqual(await poll(),{ready:0,failed:0});
   now+=15*60000;
  }
  assert.equal(await status(slow),'pending');
 }finally{release();await blocker;}
 assert.deepEqual(await poll(),{ready:1,failed:0});
 assert.equal(await status(slow),'ready');
});

// The unit fake cannot show an aborted transaction, so the report statement really fails here.
for(const [pgCode,sql] of [['22003','SELECT 2147483647::int4+1'],['22P02',"SELECT 'x'::uuid"]]){
 test('report SQL raising '+pgCode+' leaves the aborted transaction and is failed after five attempts',{timeout:120000},async t=>{
  const {tenantPool,accounts}=await createProductionHarness(root,cleanup=>t.after(cleanup));
  const owner=actor(accounts.desktop),{tenantId}=owner;
  const moduleService=createModuleService({tenantPool});
  const report=await createCrmReportingService({tenantPool,moduleService}).saveReport({...owner,name:'Broken',definition});
  let now=Date.now();
  const broken={withTenantSession:tenantPool.withTenantSession,
   withTransaction:(tenant,fn)=>tenantPool.withTransaction(tenant,session=>fn({...session,query:(text,values)=>text.includes('FROM parties')?session.query(sql):session.query(text,values)}))};
  const logged=[];
  const service=createCrmReportScheduleService({tenantPool:broken,moduleService,clock:()=>new Date(now),log:entry=>logged.push(entry)});
  const {schedule:{scheduleId}}=await service.createSchedule({...owner,reportId:report.reportId,reportVersion:report.version,dueAt:new Date(now+60000).toISOString()});
  now+=120000;
  const poll=()=>service.runDue({tenantId,limit:1});
  for(let attempt=0;attempt<4;attempt++)await assert.rejects(poll,e=>e.detail?.pgCode===pgCode);
  assert.deepEqual(await poll(),{ready:0,failed:1});
  const {rows:[row]}=await tenantPool.withTransaction(tenantId,s=>s.query('SELECT status FROM crm_report_schedules WHERE schedule_id=$1',[scheduleId]));
  assert.equal(row.status,'failed');
  assert.deepEqual(logged.map(entry=>[entry.scheduleId,entry.pgCode]),[[scheduleId,pgCode]]);
 });
}
