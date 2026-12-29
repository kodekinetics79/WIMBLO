import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import express from 'express';
import {createHomeTotals,installHomeTotalsRoutes} from '../server/production/homeTotals.js';
import {createProductionApp} from '../server/production/app.js';
import {PERSISTENCE_CODES} from '../server/persistence/index.js';
import {roleCheck} from '../server/production/recentSignIn.js';

// Home charts must be drawn from complete counts, for this organization, and only for the areas this person may read.
const tenantId=randomUUID(),identityId=randomUUID();
const auth=(role='owner')=>({tenantId,identityId,membership:{role}});

function harness({states={},memberships=[],hours=[],zone=null,now='2026-12-29T12:00:00Z'}={}){
 const sql=[],asked=[],tenants=[];
 const session={query:async(text,values)=>{sql.push({text,values});
  return {rows:text.startsWith('/*home:zone*/')?(zone===null?[]:[{zone}])
   :text.startsWith('/*home:memberships*/')?memberships:text.startsWith('/*home:volunteer-hours*/')?hours:[]};}};
 const tenantPool={withTenantSession:async(id,work)=>{tenants.push(id);return work(session);}};
 const moduleService={authorize:async({tenantId:given,code,action},used)=>{
  assert.equal(given,tenantId);assert.equal(used,session,'the module check reads in the same tenant session');
  asked.push(`${code}:${action}`);const state=states[code]??'enabled';
  return {state,allowed:state==='enabled'||(['suspended','retiring'].includes(state)&&action==='read')};}};
 const service=createHomeTotals({tenantPool,moduleService,clock:()=>new Date(now)});
 return {service,sql,asked,tenants};
}

test('memberships are counted by status over every enrollment, never a page of them',async()=>{
 const {service,sql,tenants}=harness({memberships:[{status:'active',count:'240'},{status:'lapsed',count:'7'}]});
 const result=await service.read(auth());
 assert.deepEqual(result.memberships,{active:240,grace:0,scheduled:0,lapsed:7,cancelled:0});
 const query=sql.find(row=>row.text.startsWith('/*home:memberships*/'));
 assert.doesNotMatch(query.text,/\bLIMIT\b|\bOFFSET\b/i);
 assert.match(query.text,/DISTINCT ON \(enrollment_id\)/,'only the latest term of each enrollment counts');
 assert.match(query.text,/tenant_id=\$1/);assert.deepEqual(query.values,[tenantId]);
 assert.match(query.text,/wimblo_crm_party_group/,'a membership followed by a later one of the same plan is not counted as lapsed');
 assert.deepEqual(tenants,[tenantId]);
});

test('approved volunteer hours are summed for each of the last twelve months, with the hours still waiting',async()=>{
 const {service,sql}=harness({zone:'America/New_York',hours:[
  {month:'2025-12',approved:'6000',pending:'0',records:'9'},
  {month:'2026-01',approved:'120',pending:'0',records:'1'},
  {month:'2026-11',approved:'0',pending:'90',records:'1'},
  {month:'2026-12',approved:'45',pending:'30',records:'2'}]});
 const {volunteerHours}=await service.read(auth());
 assert.equal(volunteerHours.months.length,12);
 assert.deepEqual([volunteerHours.months[0],volunteerHours.months.at(-1)],[{month:'2026-01',approvedMinutes:120},{month:'2026-12',approvedMinutes:45}]);
 assert.equal(volunteerHours.months[5].approvedMinutes,0);
 assert.equal(volunteerHours.pendingMinutes,120);
 assert.equal(volunteerHours.hasRecords,true);
 const query=sql.find(row=>row.text.startsWith('/*home:volunteer-hours*/'));
 assert.doesNotMatch(query.text,/\bLIMIT\b|\bOFFSET\b/i);
 assert.match(query.text,/DISTINCT ON \(opportunity_id,shift_id,signup_id\)/,'only the latest decision on each signup counts');
 assert.match(query.text,/version DESC/);
 assert.deepEqual(query.values,[tenantId,'America/New_York'],'months follow the workspace time zone');
});

test('the current month follows the workspace time zone, and a bad or missing zone falls back to UTC',async()=>{
 const late={now:'2027-01-01T03:00:00Z'};
 const york=await harness({...late,zone:'America/New_York'}).service.read(auth());
 assert.equal(york.volunteerHours.months.at(-1).month,'2026-12');
 for(const zone of [null,'Nowhere/Atlantis']){
  const {service,sql}=harness({...late,zone});
  const result=await service.read(auth());
  assert.equal(result.volunteerHours.months.at(-1).month,'2027-01');
  assert.equal(sql.find(row=>row.text.startsWith('/*home:volunteer-hours*/')).values[1],'UTC');
 }
});

test('no hour records at all is not the same as none approved lately',async()=>{
 assert.equal((await harness().service.read(auth())).volunteerHours.hasRecords,false);
 const old=await harness({hours:[{month:'2020-01',approved:'60',pending:'0',records:'1'}]}).service.read(auth());
 assert.equal(old.volunteerHours.hasRecords,true);
 assert.ok(old.volunteerHours.months.every(row=>row.approvedMinutes===0));
});

