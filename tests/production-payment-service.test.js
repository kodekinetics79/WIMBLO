import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {MIGRATIONS} from '../server/persistence/migrations.js';
import {createPaymentSourceService} from '../server/production/paymentSources.js';
import {createPaymentSettlementService} from '../server/production/paymentSettlements.js';
import {createPaymentService} from '../server/production/paymentService.js';
import {createPaymentsApi} from '../src/production/PaymentsApi.js';
import {checkMatch,createSettlementsApi} from '../src/production/PaymentsSettlementApi.js';
import {sourceApi,sourceCommand} from '../src/production/PaymentsSourcesApi.js';
import {createTestPaymentProvider,disabledPaymentProvider} from '../server/production/providers/paymentProvider.js';

const tenantId=randomUUID(),partyId=randomUUID(),at='2028-01-02T13:00:00.000Z';
const session=role=>({tenantId,identityId:randomUUID(),membership:{status:'active',role},tenant:{status:'active'}});
const owner=session('owner'),admin=session('admin'),staff=session('staff');
const amount={amountMinor:12345,currency:'KWD',currencyScale:3};
const prepare=()=>({auth:owner,action:'prepare',body:{requestId:randomUUID(),partyId,partyVersion:1,...amount}});
const change=(intentId,action='simulate')=>({auth:owner,action,intentId,body:{requestId:randomUUID(),expectedVersion:1}});
const proofInput=()=>({tenantId,intentId:randomUUID(),requestId:randomUUID(),...amount});

