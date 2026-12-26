// Money taken back after a payment is posted: refunds, disputes and losses (migration 87).
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createMembershipService} from '../../server/production/membershipService.js';
import {createMembershipDuesService} from '../../server/production/membershipDues.js';
import {createPaymentService} from '../../server/production/paymentService.js';
import {createPaymentSettlementService} from '../../server/production/paymentSettlements.js';
import {createPaymentSourceService} from '../../server/production/paymentSources.js';
import {createTestPaymentProvider} from '../../server/production/providers/paymentProvider.js';
import {paymentAdjustmentLocked} from '../../server/production/paymentRepository.js';
import {createPaymentsApi} from '../../src/production/PaymentsApi.js';
import {checkMatch,createSettlementsApi} from '../../src/production/PaymentsSettlementApi.js';
import {sourceApi} from '../../src/production/PaymentsSourcesApi.js';
import {paymentOnce} from '../../server/production/paymentRepository.js';
import {mergeFixture,backup,restoresEqual,refusesDamaged,funds,code} from './partyMergeFixture.js';

const today=new Date().toISOString().slice(0,10);
const date=offset=>new Date(Date.parse(today+'T00:00:00.000Z')+offset*86400000).toISOString().slice(0,10);
const reason='Recorded for the after posting tests';
const refused=status=>error=>error.status===status;
const STATUS='SELECT id,part,status FROM public.wimblo_crm_payment_status($1,$2::uuid[],$3::text[])';

