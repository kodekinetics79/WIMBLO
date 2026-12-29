import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createPostgresPool} from '../../server/persistence/index.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
async function login(t,origin,{email,password,secret}){
 assert.equal(new URL(origin).hostname,'127.0.0.1');
 const client=await request.newContext({baseURL:origin,ignoreHTTPSErrors:true,extraHTTPHeaders:{Origin:origin},maxRedirects:0});
 t.after(()=>client.dispose());
 const {challengeToken}=await (await client.post('/api/auth/login',{data:{email,password}})).json();
 const verified=await client.post('/api/auth/mfa/verify',{data:{challengeToken,code:totp(secret)}});
 assert.equal(verified.status(),200);
 let {csrfToken}=await verified.json();
 return async(url,data,expected=200,method=data?'POST':'GET',extraHeaders={})=>{
  const response=await client.fetch(url,{method,data,headers:{'X-CSRF-Token':csrfToken,...extraHeaders}});
  const status=response.status(),body=await response.json();
  if(expected?.status)return assert.deepEqual({status,body},expected);
  if(expected!==null)assert.equal(status,expected,method+' '+url+' '+JSON.stringify(body));
  if(status>=400&&status<500)assert.deepEqual(body,{error:'This could not be done. Refresh the page, check what you entered and try again. If it still fails, ask your workspace owner.',code:'REQUEST_REFUSED'});
  if(url==='/api/auth/tenant'&&status===200)csrfToken=body.csrfToken;
  return expected===null?{status,body}:body;
 };
}

const intents='/api/payments/intents',item=id=>intents+'/'+id;
const kwd={amountMinor:12345,currency:'KWD',currencyScale:3};
const prepare=(partyId,amount=kwd,partyVersion=1)=>({requestId:randomUUID(),partyId,partyVersion,...amount});
const action=(expectedVersion=1)=>({requestId:randomUUID(),expectedVersion});
const exactlyOnce=(results,expected)=>{
 assert.deepEqual(results.find(r=>!r.replayed),expected);
 assert.deepEqual(results.find(r=>r.replayed),{...expected,replayed:true});
};

async function fixture(t){
 const options={includeFundraising:true,includeMembership:true,includePayments:true,includeStaff:true,includeHelper:true,paymentsTestOnly:true};
 const {origin,accounts,tenantPool,database,grantMembership,restartWeb,paymentReceipts:envelopes}=
  await createProductionHarness(root,cleanup=>t.after(cleanup),options);
 const {desktop:a,mobile:b}=accounts,{tenantId}=a;
 const [owner,staff,viewer,helper,foreign]=await Promise.all([a.owner,a.staff,a.viewer,a.helper,b.owner].map(user=>login(t,origin,user)));
 const rows=async(sql,...params)=>(await tenantPool.withTenantSession(tenantId,db=>db.query(sql,[tenantId,...params]))).rows;
 const local=localDatabaseUrl();local.pathname='/'+database;
 const pool=createPostgresPool({connectionString:local.toString(),max:1,acquireAttempts:1});
 t.after(()=>pool.end());
 const privileged=(sql,...args)=>pool.withAdminSession(db=>db.query(sql,args));
 const ledger=async()=>({
  sources:await rows('SELECT * FROM payment_source_events WHERE tenant_id=$1 ORDER BY settlement_id,version'),
  requests:await rows('SELECT * FROM payment_requests WHERE tenant_id=$1 ORDER BY request_id'),
  audit:await rows(`SELECT transaction_key,actor_identity_id,action,target_type,target_id,details FROM wimblo_platform.sensitive_audit
   WHERE tenant_id=$1 AND target_type='payment_settlement' AND action LIKE 'payments.source_%' ORDER BY audit_id`)
 });
 const effects=()=>rows(`SELECT
  (SELECT count(*) FROM wimblo_platform.durable_jobs WHERE tenant_id=$1) AS jobs,
  (SELECT count(*) FROM crm_notices WHERE tenant_id=$1) AS notices,
  (SELECT count(*) FROM crm_tasks WHERE tenant_id=$1) AS tasks,
  (SELECT count(*) FROM fundraising_gifts WHERE tenant_id=$1) AS gifts,
  (SELECT count(*) FROM fundraising_gift_allocations WHERE tenant_id=$1) AS allocations,
  (SELECT count(*) FROM fundraising_gift_adjustments WHERE tenant_id=$1) AS adjustments,
  (SELECT count(*) FROM fundraising_events WHERE tenant_id=$1) AS events,
  (SELECT count(*) FROM fundraising_annual_receipts WHERE tenant_id=$1) AS annual,
  (SELECT count(*) FROM fundraising_receipts WHERE tenant_id=$1) AS receipts,
  (SELECT count(*) FROM fundraising_receipt_counters WHERE tenant_id=$1) AS counters,
  (SELECT count(*) FROM fundraising_pledges WHERE tenant_id=$1) AS pledges,
  (SELECT count(*) FROM membership_terms WHERE tenant_id=$1) AS terms,
  (SELECT count(*) FROM membership_dues WHERE tenant_id=$1) AS dues`);
 const person=async(name,changes={},actor=owner)=>(await actor('/api/crm/people',{firstName:name,lastName:'Local',
  displayName:name+' Local',status:'active',...changes},201)).party.partyId;
 const ada=await person('Ada');
 return {a,b,tenantId,tenantPool,owner,staff,viewer,helper,foreign,rows,envelopes,grantMembership,restartWeb,privileged,
  ledger,effects,ada,person};
}