function setup(testOnly=true){
 const state={history:[],events:[],links:[],sources:[],settlements:[],postings:[],receipts:new Map(),audits:[],party:{version:1,active:true}};
 const simulated=[],envelopes=[],adapter=createTestPaymentProvider();
 const provider=testOnly?{mode:'test',async simulate(input){
  simulated.push(input);
  const proof=await adapter.simulate({...input,...state.override});
  envelopes.push(proof);
  return state.tamper?{...proof,payload:proof.payload+' '}:proof;
 },async verify(envelope){return adapter.verify(envelope);}}:undefined;
 const one=row=>({rows:row?[row]:[]});
 const current=()=>Array.from(new Map(state.history.map(r=>[r.intent_id,{...r,party_name:'Local member',
  party_active:state.party.active,party_linkable:state.party.linkable!==false,current_party_version:state.party.version,created_at:at}])).values());
 const latest=()=>Array.from(new Map(state.settlements.map(row=>[row.settlement_id,{...row,created_at:at}])).values());
 const inUse=s=>state.links.some((e,i)=>e.kind===s.kind&&e.source_id===s.source_id&&e.term_version===s.term_version&&e.linked&&
  !state.links.slice(i+1).some(newer=>newer.settlement_id===e.settlement_id));
 const db={async query(sql,args=[]){
  if(sql.includes('/*party:unmerged*/'))return {rows:[],rowCount:0};
  if(sql.includes('wimblo_crm_write_gate')||sql.includes('pg_advisory_xact_lock'))return one();
  assert.equal(args[0],tenantId);
  const op=sql.match(/\/\*payments:([a-z-]+)\*\//)?.[1];
  switch(op){
   case 'actor':
    assert.match(sql,/transaction_timestamp/);assert.match(sql,/wimblo_crm_customization_role/);
    return one({role:state.role??[owner,admin,staff].find(s=>s.identityId===args[1])?.membership.role,at:new Date(state.now??at)});
   case 'party':
    assert.match(sql,/is_deceased/);assert.match(sql,/import_retired_at/);assert.match(sql,/FOR SHARE OF p/);
    return one(args[1]===partyId?state.party:null);
   case 'intent':return one(current().find(r=>r.intent_id===args[1]));
   case 'list':
    assert.match(sql,/DISTINCT ON/);assert.match(sql,/strpos\(/);assert.match(sql,/LIMIT 26/);
    assert.equal(args[1],state.q??'');return {rows:current().reverse().slice(args[2],args[2]+26)};
   case 'events':{
    assert.match(sql,/ORDER BY intent_version DESC LIMIT 26 OFFSET/);
    return {rows:state.events.filter(r=>r.intent_id===args[1]).reverse().slice(args[2],args[2]+26)};
   }
   case 'balances':{
    assert.match(sql,/SUM\(/i);assert.doesNotMatch(sql,/LIMIT/);
    const entries=state.events.filter(r=>r.intent_id===args[1]);
    const total=type=>entries.filter(r=>r.type===type).reduce((n,e)=>n+BigInt(e.amount_minor),0n);
    return one({captured_minor:String(total('capture')),refunded_minor:String(total('refund')),lost_minor:String(total('loss')),
     disputed_minor:String(total('dispute')-total('release')-total('loss')),event_count:String(entries.length)});
   }
   case 'proof':
    assert.match(sql,/payment_events/);assert.match(sql,/payment_intents/);
    return one(state.events.find(e=>e.event_id===args[1]));
   case 'record':{
    const [tenant_id,intent_id,version,party_id,party_version,minor,currency,currency_scale,status,actor_identity_id,request_id,stamp]=args;
    assert.equal(stamp,state.now??at);
    state.history.push({tenant_id,intent_id,version,party_id,party_version,amount_minor:String(minor),currency,currency_scale,
     status,actor_identity_id,request_id,at:stamp});break;
   }
   case 'event':{
    const [tenant_id,event_id,intent_id,intent_version,type,minor,currency,currency_scale,request_id,stamp]=args;
    state.events.push({tenant_id,event_id,intent_id,intent_version,type,amount_minor:String(minor),currency,currency_scale,request_id,at:stamp});break;
   }
   case 'adjustment-lock':{
    assert.match(sql,/u\.version=m\.version\+1/);
    assert.match(sql,/u\.action='unmatch' AND u\.at<=\$4/);
    const posted=state.settlements.filter(p=>p.intent_id===args[1]&&p.intent_version<=args[2]&&p.action==='post');
    assert.match(sql,/payment_postings p/);
    assert.match(sql,/payment_source_events e\s+ON e\.tenant_id=p\.tenant_id AND e\.settlement_id=p\.settlement_id/);
    assert.match(sql,/e\.linked AND e\.intent_version<=\$3 AND e\.at>\$4/);
    const compared=state.links.some(l=>l.linked&&l.intent_version<=args[2]&&l.at>args[3]&&posted.some(p=>p.settlement_id===l.settlement_id));
    const locked=compared||posted.some(p=>p.at>args[3])||!posted.length&&state.settlements.some(m=>m.intent_id===args[1]&&m.intent_version<=args[2]&&m.action==='match'&&
     !state.settlements.some(u=>u.settlement_id===m.settlement_id&&u.version===m.version+1&&u.action==='unmatch'&&u.at<=args[3]));
    return one(locked?{blocked:true}:null);
   }
   case 'after-posting':{
    assert.match(sql,/intent_version>\$3/);
    const entries=state.events.filter(r=>r.intent_id===args[1]&&r.intent_version>args[2]);
    const total=type=>entries.filter(r=>r.type===type).reduce((n,e)=>n+BigInt(e.amount_minor),0n);
    return one({refunded_minor:String(total('refund')),lost_minor:String(total('loss')),
     disputed_minor:String(total('dispute')-total('release')-total('loss'))});
   }
   case 'linked':
    assert.match(sql,/NOT EXISTS/);return one(latest().find(s=>s.intent_id===args[1]));
   case 'settlements':
    assert.match(sql,/LIMIT 26/);assert.match(sql,/DISTINCT ON/);
    return {rows:latest().reverse().slice(args[1],args[1]+26)};
   case 'settlement':return one(latest().find(s=>s.settlement_id===args[1]));
   case 'settlement-history':
    assert.match(sql,/ORDER BY version DESC LIMIT 26/);
    return {rows:state.settlements.filter(s=>s.settlement_id===args[1]).reverse().slice(args[2],args[2]+26)};
   case 'save-settlement':{
    const [tenant_id,settlement_id,version,action,status,intent_id,intent_version,currency,currency_scale,
     gross_minor,fee_minor,refund_minor,loss_minor,net_minor,posting_id,actor_identity_id,request_id,stamp]=args;
    assert.equal(stamp,state.now??at);
    state.settlements.push({tenant_id,settlement_id,version,action,status,intent_id,intent_version,currency,currency_scale,
     gross_minor:String(gross_minor),fee_minor:String(fee_minor),refund_minor:String(refund_minor),loss_minor:String(loss_minor),
     net_minor:String(net_minor),posting_id,actor_identity_id,request_id,at:stamp});break;
   }
   case 'posting':state.postings.push(args);break;
   case 'source-link':return one(state.links.findLast(s=>s.settlement_id===args[1]));
   case 'source-item':
   case 'source-candidates':{
    const gift=sql.includes('fundraising_gifts'),kind=gift?'gift':'dues';
    // What a record is owed comes from one database function; its rules are asserted below.
    assert.match(sql,gift?/wimblo_crm_payment_due\('gift'/:/wimblo_crm_payment_due\('dues'/);
    assert.match(sql,/due\.linkable AND due\.due_minor=\$5::bigint/);
    if(!gift)assert.match(sql,/membership_terms/);
    const available=state.sources.filter(s=>s.kind===kind).map(s=>({...s,
     eligible:s.live&&s.party_id===args[1]&&s.currency===args[2]&&s.currency_scale===args[3]&&s.amount_minor===args[4]
    }));
    if(op==='source-item')return one(available.find(s=>s.source_id===args[5]&&(gift||s.term_version===args[6])));
    assert.match(sql,/payment_source_events/);assert.match(sql,/LIMIT 26/);
    return {rows:available.filter(s=>s.eligible&&!inUse(s)).slice(args[5],args[5]+26)};
   }
   case 'source-in-use':{
    assert.match(sql,/NOT EXISTS/);
    return one(inUse({kind:args[1],source_id:args[2],term_version:args[3]})?{found:true}:null);
   }
   case 'source-save':{
    const [tenant_id,settlement_id,version,kind,gift_id,enrollment_id,term_version,source_version,linked,actor_identity_id,request_id,stamp,intent_version,held_minor]=args;
    assert.equal(intent_version===null,!linked);assert.equal(held_minor===null,!linked);
    assert.equal(stamp,state.now??at);assert.equal(kind==='gift'?enrollment_id:gift_id,null);
    state.links.push({tenant_id,settlement_id,version,kind,source_id:gift_id??enrollment_id,term_version,
     source_version,linked,actor_identity_id,request_id,at:stamp,intent_version});break;
   }
   case 'request':return one(state.receipts.get(args[1]));
   case 'remember':{
    const [,id,actor_identity_id,request_sha256,json,stamp]=args;
    assert.equal(stamp,state.now??at);state.receipts.set(id,{actor_identity_id,request_sha256,result:JSON.parse(json)});break;
   }
   default:assert.fail(sql);
  }
  return {rowCount:1};
 }};
 const tenantPool={async withTransaction(id,fn){assert.equal(id,tenantId);const before=structuredClone(state);
  try{return await fn(db);}catch(error){Object.assign(state,before);throw error;}
 }};
 const options={tenantPool,provider,moduleService:{async authorize({code,action},tx){
  assert.equal(tx,db);return {allowed:state.disabled!==code&&!(state.paused===code&&action==='write')};
 }},auditService:{async assertActor(tx,id,actor,auth){assert.equal(tx,db);assert.equal(actor,auth.identityId);},
  async recordInTransaction(tx,entry){assert.equal(tx,db);if(state.fail)throw new Error('Audit failed');state.audits.push(entry);}}};
 return {state,options,simulated,envelopes,adapter,sources:createPaymentSourceService(options),settlements:createPaymentSettlementService(options),proofs:createPaymentService({tenantPool,provider}),...createPaymentService(options)};
}

test('provider is disabled unless explicitly injected, and accepts only exact in-process signed test events',async()=>{
 const target=proofInput();
 assert.equal(disabledPaymentProvider.mode,'disabled');
 await assert.rejects(async()=>disabledPaymentProvider.simulate(target),{status:409});
 const provider=createTestPaymentProvider(),other=createTestPaymentProvider();
 const sealed=await provider.simulate(target),event=await provider.verify(sealed);
 assert.equal(event.type,'capture');assert.equal(event.intentId,target.intentId);assert.equal(event.requestId,target.requestId);
 assert.deepEqual(await provider.verify(sealed),event);
 await assert.rejects(async()=>other.verify(sealed),{status:403});
 for(const bad of [{...sealed,payload:sealed.payload+' '},{payload:sealed.payload},{...sealed,verified:true}]){
  await assert.rejects(async()=>provider.verify(bad),{status:403});
 }
 for(const extra of [{reference:'Not accepted'},{amountMinor:0},{currencyScale:2},{currency:'BTC'}]){
  await assert.rejects(async()=>provider.simulate({...target,...extra}),{status:400});
 }
});

test('without a payment provider no new intent is accepted, and the refusal says why',async()=>{
 const {state,mutate}=setup(false);
 await assert.rejects(mutate(prepare()),{status:409,message:'Not available yet: no payment provider is connected.'});
 assert.equal(state.history.length+state.audits.length,0);
});

test('earlier intents stay readable, replayable and cancellable after the provider is turned off and the source goes inactive',async()=>{
 const connected=setup(),{state}=connected;
 const input=prepare(),saved=await connected.mutate(input),{intentId}=saved;
 const off=createPaymentService({...connected.options,provider:undefined});
 const get=off.get,mutate=off.mutate;
 assert.deepEqual(saved,{requestId:input.body.requestId,intentId,version:1,status:'prepared',replayed:false});
 assert.deepEqual(await get({auth:admin,intentId}),{provider:'disabled',events:[],settlement:null,balances:balances(0),page:1,hasMore:false,intent:{
  intentId,partyId,partyName:'Local member',partyActive:true,partyVersionCurrent:true,version:1,status:'prepared',createdAt:at,updatedAt:at,...amount
 }});
 await assert.rejects(mutate(change(intentId)),{status:409});
 for(const type of ['refund','dispute','release','loss']){
  const request=change(intentId,type);
  if(type==='refund'||type==='dispute')request.body.amountMinor=1;
  await assert.rejects(mutate(request),{status:409},type);
 }
 state.party.active=false;state.party.version++;
 const cancel=change(intentId,'cancel');
 assert.equal((await mutate(cancel)).status,'cancelled');
 assert.equal((await mutate(cancel)).replayed,true);
 assert.equal((await mutate(input)).status,'prepared');
 assert.equal(state.events.length,0);
 assert.deepEqual(state.audits.map(a=>a.action),['payments.intent_prepared','payments.intent_cancelled']);
 await assert.rejects(mutate(change(intentId,'cancel')),{status:409});
});

test('simulation binds the exact terms, supports async verification and never repeats an adapter call after commit',async()=>{
 const {state,simulated,envelopes,proofs,options,mutate,get}=setup();
 const {intentId}=await mutate(prepare()),input=change(intentId),result=await mutate(input);
 const event=JSON.parse(envelopes[0].payload);
 assert.deepEqual(result,{requestId:input.body.requestId,intentId,version:2,status:'simulated',replayed:false});
 assert.deepEqual(simulated,[{tenantId,intentId,requestId:input.body.requestId,...amount}]);
 assert.deepEqual((await get({auth:admin,intentId})).events,[{eventId:event.eventId,type:'capture',...amount,at:event.at}]);
 state.party.active=false;state.party.version++;
 assert.deepEqual(await mutate(input),{...result,replayed:true});
 const disabled=createPaymentService({...options,provider:undefined});
 assert.deepEqual(await disabled.mutate(input),{...result,replayed:true});
 assert.equal((await disabled.get({auth:owner,intentId})).provider,'disabled');
 await assert.rejects(mutate(change(intentId)),{status:409});
 await assert.rejects(mutate({...input,auth:admin}),{status:409});
 await assert.rejects(mutate({...input,intentId:randomUUID()}),{status:409});
 assert.equal(simulated.length,1);assert.equal(state.events.length,1);
 assert.equal(state.audits[1].action,'payments.intent_simulated');
 assert.deepEqual(state.audits[1].details,{version:2,status:'simulated'});
 assert.doesNotMatch(JSON.stringify([state.audits,[...state.receipts.values()],state.events]),/Local member|signature|payload/);
 assert.deepEqual(await proofs.ingest(envelopes[0]),{intentId,eventId:event.eventId,replayed:true});
});

test('no simulation of an edited or inactive party, invalid amounts, malformed requests or foreign sources',async()=>{
 const {state,mutate,get,list,simulated}=setup();
 for(const extra of [{amountMinor:0},{amountMinor:1.1},{amountMinor:2**53},{currencyScale:undefined},{currencyScale:0},
  {currency:'BTC'},{currency:'kwd'},{reference:'Not accepted'}]){
  const input=prepare();Object.assign(input.body,extra);await assert.rejects(mutate(input),{status:400});
 }
 await assert.rejects(get({auth:owner,intentId:randomUUID()}),{status:404});
 await assert.rejects(mutate(change(randomUUID())),{status:404});
 const foreign=prepare();foreign.body.partyId=randomUUID();await assert.rejects(mutate(foreign),{status:404});
 const {intentId}=await mutate(prepare());
 const extra=change(intentId);extra.body.verified=true;await assert.rejects(mutate(extra),{status:400});
 state.party.version++;await assert.rejects(mutate(change(intentId)),{status:409});
 const {intent}=await get({auth:owner,intentId});
 assert.equal(intent.partyVersionCurrent,false);assert.equal(intent.partyActive,true);
 assert.deepEqual((await list({auth:admin})).intents,[intent]);
 state.party.version--;state.party.active=false;
 await assert.rejects(mutate(prepare()),{status:409});
 await assert.rejects(mutate(change(intentId)),{status:409});
 assert.equal(simulated.length,0);
});

test('a stale transaction cannot invoke the provider or append an earlier revision',async()=>{
 const {state,mutate,simulated}=setup(),{intentId}=await mutate(prepare());
 state.history[0].at='2028-01-02T13:00:00.001Z';
 await assert.rejects(mutate(change(intentId)),{status:409});
 assert.equal(simulated.length,0);
 await assert.rejects(mutate(change(intentId,'cancel')),{status:409});
 assert.equal(state.history.length,1);
});

test('mismatched signed proofs fail closed and rolled-back proofs cannot be ingested',async()=>{
 const {state,mutate,envelopes,proofs,adapter,simulated}=setup(),{intentId}=await mutate(prepare()),input=change(intentId);
 for(const override of [{intentId:randomUUID()},{tenantId:randomUUID()},{requestId:randomUUID()},{amountMinor:3},{currency:'BHD'}]){
  state.override=override;await assert.rejects(mutate(input),{status:403});
 }
 state.override={};state.tamper=true;await assert.rejects(mutate(input),{status:403});state.tamper=false;
 state.fail=true;await assert.rejects(mutate(input),/Audit failed/);
 assert.equal(state.history.length,1);assert.equal(state.events.length,0);assert.equal(state.receipts.size,1);
 const failed=envelopes.at(-1);await assert.rejects(proofs.ingest(failed),{status:403});
 state.fail=false;await mutate(input);
 await assert.rejects(proofs.ingest(failed),{status:403});
 await assert.rejects(proofs.ingest(await adapter.simulate(simulated.at(-1))),{status:403});
 const valid=envelopes.at(-1);await assert.rejects(proofs.ingest({...valid,signature:'0'.repeat(64)}),{status:403});
 state.events[0].amount_minor='4';await assert.rejects(proofs.ingest(valid),{status:403});
});

test('owner and admin access only, checked again for exact retries; literal search pages current revisions',async()=>{
 const {state,list,mutate}=setup(),first=prepare();await mutate(first);
 for(let i=0;i<25;i++){
  const input=prepare();Object.assign(input.body,{currency:i%2?'JPY':'USD',currencyScale:i%2?0:2,amountMinor:Number.MAX_SAFE_INTEGER});
  await mutate(input);
 }
 state.q='%_';const query={auth:owner,q:state.q};
 const page=await list(query);assert.equal(page.intents.length,25);assert.equal(page.hasMore,true);
 assert.equal(page.intents[0].amountMinor,Number.MAX_SAFE_INTEGER);
 assert.equal((await list({...query,page:2})).intents.length,1);
 for(const auth of [staff,session('viewer'),session('helper')]){
  await assert.rejects(list({auth}),{status:403});await assert.rejects(mutate({...first,auth}),{status:403});
 }
 state.paused='payments';await list(query);await assert.rejects(mutate(first),{status:403});
 state.disabled='core';await assert.rejects(list(query),{status:403});
 state.disabled=null;state.paused=null;state.role='staff';await assert.rejects(mutate(first),{status:403});
});

function balances(capturedMinor,refundedMinor=0,disputedMinor=0,lostMinor=0){
 return {capturedMinor,refundedMinor,disputedMinor,lostMinor,availableMinor:capturedMinor-refundedMinor-disputedMinor-lostMinor};
}
function adjustment(intentId,action,expectedVersion,amountMinor){
 const input=change(intentId,action);
 input.body.expectedVersion=expectedVersion;
 if(amountMinor!==undefined)input.body.amountMinor=amountMinor;
 return input;
}

test('adjustments preserve original terms and dispute principal, support partial refunds and full resolutions after CRM changes',async()=>{
 const {mutate,get,state,simulated,options,envelopes,proofs}=setup();
 const {intentId}=await mutate(prepare());
 const read=async()=>get({auth:admin,intentId});
 await assert.rejects(mutate(adjustment(intentId,'refund',1,1)),{status:409});
 await mutate(change(intentId));
 state.party.active=false;state.party.version++;
 const dispute=adjustment(intentId,'dispute',2,4000);
 const result=await mutate(dispute);
 assert.deepEqual(result,{intentId,version:3,requestId:dispute.body.requestId,status:'simulated',replayed:false});
 assert.deepEqual(simulated[1],{tenantId,intentId,requestId:dispute.body.requestId,type:'dispute',expectedVersion:2,...amount,amountMinor:4000});
 assert.deepEqual((await read()).balances,balances(12345,0,4000));
 for(const [action,version,minor] of [['dispute',3,1],['refund',3,8346],['refund',2,1]]){
  await assert.rejects(mutate(adjustment(intentId,action,version,minor)),{status:409});
 }
 for(const [action,minor] of [['release',1],['loss',1],['refund'],['refund',0],['refund',0.5],['dispute',2**53]]){
  await assert.rejects(mutate(adjustment(intentId,action,3,minor)),{status:400});
 }
 assert.equal(simulated.length,2);
 await mutate(adjustment(intentId,'refund',3,8345));
 assert.deepEqual((await read()).balances,balances(12345,8345,4000));
 await mutate(adjustment(intentId,'release',4));
 assert.deepEqual((await read()).balances,balances(12345,8345));
 await assert.rejects(mutate(adjustment(intentId,'loss',5)),{status:409});
 await mutate(adjustment(intentId,'dispute',5,3999));
 await mutate(adjustment(intentId,'loss',6));
 await mutate(adjustment(intentId,'refund',7,1));
 await assert.rejects(mutate(adjustment(intentId,'refund',8,1)),{status:409});
 await assert.rejects(mutate(adjustment(intentId,'dispute',8,1)),{status:409});
 const final=await read();
 assert.deepEqual(final.balances,balances(12345,8346,0,3999));
 assert.deepEqual(final.events.map(e=>[e.type,e.amountMinor]),[
  ['refund',1],['loss',3999],['dispute',3999],['release',4000],['refund',8345],['dispute',4000],['capture',12345]
 ]);
 assert.equal(final.intent.amountMinor,12345);assert.equal(final.intent.status,'simulated');
 assert.equal(state.audits.at(-1).action,'payments.intent_refund');
 assert.equal(state.history.every(row=>row.amount_minor==='12345'&&row.party_version===1),true);
 for(const envelope of envelopes)assert.equal((await proofs.ingest(envelope)).replayed,true);
 const disabled=createPaymentService({...options,provider:undefined});
 const before=structuredClone(state);
 assert.deepEqual(await disabled.mutate(dispute),{...result,replayed:true});
 assert.deepEqual(state,before);
 await assert.rejects(disabled.mutate({...dispute,auth:admin}),{status:409});
 state.paused='payments';await assert.rejects(mutate(dispute),{status:403});
 assert.equal(simulated.length,7);
});

test('signed adjustments bind action, version and amount, and cannot replace the capture or outlive a rollback',async()=>{
 const {mutate,state,proofs,adapter,simulated,envelopes,options}=setup();
 const {intentId}=await mutate(prepare());
 state.override={type:'refund',expectedVersion:2};
 await assert.rejects(mutate(change(intentId)),{status:403});
 state.override={};await mutate(change(intentId));
 const input=adjustment(intentId,'refund',2,1);
 await assert.rejects(createPaymentService({...options,provider:undefined}).mutate(input),{status:409});
 for(const override of [{type:'dispute'},{expectedVersion:3},{amountMinor:2}]){
  state.override=override;await assert.rejects(mutate(input),{status:403});
  await assert.rejects(proofs.ingest(envelopes.at(-1)),{status:403});
 }
 state.override={};state.fail=true;await assert.rejects(mutate(input),/Audit failed/);
 state.fail=false;await assert.rejects(proofs.ingest(envelopes.at(-1)),{status:403});
 assert.equal(state.events.length,1);
 await mutate(input);
 const signed=envelopes.at(-1),verified=await adapter.verify(signed);
 assert.equal(verified.expectedVersion,2);assert.equal(verified.type,'refund');
 assert.equal(verified.amountMinor,1);
 await assert.rejects(proofs.ingest(await adapter.simulate({...simulated.at(-1),expectedVersion:4})),{status:403});
 state.events.at(-1).intent_version++;
 await assert.rejects(proofs.ingest(signed),{status:403});
});

test('pagination is newest revision first and balance arithmetic stays exact across repeated large disputes',async()=>{
 const {mutate,get}=setup(),input=prepare();
 const full=Number.MAX_SAFE_INTEGER;input.body.amountMinor=full;
 const {intentId}=await mutate(input);
 await mutate(change(intentId));
 for(let v=2;v<28;v+=2){
  await mutate(adjustment(intentId,'dispute',v,full));
  await mutate(adjustment(intentId,'release',v+1));
 }
 await mutate(adjustment(intentId,'dispute',28,full-1));
 await mutate(adjustment(intentId,'refund',29,1));
 const first=await get({auth:admin,intentId}),second=await get({auth:admin,intentId,page:2});
 assert.equal(first.hasMore,true);assert.equal(second.hasMore,false);
 assert.equal(first.events.length,25);assert.equal(second.events.length,4);assert.equal(second.page,2);
 assert.equal(first.events[0].type,'refund');assert.equal(second.events.at(-1).type,'capture');
 assert.equal(new Set([...first.events,...second.events].map(e=>e.eventId)).size,29);
 assert.deepEqual(first.balances,balances(full,1,full-1));assert.deepEqual(second.balances,first.balances);
});

const payout=(overrides={})=>({auth:admin,action:'create',body:{requestId:randomUUID(),currency:'KWD',currencyScale:3,
 grossMinor:12345,feeMinor:345,refundMinor:0,lossMinor:0,netMinor:12000,...overrides}});
const reconcile=(settlementId,action,expectedVersion,extra={})=>({auth:admin,settlementId,action,
 body:{requestId:randomUUID(),expectedVersion,...extra}});

test('simulated settlement input requires exact explicit minor units and authenticated test mode',async()=>{
 const {settlements,state,options}=setup();
 const disabled=createPaymentSettlementService({...options,provider:undefined});
 await assert.rejects(disabled.mutate(payout()),{status:409});
 await assert.rejects(settlements.mutate({...payout(),auth:staff}),{status:403});
 for(const invalid of [{grossMinor:0,netMinor:0,feeMinor:0},{feeMinor:undefined},{feeMinor:-1},{lossMinor:0.1},
  {netMinor:11999},{currencyScale:2},{grossMinor:2**53},{reference:'Disallowed'},{currency:'BTC'},{netMinor:null}]){
  await assert.rejects(settlements.mutate(payout(invalid)),{status:400});
 }
 const max=Number.MAX_SAFE_INTEGER;
 const input=payout({grossMinor:max,feeMinor:max-1,netMinor:1});
 const saved=await settlements.mutate(input);
 assert.deepEqual(saved,{requestId:input.body.requestId,settlementId:saved.settlementId,postingId:null,status:'unmatched',version:1,replayed:false});
 assert.deepEqual(await disabled.mutate(input),{...saved,replayed:true});
 await assert.rejects(settlements.mutate({...input,auth:owner}),{status:409});
 state.paused='payments';await assert.rejects(settlements.mutate(input),{status:403});
 const {settlement}=await disabled.get({auth:owner,settlementId:saved.settlementId});
 assert.equal(settlement.netMinor,1);assert.equal(settlement.grossMinor,max);
 assert.equal(settlement.intentId,null);assert.equal(settlement.intentVersion,null);
 await assert.rejects(settlements.get({auth:admin,settlementId:randomUUID()}),{status:404});
});

test('matching and posting validate exact current capture, reversible locks, net, loss and audit atomicity',async()=>{
 const {mutate,get,settlements,state,simulated,options}=setup();
 const {intentId}=await mutate(prepare());
 const {settlementId}=await settlements.mutate(payout());
 const other=(await settlements.mutate(payout())).settlementId;
 const match=(id=settlementId,expected=1,intentVersion=2)=>reconcile(id,'match',expected,{intentId,intentVersion});
 const detail=()=>get({auth:owner,intentId});
 await assert.rejects(settlements.mutate(match()),{status:409});
 await mutate(change(intentId));
 await assert.rejects(settlements.mutate(reconcile(other,'match',1,{intentId:randomUUID(),intentVersion:2})),{status:404});
 await assert.rejects(settlements.mutate(match(other,1,3)),{status:409});
 await mutate(adjustment(intentId,'dispute',2,10));
 await assert.rejects(settlements.mutate(match(other,1,3)),{status:409});
 await mutate(adjustment(intentId,'release',3));
 const first=match(settlementId,1,4);
 assert.equal((await settlements.mutate(first)).status,'matched');
 assert.deepEqual((await detail()).settlement,{settlementId,status:'matched',version:2});
 await assert.rejects(settlements.mutate(match(other,1,4)),{status:409});
 await assert.rejects(mutate(adjustment(intentId,'refund',4,2)),{status:409});
 assert.equal(simulated.length,3);
 await assert.rejects(settlements.mutate(reconcile(settlementId,'post',2,{intentVersion:3})),{status:409});
 await settlements.mutate(reconcile(settlementId,'unmatch',2));
 assert.equal((await detail()).settlement,null);
 await mutate(adjustment(intentId,'refund',4,2));
 await mutate(adjustment(intentId,'dispute',5,10));
 await mutate(adjustment(intentId,'loss',6));
 await assert.rejects(settlements.mutate(match(settlementId,3,7)),{status:409});
 const money={refundMinor:2,lossMinor:10,netMinor:11988};
 for(const patch of [{currency:'BHD'},{grossMinor:12346,netMinor:11989},{refundMinor:10,lossMinor:2}]){
  const wrong=await settlements.mutate(payout({...money,...patch}));
  await assert.rejects(settlements.mutate(match(wrong.settlementId,1,7)),{status:409});
 }
 const correct=await settlements.mutate(payout(money)),id=correct.settlementId;
 await settlements.mutate(match(id,1,7));
 const post=reconcile(id,'post',2,{intentVersion:7});
 state.fail=true;
 await assert.rejects(settlements.mutate(post),/Audit failed/);
 assert.equal(state.postings.length,0);assert.equal((await detail()).settlement.status,'matched');
 state.fail=false;
 const posted=await settlements.mutate(post);
 assert.deepEqual(posted,{requestId:post.body.requestId,settlementId:id,version:3,status:'posted',postingId:posted.postingId,replayed:false});
 assert.match(posted.postingId,/^[a-f0-9-]{36}$/);
 const before=structuredClone(state);
 const disabled=createPaymentSettlementService({...options,provider:undefined});
 assert.deepEqual(await disabled.mutate(post),{...posted,replayed:true});
 await assert.rejects(settlements.mutate(reconcile(id,'unmatch',3)),{status:409});
 assert.deepEqual(state,before);
 assert.deepEqual((await detail()).settlement,{settlementId:id,version:3,status:'posted'});
 assert.deepEqual(state.postings,[[tenantId,posted.postingId,id,3,intentId,7,'KWD',3,11988,admin.identityId,post.body.requestId,at]]);
 assert.equal(state.audits.at(-1).action,'payments.settlement_posted');
 // Once posted, refunds are open again and leave the posting as it was.
 await mutate(adjustment(intentId,'refund',7,1));
 assert.deepEqual((await settlements.get({auth:admin,settlementId:id})).afterPosting,{refundedMinor:1,lostMinor:0,disputedMinor:0});
 assert.deepEqual(state.postings,[[tenantId,posted.postingId,id,3,intentId,7,'KWD',3,11988,admin.identityId,post.body.requestId,at]]);
 assert.deepEqual((await detail()).settlement,{settlementId:id,version:3,status:'posted'});
});

test('settlement list and detail page independently through unmatched history',async()=>{
 const {mutate,settlements}=setup(),{intentId}=await mutate(prepare());
 await mutate(change(intentId));
 for(let i=0;i<25;i++)await settlements.mutate(payout());
 const {settlementId}=await settlements.mutate(payout());
 for(let v=1;v<=25;v+=2){
  await settlements.mutate(reconcile(settlementId,'match',v,{intentId,intentVersion:2}));
  await settlements.mutate(reconcile(settlementId,'unmatch',v+1));
 }
 const records=await settlements.list({auth:admin}),next=await settlements.list({auth:owner,page:2});
 assert.equal(records.hasMore,true);assert.equal(records.settlements.length,25);assert.equal(next.settlements.length,1);
 const first=await settlements.get({auth:owner,settlementId}),second=await settlements.get({auth:admin,settlementId,page:2});
 assert.deepEqual(first.settlement,records.settlements[0]);
 assert.equal(first.events.length,25);assert.equal(first.hasMore,true);
 assert.deepEqual(first.events[0],{action:'unmatch',actorIdentityId:admin.identityId,version:27,at,intentId:null,intentVersion:null});
 assert.deepEqual(second.events.map(e=>e.action),['match','create']);
 assert.equal(second.hasMore,false);
});

test('an adjustment started before the latest unmatch never reaches the adapter, but can retry after release',async()=>{
 const {mutate,settlements,state,simulated}=setup();
 const {intentId}=await mutate(prepare());
 await mutate(change(intentId));
 const {settlementId}=await settlements.mutate(payout());
 await settlements.mutate(reconcile(settlementId,'match',1,{intentId,intentVersion:2}));
 await settlements.mutate(reconcile(settlementId,'unmatch',2));
 const input=adjustment(intentId,'refund',2,1);
 state.settlements.at(-1).at='2028-01-02T13:00:00.001Z';
 await assert.rejects(mutate(input),{status:409});
 assert.equal(simulated.length,1);
 state.settlements.at(-1).at=at;
 const result=await mutate(input);
 assert.equal(result.version,3);
 assert.deepEqual(await mutate(input),{...result,replayed:true});
 assert.equal(simulated.length,2);
});

async function postedPayment(fixture,gift=false){
 const input=prepare();
 if(gift)Object.assign(input.body,{currency:'CAD',currencyScale:2});
 const {intentId}=await fixture.mutate(input);
 await fixture.mutate(change(intentId));
 const {settlementId}=await fixture.settlements.mutate(payout(gift?{currency:'CAD',currencyScale:2}:{}));
 await fixture.settlements.mutate(reconcile(settlementId,'match',1,{intentId,intentVersion:2}));
 await fixture.settlements.mutate(reconcile(settlementId,'post',2,{intentVersion:2}));
 return settlementId;
}
function reference(kind='dues'){
 const gift=kind==='gift';
 return {kind,source_id:randomUUID(),term_version:gift?null:7,source_version:3,live:true,party_id:partyId,
  label:gift?'Gift · 2027-10-23':'Membership dues · 2027-01-01 to 2027-12-31',amount_minor:12345,
  currency:gift?'CAD':'KWD',currency_scale:gift?2:3,privateNote:'Not for disclosure'};
}
const sourceInput=(settlementId,s,expectedVersion=0,linked=true)=>({auth:admin,settlementId,body:{requestId:randomUUID(),expectedVersion,
 kind:s.kind,sourceId:s.source_id,termVersion:s.term_version,sourceVersion:s.source_version,linked}});

test('source review is read only, shows only the stored reference for suspended packs and no replacement before explicit unlink',async()=>{
 const fixture=setup(),{sources,state,options}=fixture;
 const settlementId=await postedPayment(fixture),args={auth:admin,settlementId};
 const dues=reference();state.sources.push(dues);
 const link=sourceInput(settlementId,dues);
 assert.deepEqual(await sources.get(args),{settlementId,eligible:true,version:0,link:null});
 state.fail=true;await assert.rejects(sources.record(link),/Audit failed/);state.fail=false;
 assert.equal(state.links.length,0);
 const saved=await sources.record(link);
 assert.deepEqual(saved,{requestId:link.body.requestId,settlementId,version:1,linked:true,replayed:false});
 assert.deepEqual((await sources.get(args)).link,{kind:'dues',sourceId:dues.source_id,termVersion:7,sourceVersion:3,current:true,version:1});
 assert.equal(state.audits.at(-1).action,'payments.source_linked');
 assert.equal((await sources.candidates({...args,kind:'dues'})).candidates.length,0);
 state.paused='membership';
 // Only what an unlink needs: the stored reference, never the record's own details.
 assert.deepEqual(await sources.get(args),{settlementId,eligible:false,version:1,
  link:{kind:'dues',sourceId:dues.source_id,termVersion:7,sourceVersion:3,current:false,version:1}});
 await assert.rejects(sources.record(link),{status:403});
 await assert.rejects(sources.candidates({...args,kind:'dues'}),{status:403});
 await assert.rejects(sources.record(sourceInput(settlementId,reference('gift'),1)),{status:409});
 state.paused=null;
 const disabled=createPaymentSourceService({...options,provider:undefined});
 assert.deepEqual(await disabled.record(link),{...saved,replayed:true});
 await assert.rejects(disabled.record(sourceInput(settlementId,dues,1,false)),{status:409});
 state.sources[0].source_version=5;
 assert.equal((await sources.get(args)).link.current,false);
 await assert.rejects(sources.record(sourceInput(settlementId,state.sources[0],1,false)),{status:409});
 state.party.active=false;
 const unlink=sourceInput(settlementId,{...dues,source_version:3},1,false);
 assert.equal((await sources.record(unlink)).version,2);
 // An inactive payer can still be compared.
 assert.deepEqual(await sources.get(args),{settlementId,eligible:true,version:2,link:null});
 assert.equal((await sources.record(unlink)).replayed,true);
 assert.equal(state.audits.at(-1).action,'payments.source_unlinked');
 assert.equal(state.postings.length,1);
});

test('source candidates are exact posted payer records and exclude all active links across postings',async()=>{
 const fixture=setup(),{sources,state}=fixture;
 const first=await postedPayment(fixture,true),second=await postedPayment(fixture,true);
 const args={auth:owner,settlementId:first,kind:'gift'};
 const gift=reference('gift'),other={...reference('gift'),party_id:randomUUID()};
 state.sources.push(other,gift,...Array.from({length:25},()=>reference('gift')));
 const page=await sources.candidates(args);
 assert.equal(page.hasMore,true);assert.equal(page.candidates.length,25);
 assert.deepEqual(page.candidates[0],{kind:'gift',sourceId:gift.source_id,termVersion:null,sourceVersion:3,
  label:gift.label,amountMinor:12345,currency:'CAD',currencyScale:2});
 assert.equal((await sources.candidates({...args,page:2})).candidates.length,1);
 await assert.rejects(sources.record(sourceInput(first,other)),{status:409});
 await assert.rejects(sources.record(sourceInput(first,reference('gift'))),{status:404});
 await assert.rejects(sources.record(sourceInput(first,{...gift,term_version:1})),{status:400});
 await assert.rejects(sources.record(sourceInput(first,{...gift,source_version:2})),{status:409});
 const input=sourceInput(first,gift);
 await sources.record(input);
 await assert.rejects(sources.record({...input,auth:staff}),{status:403});
 await assert.rejects(sources.record({...input,auth:owner}),{status:409});
 await assert.rejects(sources.record(sourceInput(second,gift)),{status:409});
 assert.equal((await sources.candidates({...args,settlementId:second})).hasMore,false);
 state.sources[1].live=false;
 assert.equal((await sources.get(args)).link.current,false);
 await sources.record(sourceInput(first,gift,1,false));
 await assert.rejects(sources.record(sourceInput(second,gift)),{status:409});
 state.sources[1].live=true;
 assert.equal((await sources.record(sourceInput(second,gift))).linked,true);
 assert.equal(state.sources.length,27);
});

// What the routes send (the service result as JSON), read by the parsers the screens use, in the screens' order.
test('an adjustment started before a source comparison never reaches the adapter, and the same request retries later',async()=>{
 const fixture=setup(),{mutate,sources,state,simulated}=fixture;
 const settlementId=await postedPayment(fixture),intentId=state.settlements.at(-1).intent_id;
 const dues=reference();state.sources.push(dues);
 await sources.record(sourceInput(settlementId,dues));
 state.links.at(-1).at='2028-01-02T13:00:00.001Z';
 const input=adjustment(intentId,'refund',2,1),calls=simulated.length;
 await assert.rejects(mutate(input),{status:409});
 assert.equal(simulated.length,calls);
 state.now='2028-01-02T13:00:00.002Z';
 assert.equal((await mutate(input)).version,3);
 assert.equal(simulated.length,calls+1);
});

test('the payment screens read what the server returns after a posting is refunded and disputed',async()=>{
 const fixture=setup(),{sources,state,settlements,get}=fixture;
 const settlementId=await postedPayment(fixture),intentId=state.settlements.at(-1).intent_id;
 const wire=result=>JSON.parse(JSON.stringify(result));
 const client={async request(path){
  const url=new URL(path,'http://local'),[,,area,first,part]=url.pathname.split('/');
  const page=Number(url.searchParams.get('page')??1),auth=admin;
  if(area==='intents')return wire(await get({auth,intentId:first,page}));
  if(part==='source')return wire(await sources.get({auth,settlementId:first}));
  if(part==='candidates')return wire(await sources.candidates({auth,settlementId:first,kind:url.searchParams.get('kind'),page}));
  return wire(await settlements.get({auth,settlementId:first,page}));
 }};
 const load=async()=>{
  const data=await createSettlementsApi(client).detail(settlementId,1);
  const selected=await createPaymentsApi(client).detail(data.settlement.intentId);
  checkMatch(data.settlement,selected,data.afterPosting);
  return {data,selected,api:sourceApi(client,data.settlement,{dues:true,gift:true},data.afterPosting)};
 };
 await fixture.mutate(adjustment(intentId,'refund',2,2345));
 await fixture.mutate(adjustment(intentId,'dispute',3,1000));
 let view=await load();
 assert.deepEqual(view.data.afterPosting,{refundedMinor:2345,lostMinor:0,disputedMinor:1000});
 assert.equal(view.selected.settlement.status,'posted');
 assert.equal((await view.api.get()).eligible,false);
 await fixture.mutate(adjustment(intentId,'loss',4));
 state.sources.push({...reference(),amount_minor:9000});
 view=await load();
 assert.deepEqual(view.data.afterPosting,{refundedMinor:2345,lostMinor:1000,disputedMinor:0});
 const current=await view.api.get();assert.equal(current.eligible,true);
 const [item]=(await view.api.candidates('dues',1)).candidates;
 assert.equal(item.amountMinor,9000);
 const command=sourceCommand(view.data.settlement,{dues:true},current,item,true,view.data.afterPosting);
 await sources.record({auth:admin,settlementId,body:command.body});
 assert.equal((await view.api.get()).link.current,true);
});

test('the owed-amount function keeps the gift and dues eligibility rules',()=>{
 const body=MIGRATIONS.flatMap(m=>m.statements).find(s=>s.includes('FUNCTION public.wimblo_crm_payment_due('));
 assert.match(body,/gift_type NOT IN \('in_kind','fee_payment'\)/);assert.match(body,/payment_method<>'in_kind'/);
 assert.match(body,/displayTimezone/);assert.match(body,/action='cancel'/);assert.match(body,/status='assessed'/);
});

test('a posting links only what is still held, never while disputed or for a merged or retired payer',async()=>{
 const fixture=setup(),{sources,state,settlements}=fixture;
 const pending=await settlements.mutate(payout());
 await assert.rejects(sources.get({auth:admin,settlementId:pending.settlementId}),{status:409});
 const settlementId=await postedPayment(fixture),args={auth:owner,settlementId};
 const dues=reference();state.sources.push(dues);
 const intentId=state.settlements.at(-1).intent_id;
 await fixture.mutate(adjustment(intentId,'refund',2,1));
 assert.deepEqual((await settlements.get(args)).afterPosting,{refundedMinor:1,lostMinor:0,disputedMinor:0});
 assert.equal((await sources.get(args)).eligible,true);
 await assert.rejects(sources.record(sourceInput(settlementId,dues)),{status:409});
 assert.equal((await sources.candidates({...args,kind:'dues'})).candidates.length,0);
 state.sources[0].amount_minor=12344; // a refused write restores cloned state
 assert.equal((await sources.candidates({...args,kind:'dues'})).candidates.length,1);
 await fixture.mutate(adjustment(intentId,'dispute',3,1));
 assert.equal((await sources.get(args)).eligible,false);
 await assert.rejects(sources.record(sourceInput(settlementId,dues)),{status:409});
 await fixture.mutate(adjustment(intentId,'release',4));
 state.party.linkable=false;
 assert.equal((await sources.get(args)).eligible,false);
 await assert.rejects(sources.record(sourceInput(settlementId,dues)),{status:409});
 state.party.linkable=true;
 assert.equal((await sources.get(args)).eligible,true);
 state.disabled='membership';state.paused='fundraising';
 assert.equal((await sources.get(args)).eligible,false);
 await assert.rejects(sources.record(sourceInput(settlementId,dues)),{status:403});
});