async function workspace(f){
 const w=await f.world({modules:['core','membership','payments']}),deps={...f.deps,controlRepository:w.controlRepository},provider=createTestPaymentProvider();
 const membership=createMembershipService(deps),dues=createMembershipDuesService(deps);
 const payments=createPaymentService({...deps,provider}),settlements=createPaymentSettlementService({...deps,provider}),sources=createPaymentSourceService({...deps,provider});
 const money=await funds(f,w);
 const call=fn=>w.run(fn);
 const body=extra=>({requestId:randomUUID(),...extra});
 const plan=async()=>(await call(auth=>membership.savePlan({auth,body:body({expectedVersion:0,name:`Plan ${randomUUID()}`,description:'Members',active:true})}))).planId;
 const term=enrollmentId=>call(auth=>membership.get({auth,enrollmentId})).then(r=>r.enrollment);
 // One enrolled person with assessed dues.
 const owing=async(partyId,amountMinor=5000)=>{
  const planId=await plan();
  const {enrollmentId}=await call(async auth=>membership.mutate({auth,action:'enroll',body:body({planId,planVersion:1,partyId,partyVersion:await w.partyVersion(partyId),startsOn:date(-10),endsOn:date(40),reason})}));
  const termVersion=(await term(enrollmentId)).version;
  await assess(enrollmentId,termVersion,0,amountMinor);
  return {kind:'dues',id:enrollmentId,part:String(termVersion),termVersion};
 };
 const assess=(enrollmentId,termVersion,expectedVersion,amountMinor)=>call(auth=>dues.record({auth,enrollmentId,termVersion,
  body:body({action:'assess',expectedTermVersion:termVersion,expectedVersion,amountMinor,currency:'USD',currencyScale:2,reason})}));
 const voidDues=(item,expectedVersion)=>call(auth=>dues.record({auth,enrollmentId:item.id,termVersion:item.termVersion,
  body:body({action:'void',expectedTermVersion:item.termVersion,expectedVersion,amountMinor:5000,currency:'USD',currencyScale:2,reason})}));
 const gift=async(partyId,amount=5000)=>({kind:'gift',id:await money.gift(partyId,amount),part:null,termVersion:null});
 const intent=intentId=>call(auth=>payments.get({auth,intentId}));
 const capture=async(partyId,amountMinor=5000)=>{
  const {intentId}=await call(async auth=>payments.mutate({auth,action:'prepare',body:body({partyId,partyVersion:await w.partyVersion(partyId),amountMinor,currency:'USD',currencyScale:2})}));
  await call(auth=>payments.mutate({auth,action:'simulate',intentId,body:body({expectedVersion:1})}));
  return intentId;
 };
 const adjust=(action,intentId,expectedVersion,amountMinor,requestId=randomUUID())=>call(auth=>payments.mutate({auth,action,intentId,
  body:{requestId,expectedVersion,...(amountMinor===undefined?{}:{amountMinor})}}));
 const settle=(action,settlementId,extra={})=>call(auth=>settlements.mutate({auth,action,settlementId,body:body(extra)}));
 const matched=async(intentId,grossMinor=5000,intentVersion=2)=>{
  const {settlementId}=await settle('create',null,{currency:'USD',currencyScale:2,grossMinor,feeMinor:100,refundMinor:0,lossMinor:0,netMinor:grossMinor-100});
  await settle('match',settlementId,{expectedVersion:1,intentId,intentVersion});
  return settlementId;
 };
 // A captured, matched and posted payment: what a source can be linked to.
 const paid=async(partyId,amountMinor=5000)=>{
  const intentId=await capture(partyId,amountMinor),settlementId=await matched(intentId,amountMinor);
  await settle('post',settlementId,{expectedVersion:2,intentVersion:2});
  return {intentId,settlementId};
 };
 const review=settlementId=>call(auth=>sources.get({auth,settlementId}));
 const candidates=(settlementId,kind)=>call(auth=>sources.candidates({auth,settlementId,kind})).then(r=>r.candidates);
 const link=async(settlementId,item,{linked=true,sourceVersion=1,requestId=randomUUID(),expectedVersion}={})=>{
  const version=expectedVersion??(await review(settlementId)).version;
  return call(auth=>sources.record({auth,settlementId,body:{requestId,expectedVersion:version,kind:item.kind,sourceId:item.id,termVersion:item.termVersion,sourceVersion,linked}}));
 };
 const statuses=(kind,items)=>w.q(STATUS,[kind,items.map(i=>i.id),items.map(i=>i.part)])
  .then(rows=>items.map(i=>rows.find(r=>r.id===i.id&&r.part===i.part)?.status));
 const status=item=>statuses(item.kind,[item]).then(rows=>rows[0]);
 const settlement=settlementId=>call(auth=>settlements.get({auth,settlementId}));
 const asOwner=fn=>f.owner.withTransaction(w.tenantId,fn);
 const moduleState=(module,state)=>asOwner(s=>s.query('UPDATE wimblo_platform.tenant_modules SET state=$3 WHERE tenant_id=$1 AND module_key=$2',[w.tenantId,module,state]));
 // A person with another role in this workspace; status is read as that actor.
 const actor=async role=>{
  const id=randomUUID();
  await f.owner.withAdminSession(async s=>{
   await s.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Status actor','fixture')",[id,`${id}@example.invalid`]);
   await s.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,$4,'active')",[randomUUID(),w.tenantId,id,role]);
  });
  return items=>f.tenantPool.withTransaction(w.tenantId,async s=>{await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[id]);
   return (await s.query(STATUS,[items[0].kind,items.map(i=>i.id),items.map(i=>i.part)])).rows;});
 };
 return {...w,membership,dues,payments,settlements,sources,money,owing,assess,voidDues,gift,intent,capture,adjust,settle,matched,paid,
  review,candidates,link,asOwner,statuses,status,settlement,moduleState,actor,call,body};
}

