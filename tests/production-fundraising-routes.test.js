import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {installFundraisingRoutes,fundraisingGuards} from '../server/production/fundraisingRoutes.js';
import {createFundraisingRepository} from '../server/production/fundraisingRepository.js';
import {createFundraisingService} from '../server/production/fundraisingService.js';
import {requireModule} from '../server/production/moduleService.js';
import {PersistenceError,PERSISTENCE_CODES,persistenceFail} from '../server/persistence/index.js';

const tenantId=randomUUID(),identityId=randomUUID();
const id1=randomUUID(),id2=randomUUID(),partyId=randomUUID(),giftId=randomUUID(),campaignId=randomUUID(),designationId=randomUUID(),pledgeId=randomUUID();
const pass=(req,res,next)=>next();
const refuse=(req,res)=>res.status(403).json({error:'refused',code:'MIDDLEWARE_REFUSED'});
const session=(role='staff')=>(req,res,next)=>{req.productionSession={tenantId,identityId,membership:{role}};next();};

// A module service double: state per pack, with the real capability rule (suspended and retiring keep read and export).
const modulesFor=(states={})=>{
  const calls=[];
  return {calls,authorize:async({tenantId:tenant,code,action})=>{
    calls.push({tenant,code,action});
    const state=states[code]??'enabled',allowed=state==='enabled'||(['suspended','retiring'].includes(state)&&['read','export'].includes(action));
    return {allowed,state,code,action};
  }};
};
const SERVICE_METHODS=['getSettings','updateSettings','listCampaigns','createCampaign','updateCampaign','listDesignations','createDesignation','updateDesignation','listGifts','getGift','createGift','correctGift','voidGift','refundGift','acknowledgeGift','assignGiftFiscalYear','listPledges','getPledge','createPledge','createHistoricalPledge','updatePledge','getDonorSummary','givingSummary'];
function stubService(){
  const calls=[],service=Object.fromEntries(SERVICE_METHODS.map(name=>[name,async input=>{calls.push([name,input]);return name==='createGift'?{gift:{giftId},created:input.idempotencyKey!=='replay'}:{name};}]));
  return {calls,service};
}

function buildApp({service,role='staff',csrf=pass,recent=pass,states={},receiptInstaller=null,modules=modulesFor(states)}={}){
  const app=express();
  app.locals.moduleService=modules;
  app.use(express.json({limit:'64kb',strict:true,type:'application/json'}));
  installFundraisingRoutes(app,{fundraisingService:service,requireTenantSession:session(role),requireCsrf:csrf,requireRecentAuthentication:recent,requireModule,receiptInstaller});
  app.use((error,req,res,next)=>{
    if(res.headersSent)return next(error);
    const status=error.status||500;
    res.status(status).json(status>=500?{error:'Internal service error.',code:'INTERNAL_ERROR'}:{error:'Request was refused.',code:error.code?'REQUEST_REFUSED':'REQUEST_REFUSED',reason:error.code});
  });
  return {app,modules};
}
async function request(app,path,{method='GET',body,headers={}}={}){
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');
  try{
    const response=await fetch(`http://127.0.0.1:${server.address().port}/api/fundraising${path}`,{method,headers:{'Content-Type':'application/json',...headers},body:body===undefined?undefined:JSON.stringify(body)});
    const text=await response.text();let json=null;try{json=JSON.parse(text);}catch{/* non-JSON body */}
    return {status:response.status,json,headers:response.headers};
  }finally{await new Promise(resolve=>server.close(resolve));}
}

