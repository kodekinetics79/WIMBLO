import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {createProductionApp} from '../server/production/app.js';
import {createEventsRepository} from '../server/production/eventsRepository.js';
import {createEventsService} from '../server/production/eventsService.js';
import {createEventCreditService} from '../server/production/eventCredits.js';
import {createEventHelperService} from '../server/production/eventHelpers.js';

const stamp='2026-12-26T12:00:00.000Z';
const tenantId=randomUUID(),identityId=randomUUID(),eventId=randomUUID(),ticketTypeId=randomUUID(),freeTicketId=randomUUID(),registrationId=randomUUID();
const auth=(role='owner')=>({tenantId,identityId,tenant:{status:'active'},membership:{role,status:'active',version:1}});

// One event with a priced and a free ticket. Only the named queries the two services send are answered.
function fixture(){
 const state={role:'owner',module:'enabled',price:5000,currency:'USD',scale:2,status:'confirmed',credits:[],requests:new Map(),audits:[],ops:[],
  inserted:[],tickets:[],people:[],asked:[]};
 const total=id=>state.credits.filter(c=>c.registration_id===id).reduce((n,c)=>n+(c.action==='credit'?c.amount_minor:-c.amount_minor),0);
 const registrationRow=(id=registrationId,status=state.status,ticket=ticketTypeId)=>({registration_id:id,ticket_type_id:ticket,party_id:randomUUID(),
  display_name:'A. Member',status,version:1,created_at:stamp,checked_in_at:null,cancelled_at:null});
 const db={async query(sql,values=[]){
  if(sql.includes('wimblo_crm_write_gate()')||sql.includes('pg_advisory_xact_lock'))return {rows:[]};
  if(sql.includes('/*payment-status:read*/')){
   state.asked.push(values);
   return {rows:values[2].map((part,i)=>({id:values[1][i],part,status:'unpaid'}))};
  }
  if(sql.includes('/*credits:now*/'))return {rows:[{at:new Date(stamp)}]};
  assert.equal(values[0],tenantId);
  if(sql.includes('/*party:unmerged*/'))return {rows:[]};
  const op=sql.match(/\/\*(?:events|credits):([a-z-]+)\*\//)?.[1];
  assert.ok(op,sql);
  state.ops.push(op);
  const rows=list=>({rows:list,rowCount:list.length||1});
  switch(op){
   case 'access':return rows([{role:state.role,state:state.module}]);
   case 'request':return rows([state.requests.get(values[1])].filter(Boolean));
   case 'remember':{
    const [,request,actor,hash,result,at]=values;
    state.requests.set(request,{actor_identity_id:actor,request_sha256:hash,result:JSON.parse(result),at});
    break;
   }
   case 'registration':return rows(values[1]===eventId&&values[2]===registrationId?
    [{status:state.status,price_minor:String(state.price),currency:state.currency,currency_scale:state.scale}]:[]);
   case 'total':return rows([{version:state.credits.length,credited:String(total(registrationId))}]);
   case 'target':{
    const found=state.credits.find(c=>c.version===values[3]);
    return rows(found?[{action:found.action,amount_minor:String(found.amount_minor),reversed:state.credits.some(c=>c.reverses_version===found.version)}]:[]);
   }
   case 'add':{
    const [,,registration_id,version,action,reverses_version,amount_minor,reason,actor_identity_id,request_id,at]=values;
    state.credits.push({registration_id,version,action,reverses_version,amount_minor,reason,actor_identity_id,request_id,at});
    break;
   }
   case 'list':return rows([...state.credits].reverse().slice(values[3],values[3]+26).map(c=>({...c,amount_minor:String(c.amount_minor),
    reversed:state.credits.some(x=>x.reverses_version===c.version),at:new Date(c.at)})));
   case 'summary':return rows([{event_id:eventId,name:'Gala',location:'Hall',starts_at:stamp,ends_at:stamp,capacity:50,status:'open',version:1,
    confirmed_count:1,checked_in_count:0,waitlisted_count:0}]);
   case 'tickets':return rows([
    {ticket_type_id:ticketTypeId,name:'Table',capacity:9,price_minor:String(state.price),currency:state.currency,currency_scale:state.scale,confirmed_count:1,waitlisted_count:0},
    {ticket_type_id:freeTicketId,name:'Free',capacity:9,price_minor:'0',currency:null,currency_scale:null,confirmed_count:0,waitlisted_count:0}]);
   case 'registrations':return rows(state.people.length?state.people.map(p=>registrationRow(...p)):[registrationRow()]);
   case 'credits':return rows(state.credits.length?[{registration_id:registrationId,version:state.credits.length,credited:String(total(registrationId))}]:[]);
   case 'history':return {rows:[]};
   case 'public-page':case 'online':case 'paid-online':return {rows:[]};
   case 'payable':
    assert.match(sql,/price_minor>0/);
    assert.match(sql,/status<>'waitlisted'/);
    return rows(state.payable.map(id=>({registration_id:id})));
   case 'event-exists':return rows(values[1]===eventId?[{event_id:eventId}]:[]);
   case 'create':break;
   case 'create-ticket':state.tickets.push(values.slice(3));break;
   case 'activity':break;
   default:assert.fail(sql);
  }
  return {rowCount:1,rows:[]};
 }};
 const deps={tenantPool:{async withTransaction(id,run){assert.equal(id,tenantId);return run(db);}},
  moduleService:{async authorize({code}){assert.ok(['core','events'].includes(code),code);return {allowed:true};}},
  auditService:{async assertActor(){},async recordInTransaction(session,entry){assert.equal(session,db);state.audits.push(entry);}}};
 const repository=createEventsRepository({...deps,clock:()=>new Date(stamp)});
 const credits=createEventCreditService(deps);
 const events=createEventsService({repository});
 const add=(amountMinor,expectedVersion=state.credits.length,extra={})=>credits.add({auth:auth(),eventId,registrationId,
  body:{requestId:randomUUID(),expectedVersion,amountMinor,reason:'Hardship agreed',...extra}});
 const reverse=(version,expectedVersion=state.credits.length)=>credits.reverse({auth:auth(),eventId,registrationId,version,
  body:{requestId:randomUUID(),expectedVersion,reason:'Entered by mistake'}});
 const list=(who=auth(),page=1)=>credits.list({auth:who,eventId,registrationId,page});
 return {state,events,credits,add,reverse,list};
}
const refused=message=>error=>error.status===409&&error.detail?.refusal===message;
const draft=ticketTypes=>({requestId:randomUUID(),name:'Gala',location:'Hall',startsAt:'2027-05-03T15:00:00Z',endsAt:'2027-05-03T17:00:00Z',capacity:5,ticketTypes});
const create=(events,ticketTypes)=>events.mutate({auth:auth(),action:'create',body:draft(ticketTypes)});
const priced=(over={})=>({name:'Table',capacity:2,priceMinor:5000,currency:'USD',currencyScale:2,...over});

test('creates priced and free tickets; the old shape means free',async()=>{
 const {events,state}=fixture();
 await create(events,[priced(),{name:'Member',capacity:2,priceMinor:0,currency:null,currencyScale:null},{name:'Guest',capacity:2}]);
 assert.deepEqual(state.tickets,[['Table',2,5000,'USD',2],['Member',2,0,null,null],['Guest',2,0,null,null]]);
 state.tickets.length=0;
 await create(events,[priced({currency:'JPY',currencyScale:0}),priced({name:'Box',currency:'JPY',currencyScale:0})]);
 assert.equal(state.tickets.length,2);
 for(const bad of [[priced({currencyScale:0})],[priced({currency:'ZZZ'})],[priced({currency:'ZZZ',currencyScale:null})],[priced({currency:'usd'})],
  [priced({currency:null,currencyScale:null})],[priced({priceMinor:0})],[priced({priceMinor:0,currency:null,currencyScale:2})],
  [{name:'Table',capacity:2,priceMinor:5000}],[{name:'Table',capacity:2,currency:'USD',currencyScale:2}],
  [priced(),priced({name:'Box',currency:'EUR'})]])
  assert.throws(()=>create(events,bad),{status:400,message:'Event details are invalid.'},JSON.stringify(bad));
});

const idlePool=()=>({healthy:async()=>true,withAdminSession:async()=>{},withTenantSession:async()=>{},withTransaction:async()=>{},end:async()=>{}});
test('refuses fractional, exponent and negative amounts before they are rounded',async t=>{
 const app=createProductionApp({config:{processRole:'web',appOrigin:'https://crm.example.test',cookieName:'wimblo_session',mfaEncryptionKey:'11'.repeat(32),
   sessionSecret:'s'.repeat(40),network:{trustedProxyCidrs:['127.0.0.1/32']},limits:{dbPoolMax:4,jobConcurrency:2,jobLeaseMs:30_000},publicMetadata:()=>({})},
  controlPool:idlePool(),tenantPool:idlePool(),log:()=>{},services:{sessionService:{cookieName:'wimblo_session',authenticate:async()=>null},
   moduleService:{},identityService:{},mfaService:{}}});
 const server=app.listen(0,'127.0.0.1');
 await once(server,'listening');
 t.after(()=>new Promise(resolve=>server.close(resolve)));
 const post=async(path,body)=>(await fetch(`http://127.0.0.1:${server.address().port}${path}`,{method:'POST',body,
  headers:{'Content-Type':'application/json','X-Forwarded-Proto':'https',Origin:'https://crm.example.test'}})).status;
 const credit=`/api/events/${eventId}/registrations/${registrationId}/credits`;
 for(const number of ['10.5','1e3','1000.0','-1','1000.0000000000000001','9007199254740993']){
  assert.equal(await post('/api/events',`{"ticketTypes":[{"priceMinor":${number}}]}`),400,number);
  assert.equal(await post(credit,`{"amountMinor":${number}}`),400,number);
 }
 assert.notEqual(await post('/api/events','{"ticketTypes":[{"priceMinor":1000}]}'),400);
 assert.notEqual(await post(credit,'{"amountMinor":1000}'),400);
 const {add,events,state}=fixture();
 for(const amount of [10.5,-1,0,'100',Number.MAX_SAFE_INTEGER+1])assert.throws(()=>add(amount),{status:400},String(amount));
 for(const priceMinor of [10.5,-1,'100'])assert.throws(()=>create(events,[priced({priceMinor})]),{status:400},String(priceMinor));
 assert.deepEqual(state.ops,[]);
});

test('event detail gives price, credits and amount owed for each registration',async()=>{
 const {events,add,reverse,state}=fixture();
 await add(2000);await add(500);await reverse(2);
 const free=randomUUID();
 state.people=[[registrationId,'confirmed',ticketTypeId],[free,'confirmed',freeTicketId]];
 state.ops.length=0;
 const detail=await events.get({auth:auth('viewer'),eventId}).catch(error=>error);
 assert.equal(detail.status,403,'the database role, not the session, decides');
 state.role='viewer';
 const seen=await events.get({auth:auth('viewer'),eventId});
 assert.deepEqual(seen.ticketTypes.map(t=>[t.priceMinor,t.currency,t.currencyScale]),[[5000,'USD',2],[0,null,null]]);
 assert.deepEqual(seen.registrations.map(r=>[r.creditMinor,r.creditVersion,r.dueMinor]),[[2000,3,3000],[0,0,0]]);
 assert.equal(state.ops.filter(op=>op==='credits').length,1);
 assert.equal(JSON.stringify(seen).includes('Hardship'),false);
 assert.equal(JSON.stringify(seen).includes('Entered by mistake'),false);
});

test('promotion makes the price due and cancellation clears it',async()=>{
 const {events,list,state}=fixture();
 for(const [status,due] of [['waitlisted',0],['confirmed',5000],['checked_in',5000],['cancelled',0]]){
  state.status=status;
  assert.equal((await events.get({auth:auth(),eventId})).registrations[0].dueMinor,due,status);
  assert.equal((await list()).dueMinor,due,status);
 }
});

test('the credit list gives the contract shape, newest first and 25 a page',async()=>{
 const {add,reverse,list,state}=fixture();
 await add(2000);await reverse(1);
 assert.deepEqual(await list(),{eventId,registrationId,priceMinor:5000,currency:'USD',currencyScale:2,creditMinor:0,dueMinor:5000,creditVersion:2,
  canCredit:true,credits:[
   {version:2,action:'reverse',reversesVersion:1,reversed:false,amountMinor:2000,reason:'Entered by mistake',actorIdentityId:identityId,at:stamp},
   {version:1,action:'credit',reversesVersion:null,reversed:true,amountMinor:2000,reason:'Hardship agreed',actorIdentityId:identityId,at:stamp}],
  page:1,hasMore:false});
 for(let i=0;i<24;i+=1)await add(1);
 assert.deepEqual([(await list()).credits.length,(await list()).hasMore,(await list(auth(),2)).credits.length],[25,true,1]);
 assert.throws(()=>list(auth(),0),{status:400});
 state.module='suspended';
 assert.equal((await list()).canCredit,false);
 state.module='enabled';
 await add(4976);
 assert.equal((await list()).canCredit,false,'nothing left to credit');
 Object.assign(state,{price:0,currency:null,scale:null,credits:[]});
 assert.deepEqual([(await list()).canCredit,(await list()).dueMinor,(await list()).currency],[false,0,null]);
});

test('a credit and a reversal write the row, the audit without the reason, then the receipt',async()=>{
 const {add,reverse,state}=fixture();
 const saved=await add(2000);
 assert.deepEqual(saved,{requestId:saved.requestId,eventId,registrationId,version:1,action:'credit',replayed:false});
 const undone=await reverse(1);
 assert.deepEqual([undone.version,undone.action,state.credits[1].amount_minor,state.credits[1].reverses_version],[2,'reverse',2000,1]);
 assert.equal(state.requests.get(saved.requestId).at,stamp);
 assert.equal(state.credits[0].at,stamp);
 assert.deepEqual(state.requests.get(saved.requestId).result,saved);
 assert.deepEqual(state.audits.map(a=>a.action),['events.credit_added','events.credit_reversed']);
 assert.deepEqual(state.audits[0].details,{eventId,registrationId,version:1,amountMinor:2000,currency:'USD'});
 assert.equal(JSON.stringify(state.audits).includes('Hardship'),false);
 assert.equal(state.ops.includes('activity'),false);
});

test('each credit refusal gives its sentence',async()=>{
 const {add,reverse,state,credits}=fixture();
 state.price=0;
 await assert.rejects(add(100),refused('This ticket is free, so there is nothing to credit.'));
 await assert.rejects(reverse(1),refused('This ticket is free, so there is nothing to credit.'));
 state.price=5000;
 for(const status of ['waitlisted','cancelled']){
  state.status=status;
  await assert.rejects(add(100),refused('Only a confirmed or checked-in registration can be credited.'));
  await assert.rejects(reverse(1),refused('Only a confirmed or checked-in registration can be credited.'));
 }
 state.status='checked_in';
 await add(3000);
 await assert.rejects(add(2001),refused('Only USD 20.00 of this ticket is left to credit.'));
 await assert.rejects(add(5000,0),refused('The credits changed. Refresh and check them before trying again.'));
 await reverse(1);
 await assert.rejects(reverse(1),refused('This credit was already reversed.'));
 await assert.rejects(reverse(2),{status:404},'a reversal is not a credit');
 await assert.rejects(reverse(9),{status:404});
 assert.throws(()=>add(100,2,{reason:'no'}),{status:400});
 assert.throws(()=>add(100,2,{reason:'two\nlines'}),{status:400});
 assert.throws(()=>add(100,2,{extra:true}),{status:400});
 assert.throws(()=>credits.reverse({auth:auth(),eventId,registrationId,version:'1.0',body:{requestId:randomUUID(),expectedVersion:2,reason:'Mistake'}}),{status:400});
 assert.equal(state.credits.length,2);
});

test('a repeated credit request returns the first result, also after the event closed',async()=>{
 const {credits,state}=fixture();
 const input={auth:auth(),eventId,registrationId,body:{requestId:randomUUID(),expectedVersion:0,amountMinor:1000,reason:'Hardship agreed'}};
 const first=await credits.add(input);
 state.status='cancelled';
 assert.deepEqual(await credits.add(input),{...first,replayed:true});
 assert.equal(state.credits.length,1);
 assert.equal(state.audits.length,1);
 assert.equal(state.ops.includes('event-exists'),false,'the event being open or closed is never asked');
 await assert.rejects(credits.add({...input,body:{...input.body,amountMinor:999}}),{status:409});
 await assert.rejects(credits.add({...input,auth:{...auth(),identityId:randomUUID()}}),{status:409});
});

test('a stale credit version is refused',async()=>{
 const {add,reverse,state}=fixture();
 await add(1000);
 for(const attempt of [()=>add(100,0),()=>add(100,2),()=>reverse(1,0)])
  await assert.rejects(attempt(),refused('The credits changed. Refresh and check them before trying again.'));
 assert.equal(state.credits.length,1);
});

test('payment codes leave out free and waitlisted registrations and ask in groups of 100',async()=>{
 const {events,state}=fixture();
 state.payable=Array.from({length:201},()=>randomUUID());
 state.role='viewer';
 const result=await events.paymentStatus({auth:auth('viewer'),eventId});
 assert.equal(result.eventId,eventId);
 assert.deepEqual(Object.keys(result.codes),state.payable);
 assert.equal(result.codes[state.payable[200]],'unpaid');
 assert.deepEqual(state.asked.map(([kind,ids,parts])=>[kind,ids.length,parts.length,new Set(ids).size]),
  [['registration',100,100,1],['registration',100,100,1],['registration',1,1,1]]);
 state.payable=[];
 state.asked.length=0;
 assert.deepEqual(await events.paymentStatus({auth:auth('viewer'),eventId}),{eventId,codes:{}});
 assert.deepEqual(state.asked,[]);
 await assert.rejects(events.paymentStatus({auth:auth('viewer'),eventId:randomUUID()}),{status:404});
});

test('helpers get no price, credit or payment code',async()=>{
 const {events,add,list,credits,state}=fixture();
 const helper=auth('helper');
 assert.throws(()=>events.get({auth:helper,eventId}),{status:403});
 assert.throws(()=>events.paymentStatus({auth:helper,eventId}),{status:403});
 for(const role of ['helper','viewer','staff']){
  await assert.rejects(async()=>list(auth(role)),{status:403},role);
  await assert.rejects(async()=>credits.add({auth:auth(role),eventId,registrationId,body:{requestId:randomUUID(),expectedVersion:0,amountMinor:1,reason:'Hardship'}}),{status:403},role);
  await assert.rejects(async()=>credits.reverse({auth:auth(role),eventId,registrationId,version:1,body:{requestId:randomUUID(),expectedVersion:0,reason:'Hardship'}}),{status:403},role);
 }
 assert.deepEqual(state.ops,[]);
 // The roster a helper does get names the ticket and nothing about money, whatever the row holds.
 const sent=[];
 const roster=createEventHelperService({tenantPool:{withTransaction:async(_id,run)=>run({async query(sql){
   sent.push(sql);
   const op=sql.match(/\/\*helper:([a-z-]+)\*\//)?.[1];
   const rows={actor:[{role:'helper',membership_version:1}],event:[{event_id:eventId,name:'Gala',location:'Hall',starts_at:stamp,ends_at:stamp,status:'open'}],
    grant:[{version:1,assigned:true,membership_version:1}],attendees:[{registration_id:registrationId,display_name:'A. Member',ticket_name:'Table',status:'confirmed',version:1,
     price_minor:'5000',currency:'USD',credit_minor:'100',payment_status:'unpaid'}]}[op]??[];
   return {rows,rowCount:rows.length};
  }})},moduleService:{authorize:async()=>({allowed:true})},auditService:{assertActor:async()=>{}}});
 const seen=await roster.roster({auth:helper,eventId,assignmentVersion:1});
 assert.deepEqual(Object.keys(seen.attendees[0]).sort(),['displayName','registrationId','status','ticketName','version']);
 assert.equal(sent.some(sql=>/price_minor|credit|payment/.test(sql)),false);
});

test('another tenant\'s registration looks the same as one that does not exist',async()=>{
 const {credits}=fixture();
 const body={requestId:randomUUID(),expectedVersion:0,amountMinor:100,reason:'Hardship agreed'};
 const messages=new Set();
 for(const target of [randomUUID(),randomUUID()]){
  const ids={auth:auth(),eventId,registrationId:target};
  for(const attempt of [()=>credits.list(ids),()=>credits.add({...ids,body}),()=>credits.reverse({...ids,version:1,body:{requestId:randomUUID(),expectedVersion:0,reason:'Mistake'}})])
   await assert.rejects(attempt(),error=>{messages.add(error.message);return error.status===404&&!error.detail?.refusal;});
 }
 assert.equal(messages.size,1);
});
