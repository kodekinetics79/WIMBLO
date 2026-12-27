// Membership, service and payments accept a merged person (migration 85).
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createMembershipService} from '../../server/production/membershipService.js';
import {createMembershipDuesService} from '../../server/production/membershipDues.js';
import {createMemberSelfService} from '../../server/production/memberSelf.js';
import {createServiceDesk} from '../../server/production/serviceDesk.js';
import {createServiceTaskService} from '../../server/production/serviceTasks.js';
import {createPaymentService} from '../../server/production/paymentService.js';
import {createPaymentSettlementService} from '../../server/production/paymentSettlements.js';
import {createPaymentSourceService} from '../../server/production/paymentSources.js';
import {createTestPaymentProvider} from '../../server/production/providers/paymentProvider.js';
import {mergeFixture,backup,restoresEqual,funds,code,merged,hidden,DUE} from './partyMergeFixture.js';
// A service refusal: its status, code and sentence.
const conflict=sentence=>error=>error.status===409&&error.code==='PERSISTENCE_CONFLICT'&&sentence.test(error.message);

const today=new Date().toISOString().slice(0,10);
const date=offset=>new Date(Date.parse(today+'T00:00:00.000Z')+offset*86400000).toISOString().slice(0,10);
const reason='Recorded for the merge tests';
const OVERLAP=['MEMBERSHIP_OVERLAP'],ACCESS=['MEMBER_ACCESS_ACTIVE'];
const message=pattern=>error=>pattern.test(error.message);
// Refused by the module guard itself: its constraint and its sentence, not only an error code.
const refusedBy=(constraint,pattern)=>error=>code('23514',constraint)(error)&&pattern.test(error.message);