const giftBody={partyId,giftDate:'2026-06-01',amountCents:10000,currency:'USD',giftType:'cash',paymentMethod:'check',allocations:[{designationId,amountCents:10000}]};
// [method, path, body, minimum role, route is a write]
const ROUTES=[
  ['GET','/settings',undefined,'viewer'],['PUT','/settings',{baseCurrency:'USD',fiscalYearStartMonth:7,acknowledgementTaskEnabled:false},'admin'],
  ['GET','/campaigns',undefined,'viewer'],['POST','/campaigns',{name:'Spring',campaignType:'annual',goalCents:100,startDate:'2026-03-01'},'staff'],
  ['PATCH',`/campaigns/${campaignId}`,{expectedVersion:1,name:'Spring 2'},'staff'],
  ['GET','/designations',undefined,'viewer'],['POST','/designations',{name:'General'},'staff'],['PATCH',`/designations/${designationId}`,{expectedVersion:1,name:'General 2'},'staff'],
  ['GET','/gifts',undefined,'viewer'],['GET',`/gifts/${giftId}`,undefined,'viewer'],['POST','/gifts',giftBody,'staff',{'Idempotency-Key':'key-1'}],
  ['POST',`/gifts/${giftId}/corrections`,{expectedVersion:1,reason:'fix',giftDate:'2026-06-02'},'staff'],
  ['POST',`/gifts/${giftId}/void`,{expectedVersion:1,reason:'duplicate'},'staff'],
  ['POST',`/gifts/${giftId}/refund`,{expectedVersion:1,reason:'donor request',refundDate:'2026-06-10'},'admin'],
  ['POST',`/gifts/${giftId}/acknowledgement`,{expectedVersion:1,acknowledgedOn:'2026-06-10',channel:'email'},'staff'],
  ['POST',`/gifts/${giftId}/fiscal-assignment`,{expectedVersion:1,fiscalStartYear:2027,reason:'Board-approved reporting reassignment'},'admin'],
  ['GET','/pledges',undefined,'viewer'],['POST','/pledges',{partyId,name:'Annual',amountCents:1000,startDate:'2026-01-31',installments:4,frequency:'monthly'},'staff'],
  ['POST','/pledge-imports',{partyId,name:'Imported pledge',amountCents:1000,startDate:'2024-01-31',installments:4,frequency:'quarterly',designationId,externalRef:'LEGACY-1',importSourceSha256:'a'.repeat(64)},'admin'],
  ['GET',`/pledges/${pledgeId}?asOf=2026-06-15`,undefined,'viewer'],['PATCH',`/pledges/${pledgeId}`,{expectedVersion:1,amountCents:2000},'staff'],
  ['GET',`/parties/${partyId}/summary?asOf=2026-06-15`,undefined,'viewer'],['GET','/summary?groupBy=campaign','','viewer']
].map(([method,path,body,role,headers={}])=>({method,path,body:body===''?undefined:body,role,headers,write:method!=='GET'}));
const call=(app,route,over={})=>request(app,route.path,{method:route.method,body:route.body,headers:{...route.headers,...over.headers}});

test('a disabled fundraising pack refuses every route with MODULE_UNAVAILABLE and never reaches the service',async()=>{
  const {calls,service}=stubService(),{app}=buildApp({service,states:{fundraising:'disabled'}});
  for(const route of ROUTES){
    const response=await call(app,route);
    assert.equal(response.status,403,`${route.method} ${route.path}`);assert.equal(response.json.code,'MODULE_UNAVAILABLE');assert.equal(response.json.module,'fundraising');
  }
  assert.equal(calls.length,0);
});

test('a suspended or retiring pack keeps reads working and refuses writes',async()=>{
  for(const state of ['suspended','retiring']){
    const {calls,service}=stubService(),{app}=buildApp({service,role:'owner',states:{fundraising:state}});
    for(const route of ROUTES){
      const response=await call(app,route);
      if(route.write){assert.equal(response.status,403,`${state} ${route.method} ${route.path}`);assert.equal(response.json.code,'MODULE_UNAVAILABLE');}
      else assert.equal(response.status,200,`${state} ${route.method} ${route.path}`);
    }
    assert.ok(calls.length>0&&calls.every(([name])=>!['createGift','updateSettings'].includes(name)));
  }
});

test('the core pack is enforced by the service on every call even when the fundraising pack is enabled',async()=>{
  const modules=modulesFor({core:'disabled'}),f=buildSystem({modules});
  const response=await request(f.app,'/gifts');
  assert.equal(response.status,403);assert.deepEqual(modules.calls.map(call=>call.code),['fundraising','fundraising','core'],'route guard, then the service checks both packs');
});