// The next payment version written straight to the database. It has its own BEGIN, so that `first` can commit other work
// while this transaction waits: w.tx would take the workspace write gate first.
const insertVersion=(f,w,intentId,version,at,first)=>f.tenantPool.withTenantSession(w.tenantId,async s=>{
 await s.query('BEGIN');
 try{
  await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[w.identityId]);
  await first?.();
  const {rows:[row]}=await s.query('SELECT * FROM payment_intents WHERE intent_id=$1 AND version=$2',[intentId,version-1]);
  const columns='tenant_id,intent_id,version,party_id,party_version,amount_minor,currency,currency_scale,status,actor_identity_id,request_id,at';
  await s.query(`INSERT INTO payment_intents(${columns}) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'simulated',$9,$10,${at})`,
   [row.tenant_id,row.intent_id,version,row.party_id,row.party_version,row.amount_minor,row.currency,row.currency_scale,row.actor_identity_id,randomUUID()]);
  await s.query('COMMIT');
 }finally{await s.query('ROLLBACK');}
});
const pause=()=>new Promise(done=>setTimeout(done,20));
const dated=message=>error=>message.test(error.message+' '+(error.cause?.message??''));
const NOW="date_trunc('milliseconds',transaction_timestamp())";
// Payment versions dated before the comparison that did not count them: none may exist, or a restore refuses the link.
const UNCOUNTED=`SELECT count(*)::int AS n FROM payment_source_events m
 JOIN payment_postings p ON p.tenant_id=m.tenant_id AND p.settlement_id=m.settlement_id
 JOIN payment_intents i ON i.tenant_id=p.tenant_id AND i.intent_id=p.intent_id AND i.version>m.intent_version AND i.at<m.at
 WHERE m.linked`;

