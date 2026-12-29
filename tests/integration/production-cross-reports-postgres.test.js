import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createPostgresPool} from '../../server/persistence/index.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';

// The four cross-module reports over HTTPS and PostgreSQL. Records are seeded as the database owner with triggers and
// foreign keys off (table checks still apply); what is proved here is what the reports add up and who may read it.
// Each person may make 20 report requests in five minutes. When a check reaches that, the app's clock moves past the
// window and the sign-ins move with it, so the limit stays on and no sign-in becomes stale by accident.
const WINDOW_MS=5*60_000+1_000;
let ahead=0,moveSignIns=async()=>{};
const clock=()=>new Date(Date.now()+ahead);
const root=fileURLToPath(new URL('../../',import.meta.url));
async function login(t,origin,{email,password,secret}){
 assert.equal(new URL(origin).hostname,'127.0.0.1');
 const client=await request.newContext({baseURL:origin,ignoreHTTPSErrors:true,extraHTTPHeaders:{Origin:origin},maxRedirects:0});
 t.after(()=>client.dispose());
 const {challengeToken}=await (await client.post('/api/auth/login',{data:{email,password}})).json();
 const verified=await client.post('/api/auth/mfa/verify',{data:{challengeToken,code:totp(secret,clock().getTime())}});
 assert.equal(verified.status(),200);
 const {csrfToken}=await verified.json();
 return async(url,data,expected=200,method=data?'POST':'GET')=>{
  const send=()=>client.fetch(url,{method,data,headers:{'X-CSRF-Token':csrfToken},timeout:60_000});
  let response=await send();
  if(response.status()===429){ahead+=WINDOW_MS;await moveSignIns();response=await send();}
  const text=await response.text();
  assert.equal(response.status(),expected,url+' '+text.slice(0,400));
  return response.headers()['content-type']?.startsWith('text/csv')?text:JSON.parse(text);
 };
}
const KEYS=['members_giving','event_then_giving','volunteers_giving','dues_settled','tickets_paid'];
const day=ago=>new Date(Date.now()-ago*86_400_000).toISOString().slice(0,10);
const FORMULA='=HYPERLINK(1)';
const REFUSED={error:'This could not be done. Refresh the page, check what you entered and try again. If it still fails, ask your workspace owner.',code:'REQUEST_REFUSED'};