test('an area that is off returns nothing for it and is not queried',async()=>{
 for(const [module,key,marker] of [['membership','memberships','/*home:memberships*/'],['volunteer','volunteerHours','/*home:volunteer-hours*/']]){
  const {service,sql}=harness({states:{[module]:'disabled'}});
  assert.equal((await service.read(auth()))[key],null,module);
  assert.ok(!sql.some(row=>row.text.startsWith(marker)),module);
 }
 const closed=harness({states:{core:'disabled'}});
 assert.deepEqual(await closed.service.read(auth()),{memberships:null,volunteerHours:null});
 assert.equal(closed.sql.length,0);
});

test('a paused module keeps membership readable, and keeps volunteer hours closed as their own screen does',async()=>{
 const result=await harness({states:{membership:'suspended',volunteer:'suspended'}}).service.read(auth());
 assert.notEqual(result.memberships,null);
 assert.equal(result.volunteerHours,null);
});

test('viewers and event helpers are refused before anything is read',async()=>{
 for(const role of ['viewer','helper','member',null]){
  const {service,sql,tenants}=harness();
  await assert.rejects(()=>service.read(auth(role)),{code:PERSISTENCE_CODES.ISOLATION},String(role));
  assert.equal(sql.length+tenants.length,0);
 }
});

async function web(t,{service,recent=true,functionControls}){
 const app=express(),gate=name=>(req,res,next)=>{if(req.headers['x-deny']===name)return res.status(401).json({gate:name});next();};
 const session=(req,res,next)=>{req.productionSession=auth(req.headers['x-role']??'owner');next();};
 installHomeTotalsRoutes(app,{service,functionControls,
  requireTenantSession:[gate('session'),session],
  requireRecentAuthentication:(req,res,next)=>recent?next():res.status(403).json({gate:'recent'})});
 app.use((error,req,res,next)=>res.status(error.code===PERSISTENCE_CODES.INVALID?400:403).json({code:error.code}));
 const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
 t.after(()=>new Promise(resolve=>server.close(resolve)));
 return (path,headers={})=>fetch(`http://127.0.0.1:${server.address().port}${path}`,{headers});
}

test('the route answers a signed-in owner, admin or staff member and nobody else',async t=>{
 const calls=[],get=await web(t,{service:{read:async given=>{calls.push(given.membership.role);return {memberships:null,volunteerHours:null};}}});
 for(const role of ['owner','admin','staff']){
  const res=await get('/api/home/totals',{'x-role':role});
  assert.equal(res.status,200,role);assert.match(res.headers.get('cache-control'),/no-store/);
 }
 assert.equal((await get('/api/home/totals',{'x-role':'viewer'})).status,403);
 assert.equal((await get('/api/home/totals',{'x-deny':'session'})).status,401);
 assert.equal((await get('/api/home/totals?tenantId='+randomUUID())).status,400,'nothing about the answer can be asked for');
 assert.deepEqual(calls,['owner','admin','staff']);
});

test('a chart whose function is switched off is left out, and a read-only one stays',async t=>{
 const full={memberships:{active:2},volunteerHours:{months:[]}};
 let saved={};
 const get=await web(t,{service:{read:async()=>({...full})},functionControls:{modes:async given=>{assert.equal(given,tenantId);return saved;}}});
 const totals=async()=>(await get('/api/home/totals')).json();
 assert.deepEqual(await totals(),full);
 saved={'membership.memberships':'read_only','volunteer.hours':'read_only'};
 assert.deepEqual(await totals(),full);
 saved={'membership.memberships':'off'};
 assert.deepEqual(await totals(),{...full,memberships:null});
 saved={'volunteer.hours':'off'};
 assert.deepEqual(await totals(),{...full,volunteerHours:null});
});

test('an old sign-in is asked to sign in again',async t=>{
 let read=false;
 const get=await web(t,{recent:false,service:{read:async()=>{read=true;}}});
 assert.deepEqual(await (await get('/api/home/totals')).json(),{gate:'recent'});
 assert.equal(read,false);
});

test('the production app mounts the route',()=>{
 const config={processRole:'web',appOrigin:'https://crm.example.test',cookieName:'wimblo_session',mfaEncryptionKey:'11'.repeat(32),sessionSecret:'s'.repeat(40),
  network:{trustedProxyCidrs:['127.0.0.1/32']},limits:{dbPoolMax:4,jobConcurrency:2,jobLeaseMs:30_000},publicMetadata:()=>({mode:'saas',processRole:'web'})};
 const never=()=>assert.fail('Building the routes must not need a database.');
 const pool=()=>({healthy:never,withAdminSession:never,withTenantSession:never,withTransaction:never,end:never});
 const app=createProductionApp({config,controlPool:pool(),tenantPool:pool()});
 const route=app.router.stack.find(layer=>layer.route?.path==='/api/home/totals')?.route;
 assert.ok(route,'GET /api/home/totals is mounted');
 assert.deepEqual(Object.keys(route.methods),['get']);
 assert.ok(route.stack.some(({handle})=>handle.roleCheck),'the role is checked on the route as well');
});