test('viewers read but never write, and staff cannot refund or change settings',async()=>{
  const {calls,service}=stubService();
  for(const route of ROUTES){
    const viewer=await call(buildApp({service,role:'viewer'}).app,route);
    if(route.write)assert.equal(viewer.status,403,`viewer ${route.method} ${route.path}`);else assert.equal(viewer.status,200,`viewer ${route.method} ${route.path}`);
    const staff=await call(buildApp({service,role:'staff'}).app,route);
    if(route.role==='admin')assert.equal(staff.status,403,`staff ${route.method} ${route.path}`);else assert.ok([200,201].includes(staff.status),`staff ${route.method} ${route.path} ${staff.status}`);
    for(const role of ['owner','admin']){const status=(await call(buildApp({service,role}).app,route)).status;assert.ok([200,201].includes(status),`${role} ${route.method} ${route.path} ${status}`);}
    const guest=await call(buildApp({service,role:'guest'}).app,route);assert.equal(guest.status,403,`guest ${route.method} ${route.path}`);
  }
  assert.ok(calls.every(([,input])=>['owner','admin','staff','viewer'].includes(input.actorRole)));
});

test('writes need CSRF and recent authentication, reads do not',async()=>{
  const {calls,service}=stubService();
  for(const [label,options] of [['csrf',{csrf:refuse}],['recent authentication',{recent:refuse}]]){
    const {app}=buildApp({service,role:'owner',...options});
    for(const route of ROUTES){
      const response=await call(app,route);
      if(route.write){assert.equal(response.status,403,`${label} ${route.method} ${route.path}`);assert.equal(response.json.code,'MIDDLEWARE_REFUSED');}
      else assert.equal(response.status,200,`${label} ${route.method} ${route.path}`);
    }
  }
  assert.ok(!calls.some(([name])=>['createGift','updateSettings','refundGift'].includes(name)));
});

test('write bodies are strict: unknown keys, wrong types and a client-supplied actor are all 400',async()=>{
  const {calls,service}=stubService(),{app}=buildApp({service,role:'owner'});
  for(const route of ROUTES.filter(item=>item.write)){
    const unknown=await request(app,route.path,{method:route.method,body:{...route.body,bogus:1},headers:route.headers});
    assert.equal(unknown.status,400,`unknown key ${route.method} ${route.path}`);
    for(const forged of ['actorIdentityId','tenantId','actorRole']){
      const response=await request(app,route.path,{method:route.method,body:{...route.body,[forged]:randomUUID()},headers:route.headers});
      assert.equal(response.status,400,`${forged} on ${route.method} ${route.path}`);
    }
    assert.equal((await request(app,route.path,{method:route.method,headers:route.headers})).status,400,`empty body ${route.method} ${route.path}`);
  }
  assert.equal(calls.length,0);
  const bad=[['/gifts',{...giftBody,amountCents:'100'}],['/gifts',{...giftBody,amountCents:1.5}],['/gifts',{...giftBody,giftType:'barter'}],['/gifts',{...giftBody,allocations:[]}],
    ['/gifts',{...giftBody,allocations:[{designationId,amountCents:10000,extra:true}]}],['/gifts',{...giftBody,partyId:'nope'}],['/gifts',{...giftBody,giftDate:'06/01/2026'}],
    [`/gifts/${giftId}/void`,{expectedVersion:0,reason:'x'}],[`/gifts/${giftId}/void`,{expectedVersion:1}],[`/gifts/${giftId}/refund`,{expectedVersion:1,reason:'x'}],
    [`/gifts/${giftId}/acknowledgement`,{expectedVersion:1,acknowledgedOn:'2026-06-10',channel:'telepathy'}],['/settings',{baseCurrency:'USD',fiscalYearStartMonth:13,acknowledgementTaskEnabled:false}],
    ['/settings',{baseCurrency:'USD',fiscalYearStartMonth:7,acknowledgementTaskEnabled:'yes'}],[`/pledges/${pledgeId}`,{expectedVersion:1,partyId:randomUUID()}],['/pledge-imports',{partyId,name:'Bad source',amountCents:1000,startDate:'2024-01-31',installments:4,frequency:'quarterly',externalRef:'LEGACY-2',importSourceSha256:'not-a-digest'}]];
  for(const [path,body] of bad)assert.equal((await request(app,path,{method:path.startsWith('/pledges')?'PATCH':path==='/settings'?'PUT':'POST',body,headers:{'Idempotency-Key':'k'}})).status,400,`${path} ${JSON.stringify(body).slice(0,60)}`);
  assert.equal((await request(app,'/gifts/not-a-uuid')).status,400);
  assert.equal(calls.length,0);
});