test('refunds, disputes and losses after posting in PostgreSQL',async t=>{
 const f=await mergeFixture(t),w=await workspace(f),other=await workspace(f);
 const after=(refundedMinor=0,lostMinor=0,disputedMinor=0)=>({refundedMinor,lostMinor,disputedMinor});

 await t.test('refused while only matched, open again once posted, and never dated before the posting',async()=>{
  const intentId=await w.capture(await w.person('Matched'));
  const settlementId=await w.matched(intentId);
  for(const action of ['refund','dispute'])await assert.rejects(()=>w.adjust(action,intentId,2,100),refused(409));
  const eventInsert=(at,first)=>insertVersion(f,w,intentId,3,at,first);
  const locked=code('23514','payment_intent_conflict');
  await assert.rejects(()=>eventInsert('transaction_timestamp()'),locked);
  // This transaction starts after the capture and before the posting, so only the posting rule can stop its change.
  await assert.rejects(()=>eventInsert(NOW,async()=>{
   await pause();
   await w.settle('post',settlementId,{expectedVersion:2,intentVersion:2});
  }),dated(/Payment changes cannot be dated before the posting/));
  const before=await w.settlement(settlementId);
  assert.deepEqual(before.afterPosting,after());
  await w.adjust('refund',intentId,2,500);
  await w.adjust('dispute',intentId,3,1000);
  assert.deepEqual((await w.settlement(settlementId)).afterPosting,after(500,0,1000));
  await w.adjust('release',intentId,4);
  await w.adjust('dispute',intentId,5,700);
  await w.adjust('loss',intentId,6);
  const view=await w.settlement(settlementId);
  assert.deepEqual(view.afterPosting,after(500,700,0));
  assert.deepEqual(view.settlement,before.settlement,'the posted settlement itself never changes');
  assert.equal((await w.intent(intentId)).balances.availableMinor,3800);
  const unposted=await w.matched(await w.capture(await w.person('Not posted')));
  assert.equal((await w.settlement(unposted)).afterPosting,undefined);
  await assert.rejects(()=>w.settle('unmatch',settlementId,{expectedVersion:3}),refused(409));
 });

 await t.test('the screen parsers accept what the server returns after posting',async()=>{
  const partyId=await w.person('Screen');
  const gift=await w.gift(partyId),{intentId,settlementId}=await w.paid(partyId);
  await w.link(settlementId,gift);
  // What the routes send: the service result as JSON.
  const wire=result=>JSON.parse(JSON.stringify(result));
  const client={async request(path){
   const [,,area,first,part]=new URL(path,'http://local').pathname.split('/');
   if(area==='intents')return wire(await w.intent(first));
   if(part==='source')return wire(await w.review(first));
   if(part==='candidates')return wire(await w.call(auth=>w.sources.candidates({auth,settlementId:first,kind:'gift'})));
   return wire(await w.settlement(first));
  }};
  const load=async()=>{
   const data=await createSettlementsApi(client).detail(settlementId,1);
   checkMatch(data.settlement,await createPaymentsApi(client).detail(intentId),data.afterPosting);
   return {data,api:sourceApi(client,data.settlement,{gift:true,dues:true},data.afterPosting)};
  };
  await load();
  await w.adjust('refund',intentId,2,1000);
  await w.adjust('dispute',intentId,3,200);
  let view=await load();
  assert.equal((await view.api.get()).link.current,false);
  await w.adjust('release',intentId,4);
  await w.link(settlementId,gift,{linked:false});
  const smaller=await w.gift(partyId,4000);
  view=await load();
  assert.equal((await view.api.get()).eligible,true);
  assert.deepEqual((await view.api.candidates('gift',1)).candidates.map(c=>[c.sourceId,c.amountMinor]),[[smaller.id,4000]]);
 });

 await t.test('two refunds at once: one wins, one gets 409, and a retry replays',async()=>{
  const {intentId,settlementId}=await w.paid(await w.person('Twice'));
  const ids=[randomUUID(),randomUUID()];
  const results=await Promise.allSettled(ids.map(id=>w.adjust('refund',intentId,2,500,id)));
  assert.deepEqual(results.map(r=>r.status).sort(),['fulfilled','rejected']);
  assert.equal(results.find(r=>r.status==='rejected').reason.status,409);
  const winner=ids[results.findIndex(r=>r.status==='fulfilled')];
  assert.equal((await w.adjust('refund',intentId,2,500,winner)).replayed,true);
  assert.deepEqual((await w.settlement(settlementId)).afterPosting,after(500));
 });

 await t.test('a refund racing the posting: the post succeeds and the refund counts only after it',async()=>{
  const intentId=await w.capture(await w.person('Racing post'));
  const settlementId=await w.matched(intentId);
  const [posted,refund]=await Promise.allSettled([w.settle('post',settlementId,{expectedVersion:2,intentVersion:2}),w.adjust('refund',intentId,2,500)]);
  assert.equal(posted.status,'fulfilled');
  if(refund.status==='rejected')assert.equal(refund.reason.status,409);
  assert.deepEqual((await w.settlement(settlementId)).afterPosting,after(refund.status==='fulfilled'?500:0));
 });

 await t.test('a refund racing a link: no change is dated before a comparison that did not count it',async()=>{
  const partyId=await w.person('Racing link');
  const gift=await w.gift(partyId),{intentId,settlementId}=await w.paid(partyId);
  const [link,refund]=await Promise.allSettled([w.link(settlementId,gift,{expectedVersion:0}),w.adjust('refund',intentId,2,500)]);
  assert.ok([link,refund].some(r=>r.status==='fulfilled'));
  for(const result of [link,refund])if(result.status==='rejected')assert.equal(result.reason.status,409);
  assert.equal((await w.q(UNCOUNTED))[0].n,0);
  // The order a race cannot be made to produce on demand: a refund started first and saved after the comparison.
  const later=await w.paid(partyId),other=await w.gift(partyId);
  await assert.rejects(()=>insertVersion(f,w,later.intentId,3,NOW,async()=>{
   await pause();
   await w.link(later.settlementId,other,{expectedVersion:0});
  }),dated(/Payment changes cannot be dated before a source comparison/));
  // The check made before the provider is called follows the same rule.
  const [{at:linkedAt}]=await w.q('SELECT at FROM payment_source_events WHERE settlement_id=$1',[later.settlementId]);
  const locked=time=>w.asOwner(db=>paymentAdjustmentLocked({db,tenantId:w.tenantId,at:new Date(time)},later.intentId,2));
  const [{at:postedAt}]=await w.q('SELECT at FROM payment_postings WHERE settlement_id=$1',[later.settlementId]);
  assert.ok(postedAt<linkedAt);
  assert.equal(await locked(postedAt),true);
  assert.equal(await locked(linkedAt),false);
 });

 await t.test('a gift and dues follow what is held: link, status and unlink after a refund',async()=>{
  const partyId=await w.person('Follows money');
  const gift=await w.gift(partyId),owed=await w.owing(partyId);
  assert.deepEqual(await w.statuses('gift',[gift]),['unpaid']);assert.equal(await w.status(owed),'unpaid');
  const first=await w.paid(partyId),second=await w.paid(partyId);
  await w.link(first.settlementId,gift);await w.link(second.settlementId,owed);
  assert.equal(await w.status(gift),'paid');assert.equal(await w.status(owed),'paid');
  await w.adjust('dispute',first.intentId,2,100);
  assert.equal(await w.status(gift),'disputed');
  assert.equal((await w.review(first.settlementId)).eligible,false);
  await w.adjust('release',first.intentId,3);
  assert.equal(await w.status(gift),'paid');
  await w.adjust('refund',first.intentId,4,1000);
  await w.adjust('refund',second.intentId,2,5000);
  assert.equal(await w.status(gift),'review');assert.equal(await w.status(owed),'review');
  const stale=await w.review(first.settlementId);
  assert.equal(stale.link.current,false);
  await w.link(first.settlementId,gift,{linked:false});
  await w.link(second.settlementId,owed,{linked:false});
  assert.equal(await w.status(gift),'unpaid');
  // What is still held can pay for something of exactly that size.
  assert.deepEqual(await w.candidates(first.settlementId,'gift'),[]);
  await assert.rejects(()=>w.link(first.settlementId,gift),refused(409));
  const smaller=await w.gift(partyId,4000);
  assert.deepEqual((await w.candidates(first.settlementId,'gift')).map(c=>[c.sourceId,c.amountMinor]),[[smaller.id,4000]]);
  await w.link(first.settlementId,smaller);
  assert.equal(await w.status(smaller),'paid');
  assert.equal((await w.review(first.settlementId)).link.current,true);
  // Nothing held: nothing to link.
  assert.equal((await w.review(second.settlementId)).eligible,false);
  await assert.rejects(()=>w.link(second.settlementId,owed),refused(409));
  const [row]=await w.q('SELECT intent_version,held_minor FROM payment_source_events WHERE settlement_id=$1 AND linked ORDER BY version DESC LIMIT 1',[first.settlementId]);
  assert.deepEqual([row.intent_version,Number(row.held_minor)],[5,4000]);
 });

 await t.test('the database refuses a link that does not match what is held',async()=>{
  const partyId=await w.person('Raw writer');
  const gift=await w.gift(partyId),{intentId,settlementId}=await w.paid(partyId);
  await w.adjust('refund',intentId,2,1000);
  const raw=(intentVersion,held)=>w.tx(async s=>{
   const requestId=randomUUID(),{rows:[{at}]}=await s.query("SELECT date_trunc('milliseconds',transaction_timestamp()) AS at");
   await s.query(`INSERT INTO payment_source_events(tenant_id,settlement_id,version,kind,gift_id,source_version,linked,actor_identity_id,request_id,at,intent_version,held_minor)
    VALUES($1,$2,1,'gift',$3,1,true,$4,$5,$6,$7,$8)`,[w.tenantId,settlementId,gift.id,w.identityId,requestId,at,intentVersion,held]);
   await s.query('INSERT INTO payment_requests(tenant_id,request_id,actor_identity_id,request_sha256,result,at) VALUES($1,$2,$3,$4,$5::jsonb,$6)',
    [w.tenantId,requestId,w.identityId,'c'.repeat(64),JSON.stringify({requestId,settlementId,version:1,linked:true,replayed:false}),at]);
  });
  const locked=code('23514','payment_intent_conflict');
  // The gift is for the captured 5000, but only 4000 is still held.
  for(const [version,held] of [[3,5000],[3,4000],[2,5000],[null,null]])await assert.rejects(()=>raw(version,held),locked,`${version}/${held}`);
 });

 await t.test('a gift dated in the workspace time zone',async()=>{
  const partyId=await w.person('Time zone'),hour=new Date().getUTCHours();
  const zone=name=>w.asOwner(s=>s.query("UPDATE wimblo_platform.tenant_modules SET config=config||jsonb_build_object('displayTimezone',$2::text) WHERE tenant_id=$1 AND module_key='core'",[w.tenantId,name]));
  const dated=async day=>{const gift=await w.gift(partyId,4321);await w.q('UPDATE fundraising_gifts SET gift_date=$2,version=version+1 WHERE gift_id=$1',[gift.id,day]);return gift;};
  const {settlementId}=await w.paid(partyId,4321);
  // Far enough ahead or behind that the local date differs from the UTC date right now.
  const ahead=hour>=10,[name,day]=ahead?['Pacific/Kiritimati',date(1)]:['Etc/GMT+12',today];
  await zone(name);
  const gift=await dated(day);
  if(ahead){
   assert.deepEqual((await w.candidates(settlementId,'gift')).map(c=>c.sourceId),[gift.id]);
   await w.link(settlementId,gift,{sourceVersion:2});
   await w.link(settlementId,gift,{sourceVersion:2,linked:false});
  }else{
   assert.deepEqual(await w.candidates(settlementId,'gift'),[]);
   await assert.rejects(()=>w.link(settlementId,gift,{sourceVersion:2}),refused(409));
  }
  await zone('UTC');
 });

 await t.test('a deceased payer can still be linked, and a payer with payments cannot be import-retired',async()=>{
  const partyId=await w.person('Late');
  const owed=await w.owing(partyId),{settlementId}=await w.paid(partyId);
  await w.q('UPDATE people SET is_deceased=true WHERE party_id=$1',[partyId]);
  assert.equal((await w.review(settlementId)).eligible,true);
  await w.link(settlementId,owed);
  assert.equal(await w.status(owed),'paid');
  // The link rule also refuses an import-retired payer; the database never lets one with payments become that.
  await assert.rejects(()=>w.q('UPDATE parties SET import_retired_at=now(),version=version+1 WHERE party_id=$1',[partyId]),/Import retirement refused/);
 });

 await t.test('a merged payer pays for the survivor\'s record',async()=>{
  const [a,b]=[await w.person('Earlier'),await w.person('Survivor')];
  const {intentId,settlementId}=await w.paid(a,6000);
  const gift=await w.gift(b,5500),owed=await w.owing(a,6000);
  await w.merge(a,b);
  await w.adjust('refund',intentId,2,500);
  assert.deepEqual((await w.candidates(settlementId,'gift')).map(c=>c.sourceId),[gift.id]);
  await w.link(settlementId,gift);
  assert.equal(await w.status(gift),'paid');assert.equal(await w.status(owed),'unpaid');
 });

 await t.test('a paused source module keeps the link, refuses new ones and still allows unlink',async()=>{
  const partyId=await w.person('Paused');
  const gift=await w.gift(partyId),spare=await w.gift(partyId),first=await w.paid(partyId),second=await w.paid(partyId);
  await w.link(first.settlementId,gift);
  await w.moduleState('fundraising','suspended');
  assert.equal(await w.status(gift),'paid');
  await assert.rejects(()=>w.link(second.settlementId,spare),refused(403));
  assert.deepEqual((await w.review(first.settlementId)).link,
   {kind:'gift',sourceId:gift.id,termVersion:null,sourceVersion:1,version:1,current:false});
  assert.equal((await w.link(first.settlementId,gift,{linked:false,expectedVersion:1})).linked,false);
  await w.moduleState('fundraising','disabled');
  await assert.rejects(()=>w.status(gift),error=>code('42501')(error));
  await w.moduleState('fundraising','enabled');
  await w.moduleState('payments','suspended');
  assert.equal(await w.status(gift),'unavailable');
  await assert.rejects(()=>w.adjust('refund',first.intentId,2,1),refused(403));
  await assert.rejects(()=>w.link(second.settlementId,spare),refused(403));
  await w.moduleState('payments','enabled');
 });

 await t.test('dues voided while paid are due back; settled and nothing due follow the assessment',async()=>{
  const partyId=await w.person('Voided');
  const owed=await w.owing(partyId),never=await w.owing(await w.person('Never paid'));
  const {intentId,settlementId}=await w.paid(partyId);
  await w.link(settlementId,owed);
  await w.voidDues(owed,1);await w.voidDues(never,1);
  assert.equal(await w.status(owed),'refund_due');assert.equal(await w.status(never),'nothing_due');
  await w.adjust('refund',intentId,2,5000);
  assert.equal(await w.status(owed),'settled_zero');
  await w.assess(owed.id,owed.termVersion,2,7000);
  assert.equal(await w.status(owed),'review');
  await w.link(settlementId,owed,{linked:false});
  assert.equal(await w.status(owed),'unpaid');
 });

 await t.test('status returns codes only, checks the role and takes at most 100 rows',async()=>{
  const partyId=await w.person('Codes');
  const gift=await w.gift(partyId),owed=await w.owing(partyId);
  const rows=await w.q(STATUS,['gift',[gift.id,randomUUID()],[null,null]]);
  assert.deepEqual(rows,[{id:gift.id,part:null,status:'unpaid'}]);
  for(const role of ['staff','viewer']){
   const read=await w.actor(role);
   assert.equal((await read([gift]))[0].status,'unpaid');
   await assert.rejects(()=>read([owed]),code('42501'));
  }
  const admin=await w.actor('admin');
  assert.equal((await admin([owed]))[0].status,'unpaid');
  const helper=await w.actor('helper');
  for(const item of [gift,owed])await assert.rejects(()=>helper([item]),code('42501'));
  const many=Array.from({length:101},()=>({kind:'gift',id:randomUUID(),part:null}));
  await assert.rejects(()=>w.statuses('gift',many),code('22023'));
  assert.deepEqual(await w.statuses('gift',many.slice(0,100)),Array(100).fill(undefined));
  await assert.rejects(()=>w.q(STATUS,['grant',[gift.id],[null]]),code('22023'));
  for(const signature of ['public.wimblo_crm_payment_status(text,uuid[],text[])','public.wimblo_crm_payment_due(text,uuid,text)']){
   const {rows:[grant]}=await f.owner.withAdminSession(s=>s.query("SELECT EXISTS(SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE p.oid=$1::regprocedure AND a.grantee=0) AS public",[signature]));
   assert.equal(grant.public,false,signature);
  }
 });

 await t.test('another workspace learns nothing',async()=>{
  const partyId=await w.person('Private');
  const gift=await w.gift(partyId),owed=await w.owing(partyId),{settlementId}=await w.paid(partyId);
  await w.link(settlementId,gift);
  assert.deepEqual(await other.statuses('gift',[gift]),[undefined]);
  assert.deepEqual(await other.statuses('dues',[owed]),[undefined]);
  assert.deepEqual(await other.q('SELECT * FROM public.wimblo_crm_payment_due($1,$2,$3)',['gift',gift.id,null]),[]);
  await assert.rejects(()=>other.review(settlementId),refused(404));
  await assert.rejects(()=>other.settlement(settlementId),refused(404));
 });

 await t.test('status and candidates stay quick before the statistics catch up',async()=>{
  const fresh=await workspace(f),partyId=await fresh.person('Busy'),stranger=await fresh.person('Stranger');
  await f.owner.withAdminSession(async s=>{
   for(const table of ['fundraising_gifts','payment_source_events','payment_settlements','payment_events','payment_intents'])
    await s.query(`ALTER TABLE ${table} SET (autovacuum_enabled=false)`);
   await s.query('ANALYZE');
  });
  const gift=await fresh.gift(partyId),{settlementId}=await fresh.paid(partyId);
  const seeded=await fresh.asOwner(async s=>{
   const {rows}=await s.query(`INSERT INTO fundraising_gifts(tenant_id,gift_id,party_id,gift_date,amount_cents,currency,gift_type,payment_method,recorded_by_identity_id)
    SELECT $1,gen_random_uuid(),CASE WHEN n%10=0 THEN $2::uuid ELSE $3::uuid END,'2025-03-01',CASE WHEN n%10=0 THEN 1 ELSE 5000 END,'USD','cash','check',$4
    FROM generate_series(1,5000) n RETURNING gift_id`,[fresh.tenantId,partyId,stranger,fresh.identityId]);
   await s.query(`INSERT INTO fundraising_gift_allocations SELECT g.tenant_id,g.gift_id,d.designation_id,g.amount_cents,g.currency
    FROM fundraising_gifts g JOIN fundraising_designations d ON d.tenant_id=g.tenant_id WHERE g.tenant_id=$1 AND g.gift_id=ANY($2::uuid[])`,[fresh.tenantId,rows.map(r=>r.gift_id)]);
   return {rows};
  });
  const items=[gift,...seeded.rows.slice(0,99).map(r=>({kind:'gift',id:r.gift_id,part:null}))];
  let started=Date.now();
  assert.equal((await fresh.statuses('gift',items)).filter(Boolean).length,100);
  assert.ok(Date.now()-started<3000,`status took ${Date.now()-started} ms`);
  started=Date.now();
  assert.deepEqual((await fresh.candidates(settlementId,'gift')).map(c=>c.sourceId),[gift.id]);
  assert.ok(Date.now()-started<3000,`candidates took ${Date.now()-started} ms`);
 });

 // Written for the owner to run: a restore loads the later versions too, so the link guard has to look at their dates.
 await t.test('restores are refused when a payment change is dated before a comparison that did not count it',async()=>{
  const restored=await workspace(f),partyId=await restored.person('Backdated');
  const gift=await restored.gift(partyId),{intentId,settlementId}=await restored.paid(partyId);
  await pause();await restored.link(settlementId,gift);await pause();
  await restored.adjust('refund',intentId,2,500);
  const copy=await backup(f,restored.tenantId);
  await refusesDamaged(copy,data=>{
   const at=new Date(new Date(data.payment_source_events[0].at).getTime()-1).toISOString();
   const change=data.payment_intents.find(row=>row.version===3);
   for(const row of [...data.payment_intents,...data.payment_events,...data.payment_requests])
    if(row.request_id===change.request_id)row.at=at;
  },/Comparison requires the amount still held/);
  await restoresEqual(copy);
 });

 await t.test('restores a workspace backed up after a refund and a link made after a refund',async()=>{
  const restored=await workspace(f),partyId=await restored.person('Restored');
  const early=await restored.gift(partyId),late=await restored.gift(partyId,4000);
  // Linked, then refunded; and refunded first, then linked for what was left.
  const first=await restored.paid(partyId),second=await restored.paid(partyId);
  await restored.link(first.settlementId,early);
  await restored.adjust('refund',first.intentId,2,500);
  await restored.adjust('refund',second.intentId,2,1000);
  await restored.link(second.settlementId,late);
  await restored.adjust('dispute',second.intentId,3,100);
  await restoresEqual(await backup(f,restored.tenantId));
 });
});