async function modules(f){
 const w=await f.world(),deps={...f.deps,controlRepository:w.controlRepository},provider=createTestPaymentProvider();
 const membership=createMembershipService(deps),dues=createMembershipDuesService(deps),self=createMemberSelfService(deps);
 const desk=createServiceDesk(deps),tasks=createServiceTaskService({...deps,crmRepository:f.repository});
 const payments=createPaymentService({...deps,provider}),settlements=createPaymentSettlementService({...deps,provider}),sources=createPaymentSourceService({...deps,provider});
 const call=(fn,auth)=>w.run(fn,auth);
 const body=extra=>({requestId:randomUUID(),...extra});
 const plan=async(name=`Plan ${randomUUID()}`)=>(await call(auth=>membership.savePlan({auth,body:body({expectedVersion:0,name,description:'Members',active:true,graceDays:0})}))).planId;
 const enroll=async(planId,partyId,startsOn,endsOn)=>(await call(async auth=>membership.mutate({auth,action:'enroll',
  body:body({planId,planVersion:1,partyId,partyVersion:await w.partyVersion(partyId),startsOn,endsOn,reason})}))).enrollmentId;
 const term=enrollmentId=>call(auth=>membership.get({auth,enrollmentId})).then(r=>r.enrollment);
 const change=(action,enrollmentId,extra={})=>call(async auth=>membership.mutate({auth,enrollmentId,action,body:body({expectedVersion:(await term(enrollmentId)).version,reason,...extra})}));
 const renew=async(enrollmentId,endsOn)=>{const row=await term(enrollmentId);
  return change('renew',enrollmentId,{planVersion:1,partyVersion:row.partyVersion,endsOn});};
 const cancel=enrollmentId=>change('cancel',enrollmentId);
 const assess=async(enrollmentId,amountMinor=5000)=>{const row=await term(enrollmentId);
  await call(auth=>dues.record({auth,enrollmentId,termVersion:row.version,body:body({action:'assess',expectedTermVersion:row.version,expectedVersion:0,amountMinor,currency:'USD',currencyScale:2,reason})}));
  return {enrollmentId,termVersion:row.version};};
 const assignLogin=async(enrollmentId,assigned,expectedVersion)=>call(async auth=>self.assign({auth,enrollmentId,
  body:body({identityId:w.helperId,assigned,expectedVersion,expectedTermVersion:(await term(enrollmentId)).version,reason})}));
 const mine=()=>call(auth=>self.list({auth:w.helperAuth}),w.helperAuth).then(r=>r.enrollments);
 let queue;
 const openCase=async(partyId,subject='Question')=>{
  queue??=(await call(auth=>desk.saveQueue({auth,body:body({expectedVersion:0,name:'General',description:'Cases',active:true})}))).queueId;
  return (await call(async auth=>desk.mutate({auth,action:'create',body:body({queueId:queue,queueVersion:1,partyId,partyVersion:await w.partyVersion(partyId),subject,reason})}))).caseId;
 };
 const caseView=caseId=>call(auth=>desk.get({auth,caseId})).then(r=>r.case);
 const reviseCase=(action,caseId)=>call(async auth=>desk.mutate({auth,caseId,action,body:body({expectedVersion:(await caseView(caseId)).version,reason})}));
 const followUp=async(caseId,title='Call back')=>call(async auth=>tasks.assign({auth,caseId,body:body({expectedVersion:(await caseView(caseId)).version,title,ownerIdentityId:w.identityId,dueAt:DUE})}));
 const linkedTask=caseId=>call(auth=>tasks.get({auth,caseId})).then(r=>r.task);
 const prepare=(partyId,amountMinor=5000)=>call(async auth=>payments.mutate({auth,action:'prepare',body:body({partyId,partyVersion:await w.partyVersion(partyId),amountMinor,currency:'USD',currencyScale:2})}));
 const intent=intentId=>call(auth=>payments.get({auth,intentId})).then(r=>r.intent);
 const pay=(action,intentId)=>call(async auth=>payments.mutate({auth,action,intentId,body:body({expectedVersion:(await intent(intentId)).version})}));
 const settle=(action,settlementId,extra={})=>call(auth=>settlements.mutate({auth,action,settlementId,body:body(extra)}));
 const posted=async(intentId,amountMinor=5000)=>{
  const {settlementId}=await settle('create',null,{currency:'USD',currencyScale:2,grossMinor:amountMinor,feeMinor:0,refundMinor:0,lossMinor:0,netMinor:amountMinor});
  await settle('match',settlementId,{expectedVersion:1,intentId,intentVersion:2});
  await settle('unmatch',settlementId,{expectedVersion:2});
  await settle('match',settlementId,{expectedVersion:3,intentId,intentVersion:2});
  await settle('post',settlementId,{expectedVersion:4,intentVersion:2});
  return settlementId;
 };
 const capture=async(partyId,amountMinor=5000)=>{const {intentId}=await prepare(partyId,amountMinor);await pay('simulate',intentId);return intentId;};
 const settlementReview=settlementId=>call(auth=>sources.get({auth,settlementId}));
 const candidates=(settlementId,kind)=>call(auth=>sources.candidates({auth,settlementId,kind})).then(r=>r.candidates);
 const link=async(settlementId,candidate,linked=true)=>{const {version}=await settlementReview(settlementId);
  return call(auth=>sources.record({auth,settlementId,body:body({expectedVersion:version,kind:candidate.kind,sourceId:candidate.sourceId,termVersion:candidate.termVersion,sourceVersion:candidate.sourceVersion,linked})}));};
 // A copy of an existing row for another person, written by the runtime role without the application's check.
 const clone=(table,where,overrides)=>w.tx(async s=>{
  const {rows:[row]}=await s.query(`SELECT * FROM ${table} WHERE ${where.column}=$1 ORDER BY version LIMIT 1`,[where.value]);
  // The guards accept only the current transaction time, so a copy must not carry the old one.
  const copy={...row,...overrides},keys=Object.keys(copy).filter(k=>k!=='at');
  await s.query(`INSERT INTO ${table}(${keys.join(',')},at) VALUES(${keys.map((_,i)=>`$${i+1}`).join(',')},transaction_timestamp())`,keys.map(k=>copy[k]));
 });
 return {...w,membership,dues,self,desk,tasks,payments,sources,plan,enroll,term,renew,cancel,assess,assignLogin,mine,
  openCase,caseView,reviseCase,followUp,linkedTask,prepare,intent,pay,settle,posted,capture,settlementReview,candidates,link,clone,call};
}