test('a part refund body reaches the service with its amount, remaining allocations and request id',async()=>{
  const {calls,service}=stubService(),{app}=buildApp({service,role:'admin'});
  const body={expectedVersion:1,reason:'part back',refundDate:'2026-06-10',requestId:randomUUID(),amountCents:100,allocations:[{designationId,amountCents:9900}]};
  assert.equal((await request(app,`/gifts/${giftId}/refund`,{method:'POST',body})).status,200);
  for(const [key,value] of Object.entries(body))assert.deepEqual(calls[0][1][key],value,key);
  for(const bad of [{amountCents:1.5},{amountCents:'100'},{requestId:'nope'},{allocations:[]}])assert.equal((await request(app,`/gifts/${giftId}/refund`,{method:'POST',body:{...body,...bad}})).status,400,JSON.stringify(bad));
  assert.equal(calls.length,1);
});

test('POST /gifts requires an Idempotency-Key and answers 201 for a new gift and 200 for a replay',async()=>{
  const {calls,service}=stubService(),{app}=buildApp({service});
  assert.equal((await request(app,'/gifts',{method:'POST',body:giftBody})).status,400);
  assert.equal((await request(app,'/gifts',{method:'POST',body:giftBody,headers:{'Idempotency-Key':'   '}})).status,400);
  assert.equal((await request(app,'/gifts',{method:'POST',body:giftBody,headers:{'Idempotency-Key':'k'.repeat(201)}})).status,400);
  // The key of an online donation's gift is the server's alone: an ordinary gift under it would hide the donation.
  assert.equal((await request(app,'/gifts',{method:'POST',body:giftBody,headers:{'Idempotency-Key':'online:cs_test_1'}})).status,400);
  assert.equal(calls.length,0);
  const created=await request(app,'/gifts',{method:'POST',body:giftBody,headers:{'Idempotency-Key':'  key-1 '}});
  assert.equal(created.status,201);assert.deepEqual(created.json,{gift:{giftId}});
  const replay=await request(app,'/gifts',{method:'POST',body:giftBody,headers:{'Idempotency-Key':'replay'}});
  assert.equal(replay.status,200);assert.deepEqual(replay.json,{gift:{giftId}});
  assert.equal(calls[0][1].idempotencyKey,'key-1');
});

test('the actor and tenant come from the session, never the body, and params and filters reach the service',async()=>{
  const {calls,service}=stubService(),{app}=buildApp({service,role:'staff'});
  await request(app,'/gifts',{method:'POST',body:giftBody,headers:{'Idempotency-Key':'k1'}});
  await request(app,`/gifts/${giftId}/void`,{method:'POST',body:{expectedVersion:3,reason:'duplicate'}});
  await request(app,`/gifts?partyId=${partyId}&campaignId=${campaignId}&status=posted&from=2026-01-01&to=2026-12-31&limit=25&cursor=abc`);
  await request(app,`/pledges/${pledgeId}?asOf=2026-06-15`);
  await request(app,`/parties/${partyId}/summary?asOf=2026-06-15`);
  await request(app,'/summary?groupBy=fiscal_year&from=2026-01-01&to=2026-12-31&includeFees=true');
  for(const [,input] of calls){assert.equal(input.tenantId,tenantId);assert.equal(input.actorIdentityId,identityId);assert.equal(input.actorRole,'staff');}
  const byName=Object.fromEntries(calls.map(([name,input])=>[name,input]));
  assert.equal(byName.createGift.partyId,partyId);assert.equal(byName.voidGift.giftId,giftId);assert.equal(byName.voidGift.expectedVersion,3);
  assert.deepEqual({...byName.listGifts},{...byName.listGifts,partyId,campaignId,status:'posted',from:'2026-01-01',to:'2026-12-31',limit:25,cursor:'abc'});
  assert.equal(byName.getPledge.pledgeId,pledgeId);assert.equal(byName.getPledge.asOf,'2026-06-15');
  assert.equal(byName.getDonorSummary.partyId,partyId);assert.equal(byName.getDonorSummary.asOf,'2026-06-15');
  assert.equal(byName.givingSummary.groupBy,'fiscal_year');assert.equal(byName.givingSummary.includeFees,true);assert.equal(byName.givingSummary.from,'2026-01-01');
});