const directory='/api/payments/settlements',detail=id=>directory+'/'+id;
const intake=({amountMinor:grossMinor,currency,currencyScale}=kwd,feeMinor=0,refundMinor=0,lossMinor=0)=>({
 requestId:randomUUID(),currency,currencyScale,grossMinor,feeMinor,refundMinor,lossMinor,netMinor:grossMinor-feeMinor-refundMinor-lossMinor
});
const match=(intentId,intentVersion=2,expectedVersion=1)=>({...action(expectedVersion),intentId,intentVersion});
const post=(expectedVersion,intentVersion)=>({...action(expectedVersion),intentVersion});
const path=id=>detail(id)+'/source';
const choices=(id,kind,page=1)=>detail(id)+'/candidates?kind='+kind+'&page='+page;
const empty={candidates:[],page:1,hasMore:false};
const usdGift={amountMinor:3000,currency:'USD',currencyScale:2};
const giftRef=(sourceId,sourceVersion=1)=>({kind:'gift',sourceId,sourceVersion,termVersion:null});
const duesRef=(sourceId,termVersion=1,sourceVersion=1)=>({kind:'dues',sourceId,termVersion,sourceVersion});
const change=(ref,expectedVersion=0,linked=true)=>({...action(expectedVersion),...ref,linked});
const response=(settlementId,body,replayed=false)=>({
 requestId:body.requestId,settlementId,version:body.expectedVersion+1,linked:body.linked,replayed
});
const view=(settlementId,version=0,ref=null,current=true,eligible=true)=>({
 settlementId,eligible,version,link:ref?{...ref,version,current}:null
});
const key=()=>({requestId:randomUUID()});
const reason='Private assessment evidence';
const day=n=>new Date(Date.now()+n*86400000).toISOString().slice(0,10);
const fund='/api/fundraising',members='/api/membership/enrollments';