test('a comparison made before the upgrade stays, takes a refund and can be removed',async t=>{
 const f=await mergeFixture(t,{upTo:86}),w=await workspace(f);
 const partyId=await w.person('Upgraded');
 const gift=await w.gift(partyId),{intentId,settlementId}=await w.paid(partyId);
 // The row as version 86 wrote it: the same receipt, and no held amount.
 await w.tx(async db=>{
  const {rows:[{at}]}=await db.query(`SELECT ${NOW} AS at`);
  const body={requestId:randomUUID(),expectedVersion:0,kind:'gift',sourceId:gift.id,termVersion:null,sourceVersion:1,linked:true};
  await paymentOnce({db,tenantId:w.tenantId,actor:w.identityId,at},{action:'source',settlementId,body},async()=>{
   await db.query(`INSERT INTO payment_source_events(tenant_id,settlement_id,version,kind,gift_id,source_version,linked,actor_identity_id,request_id,at)
    VALUES($1,$2,1,'gift',$3,1,true,$4,$5,$6)`,[w.tenantId,settlementId,gift.id,w.identityId,body.requestId,at]);
   return {settlementId,version:1,linked:true};
  });
 });
 await f.migrate();
 assert.equal(await w.status(gift),'paid');
 await w.adjust('refund',intentId,2,500);
 assert.equal(await w.status(gift),'review');
 assert.equal((await w.review(settlementId)).link.current,false);
 assert.equal((await w.link(settlementId,gift,{linked:false,expectedVersion:1})).linked,false);
 assert.equal(await w.status(gift),'unpaid');
});