test('query strings are validated: limits, enums, dates and group-by',async()=>{
  const {calls,service}=stubService(),{app}=buildApp({service,role:'viewer'});
  for(const path of ['/gifts?limit=0','/gifts?limit=101','/gifts?limit=abc','/gifts?limit=1.5','/gifts?status=archived','/gifts?from=2026-13-01','/gifts?partyId=nope','/gifts?bogus=1','/campaigns?limit=500','/campaigns?status=bogus',
    '/designations?offset=-1','/pledges?status=bogus','/pledges/'+pledgeId+'?asOf=soon','/pledges?asOf=2026-02-30',`/parties/${partyId}/summary?asOf=yesterday`,'/summary','/summary?groupBy=region','/summary?groupBy=campaign&includeFees=maybe','/summary?groupBy=campaign&from=nope'])
    assert.equal((await request(app,path)).status,400,path);
  assert.equal(calls.length,0);
  for(const path of ['/gifts?limit=100','/gifts?limit=1','/campaigns?limit=100&offset=0','/pledges?status=active&partyId='+partyId,'/summary?groupBy=month','/summary?groupBy=designation&includeFees=false'])assert.equal((await request(app,path)).status,200,path);
});

test('service errors map to their HTTP statuses and nothing internal leaks',async()=>{
  const failing=code=>({...stubService().service,getGift:async()=>{throw new PersistenceError(code,'internal detail select * from secrets');}});
  for(const [code,status] of [[PERSISTENCE_CODES.NOT_FOUND,404],[PERSISTENCE_CODES.CONFLICT,409],[PERSISTENCE_CODES.INVALID,400],[PERSISTENCE_CODES.ISOLATION,403]]){
    const response=await request(buildApp({service:failing(code)}).app,`/gifts/${giftId}`);
    assert.equal(response.status,status);assert.ok(!JSON.stringify(response.json).includes('secrets'));
  }
  const crash=await request(buildApp({service:{...stubService().service,getGift:async()=>{throw new Error('boom secrets');}}}).app,`/gifts/${giftId}`);
  assert.equal(crash.status,500);assert.ok(!JSON.stringify(crash.json).includes('secrets'));
});

test('fundraisingGuards returns the same ordered chains the core routes use, and a receipt installer can plug into the router',async()=>{
  const order=[],trace=name=>(req,res,next)=>{order.push(name);next();};
  const guards=fundraisingGuards({requireTenantSession:(req,res,next)=>{order.push('session');session('staff')(req,res,next);},requireCsrf:trace('csrf'),requireRecentAuthentication:trace('recent'),
    requireModule:(code,action)=>{order.push(`module:${code}:${action}`);return trace(`module-run:${action}`);}});
  assert.ok(Array.isArray(guards.read)&&guards.read.length===3&&guards.read.every(item=>typeof item==='function'));
  const writeChain=guards.write(['owner','admin']);assert.ok(Array.isArray(writeChain)&&writeChain.length===5);
  assert.deepEqual(order.filter(item=>item.startsWith('module:')),['module:fundraising:read','module:fundraising:write'],'module guards are built for fundraising read and write');
  assert.throws(()=>fundraisingGuards({}),TypeError);
  const exportChain=guards.export(['owner','admin']);assert.ok(Array.isArray(exportChain)&&exportChain.length===5);
  assert.equal(order.at(-1),'module:fundraising:export','an export asks for the export capability, which a suspended pack keeps');
  assert.throws(()=>guards.export([]),TypeError);

  const {calls,service}=stubService(),seen=[];
  const installer=(router,context)=>{
    seen.push([typeof router.get,Object.keys(context)]);
    router.get('/receipts',...context.guards.read,(req,res)=>res.json({receipts:[]}));
    router.post('/receipts/:id/void',...context.guards.write(['owner','admin']),(req,res)=>res.json({ok:true,actor:req.productionSession.identityId}));
  };
  const staff=buildApp({service,role:'staff',receiptInstaller:installer}).app;
  assert.deepEqual(seen,[['function',['guards']]]);
  assert.equal((await request(staff,'/receipts')).status,200);
  assert.equal((await request(staff,'/receipts/'+id1+'/void',{method:'POST',body:{}})).status,403,'staff is below the owner/admin chain');
  assert.equal((await request(buildApp({service,role:'owner',receiptInstaller:installer}).app,'/receipts/'+id1+'/void',{method:'POST',body:{}})).status,200);
  assert.equal((await request(buildApp({service,role:'owner',receiptInstaller:installer,csrf:refuse}).app,'/receipts/'+id1+'/void',{method:'POST',body:{}})).status,403,'installer routes inherit CSRF');
  const disabled=buildApp({service,role:'owner',receiptInstaller:installer,states:{fundraising:'disabled'}}).app;
  assert.equal((await request(disabled,'/receipts')).json.code,'MODULE_UNAVAILABLE');assert.equal((await request(disabled,'/receipts/'+id1+'/void',{method:'POST',body:{}})).json.code,'MODULE_UNAVAILABLE');
  const suspended=buildApp({service,role:'owner',receiptInstaller:installer,states:{fundraising:'suspended'}}).app;
  assert.equal((await request(suspended,'/receipts')).status,200);assert.equal((await request(suspended,'/receipts/'+id1+'/void',{method:'POST',body:{}})).status,403);
  assert.equal(calls.length,0);
});

