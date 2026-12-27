import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {canonicalJson,sha256} from '../server/persistence/contract.js';
import {createMarketingDefinitionService} from '../server/production/marketingDefinitions.js';
import {createMarketingRunService} from '../server/production/marketingRuns.js';

const tenantId=randomUUID(),campaignId=randomUUID(),audienceId=randomUUID(),templateId=randomUUID();
const session=role=>({identityId:randomUUID(),tenantId,membership:{role,status:'active'},tenant:{status:'active'}});
const owner=session('owner'),admin=session('admin'),staff=session('staff');
const at='2026-12-20T16:30:30.000Z',eventAt='2026-12-20T16:30:30.005Z';
const read={auth:staff,campaignId,version:2};
const request=sourceDigest=>({auth:owner,campaignId,body:{requestId:randomUUID(),expectedVersion:2,sourceDigest}});
function contact(i){
 const party_id=randomUUID();
 return {party_id,party_name:'Person '+i,party_version:1,contact_id:randomUUID(),normalized_value:'member'+i+'@example.invalid',
  contact_version:1,profile_version:2,version:3,decision_contact_version:1,decision_party_id:party_id,
  active:true,is_primary:true,consent:'granted',suppressed:false};
}
async function setup(count=1){
 const state={campaign:{campaign_id:campaignId,version:2,status:'approved',is_current:true,sources_current:true,
  audience_id:audienceId,audience_version:1,template_id:templateId,template_version:2,recipient_count:count},
  matches:Array.from({length:count},(_,i)=>contact(i)),receipts:new Map(),audits:[]};
 state.frozen=state.matches.map((r,i)=>({position:i+1,party_id:r.party_id,party_name:r.party_name,party_version:r.party_version,
  contact_id:r.contact_id,email:r.normalized_value,contact_version:r.contact_version,consent_version:r.version,profile_version:r.profile_version}));
 const simulated=[],envelopes=[],proofs=new Map();
 const sign=event=>{
  const envelope={payload:canonicalJson(event),signature:randomUUID().replaceAll('-','').repeat(2)};
  proofs.set(envelope.signature,event);return envelope;
 };
 const provider={mode:'test_only',simulate(input){
  simulated.push(input);
  const proof=sign({...input,kind:'simulation_completed',eventId:randomUUID(),at:eventAt,...state.override});
  envelopes.push(proof);return proof;
 },verify({payload,signature}){
  const accepted=proofs.get(signature);
  if(!accepted||canonicalJson(accepted)!==payload)throw new Error('invalid');
  return accepted;
 }};
 const one=row=>({rows:row?[row]:[]});
 const db={async query(sql,args=[]){
  if(sql.includes('wimblo_crm_write_gate')||sql.includes('pg_advisory_xact_lock'))return one();
  if(sql.startsWith('FETCH')){
   const rows=state.matches.slice(state.index,state.index+256);state.index+=rows.length;return {rows};
  }
  if(sql.startsWith('CLOSE'))return one();
  assert.equal(args[0],tenantId);
  const op=sql.match(/\/\*marketing:([a-z-]+)\*\//)?.[1];
  switch(op){
   case 'actor':return one({role:[owner,admin,staff].find(a=>a.identityId===args[1])?.membership.role});
   case 'request':return one(state.receipts.get(args[1]));
   case 'remember':{
    const [,id,actor_identity_id,request_sha256,json]=args;
    state.receipts.set(id,{actor_identity_id,request_sha256,result:JSON.parse(json)});break;
   }
   case 'audience':return one({audience_id:audienceId,version:1,party_type:'person',tag:'Team',list_name:null});
   case 'preview':state.index=0;return one();
   case 'run-campaign':
    assert.match(sql,/marketing_templates/);assert.match(sql,/marketing_audiences/);
    return one(args[1]===campaignId&&args[2]===2?{...state.campaign,frozen_count:String(state.frozen.length)}:null);
   case 'run-facts':
    assert.match(sql,/ORDER BY position/);assert.equal(args[1],campaignId);assert.equal(args[2],2);
    return {rows:state.frozen.slice(args[3],args[4])};
   case 'run':case 'proof':{
    assert.match(sql,/marketing_test_events/);assert.match(sql,/marketing_test_runs/);
    const row=state.run&&state.event?{...state.run,...state.event}:null;
    return one(row);
   }
   case 'save-run':{
    const [tenant_id,run_id,campaign_id,campaign_version,simulated_count,source_digest,actor_identity_id,request_id,run_at]=args;
    state.run={tenant_id,run_id,campaign_id,campaign_version,simulated_count,source_digest,actor_identity_id,request_id,run_at};break;
   }
   case 'save-event':{
    const [,event_id,run_id,kind,payload_sha256,event_at]=args;
    state.event={event_id,run_id,kind,payload_sha256,event_at};break;
   }
   default:assert.fail(sql);
  }
  return {rowCount:1};
 }};
 const tenantPool={async withTransaction(id,fn){
  assert.equal(id,tenantId);const before=structuredClone(state);
  try{return await fn(db);}catch(error){
   for(const key of Object.keys(state))delete state[key];Object.assign(state,before);throw error;}
 }};
 const options={tenantPool,provider,clock:()=>new Date(at),
  moduleService:{async authorize({code,action}){return {allowed:state.disabled!==code&&!(state.paused===code&&action==='write')};}},
  auditService:{async assertActor(tx,id,actor,auth){assert.equal(tx,db);assert.equal(actor,auth.identityId);},
   async recordInTransaction(tx,event){assert.equal(tx,db);if(state.fail)throw new Error('Audit failure');state.audits.push(event);}}
 };
 const preview=await createMarketingDefinitionService(options).preview({auth:staff,audienceId,version:1});
 state.campaign.source_digest=preview.sourceDigest;
 return {state,options,provider,simulated,envelopes,sign,input:request(preview.sourceDigest),
  ...createMarketingRunService(options),trusted:createMarketingRunService({tenantPool,provider})};
}

test('default disabled exposes zero sent, allows staff review and never attempts simulation',async()=>{
 const {options,input,simulated,state}=await setup();
 const disabled=createMarketingRunService({...options,provider:undefined});
 assert.deepEqual(await disabled.status(read),{mode:'disabled',sent:0,current:true,eligible:true,run:null});
 await assert.rejects(disabled.simulate(input),{status:409,message:'Not available yet: no email provider is connected.'});
 await assert.rejects(disabled.status({...read,campaignId:randomUUID()}),{status:404});
 state.campaign.status='draft';await assert.rejects(disabled.status(read),{status:409});
 assert.equal(simulated.length+state.receipts.size,0);
});

test('test-only run sees opaque IDs only and preserves signed evidence, original receipt and zero sent after withdrawal',async()=>{
 const {simulate,input,simulated,envelopes,state,status}=await setup(513);
 const result=await simulate(input),{runId}=result;
 assert.deepEqual(result,{runId,requestId:input.body.requestId,campaignId,version:2,simulatedCount:513,sent:0,replayed:false});
 assert.deepEqual(simulated,[{tenantId,campaignId,version:2,runId,simulatedCount:513}]);
 assert.equal(state.event.payload_sha256,sha256(envelopes[0].payload));
 assert.equal(state.audits[0].action,'marketing.test_run_recorded');
 assert.deepEqual(state.audits[0].details,{version:2,runId,simulatedCount:513,sent:0});
 assert.doesNotMatch(JSON.stringify([state.audits,state.run,state.event,[...state.receipts.values()]]),/signature|@example.invalid|Person 0/);
 const expected={mode:'test_only',sent:0,current:true,eligible:true,run:{runId,version:2,at,simulatedCount:513,
  events:[{eventId:state.event.event_id,kind:'simulation_completed',at:eventAt}]}};
 assert.deepEqual(await status(read),expected);
 await assert.rejects(simulate(request(input.body.sourceDigest)),{status:409});
 await assert.rejects(simulate({...input,auth:admin}),{status:409});
 state.matches[512].suppressed=true;
 assert.deepEqual(await status(read),{...expected,eligible:false});
 assert.deepEqual(await simulate(input),{...result,replayed:true});
 assert.equal(simulated.length,1);assert.equal(state.audits.length,1);
});

test('never calls adapter for stale sources, altered frozen rows, wrong count, stale digest or superseded approval',async()=>{
 const {simulate,input,state,simulated,status}=await setup(257);
 const stale=async()=>{assert.equal((await status(read)).eligible,false);await assert.rejects(simulate(input),{status:409});};
 state.campaign.is_current=false;await stale();state.campaign.is_current=true;
 state.campaign.sources_current=false;await stale();state.campaign.sources_current=true;
 state.matches[256].profile_version++;await stale();state.matches[256].profile_version--;
 state.matches[256].consent='withdrawn';await stale();state.matches[256].consent='granted';
 state.frozen[256].email='mismatch@example.invalid';await stale();state.frozen[256].email=state.matches[256].normalized_value;
 state.frozen.pop();await stale();
 await assert.rejects(simulate(request('0'.repeat(64))),{status:409});assert.equal(simulated.length,0);
});

test('trusted ingest accepts only a verified proof matching the exact persisted event, including after rollback',async()=>{
 const {trusted,simulate,input,envelopes,sign,state}=await setup();
 state.fail=true;await assert.rejects(simulate(input),/Audit failure/);
 await assert.rejects(trusted.ingest(envelopes[0]),{status:403});
 state.fail=false;const result=await simulate(input);
 const proof=envelopes[1],event=JSON.parse(proof.payload);
 assert.deepEqual(await trusted.ingest(proof),{eventId:event.eventId,runId:result.runId,replayed:true});
 for(const invalid of [{payload:proof.payload},{...proof,payload:proof.payload+' '},{...proof,verified:true},envelopes[0],
  sign({...event,eventId:randomUUID()}),sign({...event,runId:randomUUID()}),sign({...event,simulatedCount:2}),
  sign({...event,version:3}),sign({...event,kind:'delivered'}),sign({...event,at}),sign({...event,extra:true})]){
  await assert.rejects(trusted.ingest(invalid),{status:403});
 }
 state.event.payload_sha256='0'.repeat(64);
 await assert.rejects(trusted.ingest(proof),{status:403});
 assert.equal(state.receipts.size,1);
});

test('invalid proof fails closed, authorization is repeated on retry, role restrictions do not depend on provider',async()=>{
 const {simulate,input,state,status}=await setup();
 for(const override of [{campaignId:randomUUID()},{tenantId:randomUUID()},{version:4},{kind:'accepted'},{runId:randomUUID()}]){
  state.override=override;await assert.rejects(simulate(input),{status:403});
 }
 assert.equal(state.receipts.size+state.audits.length,0);state.override={};
 await simulate(input);await assert.rejects(simulate({...input,auth:staff}),{status:403});
 await assert.rejects(status({...read,auth:session('viewer')}),{status:403});
 state.paused='marketing';await assert.rejects(simulate(input),{status:403});await status(read);
 state.disabled='core';await assert.rejects(status(read),{status:403});
});