test('membership keeps a merged person\'s history in PostgreSQL',async t=>{
 const f=await mergeFixture(t),w=await modules(f),other=await modules(f);

 await t.test('same plan, same days ahead: blocked until one membership is cancelled',async()=>{
  const [a,b,plan]=[await w.person('A'),await w.person('B'),await w.plan()];
  const first=await w.enroll(plan,a,date(-30),date(60));await w.enroll(plan,b,date(-10),date(90));
  assert.deepEqual(await w.blockers(a,b),OVERLAP);assert.deepEqual(await w.blockers(b,a),OVERLAP);
  await w.cancel(first);await w.merge(a,b);
 });

 await t.test('past shared days, another plan and a cancelled term merge; renewal and cancellation still work',async()=>{
  const [a,b,plan,extra]=[await w.person('Kept A'),await w.person('Kept B'),await w.plan(),await w.plan()];
  const old=await w.enroll(plan,a,date(-200),date(-90)),current=await w.enroll(plan,b,date(-100),date(30));
  const elsewhere=await w.enroll(extra,a,date(-10),date(100));
  await w.merge(a,b);
  await w.renew(current,date(60));await w.renew(elsewhere,date(120));
  await w.cancel(current);await w.cancel(elsewhere);
  assert.equal((await w.term(old)).partyId,a);assert.equal((await w.term(elsewhere)).recordedName,'Kept A');
  assert.equal((await w.term(elsewhere)).partyName,'Kept B');assert.equal((await w.term(elsewhere)).personPartyId,b);
  const listed=await w.call(auth=>w.membership.list({auth,q:'Kept B'}));assert.equal(listed.enrollments.length,3);
 });

 await t.test('the survivor cannot enroll or be written into days an earlier record covers',async()=>{
  const [a,b,plan]=[await w.person('Covered'),await w.person('Survivor'),await w.plan()];
  const old=await w.enroll(plan,a,date(0),date(100));await w.merge(a,b);
  await assert.rejects(()=>w.enroll(plan,b,date(10),date(200)),message(/already covers/));
  await assert.rejects(()=>w.clone('membership_terms',{column:'enrollment_id',value:old},{enrollment_id:randomUUID(),party_id:b,party_version:2,starts_on:date(10),ends_on:date(200),request_id:randomUUID()}),refusedBy('membership_term_conflict',/coverage overlaps another enrollment/));
  await w.enroll(plan,b,date(101),date(200));
  await assert.rejects(()=>w.enroll(plan,a,date(300),date(400)),merged(b));
  await assert.rejects(()=>w.clone('membership_terms',{column:'enrollment_id',value:old},{enrollment_id:randomUUID(),starts_on:date(300),ends_on:date(400),request_id:randomUUID()}),refusedBy('membership_term_conflict',/eligible party and plan revision/));
  await assert.rejects(()=>other.enroll(plan,a,date(0),date(1)),error=>error.detail?.survivorPartyId===undefined);
 });

 await t.test('a retained enrollment is renewed, assessed, given access again and cancelled',async()=>{
  const [a,b,plan,second]=[await w.person('Earlier'),await w.person('Current'),await w.plan(),await w.plan()];
  const kept=await w.enroll(plan,a,date(-10),date(40)),own=await w.enroll(second,b,date(-10),date(40));
  await w.assignLogin(kept,true,0);
  assert.deepEqual(await w.blockers(a,b),ACCESS);
  await w.assignLogin(kept,false,1);await w.assignLogin(own,true,0);await w.merge(a,b);
  // One login may hold both enrollments once the two records are one person.
  await w.assignLogin(kept,true,2);
  const mine=await w.mine();
  assert.deepEqual(mine.map(row=>row.enrollmentId).sort(),[kept,own].sort());
  assert.ok(!JSON.stringify(mine).includes(a)&&!JSON.stringify(mine).includes(b),'the member sees names only');
  await w.renew(kept,date(80));await w.assess(kept);
  // A payment the survivor made settles dues raised on the earlier record.
  const paid=await w.posted(await w.capture(b));
  const [owed]=await w.candidates(paid,'dues');
  assert.equal(owed.sourceId,kept);
  await w.link(paid,owed);assert.equal((await w.settlementReview(paid)).link.current,true);
  await w.cancel(kept);
  assert.equal((await w.term(kept)).partyId,a);
 });

 await t.test('an intent, a case and their follow-up continue; new ones go to the survivor',async()=>{
  const [a,b,plan]=[await w.person('Old record'),await w.person('New record'),await w.plan()];
  // The earlier record was edited more often than the survivor, so a guard that read the survivor's version would refuse its rows.
  await w.q('UPDATE parties SET version=version+5 WHERE party_id=$1',[a]);
  const {gift}=await funds(f,w);
  const kept=await w.enroll(plan,a,date(-10),date(40));
  const caseId=await w.openCase(a,'Card lost'),oldTask=(await w.followUp(caseId)).taskId;
  const second=await w.openCase(a,'Address change');
  const stale=(await w.prepare(a)).intentId,adjusted=await w.capture(a);
  const dueIntent=await w.capture(a),giftIntent=await w.capture(a,7000),cent=await w.capture(a,7001);
  const dueSettlement=await w.posted(dueIntent),giftSettlement=await w.posted(giftIntent,7000),centSettlement=await w.posted(cent,7001);
  const dues=await w.assess(kept),giftId=await gift(b,7000),strange=await gift(await w.person('Someone else'),7000);
  await w.merge(a,b);
  // Payments: the gift and the dues belong to the same person, to the cent.
  await assert.rejects(()=>w.pay('simulate',stale),conflict(/Check the current CRM record before continuing/));
  await w.pay('cancel',stale);
  await w.call(async auth=>w.payments.mutate({auth,action:'refund',intentId:adjusted,body:{requestId:randomUUID(),expectedVersion:2,amountMinor:100}}));
  const giftCandidates=await w.candidates(giftSettlement,'gift');
  assert.deepEqual(giftCandidates.map(row=>row.sourceId),[giftId]);
  assert.deepEqual(await w.candidates(centSettlement,'gift'),[]);
  await assert.rejects(()=>w.link(giftSettlement,{...giftCandidates[0],sourceId:strange}),conflict(/Review the current settlement and source before continuing/));
  await assert.rejects(()=>w.link(centSettlement,giftCandidates[0]),conflict(/Review the current settlement and source before continuing/));
  await w.link(giftSettlement,giftCandidates[0]);assert.equal((await w.settlementReview(giftSettlement)).link.current,true);
  await w.link(giftSettlement,giftCandidates[0],false);await w.link(giftSettlement,giftCandidates[0]);
  const dueCandidates=await w.candidates(dueSettlement,'dues');
  assert.deepEqual(dueCandidates.map(row=>[row.sourceId,row.termVersion]),[[dues.enrollmentId,dues.termVersion]]);
  await w.link(dueSettlement,dueCandidates[0]);
  assert.equal((await w.intent(giftIntent)).partyName,'New record');assert.equal((await w.intent(giftIntent)).recordedName,'Old record');
  await assert.rejects(()=>w.prepare(a),merged(b));
  await assert.rejects(()=>w.clone('payment_intents',{column:'intent_id',value:stale},{intent_id:randomUUID(),request_id:randomUUID()}),refusedBy('payment_intent_conflict',/current eligible party/));
  // Service: the case continues, a new follow-up lands on the survivor.
  assert.equal((await w.linkedTask(caseId)).taskId,oldTask);
  await w.reviseCase('close',caseId);await w.reviseCase('reopen',caseId);await w.reviseCase('close',caseId);
  const newTask=(await w.followUp(second)).taskId;
  assert.equal((await w.q('SELECT subject_id FROM crm_tasks WHERE task_id=$1',[newTask]))[0].subject_id,b);
  assert.equal((await w.linkedTask(second)).taskId,newTask);
  assert.equal((await w.caseView(caseId)).partyName,'New record');assert.equal((await w.caseView(caseId)).recordedName,'Old record');
  const listed=await w.call(auth=>w.desk.list({auth,q:'New record'}));assert.equal(listed.cases.length,2);
  await assert.rejects(()=>w.openCase(a),merged(b));
  await assert.rejects(()=>w.clone('service_cases',{column:'case_id',value:caseId},{case_id:randomUUID(),request_id:randomUUID()}),refusedBy('service_case_conflict',/current eligible party/));
  await w.cancel(kept);
  // A second merge keeps everything readable and writable under the latest record.
  const c=await w.person('Third record');await w.merge(b,c);
  await w.reviseCase('wait',second);
  assert.equal((await w.caseView(second)).partyName,'Third record');
  assert.equal((await w.intent(giftIntent)).personPartyId,c);
  await assert.rejects(()=>w.prepare(a),merged(c));
 });

 await t.test('a restored workspace equals the merged one',async()=>{
  await restoresEqual(await backup(f,w.tenantId));
 });

 await t.test('another workspace learns nothing about the survivor',async()=>{
  const [a,b]=[await w.person('Hidden A'),await w.person('Hidden B')];await w.merge(a,b);
  for(const [name,attempt] of Object.entries({prepare:()=>other.prepare(a),case:()=>other.openCase(a),enroll:async()=>other.enroll(await other.plan(),a,date(0),date(1))}))
   await assert.rejects(attempt,error=>error.detail?.survivorPartyId===undefined&&!error.message.includes(b),name);
  const seen=JSON.stringify(await other.review(a,b).catch(error=>error.message));
  assert.ok(!seen.includes('Hidden'),seen);
 });
});

