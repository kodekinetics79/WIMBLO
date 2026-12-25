import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import express from 'express';
import {marketingResults,createMarketingResultsService,RESULT_SOURCES} from '../server/production/marketingResults.js';
import {installMarketingResultsRoutes} from '../server/production/marketingResultsRoutes.js';
import {PERSISTENCE_CODES as C} from '../server/persistence/contract.js';
import {CAPABILITY_CATALOG} from '../server/production/moduleService.js';

const tenantId=randomUUID(),campaignId=randomUUID();
const at='2026-12-01T16:30:00.000Z';
const counts={
 'results-gifts':[{currency:'JPY',gifts:'1',people:'1',cash_cents:'100000',noncash_cents:'0'},
  {currency:'USD',gifts:'3',people:'2',cash_cents:'1005',noncash_cents:'250'},{currency:null,gifts:'4',people:'2',cash_cents:'101005',noncash_cents:'250'}],
 'results-events':[{people:'2',registrations:'3'}],
 'results-memberships':[{people:'1',memberships:'2'}],
 'results-hours':[{people:'1',minutes:'90'}],
 'results-consent':[{people:'1'}]
};
function fixture({role='owner',states={},run=at,campaign=true}={}){
 const calls=[];
 const db={async query(sql,args){
  const tag=sql.match(/\/\*marketing:([a-z-]+)\*\//)[1];
  calls.push({tag,sql,args});
  assert.equal(args[0],tenantId);
  if(tag==='results-run')return {rows:campaign?[{recipient_count:5,run_at:run===null?null:new Date(run)}]:[]};
  return {rows:structuredClone(counts[tag])};
 }};
 const moduleService={async authorize({tenantId:scope,code,action},session){
  assert.deepEqual([scope,action,session],[tenantId,'read',db]);
  const state=states[code]??'enabled';
  return {state,allowed:['enabled','suspended','retiring'].includes(state)};
 }};
 const read=(input={})=>marketingResults({db,tenantId,role,moduleService},{campaignId,version:2,days:30,...input});
 return {read,calls,ran:()=>calls.map(call=>call.tag)};
}
const all=['results-run','results-gifts','results-events','results-memberships','results-hours','results-consent'];
const code=value=>error=>error.code===value;

test('without a test run there is no basis and no figure is read',async()=>{
 const {read,ran}=fixture({run:null});
 assert.deepEqual(await read(),{campaignId,version:2,basis:null});
 assert.deepEqual(ran(),['results-run']);
});

test('a campaign revision outside this tenant is not found',async()=>{
 const {read,ran}=fixture({campaign:false});
 await assert.rejects(read(),code(C.NOT_FOUND));
 assert.deepEqual(ran(),['results-run']);
});

test('days are UTC, the start day is left out and every query is scoped to the saved recipients',async()=>{
 const {read,calls}=fixture({run:'2026-12-01T23:59:59.999Z'});
 const result=await read({days:30});
 assert.deepEqual([result.basis,result.sent,result.startedAt,result.startDay,result.endDay,result.days,result.recipientCount],
  ['test_run',0,'2026-12-01T23:59:59.999Z','2026-12-01','2026-12-31',30,5]);
 for(const {tag,sql,args} of calls.slice(1)){
  assert.match(sql,/marketing_recipients/,tag);
  assert.match(sql,/tenant_id=\$1/,tag);
  assert.deepEqual(args.slice(0,3),[tenantId,campaignId,2],tag);
 }
 const [,gifts,events]=calls;
 assert.deepEqual(gifts.args.slice(3),['2026-12-01','2026-12-31']);
 assert.match(gifts.sql,/gift_date>\$4::date/);
 assert.match(gifts.sql,/status='posted'/);
 assert.match(gifts.sql,/gift_type<>'fee_payment'/);
 assert.deepEqual(events.args.slice(3),['2026-12-01T23:59:59.999Z','2027-01-01T00:00:00.000Z']);
});

test('figures are counts and exact totals per currency, never added across currencies',async()=>{
 const result=await fixture().read();
 assert.deepEqual(result.gifts,{status:'available',people:2,totals:[
  {currency:'JPY',scale:2,gifts:1,cashMinor:100000,inKindMinor:0},
  {currency:'USD',scale:2,gifts:3,cashMinor:1005,inKindMinor:250}]});
 assert.deepEqual(result.events,{status:'available',people:2,registrations:3});
 assert.deepEqual(result.memberships,{status:'available',people:1,memberships:2});
 assert.deepEqual(result.volunteerHours,{status:'available',people:1,minutes:90});
 assert.deepEqual(result.consentWithdrawn,{status:'available',people:1});
 assert.doesNotMatch(JSON.stringify(result),/101005|party|contact|email|name|digest/i);
});

test('an amount that cannot be held exactly is refused, not rounded',async()=>{
 const saved=counts['results-gifts'];
 counts['results-gifts']=[{currency:'USD',gifts:'1',people:'1',cash_cents:'9007199254740993',noncash_cents:'0'},{currency:null,gifts:'1',people:'1',cash_cents:'9007199254740993',noncash_cents:'0'}];
 try{await assert.rejects(fixture().read(),code(C.VERIFICATION));}
 finally{counts['results-gifts']=saved;}
});

test('each figure applies its own module role list, and a refused figure is never queried',async()=>{
 assert.deepEqual(Object.fromEntries(Object.entries(RESULT_SOURCES).map(([key,source])=>[key,[source.module,source.roles]])),{
  gifts:['fundraising',['owner','admin','staff','viewer']],
  events:['events',['owner','admin','staff','viewer']],
  memberships:['membership',['owner','admin','staff']],
  volunteerHours:['volunteer',['owner','admin','staff']],
  consentWithdrawn:['marketing',['owner','admin','staff']]
 });
 for(const role of ['owner','admin','staff']){
  const {read,ran}=fixture({role});
  const result=await read();
  assert.deepEqual(ran(),all,role);
  for(const key of Object.keys(RESULT_SOURCES))assert.equal(result[key].status,'available',role+' '+key);
 }
 const viewer=fixture({role:'viewer'}),seen=await viewer.read();
 assert.deepEqual(viewer.ran(),['results-run','results-gifts','results-events']);
 for(const key of ['memberships','volunteerHours','consentWithdrawn'])assert.deepEqual(seen[key],{status:'unavailable'});
 const helper=fixture({role:'helper'}),none=await helper.read();
 assert.deepEqual(helper.ran(),['results-run']);
 for(const key of Object.keys(RESULT_SOURCES))assert.deepEqual(none[key],{status:'unavailable'});
});

test('a paused, retiring or disabled source is Unavailable, never zero, and is not queried',async()=>{
 for(const [key,{module}] of Object.entries(RESULT_SOURCES)){
  // A paused marketing module keeps its own reads, including this panel.
  if(module==='marketing')continue;
  for(const state of ['suspended','retiring','disabled']){
   const {read,ran}=fixture({states:{[module]:state}});
   const result=await read();
   assert.deepEqual(result[key],{status:'unavailable'},module+' '+state);
   assert.equal(ran().length,all.length-1,module+' '+state);
  }
 }
 const paused=await fixture({states:{marketing:'suspended'}}).read();
 assert.equal(paused.consentWithdrawn.status,'available');
});

test('the service refuses roles outside marketing before any database work',async()=>{
 const service=createMarketingResultsService({tenantPool:{withTransaction:()=>assert.fail('no database')},moduleService:{},auditService:{}});
 for(const role of ['viewer','helper']){
  await assert.rejects(async()=>service.results({auth:{tenantId,identityId:randomUUID(),tenant:{status:'active'},membership:{role,status:'active'}},campaignId,version:2,days:30}),code(C.ISOLATION));
 }
});

async function serve(t,role='staff'){
 const app=express(),seen=[],guards=[];
 const pass=name=>(req,res,next)=>{guards.push(name);next();};
 installMarketingResultsRoutes(app,{service:{results:async input=>{seen.push(input);return {basis:null};}},
  requireTenantSession:(req,res,next)=>{req.productionSession={membership:{role}};guards.push('session');next();},
  requireCsrf:pass('csrf'),requireRecentAuthentication:pass('recent'),requireModule:(module,action)=>pass(module+':'+action)});
 app.use((error,req,res,next)=>res.status(error.code===C.INVALID?400:403).json({}));
 const server=app.listen(0,'127.0.0.1');
 await new Promise(done=>server.once('listening',done));
 t.after(()=>new Promise(done=>server.close(done)));
 const origin='http://127.0.0.1:'+server.address().port;
 return {seen,guards,get:async query=>(await fetch(origin+'/api/marketing/campaigns/'+campaignId+'/results'+query)).status};
}

test('the route uses the marketing read guards and accepts only a version and 1 to 90 days',async t=>{
 const {get,seen,guards}=await serve(t);
 assert.equal(await get('?version=2'),200);
 assert.deepEqual(guards,['session','recent','marketing:read']);
 assert.equal(seen[0].days,30);
 for(const days of [1,90])assert.equal(await get('?version=2&days='+days),200);
 assert.deepEqual(seen.map(input=>[input.campaignId,input.version,input.days]),[[campaignId,2,30],[campaignId,2,1],[campaignId,2,90]]);
 for(const query of ['','?version=0','?days=30','?version=2&days=0','?version=2&days=91','?version=2&days=-1','?version=2&days=1.5',
  '?version=2&days=007','?version=2&days=','?version=2&days=1&days=2','?version=2&tenantId='+randomUUID()]){
  assert.equal(await get(query),400,query);
 }
 assert.equal(seen.length,3);
});

test('the route refuses a viewer',async t=>{
 const {get,seen}=await serve(t,'viewer');
 assert.equal(await get('?version=2'),403);
 assert.equal(seen.length,0);
});

test('the marketing module advertises the results route and screen',()=>{
 const {implementation}=CAPABILITY_CATALOG.find(item=>item.code==='marketing');
 assert.ok(implementation.routes.includes('/api/marketing/campaigns/:campaignId/results'));
 assert.ok(implementation.ui.includes('src/production/MarketingResults.jsx'));
});
