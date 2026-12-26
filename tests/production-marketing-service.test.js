import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createMarketingService} from '../server/production/marketingService.js';

import {marketingContactSource,marketingContact} from '../server/production/marketingRepository.js';

const tenantId=randomUUID(),contactId=randomUUID(),partyId=randomUUID(),at='2026-12-20T13:00:00.000Z';
const session=role=>({identityId:randomUUID(),tenantId,membership:{role,status:'active'},tenant:{status:'active'}});
const owner=session('owner'),admin=session('admin'),staff=session('staff');
const command=(action,expectedVersion=0,contactVersion=1,partyVersion=1)=>({auth:owner,contactId,
 body:{requestId:randomUUID(),action,expectedVersion,contactVersion,partyVersion,reason:'Documented source #123'}});
const detail={auth:staff,contactId};
function setup(){
 const source={contact_id:contactId,party_id:partyId,party_name:'Garden Society',normalized_value:'garden@example.test',
  display_value:'Different address',contact_version:1,party_version:1,is_primary:true,active:true,verified_at:at};
 const state={source,events:[],audits:[],receipts:new Map(),count:1,queries:[]};
 const one=row=>({rows:row?[row]:[]});
 const row=()=>{
  const last=state.events.at(-1);
  return {...state.source,version:last?.version,consent:last?.consent,suppressed:last?.suppressed,
   decision_contact_version:last?.contact_version,decision_party_id:last?.party_id};
 };
 const db={async query(sql,args=[]){
  if(sql.includes('/*party:unmerged*/'))return {rows:[],rowCount:0};
  if(sql.includes('wimblo_crm_write_gate')||sql.includes('pg_advisory_xact_lock'))return one();
  assert.equal(args[0],tenantId);
  const op=sql.match(/\/\*marketing:([a-z-]+)\*\//)?.[1];
  state.queries.push(op);
  switch(op){
   case 'actor':{
    assert.match(sql,/wimblo_crm_customization_role/);assert.match(sql,/FOR SHARE/);
    const role=[owner,admin,staff].find(a=>a.identityId===args[1])?.membership.role;
    return one({role:state.role??role});
   }
   case 'contacts':
    assert.match(sql,/strpos\(/i);assert.doesNotMatch(sql,/ILIKE/);
    assert.equal(args[1],state.q??'');assert.match(sql,/LIMIT 26/);
    return {rows:Array.from({length:state.count},(_,i)=>({...row(),contact_id:String(i)})).slice(args[2],args[2]+26)};
   case 'contact':
    assert.match(sql,/type='email'/);assert.match(sql,/is_deceased/);
    assert.match(sql,/import_retired_at/);assert.match(sql,/normalized_value/);
    assert.match(sql,/\[:space:\]/);
    if(sql.includes('FOR UPDATE'))state.locked=true;
    return one(args[1]===contactId?row():null);
   case 'history':
    assert.equal(args[1],contactId);assert.match(sql,/contact_version/);assert.match(sql,/ORDER BY version DESC/);assert.match(sql,/LIMIT 26/);
    return {rows:state.events.slice().reverse().slice(args[2],args[2]+26)};
   case 'request':return one(state.receipts.get(args[1]));
   case 'record':{
    assert.equal(state.locked,true);
    const [,contact_id,party_id,version,contact_version,party_version,action,consent,suppressed,reason,actor_identity_id,request_id,at]=args;
    assert.deepEqual([contact_id,party_id],[contactId,partyId]);
    state.events.push({contact_id,party_id,version,contact_version,party_version,action,consent,suppressed,reason,actor_identity_id,request_id,at});
    break;
   }
   case 'remember':{
    const [,id,actor_identity_id,request_sha256,json]=args;
    state.receipts.set(id,{actor_identity_id,request_sha256,result:JSON.parse(json)});break;
   }
   default:assert.fail(sql);
  }
  return {rowCount:1};
 }};
 const service=createMarketingService({clock:()=>new Date(at),
  tenantPool:{async withTransaction(id,fn){
   assert.equal(id,tenantId);const before=structuredClone(state);
   try{return await fn(db);}catch(error){Object.assign(state,before);throw error;}
  }},
  moduleService:{async authorize({tenantId:id,code,action},tx){
   assert.equal(id,tenantId);assert.equal(tx,db);
   return {allowed:state.disabled!==code&&!(state.paused===code&&action==='write')};
  }},
  auditService:{async assertActor(tx,id,actor,auth){
   assert.equal(tx,db);assert.equal(actor,auth.identityId);
  },async recordInTransaction(tx,entry){
   assert.equal(tx,db);if(state.failAudit)throw new Error('Audit failed');state.audits.push(entry);
  }}});
 return {state,...service};
}

test('verified CRM email starts without consent; literal search and history page 25 contacts at a time',async()=>{
 const {state,get,list}=setup();
 const contact={contactId,partyId,partyName:'Garden Society',email:'garden@example.test',contactVersion:1,partyVersion:1,
  active:true,primary:true,version:0,consent:'unknown',suppressed:false,eligible:false};
 assert.deepEqual(await get(detail),{contact,events:[],page:1,hasMore:false});
 state.count=26;state.q='%_garden';
 const input={auth:staff,q:state.q};
 const page=await list(input);
 assert.equal(page.contacts.length,25);assert.equal(page.hasMore,true);assert.equal(page.page,1);
 assert.deepEqual(await list({...input,page:2}),{contacts:[{...contact,contactId:'25'}],hasMore:false,page:2});
 await assert.rejects(get({...detail,contactId:randomUUID()}),{status:404});
});

test('suppression withdraws consent, release never reinstates it and a separate fresh grant is required',async()=>{
 const {state,decide,get}=setup();
 const check=async(consent,suppressed,eligible)=>{
  const {contact}=await get(detail);
  assert.deepEqual([contact.consent,contact.suppressed,contact.eligible],[consent,suppressed,eligible]);
 };
 await assert.rejects(decide(command('release')),{status:409});
 await decide(command('grant'));await check('granted',false,true);
 await assert.rejects(decide(command('grant',1)),{status:409});
 await decide(command('suppress',1));await check('withdrawn',true,false);
 for(const action of ['grant','withdraw','suppress'])await assert.rejects(decide(command(action,2)),{status:409});
 await decide(command('release',2));await check('withdrawn',false,false);
 await assert.rejects(decide(command('withdraw',3)),{status:409});
 await decide(command('grant',3));await check('granted',false,true);
 await decide(command('withdraw',4));await check('withdrawn',false,false);
 await decide(command('suppress',5));await check('withdrawn',true,false);
 assert.deepEqual(state.audits.map(a=>a.action),['marketing.contact_granted','marketing.contact_suppressed',
  'marketing.contact_released','marketing.contact_granted','marketing.contact_withdrawn','marketing.contact_suppressed']);
});

test('current contact version and ownership bind permission; changed party label does not invalidate it',async()=>{
 const {state,decide,get}=setup();
 await decide(command('grant'));
 state.source.party_version=2;
 assert.equal((await get(detail)).contact.eligible,true);
 state.source.party_id=randomUUID();
 assert.equal((await get(detail)).contact.eligible,false);
 state.source.party_id=partyId;state.source.contact_version=2;
 const changed=(await get(detail)).contact;
 assert.equal(changed.eligible,false);assert.equal(changed.consent,'unknown');
 for(const input of [command('grant',0,2,2),command('grant',1,1,2),command('grant',1,2,1)]){
  await assert.rejects(decide(input),{status:409});
 }
 await decide(command('grant',1,2,2));
 assert.deepEqual((await get(detail)).events.map(event=>event.contactVersion),[2,1]);
 state.source.is_primary=false;
 assert.equal((await get(detail)).contact.eligible,false);
 await decide(command('suppress',2,2,2));
 state.source.contact_version=3;
 assert.equal((await get(detail)).contact.suppressed,true);
 await decide(command('release',3,3,2));
 state.source.contact_version=4;
 assert.equal((await get(detail)).contact.consent,'withdrawn');
 await assert.rejects(decide(command('grant',4,4,2)),{status:409});
});

test('planning eligibility requires a matching subtype and rejects control, bidi and zero-width characters',()=>{
 assert.match(marketingContactSource,/LEFT JOIN organizations org ON org.tenant_id=p.tenant_id AND org.party_id=p.party_id/);
 assert.match(marketingContactSource,/p.party_type='organization' AND org.party_id IS NOT NULL/);
 assert.match(marketingContactSource,/p.party_type='person' AND person.is_deceased=false/);
 assert.ok(marketingContactSource.includes(String.raw`c.normalized_value !~ U&'[[:cntrl:]\0080-\009F\00AD\061C\180E\200B-\200F\2028-\202E\2060-\206F\FEFF]'`));
 const {state}=setup();
 const granted={...state.source,consent:'granted',decision_contact_version:1,decision_party_id:partyId,active:false};
 assert.equal(marketingContact(granted).eligible,false);
});

test('inactive records accept withdrawals and suppressions, never grants or releases',async()=>{
 const {state,decide}=setup();
 state.source.active=false;
 await assert.rejects(decide(command('grant')),{status:409});
 await decide(command('withdraw'));await decide(command('suppress',1));
 await assert.rejects(decide(command('release',2)),{status:409});
});

test('replay is actor, target and body bound, audit and receipt retain neither reason nor address',async()=>{
 const {state,decide,get}=setup(),input=command('grant');
 const result=await decide(input);
 assert.deepEqual(result,{requestId:input.body.requestId,contactId,version:1,action:'grant',replayed:false});
 await decide(command('withdraw',1));
 state.source.contact_version=2;
 assert.deepEqual(await decide(input),{...result,replayed:true});
 for(const changed of [{...input,auth:admin},{...input,contactId:randomUUID()},{...input,body:{...input.body,reason:'Other evidence'}}]){
  await assert.rejects(decide(changed),{status:409});
 }
 assert.equal(state.events.length,2);assert.equal(state.receipts.size,2);assert.equal(state.audits.length,2);
 const audit=state.audits[0];
 assert.equal(audit.targetType,'marketing_contact');assert.equal(audit.targetId,contactId);
 assert.equal(audit.transactionKey,input.body.requestId);
 assert.deepEqual(audit.details,{version:1,contactVersion:1,partyVersion:1});
 for(const value of [input.body.reason,state.source.normalized_value]){
  assert.ok(!JSON.stringify([state.audits,[...state.receipts.values()]]).includes(value));
 }
 assert.deepEqual((await get(detail)).events[1],{version:1,contactVersion:1,action:'grant',reason:input.body.reason,actorIdentityId:owner.identityId,at});
});

test('history is newest first, includes earlier reasons, and audit failure restores prior decision',async()=>{
 const {state,decide,get}=setup();
 for(let i=0;i<26;i++)await decide(command(i%2?'withdraw':'grant',i));
 const first=await get(detail);assert.equal(first.events.length,25);assert.equal(first.events[0].version,26);assert.equal(first.hasMore,true);
 const second=await get({...detail,page:2});assert.equal(second.events[0].version,1);assert.equal(second.hasMore,false);
 state.failAudit=true;await assert.rejects(decide(command('grant',26)),/Audit failed/);
 assert.equal(state.events.length,26);assert.equal(state.receipts.size,26);assert.equal(state.audits.length,26);
});

test('reads and retries recheck current membership and module access, including suspended read-only Marketing',async()=>{
 const {state,decide,get,list}=setup(),input=command('grant');
 await decide(input);
 for(const auth of [session('viewer'),session('helper'),{...staff,tenant:{status:'disabled'}}]){
  await assert.rejects(list({auth}),{status:403});
 }
 await assert.rejects(decide({...input,auth:staff}),{status:403});
 state.paused='marketing';assert.equal((await get(detail)).contact.eligible,true);
 await assert.rejects(decide(input),{status:403});
 state.paused='core';await assert.rejects(get(detail),{status:403});
 state.paused=null;
 for(const code of ['marketing','core']){
  state.disabled=code;await assert.rejects(get(detail),{status:403});await assert.rejects(decide(input),{status:403});
 }
 state.disabled=null;state.role='staff';await assert.rejects(decide(input),{status:403});
});