// Two writers wait on the write gate in a chosen order.
async function race(f,w,first,second){
 let release,held;const holding=new Promise(resolve=>{held=resolve;});
 const holder=w.tx(async s=>{await s.query('SELECT public.wimblo_crm_write_gate()');held();await new Promise(resolve=>{release=resolve;});});
 await holding;
 const settle=promise=>promise.then(value=>({value}),error=>({error}));
 let one,two;
 try{one=settle(first());await f.waitBlocked(1);two=settle(second());await f.waitBlocked(2);}finally{release();}
 await holder;
 return Promise.all([one,two]);
}

test('a merge and an enrollment or a payment comparison racing for one record never both win',async t=>{
 const f=await mergeFixture(t),w=await modules(f),{gift}=await funds(f,w);
 const stale=code('23505','crm_merge_stale_review');
 for(const mergeFirst of [true,false]){
  await t.test(`enrollment, merge ${mergeFirst?'first':'second'}`,async()=>{
   const [a,b,plan]=[await w.person('Race A'),await w.person('Race B'),await w.plan()],version=await w.partyVersion(a);
   // The survivor already holds these days, so either the merge or the new enrollment has to be refused.
   await w.enroll(plan,b,date(0),date(10));
   const reviewed=await w.review(a,b);
   const add=()=>w.call(auth=>w.membership.mutate({auth,action:'enroll',body:{requestId:randomUUID(),planId:plan,planVersion:1,partyId:a,partyVersion:version,startsOn:date(0),endsOn:date(10),reason}}));
   const clash=()=>w.commit(reviewed);
   const [one,two]=mergeFirst?await race(f,w,clash,add):await race(f,w,add,clash);
   assert.equal(one.error,undefined,one.error?.message);
   assert.ok(two.error,'the second writer is refused');
   assert.ok(mergeFirst?merged(b)(two.error):stale(two.error),two.error.message);
  });
  await t.test(`payment comparison, merge ${mergeFirst?'first':'second'}`,async()=>{
   const [a,b]=[await w.person('Pay A'),await w.person('Pay B')];
   const settlementId=await w.posted(await w.capture(a));await gift(a,5000);
   const [candidate]=await w.candidates(settlementId,'gift');
   assert.ok(candidate);
   const mergeReview=await w.q('SELECT public.wimblo_crm_merge_review_v2($1,$2) r',[a,b]).then(rows=>rows[0].r);
   const add=()=>w.call(auth=>w.sources.record({auth,settlementId,body:{requestId:randomUUID(),expectedVersion:0,kind:'gift',sourceId:candidate.sourceId,termVersion:null,sourceVersion:candidate.sourceVersion,linked:true}}));
   const clash=()=>w.commit(mergeReview);
   const [one,two]=mergeFirst?await race(f,w,clash,add):await race(f,w,add,clash);
   // A comparison is the same person either side of the merge, so it is accepted unless the merge was reviewed before it.
   assert.equal(one.error,undefined,one.error?.message);
   if(two.error)assert.ok(!mergeFirst&&stale(two.error),two.error.message);
  });
 }
});