test('route installation validates its dependencies',()=>{
  const {service}=stubService(),deps={fundraisingService:service,requireTenantSession:pass,requireCsrf:pass,requireRecentAuthentication:pass,requireModule};
  assert.throws(()=>installFundraisingRoutes(null,deps),TypeError);
  assert.throws(()=>installFundraisingRoutes(express(),{...deps,fundraisingService:null}),TypeError);
  for(const name of ['requireTenantSession','requireCsrf','requireRecentAuthentication','requireModule'])assert.throws(()=>installFundraisingRoutes(express(),{...deps,[name]:undefined}),TypeError,name);
  assert.doesNotThrow(()=>installFundraisingRoutes(express(),deps));
});

// ---- full stack over a scripted pool: every statement names the tenant ------

function buildSystem({role='staff',modules=modulesFor()}={}){
  const calls=[],settings={base_currency:'USD',fiscal_year_start_month:7,acknowledgement_task_enabled:false,version:1,created_at:'2026-06-15T12:00:00.000Z',updated_at:'2026-06-15T12:00:00.000Z'};
  const gift={gift_id:giftId,party_id:partyId,gift_date:'2026-06-01',amount_cents:'10000',currency:'USD',gift_type:'cash',payment_method:'check',gift_kind:'one_time',status:'posted',status_reason:null,
    refund_date:null,campaign_id:null,pledge_id:null,external_ref:null,notes:null,acknowledged_on:null,acknowledgement_channel:null,acknowledgement_notes:null,recorded_by_identity_id:identityId,version:1,created_at:'2026-06-15T12:00:00.000Z',updated_at:'2026-06-15T12:00:00.000Z'};
  const answers=[
    ['membership:active',[{active:true}]],['fr-settings:share',[settings]],['fr-settings:get',[settings]],['fr-gift:idempotent',[]],['fr-party:exists',[{ok:1}]],['fr-designation:usable',[{designation_id:designationId,status:'active'}]],
    ['fr-gift:insert',[gift]],['fr-allocation:insert',[]],['fr-event:insert',[]],['fr-gift:allocations',[{gift_id:giftId,designation_id:designationId,amount_cents:'10000',currency:'USD'}]],['fr-gift:active-receipts',[]],['fr-fiscal:latest',[]],
    ['fr-gift:list',[gift]],['fr-gift:get',[gift]],['fr-gift:events',[]],['fr-gift:receipts',[]],['fr-gift:adjustments',[]],['fr-adjustment:insert',[{adjustment_id:randomUUID(),gift_id:giftId,kind:'void',effective_date:'2026-06-15',amount_cents:'10000',before_facts:{},after_facts:{},reason:'duplicate',actor_identity_id:identityId,created_at:'2026-06-15T12:00:00.000Z'}]],['fr-pledge:open',[]],
    ['fr-summary:donor',[{lifetime_cents:'0',gift_count:0,first_gift_date:null,last_gift_date:null,largest_gift_cents:'0',current_cents:'0',previous_cents:'0'}]],
    ['fr-gift:lock',[gift]],['fr-receipt:issued',[]],['fr-annual-receipt:issued',[]],['fr-workspace:zone',[]],['fr-gift:status',[{...gift,status:'voided',status_reason:'duplicate',version:2}]]
  ];
  const session={async query(sql,values=[]){
    const text=String(sql).trim();calls.push({sql:text,values});
    if(['BEGIN','COMMIT','ROLLBACK'].includes(text)||text.includes('/*fr-constraints:immediate*/'))return {rows:[],rowCount:0};
    const hit=answers.find(([marker])=>text.includes(`/*${marker}*/`));
    if(!hit)throw new Error(`Unexpected query ${text.slice(0,100)}`);
    return {rows:hit[1],rowCount:hit[1].length};
  }};
  const pool={async withTenantSession(tenant,fn){assert.equal(tenant,tenantId);return fn(session);},async withTransaction(tenant,fn){assert.equal(tenant,tenantId);await session.query('BEGIN');try{const result=await fn(session);await session.query('COMMIT');return result;}catch(error){await session.query('ROLLBACK');throw error;}}};
  const service=createFundraisingService({repository:createFundraisingRepository({tenantPool:pool,clock:()=>new Date('2026-06-15T12:00:00.000Z')}),moduleService:modules});
  return {...buildApp({service,role,modules}),calls};
}

