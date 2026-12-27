import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createMembershipDuesService} from '../server/production/membershipDues.js';

const tenantId=randomUUID(),enrollmentId=randomUUID(),at='2027-01-01T01:02:03.000Z';
const session=role=>({tenantId,identityId:randomUUID(),tenant:{status:'active'},membership:{role,status:'active'}});
const owner=session('owner'),admin=session('admin'),staff=session('staff');
const base={auth:owner,enrollmentId};
const assess=(termVersion=1,expectedVersion=0,expectedTermVersion=1)=>({...base,termVersion,
 body:{requestId:randomUUID(),action:'assess',expectedTermVersion,expectedVersion,amountMinor:1234,currency:'KWD',
  currencyScale:3,reason:'Internal reference'}});
const cancel=(version=1,expectedTermVersion=1)=>{
 const input=assess(1,version,expectedTermVersion);input.body.action='void';return input;
};

function setup(){
 const state={current:{version:1,action:'enroll',party_active:true,cancelled_on:null},dues:[],receipts:new Map(),audits:[]};
 const one=row=>({rows:row?[row]:[]});
 const terms=()=>Array.from({length:state.current.version-(state.current.action==='cancel'?1:0)},(_,i)=>({
  term_version:i+1,plan_name:'Garden club',starts_on:'2025-01-01',ends_on:'2025-12-31',
  ...state.dues.findLast(d=>d.term_version===i+1)
 })).reverse();
 const db={async query(sql,args=[]){
  if(sql.includes('wimblo_crm_write_gate')||sql.includes('pg_advisory_xact_lock'))return one();
  assert.equal(args[0],tenantId);
  const op=sql.match(/\/\*membership:([a-z-]+)\*\//)?.[1];
  switch(op){
   case 'actor':return one({role:state.role??[owner,admin,staff].find(s=>s.identityId===args[1])?.membership.role,at:new Date(at)});
   case 'enrollment':return one(args[1]===enrollmentId?state.current:null);
   case 'dues-term':case 'dues-list':
    assert.match(sql,/t.action IN \('enroll','renew'\)/);
    assert.match(sql,/plan.version=t.plan_version/);assert.match(sql,/ORDER BY .*version DESC/);
    if(args[1]!==enrollmentId)return one();
    if(op==='dues-term')return one(terms().find(t=>t.term_version===args[2]));
    assert.match(sql,/LIMIT 26 OFFSET/);
    return {rows:terms().slice(args[2],args[2]+26)};
   case 'dues-totals':{
    assert.match(sql,/DISTINCT ON \(term_version\)/);
    assert.match(sql,/sum\(amount_minor\)::text/i);
    assert.doesNotMatch(sql,/LIMIT/);assert.match(sql,/WHERE status='assessed'/);
    const totals=new Map();
    for(const row of terms())if(row.status==='assessed'){
     const {currency,currency_scale}=row;
     totals.set(currency,{currency,currency_scale,assessed_minor:String(BigInt(totals.get(currency)?.assessed_minor??0)+BigInt(row.amount_minor))});
    }
    return {rows:[...totals.values()].sort((a,b)=>a.currency.localeCompare(b.currency))};
   }
   case 'dues-history':
    assert.match(sql,/ORDER BY version DESC LIMIT 26 OFFSET/);
    return {rows:state.dues.filter(d=>d.term_version===args[2]).reverse().slice(args[3],args[3]+26)};
   case 'dues-record':{
    const [,id,term_version,version,enrollment_version,status,amount,currency,currency_scale,reason,actor_identity_id,request_id,stamp,due_on]=args;
    assert.equal(id,enrollmentId);assert.equal(stamp,at);
    state.dues.push({term_version,version,enrollment_version,status,amount_minor:String(amount),currency,currency_scale,reason,
     actor_identity_id,request_id,at:stamp,due_on});break;
   }
   case 'request':return one(state.receipts.get(args[1]));
   case 'remember':{
    const [,key,actor_identity_id,request_sha256,json]=args;
    state.receipts.set(key,{actor_identity_id,request_sha256,result:JSON.parse(json)});break;
   }
   default:assert.fail(sql);
  }
  return {rowCount:1};
 }};
 const service=createMembershipDuesService({
  tenantPool:{async withTransaction(id,fn){assert.equal(id,tenantId);const before=structuredClone(state);
   try{return await fn(db);}catch(error){Object.assign(state,before);throw error;}
  }},
  moduleService:{async authorize({code,action}){return {allowed:state.disabled!==code&&!(state.paused===code&&action==='write')};}},
  auditService:{async assertActor(tx,id,actor,auth){assert.equal(tx,db);assert.equal(actor,auth.identityId);},
   async recordInTransaction(tx,entry){assert.equal(tx,db);if(state.fail)throw new Error('Audit failed');state.audits.push(entry);}}
 });
 return {state,...service};
}

test('historical term assessment, exact reversal and correction preserve private reason only in decision views',async()=>{
 const {state,list,history,record}=setup(),input=assess();
 const term={termVersion:1,planName:'Garden club',startsOn:'2025-01-01',endsOn:'2025-12-31',assessment:null};
 assert.deepEqual(await list(base),{enrollmentId,enrollmentVersion:1,cancelled:false,terms:[term],page:1,hasMore:false,totals:[]});
 const result=await record(input);
 assert.deepEqual(result,{requestId:input.body.requestId,enrollmentId,termVersion:1,version:1,status:'assessed',replayed:false});
 assert.deepEqual((await list(base)).totals,[{currency:'KWD',currencyScale:3,assessedMinor:'1234'}]);
 await assert.rejects(record(assess(1,1)),{status:409});
 for(const changes of [{amountMinor:1235},{currency:'BHD'}]){
  const wrong=cancel();Object.assign(wrong.body,changes);await assert.rejects(record(wrong),{status:409});
 }
 await record(cancel());assert.deepEqual((await list(base)).totals,[]);
 assert.equal((await list(base)).terms[0].assessment.status,'void');
 await assert.rejects(record(cancel(2)),{status:409});
 const correction=assess(1,2);Object.assign(correction.body,{amountMinor:321,currency:'JPY',currencyScale:0});
 await record(correction);
 const log=await history({...base,termVersion:1});
 assert.equal(log.events.length,3);assert.equal(log.hasMore,false);assert.equal(log.page,1);
 assert.deepEqual(log.events[0],{version:3,status:'assessed',amountMinor:321,currency:'JPY',currencyScale:0,
  dueOn:'2025-01-01',reason:input.body.reason,actorIdentityId:owner.identityId,at});
 assert.deepEqual(await record(input),{...result,replayed:true});
 assert.deepEqual(state.audits.map(a=>a.action),['membership.dues_assessed','membership.dues_voided','membership.dues_assessed']);
 assert.deepEqual(state.audits[0].details,{version:1,termVersion:1,enrollmentVersion:1});
 assert.doesNotMatch(JSON.stringify([state.audits,[...state.receipts.values()]]),/Internal reference|amountMinor|KWD|JPY/);
});

test('cross-page totals keep currencies separate and stay exact above the largest safe JavaScript integer',async()=>{
 const {state,record,list}=setup();state.current.version=27;
 for(const termVersion of [1,2,3,27]){
  const input=assess(termVersion,0,27);
  if(termVersion<=2)Object.assign(input.body,{amountMinor:Number.MAX_SAFE_INTEGER,currency:'USD',currencyScale:2});
  if(termVersion===3)Object.assign(input.body,{currency:'JPY',currencyScale:0});
  await record(input);
 }
 const first=await list(base),last=await list({...base,page:2});
 assert.equal(first.terms.length,25);assert.equal(first.hasMore,true);assert.equal(last.hasMore,false);
 assert.deepEqual(first.totals,[{currency:'JPY',currencyScale:0,assessedMinor:'1234'},
  {currency:'KWD',currencyScale:3,assessedMinor:'1234'},{currency:'USD',currencyScale:2,assessedMinor:'18014398509481982'}]);
 assert.deepEqual(last.totals,first.totals);assert.equal(last.terms[0].assessment.amountMinor,Number.MAX_SAFE_INTEGER);
});

test('current enrollment version guards each term independently, cancellation and inactivation only permit void',async()=>{
 const {state,record,list,history}=setup();const initial=assess(),saved=await record(initial);
 state.current.version=2;await assert.rejects(record(cancel()),{status:409});
 state.current.party_active=false;await assert.rejects(record(assess(2,0,2)),{status:409});
 Object.assign(state.current,{action:'cancel',version:3,cancelled_on:'2027-01-01'});
 const result=await list(base);
 assert.equal(result.cancelled,true);assert.equal(result.terms.length,2);assert.equal(result.totals.length,1);
 await assert.rejects(history({...base,termVersion:3}),{status:404});
 await assert.rejects(record(assess(3,0,3)),{status:404});
 await assert.rejects(record(assess(2,0,3)),{status:409});
 await record(cancel(1,3));assert.deepEqual((await list(base)).totals,[]);
 assert.deepEqual(await record(initial),{...saved,replayed:true});
});

test('history pages never mix terms and only owner/admin can read or write',async()=>{
 const {history,record,list,state}=setup();
 for(let i=0;i<26;i++)await record(i%2?cancel(i):assess(1,i));
 const first=await history({...base,termVersion:1}),next=await history({...base,termVersion:1,page:2});
 assert.equal(first.events.length,25);assert.equal(first.hasMore,true);assert.equal(next.events[0].version,1);
 for(const auth of [staff,session('viewer'),session('helper')]){
  await assert.rejects(list({auth,enrollmentId}),{status:403});
  await assert.rejects(history({auth,enrollmentId,termVersion:1}),{status:403});
  await assert.rejects(record({...assess(),auth}),{status:403});
 }
 state.paused='membership';await list(base);await assert.rejects(record(assess(1,26)),{status:403});
 state.disabled='core';await assert.rejects(list(base),{status:403});
});

test('replay and void are bound to actor, body and term; foreign references and audit rollback cannot create dues',async()=>{
 const {state,list,record}=setup(),input=assess();
 await assert.rejects(list({...base,enrollmentId:randomUUID()}),{status:404});
 state.fail=true;await assert.rejects(record(input),/Audit failed/);state.fail=false;
 assert.equal(state.dues.length+state.receipts.size,0);await record(input);
 for(const changed of [{...input,auth:admin},{...input,termVersion:2},{...input,body:{...input.body,reason:'Changed reason'}}]){
  await assert.rejects(record(changed),{status:409});
 }
 assert.equal(state.dues.length,1);assert.equal(state.audits.length,1);
});

test('rejects missing, inconsistent and unsupported scales, zero amounts and unsafe integers',async()=>{
 const {record}=setup();
 for(const fields of [{currencyScale:undefined},{currencyScale:2},{currency:'BTC'},{amountMinor:0},{amountMinor:1.5},{amountMinor:2**53}]){
  const input=assess();Object.assign(input.body,fields);await assert.rejects(record(input),{status:400});
 }
});

test('dues fall due when the term starts unless a date is given, and a void keeps the assessed date',async()=>{
 const {state,list,record}=setup();
 await record(assess());
 assert.equal((await list(base)).terms[0].assessment.dueOn,'2025-01-01');
 await record(cancel());
 const chosen=assess(1,2);chosen.body.dueOn='2025-02-15';await record(chosen);
 await record(cancel(3));
 assert.deepEqual(state.dues.map(d=>d.due_on),['2025-01-01','2025-01-01','2025-02-15','2025-02-15']);
});