test('Only a reviewed source may be compared to a simulated posting, without changing its financial or membership state',async t=>{
 const {a,b,tenantId,tenantPool,owner,staff,viewer,helper,foreign,envelopes,grantMembership,restartWeb,privileged,rows,
  ledger,effects,ada,person}=await fixture(t);
 const modules=createModuleService({tenantPool});
 const transition=async(code,method)=>{
  const current=(await modules.list(tenantId)).find(row=>row.code===code);
  return modules[method]({tenantId,code,expectedVersion:current.version,reason:'Synthetic source authorization test'});
 };
 const protectedState=async()=>({
  counts:await effects(),simulations:envelopes.length,
  terms:await rows('SELECT * FROM membership_terms WHERE tenant_id=$1 ORDER BY enrollment_id,version'),
  dues:await rows('SELECT * FROM membership_dues WHERE tenant_id=$1 ORDER BY enrollment_id,term_version,version'),
  gifts:await rows('SELECT * FROM fundraising_gifts WHERE tenant_id=$1 ORDER BY gift_id'),
  allocations:await rows('SELECT * FROM fundraising_gift_allocations WHERE tenant_id=$1 ORDER BY gift_id,designation_id'),
  postings:await rows('SELECT * FROM payment_postings WHERE tenant_id=$1 ORDER BY posting_id'),
  captures:await rows('SELECT * FROM payment_events WHERE tenant_id=$1 ORDER BY event_id')
 });
 const createPosting=async(amount=usdGift,refundMinor=0,lossMinor=0)=>{
  const {intentId}=await owner(intents,prepare(ada,amount));
  const source=item(intentId);
  let version=1;
  await owner(source+'/simulate',action(version++));
  if(refundMinor)await owner(source+'/refund',{...action(version++),amountMinor:refundMinor});
  if(lossMinor){
   await owner(source+'/dispute',{...action(version++),amountMinor:lossMinor});
   await owner(source+'/loss',action(version++));
  }
  const {settlementId:id}=await owner(directory,intake(amount,1,refundMinor,lossMinor));
  await owner(detail(id)+'/match',match(intentId,version));
  await owner(detail(id)+'/post',post(2,version));
  return id;
 };
 const configure=async actor=>{
  await actor(fund+'/settings',{baseCurrency:'USD',fiscalYearStartMonth:7,acknowledgementTaskEnabled:false,expectedVersion:0},200,'PUT');
  return (await actor(fund+'/designations',{name:'General fund',accountCode:'4000'},201)).designation.designationId;
 };
 const giftDate=day(-5);
 const postGift=async(actor,partyId,designationId,amountCents=3000,fields={})=>(await actor(fund+'/gifts',{
  partyId,giftDate,amountCents,currency:'USD',paymentMethod:'check',giftType:'cash',giftKind:'one_time',
  externalRef:'PRIVATE-'+randomUUID(),allocations:[{designationId,amountCents}],...fields
 },201,'POST',{'Idempotency-Key':randomUUID()})).gift.giftId;
 const designation=await configure(owner),otherDesignation=await configure(foreign);
 const bea=await person('Bea'),outside=await person('Outside',{},foreign);
 const cross=await postGift(foreign,outside,otherDesignation);
 const gift=await postGift(owner,ada,designation),wrong=await postGift(owner,bea,designation);
 const different=await postGift(owner,ada,designation,2999);
 const fee=await postGift(owner,ada,designation,3000,{giftType:'fee_payment'});
 const inKind=await postGift(owner,ada,designation,3000,{giftType:'in_kind',paymentMethod:'in_kind'});
 const future=await postGift(owner,ada,designation,3000,{giftDate:day(5)});
 const {planId}=await owner('/api/membership/plans',{...action(0),name:'Local program',description:'Internal program',graceDays:0,active:true});
 const enroll=async(partyId,start,end)=>(await staff(members,{...key(),partyId,partyVersion:1,planId,planVersion:1,
  startsOn:day(start),endsOn:day(end),reason})).enrollmentId;
 const dues=(id,termVersion,expectedTermVersion,expectedVersion,op,amount)=>owner(members+'/'+id+'/dues/'+termVersion,{
  ...key(),expectedTermVersion,expectedVersion,action:op,...amount,reason
 });
 const enrollment=await enroll(ada,-3,1),other=await enroll(bea,-2,4);
 await dues(enrollment,1,1,0,'assess',usdGift);
 await dues(other,1,1,0,'assess',usdGift);
 await staff(members+'/'+enrollment+'/renew',{...action(1),partyVersion:1,planVersion:1,reason,endsOn:day(14)});
 await dues(enrollment,2,2,0,'assess',kwd);
 const first=await createPosting(),second=await createPosting(),precise=await createPosting(kwd);
 const giftSource=giftRef(gift),term=duesRef(enrollment),renewed=duesRef(enrollment,2);
 const pending=(await owner(directory,intake(usdGift))).settlementId;
 const refunded=await createPosting(usdGift,1),lost=await createPosting(usdGift,0,1);
 const input=change(giftSource);
 const rejectGiftEdit=async(giftId,assignment)=>{
  const attempt=()=>tenantPool.withTransaction(tenantId,async db=>{
   await db.query("SELECT public.wimblo_crm_write_gate(),set_config('wimblo.actor_identity_id',$1,true)",[a.owner.identityId]);
   await db.query('UPDATE fundraising_gifts SET '+assignment+' WHERE tenant_id=$1 AND gift_id=$2',[tenantId,giftId]);
   assert.fail('A gift edit could invalidate or revive a reviewed version');
  });
  await assert.rejects(attempt,e=>e.detail?.pgCode==='23514');
 };
 await t.test('gift dates cannot change silently and prior versions cannot be restored before linking',async()=>{
  await owner(fund+'/gifts/'+different+'/corrections',{expectedVersion:1,reason:'Synthetic date correction',giftDate:day(-6)});
  const prior=await protectedState();
  assert.equal(prior.gifts.find(row=>row.gift_id===different).version,2);
  await rejectGiftEdit(gift,'gift_date=gift_date-1');
  await rejectGiftEdit(different,'version=version-1');
  assert.deepEqual(await protectedState(),prior);
 });

 await t.test('strict body, session, role and cross-tenant boundaries protect both reads and writes',async()=>{
  const before=await ledger(),prior=await protectedState();
  assert.deepEqual(await owner(path(first)),view(first));
  for(const actor of [staff,viewer,helper,foreign]){
   const expected=actor===foreign?404:403;
   await actor(path(first),undefined,expected);
   await actor(choices(first,'gift'),undefined,expected);
   await actor(path(first),input,expected);
  }
  await owner(path(first),change(giftRef(cross)),404);
  await owner(path(first),change(duesRef(randomUUID())),404);
  await owner(path(first),input,403,'POST',{'X-CSRF-Token':'invalid'});
  for(const fields of [{kind:'extra'},{sourceId:'bad'},{sourceVersion:0},{termVersion:1},{kind:'dues'},
   {sourceVersion:'1'},{linked:1},{linked:undefined},{expectedVersion:-1},{reason:'extra'},{amountMinor:3000},{status:'paid'}]){
   await owner(path(first),{...input,...fields},400);
  }
  for(const query of ['','?kind=extra','?kind=dues&page=0','?kind=gift&kind=dues','?kind=gift&q=x']){
   await owner(detail(first)+'/candidates'+query,undefined,400);
  }
  await owner(path(first)+'?kind=gift',undefined,400);
  await owner(path(first)+'?kind=gift',input,400);
  await owner(path(pending),undefined,409);
  await owner(choices(pending,'gift'),undefined,409);
  await owner(path(pending),input,409);
  assert.deepEqual(await ledger(),before);
  assert.deepEqual(await protectedState(),prior);
 });

 const single=async(id,ref,amount,labelPart)=>{
  const page=await owner(choices(id,ref.kind));
  assert.equal(page.candidates.length,1);
  const [{label}]=page.candidates;
  assert.ok(label.includes(labelPart),label);
  assert.doesNotMatch(label,/PRIVATE-|assessment evidence|check|accountCode/iu);
  assert.deepEqual(page,{...empty,candidates:[{...ref,...amount,label}]});
 };
 await t.test('candidate projection uses gross despite fees and excludes unrelated, future and imprecise sources; a refunded posting matches what is still held',async()=>{
  await single(first,giftSource,usdGift,giftDate);
  await single(first,term,usdGift,day(-3));
  await single(precise,renewed,kwd,day(2));
  assert.deepEqual(await owner(choices(precise,'gift')),empty);
  // One minor unit was refunded or lost, so only a record of exactly what is still held can be compared.
  for(const id of [lost,refunded]){
   assert.deepEqual(await owner(path(id)),view(id));
   assert.deepEqual(await owner(choices(id,'dues')),empty);
   assert.deepEqual((await owner(choices(id,'gift'))).candidates.map(row=>[row.sourceId,row.amountMinor]),[[different,usdGift.amountMinor-1]]);
   for(const ref of [term,giftSource])await owner(path(id),change(ref),409);
  }
  for(const ref of [giftRef(wrong),giftRef(fee),giftRef(inKind),giftRef(future),giftRef(different),giftRef(gift,2),duesRef(other),renewed]){
   await owner(path(first),change(ref),409);
  }
  await owner(path(precise),change(giftSource),409);
  await owner(path(first),change(term,1),409);
  await owner(path(first),change(term,0,false),409);
 });

 const {membershipId}=await grantMembership({tenantId,identityId:b.owner.identityId,role:'admin'});
 await foreign('/api/auth/tenant',{membershipId});
 const admin=foreign,grant=change(renewed);
 await t.test('failed audit rolls back the comparison and receipt, then concurrent retries use one decision',async()=>{
  const before=await ledger(),prior=await protectedState();
  try{
   await privileged(`CREATE FUNCTION fail_source_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.action='payments.source_linked' THEN RAISE EXCEPTION 'Synthetic source audit outage'; END IF; RETURN NEW; END $$`);
   await privileged('CREATE TRIGGER fail_source_audit BEFORE INSERT ON wimblo_platform.sensitive_audit FOR EACH ROW EXECUTE FUNCTION fail_source_audit()');
   const result=await admin(path(precise),grant,null);
   assert.ok([500,503].includes(result.status),JSON.stringify(result));
   assert.deepEqual(await ledger(),before);
  }finally{
   await privileged('DROP TRIGGER IF EXISTS fail_source_audit ON wimblo_platform.sensitive_audit');
   await privileged('DROP FUNCTION IF EXISTS fail_source_audit()');
  }
  exactlyOnce(await Promise.all([admin(path(precise),grant),admin(path(precise),grant)]),response(precise,grant));
  assert.deepEqual(await owner(path(precise)),view(precise,1,renewed));
  await owner(path(precise),grant,409);
  await admin(path(precise),{...grant,sourceVersion:2},409);
  await admin(path(precise),change(renewed,1),409);
  await admin(path(precise),change(term,1,false),409);
  assert.deepEqual(await protectedState(),prior);
 });

 const candidates=[first,second],actors=[owner,admin],claims=[input,change(giftSource)];
 let held,free,actor,claim;
 await t.test('two simultaneous postings competing for a single gift produce one winner and one explicit conflict',async()=>{
  const prior=await protectedState();
  const results=await Promise.all(actors.map((call,i)=>call(path(candidates[i]),claims[i],null)));
  assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
  const index=results.findIndex(r=>r.status===200);
  held=candidates[index];free=candidates[1-index];actor=actors[index];claim=claims[index];
  assert.deepEqual(results[index].body,response(held,claim));
  assert.deepEqual(await owner(path(held)),view(held,1,giftSource));
  assert.deepEqual(await owner(path(free)),view(free));
  assert.deepEqual(await owner(choices(free,'gift')),empty);
  assert.deepEqual(await owner(choices(held,'dues')),empty);
  await actor(path(held),change(term,1),409);
  await actor(path(free),claim,409);
  assert.deepEqual(await protectedState(),prior);
 });

 await t.test('a suspended source module shows only the stored reference, blocks replay and prevents replacement',async()=>{
  const prior=await protectedState();
  await transition('fundraising','suspend');
  assert.deepEqual(await owner(path(held)),view(held,1,giftSource,false,false));
  await owner(choices(free,'gift'),undefined,403);
  await actor(path(held),claim,403);
  // Releasing is not blocked by the paused module (proved in the after-posting suite); a wrong snapshot is still refused.
  await owner(path(held),change(giftSource,0,false),409);
  await admin(path(held),change(term,1),409);
  await single(free,term,usdGift,day(-3));
  await transition('fundraising','enable');
  assert.deepEqual(await owner(path(held)),view(held,1,giftSource));
  assert.deepEqual(await actor(path(held),claim),response(held,claim,true));
  await transition('membership','suspend');
  assert.deepEqual(await owner(path(precise)),view(precise,1,renewed,false,false));
  await admin(path(precise),grant,403);
  await owner(choices(free,'dues'),undefined,403);
  await transition('membership','enable');
  assert.deepEqual(await admin(path(precise),grant),response(precise,grant,true));
  assert.deepEqual(await protectedState(),prior);
 });

 await t.test('a gift correction keeps the reviewed version until explicit removal and a stale candidate cannot be reused',async()=>{
  await rejectGiftEdit(gift,'gift_date=gift_date-1');
  assert.deepEqual(await owner(path(held)),view(held,1,giftSource));
  await owner(fund+'/gifts/'+gift+'/corrections',{expectedVersion:1,reason:'Synthetic correction',giftDate:day(-6)});
  const prior=await protectedState(),unlink=change(giftSource,1,false);
  assert.deepEqual(await owner(path(held)),view(held,1,giftSource,false));
  await rejectGiftEdit(gift,'version=version-1');
  assert.deepEqual(await protectedState(),prior);
  assert.deepEqual(await owner(path(held)),view(held,1,giftSource,false));
  await admin(path(held),change(giftRef(gift,2),1,false),409);
  exactlyOnce(await Promise.all([owner(path(held),unlink),owner(path(held),unlink)]),response(held,unlink));
  assert.deepEqual(await owner(path(held)),view(held,2));
  await owner(path(free),change(giftSource),409);
  const changed=giftRef(gift,2);
  await single(free,changed,usdGift,day(-6));
  await owner(path(free),change(changed));
  await rejectGiftEdit(gift,'gift_date=gift_date-1');
  await rejectGiftEdit(gift,'version=version-1');
  assert.deepEqual(await owner(path(free)),view(free,1,changed));
  assert.deepEqual(await protectedState(),prior);
  await owner(fund+'/gifts/'+gift+'/void',{expectedVersion:2,reason:'Synthetic void'});
  const voided=await protectedState();
  assert.deepEqual(await admin(path(free)),view(free,1,changed,false));
  await owner(path(free),change(changed,1,false));
  assert.deepEqual(await admin(path(free)),view(free,2));
  assert.deepEqual(await owner(choices(free,'gift')),empty);
  await owner(path(free),change(giftRef(gift,3),2),409);
  assert.deepEqual(await protectedState(),voided);
 });

 const assessed=duesRef(enrollment,2,3),relink=change(assessed,2);
 await t.test('a voided assessment becomes stale without changing coverage, and a replacement uses its own decision version',async()=>{
  await dues(enrollment,2,2,1,'void',kwd);
  const prior=await protectedState();
  assert.deepEqual(await owner(path(precise)),view(precise,1,renewed,false));
  await owner(path(precise),change(renewed,1,false));
  assert.deepEqual(await owner(choices(precise,'dues')),empty);
  await owner(path(precise),change(renewed,2),409);
  assert.deepEqual(await protectedState(),prior);
  await dues(enrollment,2,2,2,'assess',kwd);
  const current=await protectedState();
  await single(precise,assessed,kwd,day(2));
  await owner(path(precise),change(renewed,2),409);
  await admin(path(precise),relink);
  await owner(path(held),change(term,2));
  assert.deepEqual(await owner(path(precise)),view(precise,3,assessed));
  assert.deepEqual(await owner(path(held)),view(held,3,term));
  assert.deepEqual(await protectedState(),current);
 });

 let present,confirmed;
 await t.test('gift pagination returns only matching records without disclosing private references',async()=>{
  const ids=[];
  for(let n=0;n<26;n++)ids.push(await postGift(admin,ada,designation));
  const before=await protectedState();
  const one=await owner(choices(free,'gift')),two=await owner(choices(free,'gift',2));
  assert.deepEqual([one.page,one.hasMore,one.candidates.length,two.page,two.hasMore,two.candidates.length],[1,true,25,2,false,1]);
  const all=[...one.candidates,...two.candidates];
  assert.deepEqual(new Set(all.map(row=>row.sourceId)),new Set(ids));
  assert.doesNotMatch(JSON.stringify(all),/PRIVATE-|externalRef|paymentMethod|bank|routing/i);
  present=giftRef(ids[0]);confirmed=change(present,2);
  assert.deepEqual(await protectedState(),before);
 });

 await t.test('tenant SQL prevents unreviewed versions and amounts and keeps the decision log private and immutable',async()=>{
  const before=await ledger();
  const visible=actor=>tenantPool.withTransaction(tenantId,async db=>{
   await db.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);
   return (await db.query('SELECT request_id FROM payment_source_events')).rows;
  });
  const hidden=await tenantPool.withTenantSession(b.tenantId,db=>db.query('SELECT request_id FROM payment_source_events'));
  assert.deepEqual(hidden.rows,[]);
  assert.equal((await visible(a.owner.identityId)).length,before.sources.length);
  for(const who of [a.staff,a.viewer,a.helper])assert.deepEqual(await visible(who.identityId),[]);
  for(const sql of ['UPDATE payment_source_events SET request_id=request_id','DELETE FROM payment_source_events']){
   await assert.rejects(()=>rows(sql+' WHERE tenant_id=$1'),e=>e.detail?.pgCode==='42501');
  }
  const attempt=(actor,sourceId,sourceVersion)=>tenantPool.withTransaction(tenantId,async db=>{
   await db.query("SELECT public.wimblo_crm_write_gate(),set_config('wimblo.actor_identity_id',$1,true)",[actor]);
   await db.query(`INSERT INTO payment_source_events
    (tenant_id,settlement_id,version,kind,gift_id,enrollment_id,term_version,source_version,linked,actor_identity_id,request_id,at,
     intent_version,held_minor)
    VALUES($1,$2,3,'gift',$3,NULL,NULL,$4,true,$5,$6,date_trunc('milliseconds',now()),2,3000)`,
    [tenantId,free,sourceId,sourceVersion,actor,randomUUID()]);
   assert.fail('Ineligible gift comparison was accepted');
  });
  await assert.rejects(()=>attempt(a.owner.identityId,different,1),e=>e.detail?.pgCode==='23514');
  await assert.rejects(()=>attempt(a.owner.identityId,present.sourceId,2),e=>e.detail?.pgCode==='23514');
  await assert.rejects(()=>attempt(a.staff.identityId,present.sourceId,1),e=>e.detail?.pgCode==='42501');
  assert.deepEqual(await ledger(),before);
 });

 await t.test('a lost reply is recoverable after web restart without duplicating associations or touching source records',async()=>{
  const prior=await protectedState();
  await owner(path(free),confirmed);
  const before=await ledger();
  await restartWeb();
  assert.deepEqual(await owner(path(free)),view(free,3,present));
  assert.deepEqual(await owner(path(free),confirmed),response(free,confirmed,true));
  assert.deepEqual(await admin(path(precise),relink),response(precise,relink,true));
  assert.deepEqual(await ledger(),before);
  assert.deepEqual(await protectedState(),prior);
 });

 await t.test('cancelled enrollments retain their original comparisons for authorized review and removal only',async()=>{
  await staff(members+'/'+enrollment+'/cancel',{...action(2),reason});
  const prior=await protectedState();
  assert.deepEqual(await admin(path(precise)),view(precise,3,assessed,false));
  assert.deepEqual(await owner(path(held)),view(held,3,term,false));
  await owner(path(held),change(term,3,false));
  assert.deepEqual(await owner(choices(held,'dues')),empty);
  await owner(path(held),change(term,4),409);
  assert.deepEqual(await protectedState(),prior);
 });

 await t.test('an inactive payer can still be compared, and removal keeps the exact reviewed gift version',async()=>{
  const update=status=>owner('/api/crm/parties/'+ada,{expectedVersion:status==='inactive'?1:2,status},200,'PATCH');
  await update('inactive');
  const prior=await protectedState();
  assert.deepEqual(await admin(path(free)),view(free,3,present));
  assert.equal((await owner(choices(held,'gift'))).candidates.length,25);
  await admin(path(free),change(present,3,false));
  await owner(path(held),change(present,4,false),409);
  assert.deepEqual(await protectedState(),prior);
  await update('active');
  assert.deepEqual(await owner(path(held)),view(held,4));
 });

 await t.test('every source revision is paired with one receipt and minimal actor audit',async()=>{
  const data=await ledger();
  assert.equal(data.sources.length,data.audit.length);
  for(const row of data.sources){
   const {version,kind,linked}=row;
   const request=data.requests.find(r=>r.request_id===row.request_id);
   assert.equal(request.actor_identity_id,row.actor_identity_id);
   assert.deepEqual(request.result,{requestId:row.request_id,settlementId:row.settlement_id,version,linked,replayed:false});
   assert.deepEqual(data.audit.find(r=>r.transaction_key===row.request_id),{
    transaction_key:row.request_id,actor_identity_id:row.actor_identity_id,action:'payments.source_'+(linked?'linked':'unlinked'),
    target_type:'payment_settlement',target_id:row.settlement_id,details:{version,kind,linked}
   });
  }
 });

 await t.test('disabled provider allows authorized exact retry only, with source module and role still checked',async()=>{
  const before=await ledger(),prior=await protectedState();
  await restartWeb({disablePayments:true});
  assert.deepEqual(await admin(path(precise)),view(precise,3,assessed,false));
  assert.deepEqual(await admin(path(precise),relink),response(precise,relink,true));
  await staff(path(precise),relink,403);
  await admin(path(precise),change(assessed,3,false),409);
  await owner(path(held),change(present,4),409);
  await transition('membership','suspend');
  await admin(path(precise),relink,403);
  assert.deepEqual(await owner(path(precise)),view(precise,3,assessed,false,false));
  await transition('membership','enable');
  await transition('payments','suspend');
  const suspended={status:403,body:{error:'Capability is unavailable for this action.',code:'MODULE_UNAVAILABLE',module:'payments',state:'suspended'}};
  await admin(path(precise),relink,suspended);
  assert.deepEqual(await ledger(),before);
  assert.deepEqual(await protectedState(),prior);
 });
});