test('through the real service and repository, every SQL statement names the tenant and binds it first',async()=>{
  const {app,calls}=buildSystem({role:'owner'});
  const created=await request(app,'/gifts',{method:'POST',body:giftBody,headers:{'Idempotency-Key':'key-1'}});
  assert.equal(created.status,201,JSON.stringify(created.json));assert.equal(created.json.gift.giftId,giftId);assert.equal(created.json.gift.amountCents,10000);
  assert.equal((await request(app,`/gifts?status=posted&partyId=${partyId}`)).status,200);
  assert.equal((await request(app,`/gifts/${giftId}`)).status,200);
  assert.equal((await request(app,`/gifts/${giftId}/void`,{method:'POST',body:{expectedVersion:1,reason:'duplicate'}})).status,200);
  assert.equal((await request(app,`/parties/${partyId}/summary?asOf=2026-06-15`)).status,200);
  assert.equal((await request(app,'/settings')).status,200);
  assert.ok(calls.length>15);
  for(const entry of calls){
    if(['BEGIN','COMMIT','ROLLBACK'].includes(entry.sql)||entry.sql.includes('/*fr-constraints:immediate*/'))continue;
    assert.match(entry.sql,/tenant_id/,entry.sql.slice(0,90));assert.equal(entry.values[0],tenantId,`tenant is the first bind of ${entry.sql.slice(0,60)}`);
  }
});

test('a viewer session over the real service cannot create a gift and nothing is written',async()=>{
  const {app,calls}=buildSystem({role:'viewer'});
  const response=await request(app,'/gifts',{method:'POST',body:giftBody,headers:{'Idempotency-Key':'key-1'}});
  assert.equal(response.status,403);assert.equal(calls.length,0);
});

// ---- application wiring --------------------------------------------------------

const appConfig=()=>({processRole:'web',appOrigin:'https://crm.example.test',cookieName:'wimblo_session',mfaEncryptionKey:'11'.repeat(32),sessionSecret:'s'.repeat(40),network:{trustedProxyCidrs:['127.0.0.1/32']},publicMetadata:()=>({mode:'saas',processRole:'web'})});
const emptyPool=()=>({healthy:async()=>true,withAdminSession:async fn=>fn({query:async()=>({rows:[],rowCount:0})}),withTenantSession:async(_tenant,fn)=>fn({query:async()=>({rows:[],rowCount:0})}),withTransaction:async(_tenant,fn)=>fn({query:async()=>({rows:[],rowCount:0})})});
async function appRequest(app,path,options={}){
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');
  try{return await fetch(`http://127.0.0.1:${server.address().port}${path}`,{...options,headers:{'X-Forwarded-Proto':'https',Origin:'https://crm.example.test',...(options.headers||{})}});}
  finally{await new Promise(resolve=>server.close(resolve));}
}