test('Cross-module reports add each record once and follow each source',{timeout:900_000},async t=>{
 const {origin,accounts,tenantPool,database,rewindAuthenticator}=await createProductionHarness(root,cleanup=>t.after(cleanup),
  {includeEvents:true,includeFundraising:true,includeMembership:true,includeVolunteer:true,includePayments:true,paymentsTestOnly:true,includeStaff:true,clock});
 const {desktop:a,mobile:b}=accounts,{tenantId}=a,actor=a.owner.identityId;
 const [owner,staff,viewer,other]=await Promise.all([a.owner,a.staff,a.viewer,b.owner].map(user=>login(t,origin,user)));
 const adminUrl=localDatabaseUrl();adminUrl.pathname='/'+database;
 const admin=createPostgresPool({connectionString:adminUrl.toString(),max:1,statementTimeoutMs:600_000});
 t.after(()=>admin.end());
 const seed=work=>admin.withAdminSession(async db=>{
  await db.query("SET session_replication_role='replica'");
  try{return await work(db);}finally{await db.query("SET session_replication_role='origin'");}
 });
 // Fixture changes and reads made as the database owner, outside any tenant session.
 const privileged=(sql,...params)=>seed(db=>db.query(sql,params));
 moveSignIns=()=>privileged("UPDATE wimblo_platform.opaque_sessions SET recent_authenticated_at=recent_authenticated_at+$1*interval '1 millisecond' WHERE revoked_at IS NULL",WINDOW_MS);
 const put=(db,table,row)=>db.query(`INSERT INTO ${table}(${Object.keys(row)}) VALUES(${Object.keys(row).map((_,index)=>'$'+(index+1))})`,Object.values(row));

 const eventId=randomUUID(),otherEvent=randomUUID(),opportunityId=randomUUID(),planId=randomUUID(),secondPlan=randomUUID();
 const eventAgo=60,people={},gifts={},dues={};
 await seed(async db=>{
  const own={tenant_id:tenantId};
  for(const [name,label] of Object.entries({ada:'Ada Lovelace',bea:'Bea Ng',cai:FORMULA,dee:'Dee Duplicate',eve:'Eve NoGifts'})){
   people[name]=randomUUID();
   await put(db,'parties',{...own,party_id:people[name],party_type:'person',display_name:label,status:name==='dee'?'merged':'active'});
  }
  await put(db,'crm_party_merges',{...own,merge_id:randomUUID(),source_party_id:people.dee,target_party_id:people.ada,actor_identity_id:actor,
   source_snapshot:'{}',target_snapshot:'{}',source_expected_version:1,target_expected_version:1,source_subject_expected_version:1,target_subject_expected_version:1,
   source_version:2,target_version:2,source_subject_version:2,target_subject_version:2,membership_version:1,policy_version:'unreferenced-v1',
   reason:'Seeded duplicate record',idempotency_key:randomUUID(),request_sha256:'a'.repeat(64),review_sha256:'b'.repeat(64)});
  const gift=async(name,ago,cents,extra={})=>{
   const gift_id=randomUUID();
   await put(db,'fundraising_gifts',{...own,gift_id,party_id:people[name],gift_date:day(ago),amount_cents:cents,currency:'USD',gift_type:'cash',payment_method:'check',recorded_by_identity_id:actor,...extra});
   return gift_id;
  };
  // Bea: three gifts in one currency and one in another, against two tickets, two shifts and two memberships.
  await gift('bea',eventAgo,100);await gift('bea',eventAgo-5,200);await gift('bea',eventAgo-30,300);
  await gift('bea',eventAgo-6,500,{currency:'EUR'});
  // A gift in kind is a value and not cash.
  await gift('bea',eventAgo-2,900,{gift_type:'in_kind',payment_method:'in_kind'});
  // Ada and the record merged into her. One gift falls the day after the window, one the day before the event.
  gifts.voided=await gift('ada',eventAgo-1,1000);gifts.refunded=await gift('ada',eventAgo-2,2550);await gift('ada',eventAgo-31,99);await gift('ada',eventAgo+1,11);
  await gift('dee',eventAgo-3,100);
  await gift('ada',eventAgo-3,5000,{gift_type:'fee_payment'});
  await gift('ada',eventAgo-3,7000,{status:'voided',status_reason:'Entered twice'});
  await gift('ada',eventAgo-3,8000,{status:'refunded',status_reason:'Returned',refund_date:day(eventAgo-3)});
  await gift('ada',800,9000);
  await gift('cai',eventAgo-4,400);

  for(const [id,name,ago] of [[eventId,'Spring gala',eventAgo],[otherEvent,'Open day',90]])
   await put(db,'event_sessions',{...own,event_id:id,name,location:'Hall',starts_at:`${day(ago)}T18:00:00Z`,ends_at:`${day(ago)}T20:00:00Z`,capacity:100,created_by_identity_id:actor});
  let queue=0;
  for(const [name,event,status] of [['bea',eventId,'checked_in'],['ada',eventId,'checked_in'],['bea',otherEvent,'checked_in'],['dee',eventId,'checked_in'],['cai',eventId,'confirmed']]){
   const ticket_type_id=randomUUID();
   await put(db,'event_ticket_types',{...own,event_id:event,ticket_type_id,name:'Ticket '+(++queue),capacity:100});
   await put(db,'event_registrations',{...own,event_id:event,registration_id:randomUUID(),ticket_type_id,party_id:people[name],status,queue_number:queue,
    checked_in_at:status==='checked_in'?`${day(eventAgo)}T18:30:00Z`:null});
  }

  await put(db,'volunteer_opportunities',{...own,opportunity_id:opportunityId,name:'Sorting',description:'Sort',location:'Hall',created_by_identity_id:actor});
  let place=0;
  const hours=async(name,actions,minutes)=>{
   const signup_id=randomUUID(),shiftId=randomUUID();
   await put(db,'volunteer_shifts',{...own,opportunity_id:opportunityId,shift_id:shiftId,name:'Shift '+(++place),starts_at:`${day(40)}T09:00:00Z`,ends_at:`${day(40)}T11:00:00Z`,capacity:20,created_by_identity_id:actor});
   await put(db,'volunteer_signups',{...own,opportunity_id:opportunityId,shift_id:shiftId,signup_id,party_id:people[name],status:'confirmed',queue_number:place,created_by_identity_id:actor});
   for(const [index,action] of actions.entries())await put(db,'volunteer_hour_events',{...own,opportunity_id:opportunityId,shift_id:shiftId,signup_id,version:index+1,action,
    starts_at:`${day(40)}T09:00:00Z`,ends_at:`${day(40)}T11:00:00Z`,minutes,reason:['rejected','reversed'].includes(action)?'Recorded in error':null,actor_identity_id:actor,request_id:randomUUID()});
  };
  await hours('bea',['submitted','approved'],60);await hours('bea',['submitted','approved'],45);
  await hours('ada',['submitted','approved'],90);await hours('dee',['submitted','approved'],30);
  await hours('ada',['submitted','approved','reversed'],500);await hours('ada',['submitted'],700);

  for(const [id,name] of [[planId,'Friends'],[secondPlan,'Patrons']])
   await put(db,'membership_plans',{...own,plan_id:id,version:1,name,description:'Seeded',active:true,actor_identity_id:actor,request_id:randomUUID()});
  const enroll=async(name,plan_id=planId)=>{
   const enrollment_id=randomUUID();
   await put(db,'membership_terms',{...own,enrollment_id,version:1,action:'enroll',plan_id,plan_version:1,party_id:people[name],party_version:1,
    starts_on:day(200),ends_on:day(-100),reason:'Seeded',actor_identity_id:actor,request_id:randomUUID()});
   return enrollment_id;
  };
  const assess=async(enrollment_id,currency,currency_scale,amount_minor,statuses=['assessed'])=>{
   for(const [index,status] of statuses.entries())await put(db,'membership_dues',{...own,enrollment_id,term_version:1,version:index+1,enrollment_version:1,status,
    amount_minor,currency,currency_scale,reason:'Seeded',actor_identity_id:actor,request_id:randomUUID(),at:`${day(50)}T10:00:00Z`,due_on:day(200)});
  };
  // One settlement and its links to a dues record. The last link is the settlement's current one.
  const settle=async(enrollment_id,currency,currency_scale,net,{posted=true,links=[true]}={})=>{
   const settlement_id=randomUUID();
   await put(db,'payment_settlements',{...own,settlement_id,version:1,action:posted?'post':'match',status:posted?'posted':'matched',intent_id:randomUUID(),intent_version:1,
    currency,currency_scale,gross_minor:net+1,fee_minor:1,refund_minor:0,loss_minor:0,net_minor:net,posting_id:posted?randomUUID():null,actor_identity_id:actor,request_id:randomUUID()});
   for(const [index,linked] of links.entries())await put(db,'payment_source_events',{...own,settlement_id,version:index+1,kind:'dues',enrollment_id,term_version:1,source_version:1,linked,actor_identity_id:actor,request_id:randomUUID()});
  };
  dues.sar=await enroll('bea');await assess(dues.sar,'SAR',2,12345);await settle(dues.sar,'SAR',2,10000);await settle(dues.sar,'SAR',2,2345);
  dues.bhd=await enroll('bea',secondPlan);await assess(dues.bhd,'BHD',3,1005);await settle(dues.bhd,'BHD',3,1005);
  dues.jpy=await enroll('ada');await assess(dues.jpy,'JPY',0,9007199254);await settle(dues.jpy,'JPY',0,9007199254);
  const matched=await enroll('cai');await assess(matched,'USD',2,100);await settle(matched,'USD',2,100,{posted:false});
  const unlinked=await enroll('dee',secondPlan);await assess(unlinked,'USD',2,100);await settle(unlinked,'USD',2,100,{links:[true,false]});
  const voided=await enroll('eve');await assess(voided,'USD',2,100,['assessed','void']);await settle(voided,'USD',2,100);
 });

 const year={from:day(365),to:day(0)};
 const body=(key,extra={})=>key==='event_then_giving'?{...year,eventId,withinDays:30,...extra}:{...year,...extra};
 const run=(api,key,extra,expected)=>api(`/api/crm/cross-reports/${key}/run`,body(key,extra),expected);
 const file=(api,key,extra,expected)=>api(`/api/crm/cross-reports/${key}/export`,body(key,extra),expected);
 const gifted=result=>result.rows.map(row=>[row.personName,row.currency,row.giftCount,row.cashTotalMinor,row.cashTotalText,row.currencyScale]);
 const inKind=result=>result.rows.map(row=>[row.personName,row.currency,row.inKindMinor,row.inKindText]);
 const listed=async api=>(await api('/api/crm/cross-reports')).reports.map(report=>report.key);

 await t.test('members who gave: each gift once, currencies apart, merged records together',async()=>{
  const result=await run(owner,'members_giving');
  assert.deepEqual(gifted(result),[
   [FORMULA,'USD',1,400,'USD 4.00',2],['Ada Lovelace','USD',5,3760,'USD 37.60',2],
   ['Bea Ng','EUR',1,500,'EUR 5.00',2],['Bea Ng','USD',4,600,'USD 6.00',2]]);
  assert.deepEqual(inKind(result),[[FORMULA,'USD',0,'USD 0.00'],['Ada Lovelace','USD',0,'USD 0.00'],['Bea Ng','EUR',0,'EUR 0.00'],['Bea Ng','USD',900,'USD 9.00']]);
  const [,ada,,bea]=result.rows;
  assert.equal(ada.personId,people.ada);
  assert.equal(bea.plans,'Friends; Patrons');assert.equal(bea.memberSince,day(200));assert.equal(bea.membershipEnds,day(-100));
  assert.equal(result.truncated,false);
  assert.deepEqual(result.sourceStates,{core:'enabled',fundraising:'enabled',membership:'enabled'});
 });

 await t.test('gave after attending: checked in only, from the event day to N days after',async()=>{
  assert.deepEqual(gifted(await run(owner,'event_then_giving')),[
   ['Ada Lovelace','USD',3,3650,'USD 36.50',2],['Bea Ng','EUR',1,500,'EUR 5.00',2],['Bea Ng','USD',4,600,'USD 6.00',2]]);
  const short=await run(owner,'event_then_giving',{withinDays:1});
  assert.deepEqual(gifted(short),[['Ada Lovelace','USD',1,1000,'USD 10.00',2],['Bea Ng','USD',1,100,'USD 1.00',2]]);
  assert.equal(short.rows[1].eventName,'Spring gala');
  // The chosen dates limit the gifts as well.
  assert.deepEqual(gifted(await run(owner,'event_then_giving',{to:day(eventAgo)})),[['Bea Ng','USD',1,100,'USD 1.00',2]]);
  assert.deepEqual((await run(owner,'event_then_giving',{eventId:randomUUID()})).rows,[]);
 });

 await t.test('volunteers who gave: the latest approved hours once, reversed and pending left out',async()=>{
  const result=await run(owner,'volunteers_giving');
  assert.deepEqual(result.rows.map(row=>[row.personName,row.currency,row.approvedMinutes,row.approvedShifts,row.giftCount,row.cashTotalMinor,row.inKindMinor]),
   [['Ada Lovelace','USD',120,2,5,3760,0],['Bea Ng','EUR',105,2,1,500,0],['Bea Ng','USD',105,2,4,600,900]]);
  assert.deepEqual((await run(owner,'volunteers_giving',{to:day(41)})).rows,[]);
 });

 await t.test('a void or a refund removes the gift on the next run',async()=>{
  await privileged("UPDATE fundraising_gifts SET status='voided',status_reason='Entered twice' WHERE tenant_id=$1 AND gift_id=$2",tenantId,gifts.voided);
  await privileged("UPDATE fundraising_gifts SET status='refunded',status_reason='Returned',refund_date=gift_date WHERE tenant_id=$1 AND gift_id=$2",tenantId,gifts.refunded);
  const ada=(await run(owner,'members_giving')).rows.find(row=>row.personName==='Ada Lovelace');
  assert.deepEqual([ada.giftCount,ada.cashTotalMinor],[3,210]);
 });

 await t.test('settled dues: posted and linked only, exact at scales 0, 2 and 3, test only',async()=>{
  const result=await run(owner,'dues_settled');
  assert.deepEqual(result.rows.map(row=>[row.personName,row.enrollmentId,row.assessedText,row.netSettledText,row.netSettledMinor,row.currencyScale,Object.hasOwn(row,'refundText')]).sort(),[
   ['Ada Lovelace',dues.jpy,'JPY 9007199254','JPY 9007199254',9007199254,0,false],
   ['Bea Ng',dues.bhd,'BHD 1.005','BHD 1.005',1005,3,false],
   ['Bea Ng',dues.sar,'SAR 123.45','SAR 123.45',12345,2,false]].sort());
  for(const row of result.rows){
   assert.equal(row.recordType,'Test only');assert.equal(row.settlementSource,'Settlements entered by staff');
   assert.equal(row.settlementStatus,'Posted, test only, no money moved');assert.equal(Object.hasOwn(row,'balance'),false);
  }
 });

 // The payment link is made through the real screens' API, so that it names the dues version a reader reviewed.
 await t.test('a link to dues that were since reassessed, or to a cancelled membership, is not shown',async()=>{
  const key=()=>({requestId:randomUUID()}),reason='Local reporting check';
  const {planId:plan}=await owner('/api/membership/plans',{...key(),expectedVersion:0,name:'Linked',description:'Local',active:true,graceDays:0});
  const linkedDues=async name=>{
   const partyId=(await owner('/api/crm/people',{firstName:name,lastName:'Local',displayName:name+' Local',status:'active'},201)).party.partyId;
   const {enrollmentId}=await owner('/api/membership/enrollments',{...key(),partyId,partyVersion:1,planId:plan,planVersion:1,startsOn:day(5),endsOn:day(-30),reason});
   const dues=(expectedVersion,action,amountMinor)=>owner(`/api/membership/enrollments/${enrollmentId}/dues/1`,
    {...key(),expectedTermVersion:1,expectedVersion,action,amountMinor,currency:'USD',currencyScale:2,reason});
   await dues(0,'assess',100);
   const {intentId}=await owner('/api/payments/intents',{...key(),partyId,partyVersion:1,amountMinor:100,currency:'USD',currencyScale:2});
   await owner(`/api/payments/intents/${intentId}/simulate`,{...key(),expectedVersion:1});
   const {settlementId}=await owner('/api/payments/settlements',{...key(),currency:'USD',currencyScale:2,grossMinor:100,feeMinor:0,refundMinor:0,lossMinor:0,netMinor:100});
   const settlement='/api/payments/settlements/'+settlementId;
   await owner(settlement+'/match',{...key(),expectedVersion:1,intentId,intentVersion:2});
   await owner(settlement+'/post',{...key(),expectedVersion:2,intentVersion:2});
   await owner(settlement+'/source',{...key(),expectedVersion:0,kind:'dues',sourceId:enrollmentId,termVersion:1,sourceVersion:1,linked:true});
   return {enrollmentId,dues,settlement};
  };
  const shown=async id=>(await run(owner,'dues_settled')).rows.filter(row=>row.enrollmentId===id).map(row=>[row.assessedText,row.netSettledText]);
  const reassessed=await linkedDues('Finn');
  assert.deepEqual(await shown(reassessed.enrollmentId),[['USD 1.00','USD 1.00']]);
  await reassessed.dues(1,'void',100);
  await reassessed.dues(2,'assess',250);
  assert.equal((await owner(reassessed.settlement+'/source')).link.current,false);
  assert.deepEqual(await shown(reassessed.enrollmentId),[]);
  const cancelled=await linkedDues('Gus');
  assert.equal((await shown(cancelled.enrollmentId)).length,1);
  await owner(`/api/membership/enrollments/${cancelled.enrollmentId}/cancel`,{...key(),expectedVersion:1,reason});
  assert.equal((await owner(cancelled.settlement+'/source')).link.current,false);
  assert.deepEqual(await shown(cancelled.enrollmentId),[]);
 });

 // A posted settlement never changes, so what was refunded or lost afterwards has to come off the report's total.
 await t.test('settled dues take off refunds and losses made after posting, once, and leave open disputes out',async()=>{
  const key=()=>({requestId:randomUUID()}),reason='Local reporting check';
  const {planId:plan}=await owner('/api/membership/plans',{...key(),expectedVersion:0,name:'Refunded',description:'Local',active:true,graceDays:0});
  const linked=async(name,{due=5000,refundedBefore=0}={})=>{
   const partyId=(await owner('/api/crm/people',{firstName:name,lastName:'Local',displayName:name+' Local',status:'active'},201)).party.partyId;
   const {enrollmentId}=await owner('/api/membership/enrollments',{...key(),partyId,partyVersion:1,planId:plan,planVersion:1,startsOn:day(5),endsOn:day(-30),reason});
   await owner(`/api/membership/enrollments/${enrollmentId}/dues/1`,
    {...key(),expectedTermVersion:1,expectedVersion:0,action:'assess',amountMinor:due,currency:'USD',currencyScale:2,reason});
   const gross=due+refundedBefore;
   const {intentId}=await owner('/api/payments/intents',{...key(),partyId,partyVersion:1,amountMinor:gross,currency:'USD',currencyScale:2});
   let version=1;
   const change=async(action,amountMinor)=>{await owner(`/api/payments/intents/${intentId}/${action}`,{...key(),expectedVersion:version,...(amountMinor?{amountMinor}:{})});version++;};
   await change('simulate');
   if(refundedBefore)await change('refund',refundedBefore);
   const {settlementId}=await owner('/api/payments/settlements',{...key(),currency:'USD',currencyScale:2,grossMinor:gross,feeMinor:100,refundMinor:refundedBefore,lossMinor:0,netMinor:due-100});
   const settlement='/api/payments/settlements/'+settlementId;
   await owner(settlement+'/match',{...key(),expectedVersion:1,intentId,intentVersion:version});
   await owner(settlement+'/post',{...key(),expectedVersion:2,intentVersion:version});
   await owner(settlement+'/source',{...key(),expectedVersion:0,kind:'dues',sourceId:enrollmentId,termVersion:1,sourceVersion:1,linked:true});
   return {enrollmentId,change};
  };
  const shown=async item=>(await run(owner,'dues_settled')).rows.filter(row=>row.enrollmentId===item.enrollmentId).map(row=>[row.netSettledText,row.netSettledMinor]);
  const full=await linked('Hal');
  assert.deepEqual(await shown(full),[['USD 49.00',4900]]);
  await full.change('refund',5000);
  assert.deepEqual(await shown(full),[['USD -1.00',-100]],'the fee is all that is left of the net');
  const part=await linked('Ivy');
  await part.change('refund',1500);
  assert.deepEqual(await shown(part),[['USD 34.00',3400]]);
  const lost=await linked('Jon');
  await lost.change('dispute',700);
  assert.deepEqual(await shown(lost),[],'an open dispute is not settled');
  await lost.change('loss');
  assert.deepEqual(await shown(lost),[['USD 42.00',4200]]);
  const released=await linked('Kim');
  await released.change('dispute',700);await released.change('release');
  assert.deepEqual(await shown(released),[['USD 49.00',4900]]);
  // The settlement's own net already leaves out what was refunded before it was posted.
  const earlier=await linked('Lee',{due:4000,refundedBefore:1000});
  assert.deepEqual(await shown(earlier),[['USD 39.00',3900]]);
  await earlier.change('refund',500);
  assert.deepEqual(await shown(earlier),[['USD 34.00',3400]]);
 });

 // Hand payments are recorded through the real screens' API.
 await t.test('settled dues also list money recorded by hand: what is still held, once a term, and never as a test',async()=>{
  const key=()=>({requestId:randomUUID()}),reason='Local reporting check',offline='/api/payments/offline';
  const {planId:plan}=await owner('/api/membership/plans',{...key(),expectedVersion:0,name:'By hand',description:'Local',active:true,graceDays:0});
  const member=async name=>{
   const partyId=(await owner('/api/crm/people',{firstName:name,lastName:'Local',displayName:name+' Local',status:'active'},201)).party.partyId;
   const {enrollmentId}=await owner('/api/membership/enrollments',{...key(),partyId,partyVersion:1,planId:plan,planVersion:1,startsOn:day(5),endsOn:day(-30),reason});
   const dues=(expectedVersion,action,amountMinor)=>owner(`/api/membership/enrollments/${enrollmentId}/dues/1`,
    {...key(),expectedTermVersion:1,expectedVersion,action,amountMinor,currency:'USD',currencyScale:2,reason});
   await dues(0,'assess',5000);
   const receive=(amountMinor,method='cash',reference=null)=>owner(offline,{...key(),kind:'dues',sourceId:enrollmentId,termVersion:1,duesVersion:1,
    amountMinor,currency:'USD',currencyScale:2,method,reference,receivedOn:day(2),confirmDuplicate:false});
   const change=(payment,action,extra)=>owner(`${offline}/${payment.paymentId}/${action}`,{...key(),expectedVersion:payment.version,reason,...extra});
   return {enrollmentId,dues,receive,change};
  };
  const shown=async item=>(await run(owner,'dues_settled')).rows.filter(row=>row.enrollmentId===item.enrollmentId)
   .map(row=>[row.assessedText,row.netSettledText,row.netSettledMinor,row.settlementSource,row.recordType,row.settlementStatus]);
  const hand=(assessed,held,minor)=>[[assessed,held,minor,'Payments recorded by hand','Recorded by hand','Received, entered by staff']];
  const two=await member('Max');
  await two.receive(1000);await two.receive(1500,'cheque','CHQ-7');
  assert.deepEqual(await shown(two),hand('USD 50.00','USD 25.00',2500),'two payments, one row');
  const part=await member('Ned');
  const kept=await part.receive(3000);
  await part.change(kept,'return',{amountMinor:1000,returnedOn:day(1)});
  assert.deepEqual(await shown(part),hand('USD 50.00','USD 20.00',2000));
  const back=await member('Oda');
  await back.change(await back.receive(3000),'return',{amountMinor:3000,returnedOn:day(1)});
  assert.deepEqual(await shown(back),[],'all of it returned');
  const voided=await member('Pia');
  await voided.change(await voided.receive(3000),'void',{});
  assert.deepEqual(await shown(voided),[]);
  // The money belongs to the term: a reassessment keeps it, and so does a cancellation.
  const reassessed=await member('Quin');
  await reassessed.receive(1000);
  await reassessed.dues(1,'void',5000);
  assert.deepEqual(await shown(reassessed),[],'voided dues are not listed');
  await reassessed.dues(2,'assess',7000);
  assert.deepEqual(await shown(reassessed),hand('USD 70.00','USD 10.00',1000));
  const cancelled=await member('Rae');
  await cancelled.receive(1200);
  await owner(`/api/membership/enrollments/${cancelled.enrollmentId}/cancel`,{...key(),expectedVersion:1,reason});
  assert.deepEqual(await shown(cancelled),hand('USD 50.00','USD 12.00',1200));
  for(const row of (await run(owner,'dues_settled')).rows.filter(row=>row.recordType!=='Test only'))assert.doesNotMatch(JSON.stringify(row),/test/i);
 });

 await t.test('a membership covers no day from its cancellation, and none if cancelled before it began',async()=>{
  const names=['Never Began','Gone On New Year','Left In February'];
  await seed(async db=>{
   const own={tenant_id:tenantId};
   for(const [index,[starts_on,cancelled]] of [['2023-05-01','2023-03-01'],['2022-06-01','2023-01-01'],['2022-06-01','2023-02-10']].entries()){
    const party_id=randomUUID(),enrollment_id=randomUUID();
    await put(db,'parties',{...own,party_id,party_type:'person',display_name:names[index],status:'active'});
    await put(db,'fundraising_gifts',{...own,gift_id:randomUUID(),party_id,gift_date:'2023-03-15',amount_cents:100,currency:'USD',gift_type:'cash',payment_method:'check',recorded_by_identity_id:actor});
    for(const [version,action] of [[1,'enroll'],[2,'cancel']])
     await put(db,'membership_terms',{...own,enrollment_id,version,action,plan_id:planId,plan_version:1,party_id,party_version:1,starts_on,ends_on:'2024-04-30',
      reason:'Seeded',actor_identity_id:actor,request_id:randomUUID(),at:action==='cancel'?cancelled+'T10:00:00Z':'2022-05-01T10:00:00Z'});
   }
  });
  const result=await run(owner,'members_giving',{from:'2023-01-01',to:'2023-12-31'});
  assert.deepEqual(result.rows.map(row=>[row.personName,row.membershipEnds]),[['Left In February','2023-02-09']]);
 });

 await t.test('a report that is still running does not hold up a save',async()=>{
  const blocker=createPostgresPool({connectionString:adminUrl.toString(),max:1,statementTimeoutMs:60_000});
  let report;
  try{await blocker.withAdminSession(async db=>{
   await db.query('BEGIN');
   try{
    // Only the report reads gifts, so this holds the report open and nothing else.
    await db.query('LOCK TABLE fundraising_gifts IN ACCESS EXCLUSIVE MODE');
    let done=false;
    report=run(owner,'members_giving').then(value=>({value}),error=>({error})).finally(()=>{done=true;});
    let waiting=false;
    for(let tries=0;tries<200&&!waiting;tries++){
     waiting=(await db.query("SELECT 1 FROM pg_locks WHERE NOT granted AND relation='fundraising_gifts'::regclass")).rows.length>0;
     if(!waiting)await new Promise(resolve=>setTimeout(resolve,20));
    }
    assert.ok(waiting,'the report is running and waiting for the gifts table');
    // A membership plan reads no gifts and, like every save, needs the workspace's write gate.
    await owner('/api/membership/plans',{requestId:randomUUID(),expectedVersion:0,name:'Saved meanwhile',description:'Local',active:true,graceDays:0});
    assert.equal(done,false,'the save finished while the report was still running');
   }finally{await db.query('ROLLBACK');}
  });}finally{await blocker.end();}
  const {value,error}=await report;
  if(error)throw error;
  assert.ok(value.rows.length);
 });

 await t.test('a file neutralises a formula name, and its audit row holds no names',async()=>{
  const text=await file(owner,'members_giving');
  assert.ok(text.split('\r\n').some(line=>line.startsWith(`'${FORMULA},`)),text);
  const settled=await file(owner,'dues_settled');
  assert.match(settled,/Settlements entered by staff,Test only,"Posted, test only, no money moved"/);
  assert.match(settled,/USD 25\.00,2500,USD,2,Payments recorded by hand,Recorded by hand,"Received, entered by staff"/);
  assert.doesNotMatch(settled,/\bpaid\b/i);
  await file(owner,'event_then_giving');
  const {rows}=await privileged("SELECT action,target_type,target_id,details FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1 AND target_type='cross_report' ORDER BY target_id DESC",tenantId);
  assert.deepEqual(rows.map(row=>[row.action,row.target_id]),[['export.report.generated','members_giving'],['export.report.generated','event_then_giving'],['export.report.generated','dues_settled']]);
  assert.deepEqual(rows[0].details,{report:'members_giving',...year,rowCount:4});
  assert.deepEqual(rows[1].details,{report:'event_then_giving',...year,eventId,withinDays:30,rowCount:3});
 });

 await t.test('unknown fields, a backwards or too long period and a day count out of range are refused',async()=>{
  for(const [key,extra] of [['members_giving',{tenantId:b.tenantId}],['members_giving',{withinDays:5}],['members_giving',{from:day(0),to:day(1)}],
    ['event_then_giving',{withinDays:0}],['event_then_giving',{withinDays:367}],
    ['members_giving',{from:day(367)}],['event_then_giving',{from:day(367)}]]){
   await run(owner,key,extra,400);await file(owner,key,extra,400);
  }
  await run(owner,'event_then_giving',{withinDays:366});
  await run(owner,'members_giving',{from:day(366)});
  await owner('/api/crm/cross-reports/payroll/run',year,404);
  const events=(await owner('/api/crm/cross-reports')).events;
  assert.deepEqual(events.map(event=>event.name),['Spring gala','Open day']);
 });

 await t.test('another tenant sees none of it',async()=>{
  const events=(await other('/api/crm/cross-reports')).events;
  assert.deepEqual(events,[]);
  for(const key of KEYS){
   assert.deepEqual((await run(other,key)).rows,[],key);
   assert.equal((await file(other,key)).trim().split('\r\n').length,1,key);
  }
 });

 const may={owner:KEYS,admin:KEYS,staff:KEYS.slice(0,3),viewer:['event_then_giving']};
 const matrix=async(role,api)=>{
  assert.deepEqual(await listed(api),may[role],role);
  for(const key of KEYS){
   const allowed=may[role].includes(key),result=await run(api,key,{},allowed?200:403);
   if(!allowed)assert.deepEqual(result,REFUSED,`${role} ${key}`);
   const exports=['owner','admin'].includes(role),answer=await file(api,key,{},exports?200:403);
   if(!exports)assert.deepEqual(answer,REFUSED,`${role} export ${key}`);
  }
 };
 await t.test('every role against every report: list, run and export',async()=>{
  await matrix('owner',owner);await matrix('staff',staff);await matrix('viewer',viewer);
  // The same person made an administrator, signing in again.
  await privileged("UPDATE wimblo_platform.memberships SET role='admin' WHERE tenant_id=$1 AND identity_id=$2",tenantId,a.staff.identityId);
  await rewindAuthenticator(a.staff.identityId);
  const asAdmin=await login(t,origin,a.staff);
  // A sign-in is stamped with real time; the app's clock may already be ahead of it.
  await privileged('UPDATE wimblo_platform.opaque_sessions SET recent_authenticated_at=$3 WHERE tenant_id=$1 AND identity_id=$2 AND revoked_at IS NULL',tenantId,a.staff.identityId,clock());
  await matrix('admin',asAdmin);
 });

 await t.test('a sign-in that is no longer recent gets the existing answer, only where a source needs one',async()=>{
  const where='WHERE tenant_id=$1 AND identity_id=$2 AND revoked_at IS NULL';
  await privileged(`UPDATE wimblo_platform.opaque_sessions SET recent_authenticated_at=now()-interval '1 hour' ${where}`,tenantId,actor);
  const existing=await owner('/api/crm/reports/execute',{definition:{dataset:'memberships',columns:['status']}},403);
  for(const key of ['members_giving','dues_settled','tickets_paid'])assert.deepEqual(await run(owner,key,{},403),existing,key);
  for(const key of ['event_then_giving','volunteers_giving'])await run(owner,key);
  for(const key of KEYS)assert.deepEqual(await file(owner,key,{},403),existing,`export ${key}`);
  const {reports}=await owner('/api/crm/cross-reports');
  assert.deepEqual(reports.map(report=>[report.key,report.signInNeeded]),[['members_giving',true],['event_then_giving',false],['volunteers_giving',false],['dues_settled',true],['tickets_paid',true]]);
  await privileged(`UPDATE wimblo_platform.opaque_sessions SET recent_authenticated_at=$3 ${where}`,tenantId,actor,clock());
 });

 await t.test('a paused module is read and named; a disabled one closes every report that uses it',async()=>{
  const modules=createModuleService({tenantPool});
  const version=async code=>(await modules.list(tenantId)).find(module=>module.code===code).version;
  const change=async(method,code,extra={})=>modules[method]({tenantId,code,expectedVersion:await version(code),reason:'Local reporting check',actorIdentityId:actor,...extra});
  await change('suspend','events');
  const paused=await run(owner,'event_then_giving');
  assert.equal(paused.sourceStates.events,'suspended');assert.ok(paused.rows.length);
  await file(owner,'event_then_giving');
  // The volunteer hours dataset needs its module switched on, so the report does too.
  await change('suspend','volunteer');
  assert.deepEqual(await run(owner,'volunteers_giving',{},403),REFUSED);
  assert.deepEqual(await listed(owner),['members_giving','event_then_giving','dues_settled','tickets_paid']);
  await change('beginRetirement','events',{dependencyReview:true,exportReview:true});
  await change('disable','events',{dependencyReview:true,exportReview:true});
  assert.deepEqual(await run(owner,'event_then_giving',{},403),REFUSED);
  assert.deepEqual(await file(owner,'event_then_giving',{},403),REFUSED);
  assert.deepEqual(await listed(owner),['members_giving','dues_settled']);
  assert.deepEqual((await owner('/api/crm/cross-reports')).events,[]);
 });

 await t.test('50,000 rows per source over two years: a 366-day report finishes inside the statement timeout',async()=>{
  const theirs=b.tenantId;
  const event=(await privileged("SELECT overlay(overlay(md5('event1') placing '4' from 13) placing '8' from 17)::uuid AS id")).rows[0].id;
  await seed(async db=>{
   const at="now()-interval '730 days'+n*(interval '730 days'/50000)",on="current_date-730+(n*730/50000)",id=(kind,n)=>`md5('${kind}'||(${n}))::uuid`;
   // Event IDs are sent back in requests, so they have the form of a random UUID.
   const eventKey=n=>`overlay(overlay(md5('event'||(${n})) placing '4' from 13) placing '8' from 17)::uuid`;
   const insert=(table,columns,select,rows=50000)=>db.query(`INSERT INTO ${table}(tenant_id,${columns}) SELECT $1,${select} FROM generate_series(1,${rows}) n`,[theirs]);
   await insert('parties','party_id,party_type,display_name',`${id('p','n')},'person','Person '||n`);
   await insert('fundraising_gifts','gift_id,party_id,gift_date,amount_cents,currency,gift_type,payment_method,recorded_by_identity_id',
    `${id('g','n')},${id('p','n')},${on},100+n,'USD','cash','check',${id('actor',1)}`);
   await insert('event_sessions','event_id,name,location,starts_at,ends_at,capacity,created_by_identity_id',
    `${eventKey('n')},'Day '||n,'Hall',now()-interval '365 days',now()-interval '365 days'+interval '2 hours',10000,${id('actor',1)}`,5);
   await insert('event_ticket_types','event_id,ticket_type_id,name,capacity,price_minor,currency,currency_scale',`${eventKey('n')},${id('ticket','n')},'General',10000,500,'SAR',2`,5);
   await insert('event_registrations','event_id,registration_id,ticket_type_id,party_id,status,queue_number,checked_in_at,created_at',
    `${eventKey('n%5+1')},${id('r','n')},${id('ticket','n%5+1')},${id('p','n')},'checked_in',n,now()-interval '365 days',${at}`);
   await insert('volunteer_opportunities','opportunity_id,name,description,location,created_by_identity_id',`${id('o','n')},'Opportunity '||n,'Sort','Hall',${id('actor',1)}`,100);
   await insert('volunteer_shifts','opportunity_id,shift_id,name,starts_at,ends_at,capacity,created_by_identity_id',
    `${id('o','(n-1)%100+1')},${id('s','n')},'Shift '||n,now()-interval '730 days'+n*(interval '730 days'/500),now()-interval '730 days'+n*(interval '730 days'/500)+interval '2 hours',200,${id('actor',1)}`,500);
   await insert('volunteer_signups','opportunity_id,shift_id,signup_id,party_id,status,queue_number,created_by_identity_id',
    `${id('o','(n-1)%500%100+1')},${id('s','(n-1)%500+1')},${id('v','n')},${id('p','n')},'confirmed',n,${id('actor',1)}`);
   for(const [version,action] of [[1,'submitted'],[2,'approved']])
    await insert('volunteer_hour_events','opportunity_id,shift_id,signup_id,version,action,starts_at,ends_at,minutes,actor_identity_id,request_id',
     `${id('o','(n-1)%500%100+1')},${id('s','(n-1)%500+1')},${id('v','n')},${version},'${action}',${at},${at}+interval '1 hour',60,${id('actor',version)},${id('q'+version,'n')}`);
   await insert('membership_plans','plan_id,version,name,description,active,actor_identity_id,request_id',`${id('plan','n')},1,'Plan '||n,'Seeded',true,${id('actor',1)},${id('planq','n')}`,100);
   for(const [version,action] of [[1,'enroll'],[2,'renew']])
    await insert('membership_terms','enrollment_id,version,action,plan_id,plan_version,party_id,party_version,starts_on,ends_on,reason,actor_identity_id,request_id',
     `${id('m','n')},${version},'${action}',${id('plan','(n-1)%100+1')},1,${id('p','n')},1,${on},${on}+${version*365},'Seeded',${id('actor',1)},${id('termq'+version,'n')}`);
   await insert('membership_dues','enrollment_id,term_version,version,enrollment_version,status,amount_minor,currency,currency_scale,reason,actor_identity_id,request_id,at,due_on',
    `${id('m','n')},1,1,2,'assessed',1000+n,'SAR',2,'Seeded',${id('actor',1)},${id('dueq','n')},${at},${on}`);
   await insert('payment_settlements','settlement_id,version,action,status,intent_id,intent_version,posting_id,currency,currency_scale,gross_minor,fee_minor,refund_minor,loss_minor,net_minor,actor_identity_id,request_id',
    `${id('st','n')},1,'post','posted',${id('i','n')},1,${id('post','n')},'SAR',2,1001+n,1,0,0,1000+n,${id('actor',1)},${id('stq','n')}`);
   await insert('payment_source_events','settlement_id,version,kind,enrollment_id,term_version,source_version,linked,actor_identity_id,request_id',
    `${id('st','n')},1,'dues',${id('m','n')},1,1,true,${id('actor',1)},${id('srcq','n')}`);
   // Money recorded by hand against the same terms, so the dues report reads both kinds at this size.
   await insert('payment_offline_events','payment_id,version,action,status,kind,enrollment_id,term_version,dues_version,amount_minor,currency,currency_scale,method,received_on,actor_identity_id,request_id,at',
    `${id('h','n')},1,'record','received','dues',${id('m','n')},1,1,100,'SAR',2,'cash',${on},${id('actor',1)},${id('handq','n')},${at}`);
   for(const table of ['payment_offline_events','parties','membership_plans','event_sessions','volunteer_shifts','fundraising_gifts','event_registrations','volunteer_signups','volunteer_hour_events','membership_terms','membership_dues','payment_settlements','payment_source_events'])await db.query('ANALYZE '+table);
  });
  const timed=async(label,work)=>{const start=performance.now(),result=await work();t.diagnostic(`${label}: ${Math.round(performance.now()-start)} ms`);return result;};
  const longest={from:day(366),to:day(0)};
  for(const key of KEYS){
   const extra=key==='event_then_giving'?{...longest,eventId:event,withinDays:366}:longest;
   const result=await timed(`${key} run, 366 days`,()=>run(other,key,extra));
   assert.equal(result.rows.length,1000,key);assert.equal(result.truncated,true);
   // One event holds at most 10,000 people, so its report always fits one file.
   if(key!=='event_then_giving')assert.equal((await timed(`${key} export of 366 days, refused`,()=>file(other,key,extra,422))).code,'REPORT_TOO_LARGE');
   // Each seeded term has a settlement row and a hand row, so this report fills a file over half as many days.
   const short=key==='event_then_giving'?{from:day(365),to:day(0),eventId:event,withinDays:366}:{from:day(key==='dues_settled'?80:130),to:day(30)};
   const text=await timed(`${key} export, a shorter period`,()=>file(other,key,short));
   assert.ok(text.split('\r\n').length>4000,`${key} ${text.split('\r\n').length}`);
  }
 });
});