test('the production app mounts fundraising routes behind the tenant session, both with default services and with injected ones',async()=>{
  const {createProductionApp}=await import('../server/production/app.js');
  const defaults=createProductionApp({config:appConfig(),controlPool:emptyPool(),tenantPool:emptyPool(),clock:()=>new Date('2026-12-11T12:00:00Z')});
  for(const [method,path] of [['GET','/api/fundraising/gifts'],['POST','/api/fundraising/gifts'],['GET','/api/fundraising/settings'],['GET','/api/fundraising/receipts'],['POST','/api/fundraising/receipts'],['GET','/api/fundraising/receipt-profile'],['GET','/api/fundraising/summary']]){
    const response=await appRequest(defaults,path,{method});
    assert.equal(response.status,401,`${method} ${path}`);
  }
  const {service,calls}=stubService(),sessionService={cookieName:'wimblo_session',authenticate:async()=>({tenantId,identityId,membership:{role:'viewer'}}),verifyCsrf:()=>true,isRecent:()=>true,issue:async()=>({}),switchTenant:async()=>({}),logout:async()=>({cookie:''})};
  const installed=[],injected=createProductionApp({config:appConfig(),controlPool:emptyPool(),tenantPool:emptyPool(),clock:()=>new Date('2026-12-11T12:00:00Z'),services:{
    identityService:{authenticatePassword:async()=>({}),listActiveMemberships:async()=>[]},mfaService:{status:async()=>({enabled:false})},sessionService,
    moduleService:{list:async()=>[],authorize:async()=>({allowed:true,state:'enabled'})},fundraisingService:service,fundraisingReceiptInstaller:(router,context)=>{installed.push(Object.keys(context));router.get('/receipts',...context.guards.read,(req,res)=>res.json({receipts:[]}));}
  }});
  const cookie={Cookie:'wimblo_session=token'};
  const listed=await appRequest(injected,'/api/fundraising/gifts',{headers:cookie});assert.equal(listed.status,200);assert.equal(calls[0][0],'listGifts');assert.equal(calls[0][1].tenantId,tenantId);
  assert.equal((await appRequest(injected,'/api/fundraising/receipts',{headers:cookie})).status,200);assert.deepEqual(installed,[['guards']]);
  const viewerWrite=await appRequest(injected,'/api/fundraising/gifts',{method:'POST',headers:{...cookie,'Content-Type':'application/json','Idempotency-Key':'k','X-CSRF-Token':'t'},body:JSON.stringify(giftBody)});
  assert.equal(viewerWrite.status,403);
});

test('the production app shows a conflict message only when the module marked it as written for the user',async t=>{
  const {createProductionApp}=await import('../server/production/app.js');
  const {refuse}=await import('../server/production/fundraisingRules.js');
  const failures={marked:()=>refuse('This gift is part of an issued annual receipt. Void the annual receipt first.'),
    unmarked:()=>persistenceFail(PERSISTENCE_CODES.CONFLICT,'duplicate key value violates unique constraint "fundraising_gifts_pkey"')};
  let next='marked';
  const pool={healthy:async()=>true},owner={membership:{role:'owner'},identityId:randomUUID(),tenantId:randomUUID()};
  const app=createProductionApp({services:{identityService:{},sessionService:{cookieName:'session',authenticate:async()=>owner,isRecent:()=>true,verifyCsrf:()=>true},
    moduleService:{authorize:async()=>({allowed:true})},fundraisingService:{voidGift:async()=>failures[next]()}},
    controlPool:pool,tenantPool:pool,log:()=>{},config:{processRole:'web',appOrigin:'https://workspace.example.test',network:{trustedProxyCidrs:['127.0.0.1/32']}}});
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close());
  const voidGift=()=>fetch(`http://127.0.0.1:${server.address().port}/api/fundraising/gifts/${giftId}/void`,{method:'POST',
    headers:{Origin:'https://workspace.example.test','X-Forwarded-Proto':'https','Content-Type':'application/json',Cookie:'session=owner','X-CSRF-Token':'csrf'},body:JSON.stringify({expectedVersion:1,reason:'duplicate'})});
  let response=await voidGift();
  assert.deepEqual([response.status,await response.json()],[409,{error:'This gift is part of an issued annual receipt. Void the annual receipt first.',code:'CONFLICT_REFUSED'}]);
  next='unmarked';response=await voidGift();
  assert.deepEqual([response.status,await response.json()],[409,{error:'This could not be done. Refresh the page, check what you entered and try again. If it still fails, ask your workspace owner.',code:'REQUEST_REFUSED'}]);
});
