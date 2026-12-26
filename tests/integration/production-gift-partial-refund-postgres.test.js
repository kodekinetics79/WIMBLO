import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createPostgresPool,PERSISTENCE_CODES} from '../../server/persistence/index.js';
import {createJobRepository} from '../../server/production/jobRepository.js';
import {createFundraisingRepository} from '../../server/production/fundraisingRepository.js';
import {createGrantsRepository} from '../../server/production/grantsRepository.js';
import {runWithAuditSession} from '../../server/production/auditContext.js';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';

// Partial gift refunds over the real HTTPS routes and PostgreSQL. No schema change: the existing tables,
// constraints and triggers must accept a lower posted amount plus a `refund` adjustment.
const root=fileURLToPath(new URL('../../',import.meta.url));
async function login(t,origin,{email,password,secret},grant){
 assert.equal(new URL(origin).hostname,'127.0.0.1');
 const client=await request.newContext({baseURL:origin,ignoreHTTPSErrors:true,extraHTTPHeaders:{Origin:origin},maxRedirects:0});
 t.after(()=>client.dispose());
 const {challengeToken}=await (await client.post('/api/auth/login',{data:{email,password}})).json();
 const verified=await client.post('/api/auth/mfa/verify',{data:{challengeToken,code:totp(secret)}});
 assert.equal(verified.status(),200);
 let {csrfToken}=await verified.json();
 if(grant){
  const {membershipId}=await grant();
  const switched=await client.post('/api/auth/tenant',{data:{membershipId},headers:{'X-CSRF-Token':csrfToken}});
  assert.equal(switched.status(),200);
  ({csrfToken}=await switched.json());
 }
 return async(url,data,expected=200,method=data?'POST':'GET',extraHeaders={})=>{
  const response=await client.fetch(url,{method,data,headers:{'X-CSRF-Token':csrfToken,...extraHeaders}});
  const status=response.status(),body=await response.json();
  if(expected!==null)assert.equal(status,expected,method+' '+url+' '+JSON.stringify(body));
  return expected===null?{status,body}:body;
 };
}

const fr='/api/fundraising';
const today=()=>new Date().toISOString().slice(0,10);

test('Partial gift refunds lower the posted gift once, over HTTPS and PostgreSQL',async t=>{
 let skew=0;
 const {origin,accounts,tenantPool,grantMembership,database}=await createProductionHarness(root,cleanup=>t.after(cleanup),
  {includeStaff:true,includeFundraising:true,includeGrants:true,includeEvents:true,clock:()=>new Date(Date.now()+skew)});
 const {desktop:a,mobile:b}=accounts,{tenantId}=a;
 const [owner,staff,viewer,other]=await Promise.all([a.owner,a.staff,a.viewer,b.owner].map(user=>login(t,origin,user)));
 const admin=await login(t,origin,b.viewer,()=>grantMembership({tenantId,identityId:b.viewer.identityId,role:'admin'}));
 const rows=async(sql,...params)=>(await tenantPool.withTenantSession(tenantId,db=>db.query(sql,[tenantId,...params]))).rows;
 for(const actor of [owner,other])await actor(fr+'/settings',{baseCurrency:'USD',fiscalYearStartMonth:7,acknowledgementTaskEnabled:false,expectedVersion:0},200,'PUT');
 const org=async name=>(await owner('/api/crm/organizations',{displayName:name,legalName:name,status:'active'},201)).party.partyId;
 const partyId=await org('Refund donor');
 const designation=async name=>(await owner(fr+'/designations',{name},201)).designation.designationId;
 const d1=await designation('Education'),d2=await designation('Shelter'),d3=await designation('Unused');
 const {campaign:{campaignId}}=await owner(fr+'/campaigns',{name:'Spring',campaignType:'annual',goalCents:100000,startDate:'2025-01-01'},201);
 const post=async(over={},parts=[[d1,10000]])=>(await owner(fr+'/gifts',{partyId,giftDate:'2025-07-05',currency:'USD',giftType:'cash',paymentMethod:'check',
  amountCents:parts.reduce((sum,[,cents])=>sum+cents,0),allocations:parts.map(([designationId,amountCents])=>({designationId,amountCents})),...over},
  201,'POST',{'Idempotency-Key':randomUUID()})).gift;
 const part=(gift,amountCents,remain,over={})=>({expectedVersion:gift.version,reason:'Donor asked for part back',refundDate:today(),requestId:randomUUID(),
  amountCents,allocations:remain.map(([designationId,cents])=>({designationId,amountCents:cents})),...over});
 const path=gift=>fr+'/gifts/'+gift.giftId;
 const refund=(gift,body,expected=200,actor=owner)=>actor(path(gift)+'/refund',body,expected);
 const stored=async gift=>({
  gift:(await rows('SELECT amount_cents::int AS amount,status,version,refund_date FROM fundraising_gifts WHERE tenant_id=$1 AND gift_id=$2',gift.giftId))[0],
  allocations:await rows('SELECT designation_id,amount_cents::int AS amount FROM fundraising_gift_allocations WHERE tenant_id=$1 AND gift_id=$2 ORDER BY amount_cents',gift.giftId),
  adjustments:await rows('SELECT kind,amount_cents::int AS amount FROM fundraising_gift_adjustments WHERE tenant_id=$1 AND gift_id=$2 ORDER BY created_at',gift.giftId),
  events:(await rows("SELECT count(*)::int AS n FROM fundraising_events WHERE tenant_id=$1 AND target_id=$2 AND action='gift.refunded'",gift.giftId))[0].n
 });
 const refusedAndUnchanged=async(gift,body,expected,pattern,actor=owner)=>{
  const before=await stored(gift),reply=await refund(gift,body,expected,actor);
  if(pattern){assert.equal(reply.code,'CONFLICT_REFUSED',JSON.stringify(reply));assert.match(reply.error,pattern);}
  assert.deepEqual(await stored(gift),before);
  return reply;
 };

 const main=await post({campaignId},[[d1,7000],[d2,3000]]);
 const older=await post({giftDate:'2024-03-01'},[[d2,500]]);
 const first=part(main,2500,[[d1,5000],[d2,2500]]);
 let afterFirst;
 await t.test('a part refund keeps the gift posted and every total subtracts it once',async()=>{
  const totals=async()=>Object.fromEntries(await Promise.all(['campaign','designation','month','fiscal_year'].map(async groupBy=>{
   const {summary}=await owner(fr+'/summary?groupBy='+groupBy);
   return [groupBy,{total:summary.totals.totalCents,count:summary.totals.giftCount,rows:Object.fromEntries(summary.rows.map(row=>[row.label,row.totalCents]))}];
  })));
  const before=await totals();
  assert.equal(before.campaign.total,10500);
  const reply=await refund(main,first);
  afterFirst=reply.gift;
  assert.deepEqual([reply.gift.status,reply.gift.amountCents,reply.gift.version,reply.gift.refundDate],['posted',7500,main.version+1,null]);
  assert.deepEqual([reply.adjustment.kind,reply.adjustment.amountCents,reply.adjustment.effectiveDate,reply.adjustment.beforeFacts.amountCents,reply.adjustment.afterFacts.amountCents,reply.adjustment.afterFacts.status],
   ['refund',2500,today(),10000,7500,'posted']);
  assert.deepEqual(await stored(main),{gift:{amount:7500,status:'posted',version:main.version+1,refund_date:null},
   allocations:[{designation_id:d2,amount:2500},{designation_id:d1,amount:5000}],adjustments:[{kind:'refund',amount:2500}],events:1});
  const after=await totals();
  for(const groupBy of ['campaign','designation','month','fiscal_year'])assert.deepEqual([after[groupBy].total,after[groupBy].count],[8000,2],groupBy);
  assert.deepEqual(after.campaign.rows,{Spring:7500,'No campaign':500});
  assert.deepEqual(after.designation.rows,{Education:5000,Shelter:3000});
  assert.deepEqual(after.month.rows,{'2025-07':7500,'2024-03':500});
  assert.deepEqual(after.fiscal_year.rows,{'2025–2026':7500,'2023–2024':500});
  assert.equal((await owner(fr+'/parties/'+partyId+'/summary')).summary.lifetimeCents,8000);
  const detail=await owner(path(main));
  assert.equal(detail.adjustments.length,1);
  assert.deepEqual([detail.events.at(-1).details.refundedCents,detail.events.at(-1).details.remainingCents],[2500,7500]);
 });

 await t.test('a retry returns the saved result; a changed body, another person or a stale version is refused',async()=>{
  const replay=await refund(main,first);
  assert.deepEqual([replay.gift.amountCents,replay.gift.version,replay.adjustment.amountCents],[7500,main.version+1,2500]);
  await refusedAndUnchanged(main,{...first,amountCents:2600,allocations:[{designationId:d1,amountCents:4900},{designationId:d2,amountCents:2500}]},409);
  await refusedAndUnchanged(main,{...first,reason:'Another reason'},409);
  await refusedAndUnchanged(main,first,409,null,admin);
  await refusedAndUnchanged(main,part(main,100,[[d1,4900],[d2,2500]]),409);
  assert.equal((await stored(main)).adjustments.length,1);
 });

 await t.test('a second part refund and then the full refund each count once; a fully refunded designation drops out',async()=>{
  const second=(await refund(afterFirst,part(afterFirst,2500,[[d1,5000]]),200,admin)).gift;
  assert.equal(second.amountCents,5000);
  assert.deepEqual((await stored(main)).allocations,[{designation_id:d1,amount:5000}]);
  const full=await refund(second,{expectedVersion:second.version,reason:'The rest',refundDate:today(),requestId:randomUUID(),amountCents:5000});
  assert.deepEqual([full.gift.status,full.gift.amountCents,full.gift.refundDate,full.adjustment.amountCents],['refunded',5000,today(),5000]);
  assert.deepEqual((await stored(main)).adjustments,[{kind:'refund',amount:2500},{kind:'refund',amount:2500},{kind:'refund',amount:5000}]);
  assert.equal((await owner(fr+'/summary?groupBy=campaign')).summary.totals.totalCents,500);
  // The first command still answers, even though the gift has moved on.
  assert.equal((await refund(main,first)).adjustment.amountCents,2500);
  await refusedAndUnchanged(main,part(full.gift,100,[[d1,4900]]),409,/refunded/);
 });

 await t.test('two refunds at once post one; the same request twice at once posts one',async()=>{
  const gift=await post();
  const race=await Promise.all([1000,2000].map(cents=>refund(gift,part(gift,cents,[[d1,10000-cents]]),null)));
  assert.deepEqual(race.map(result=>result.status).sort(),[200,409]);
  const state=await stored(gift);
  assert.equal(state.adjustments.length,1);
  assert.equal(state.gift.amount,10000-state.adjustments[0].amount);
  const twin=await post(),body=part(twin,1000,[[d1,9000]]);
  const both=await Promise.all([refund(twin,body,null),refund(twin,body,null)]);
  assert.deepEqual(both.map(result=>result.status),[200,200]);
  assert.deepEqual((await stored(twin)).adjustments,[{kind:'refund',amount:1000}]);
 });

 await t.test('amounts, dates, designations, gift type, roles and tenants are checked on the server',async()=>{
  const gift=await post({},[[d1,6000],[d2,4000]]);
  const good=()=>part(gift,1000,[[d1,5000],[d2,4000]]);
  for(const bad of [{amountCents:0},{amountCents:1.5},{refundDate:'2025-07-04'},{refundDate:'2999-01-01'},{requestId:undefined},{allocations:undefined},
   {allocations:[{designationId:d1,amountCents:5000}]},{amountCents:undefined},{amountCents:10000}])await refusedAndUnchanged(gift,{...good(),...bad},400);
  await refusedAndUnchanged(gift,{...good(),amountCents:10001},409,/more than/i);
  await refusedAndUnchanged(gift,part(gift,1000,[[d1,5000],[d3,4000]]),409,/designation/i);
  await refusedAndUnchanged(gift,part(gift,1000,[[d1,7000],[d2,2000]]),409,/designation/i);
  for(const actor of [staff,viewer])await refusedAndUnchanged(gift,good(),403,null,actor);
  await refusedAndUnchanged(gift,good(),404,null,other);
  const goods=await post({giftType:'in_kind',paymentMethod:'in_kind'});
  await refusedAndUnchanged(goods,part(goods,1000,[[d1,9000]]),409,/in-kind/i);
 });

 await t.test('a receipted gift is refused until the receipt is voided',async()=>{
  await owner(fr+'/receipt-profile',{organizationName:'Synthetic Trust',address:'1 Example Road',taxIdentifier:'SYN-0001',signatureLabel:'Treasurer',customFooter:'',approved:true,expectedProfileVersion:0},201);
  await owner(fr+'/receipt-policy',{jurisdictionCode:'US-CA',receiptWording:'Synthetic wording.',statementWording:'Synthetic statement wording.',statementTitle:'Giving statement',includeReceiptedGifts:true,effectiveFrom:'2025-01-01',approvalReference:'SYNTHETIC-1',approved:true,expectedVersion:0},201);
  const gift=await post();
  const {receipt}=await owner(fr+'/receipts',{giftId:gift.giftId,profileVersion:1,benefitsAssessment:'None provided',revenueClassification:'Contribution'},201);
  const {receipt:issued}=await owner(fr+'/receipts/'+receipt.receiptId+'/issue',{expectedVersion:receipt.version,snapshotSha256:receipt.snapshotSha256,issueDate:today(),channel:'print',printed:true,handSigned:true});
  await refusedAndUnchanged(gift,part(gift,1000,[[d1,9000]]),409,/receipt/i);
  await owner(fr+'/receipts/'+issued.receiptId+'/void',{expectedVersion:issued.version,reason:'Part refunded'});
  assert.equal((await refund(gift,part(gift,1000,[[d1,9000]]))).gift.amountCents,9000);
 });

 const raise=(gift,amountCents)=>({expectedVersion:gift.version,reason:'Keyed wrong',amountCents,allocations:[{designationId:d1,amountCents}]});
 const refusedCorrection=async(gift,amountCents,pattern)=>{
  const before=await stored(gift),reply=await owner(path(gift)+'/corrections',raise(gift,amountCents),409);
  assert.equal(reply.code,'CONFLICT_REFUSED');assert.match(reply.error,pattern);assert.deepEqual(await stored(gift),before);
 };

 await t.test('a refunded gift can be corrected back up to what the refund left, never above it',async()=>{
  const gift=await post(),refunded=(await refund(gift,part(gift,4000,[[d1,6000]]))).gift;
  const above=/^Part of this gift was refunded, so its amount cannot be more than USD 60\.00\. Record a new gift instead\.$/;
  await refusedCorrection(refunded,6001,above);
  const dated=(await owner(path(gift)+'/corrections',{expectedVersion:refunded.version,reason:'Wrong day',giftDate:'2025-07-04'})).gift;
  const lowered=(await owner(path(gift)+'/corrections',raise(dated,5000))).gift;
  assert.equal(lowered.amountCents,5000);
  await refusedCorrection(lowered,10000,above);
  assert.equal((await owner(path(gift)+'/corrections',raise(lowered,6000))).gift.amountCents,6000);
 });

 await t.test('the limit follows the smallest amount a refund left, even when a server clock runs behind',async()=>{
  const gift=await post(),first=(await refund(gift,part(gift,4000,[[d1,6000]]))).gift;
  skew=-2000;
  let second;try{second=(await refund(first,part(first,1000,[[d1,5000]]))).gift;}finally{skew=0;}
  assert.deepEqual((await stored(gift)).adjustments.map(row=>row.amount),[1000,4000],'the second refund carries the earlier time');
  await refusedCorrection(second,6000,/cannot be more than USD 50\.00\./);
 });

 await t.test('a sponsorship-linked gift says to remove the sponsorship link first',async()=>{
  const {eventId}=await owner('/api/events',{requestId:randomUUID(),name:'Workshop',location:'Hall',startsAt:'2027-05-02T13:00:00.000Z',endsAt:'2027-05-02T14:00:00.000Z',capacity:10,ticketTypes:[{name:'General',capacity:10}]},201);
  const base='/api/events/'+eventId+'/sponsorships';
  const {sponsorshipId}=await owner(base,{requestId:randomUUID(),partyId,title:'Sponsor',amountCents:10000,currency:'USD',benefits:['Signage']});
  const gift=await post({giftType:'sponsorship'});
  await owner(base+'/'+sponsorshipId+'/links',{requestId:randomUUID(),giftId:gift.giftId,giftVersion:gift.version,expectedVersion:1});
  await refusedAndUnchanged(gift,part(gift,1000,[[d1,9000]]),409,/sponsorship.*first/i);
  const held=(await owner(path(gift))).gift;
  for(const cents of [9000,11000])await refusedCorrection(held,cents,/sponsorship.*first/i);
  await owner(base+'/'+sponsorshipId+'/unlink',{requestId:randomUUID(),giftId:gift.giftId,giftVersion:gift.version,expectedVersion:2,reason:'Part refunded'});
  assert.equal((await refund(gift,part(gift,1000,[[d1,9000]]))).gift.amountCents,9000);
 });

 await t.test('a grant-linked gift says to remove the grant link first',async()=>{
  const funderPartyId=await org('Funder'),ctx={tenantId,actorRole:'owner',actorIdentityId:a.owner.identityId};
  const grants=createGrantsRepository({tenantPool,jobRepository:createJobRepository({tenantPool})});
  let grant=await grants.createGrant({...ctx,funderPartyId,name:'Award',currency:'USD',requestedCents:10000,applicationDeadline:'2025-05-01'});
  for(const [toStage,extra] of [['preparing',{}],['submitted',{submittedOn:'2025-05-01'}],['awarded',{decisionDate:'2025-06-01',awardedCents:10000}]])
   grant=await grants.transitionStage({...ctx,grantId:grant.grantId,expectedVersion:grant.version,toStage,route:'stage',...extra});
  const gift=await post({partyId:funderPartyId,giftType:'grant'});
  const link=await grants.createGiftLink({...ctx,grantId:grant.grantId,gift});
  await refusedAndUnchanged(gift,part(gift,1000,[[d1,9000]]),409,/grant.*first/i);
  for(const cents of [9000,11000])await refusedCorrection(gift,cents,/grant.*first/i);
  await grants.unlinkGift({...ctx,linkId:link.linkId,expectedVersion:1,reason:'Part refunded'});
  assert.equal((await refund(gift,part(gift,1000,[[d1,9000]]))).gift.amountCents,9000);
 });

 await t.test('a part refund frees pledge capacity',async()=>{
  const {pledge:{pledgeId}}=await owner(fr+'/pledges',{partyId,name:'Capital',amountCents:10000,startDate:'2025-01-01',installments:4,frequency:'quarterly'},201);
  const gift=await post({pledgeId});
  const received=async()=>{const {pledge}=await owner(fr+'/pledges/'+pledgeId);return [pledge.receivedCents,pledge.balanceCents];};
  assert.deepEqual(await received(),[10000,0]);
  assert.equal((await refund(gift,part(gift,4000,[[d1,6000]]))).gift.pledgeId,pledgeId);
  assert.deepEqual(await received(),[6000,4000]);
  await post({pledgeId},[[d1,4000]]);
  assert.deepEqual(await received(),[10000,0]);
 });

 await t.test('an imported gift can be part refunded and the import history shows what remains',async()=>{
  const header='external_ref,party_id,gift_date,amount_cents,currency,payment_method,designation_id,pledge_id,receipt_status';
  const input={source:[header,['OLD-1',partyId,'2025-07-05',3000,'USD','check',d1,'','none'].join(',')].join('\n'),expectedCount:1,expectedCents:3000};
  const review=await owner(fr+'/gift-imports/preview',input);
  const posted=await owner(fr+'/gift-imports/commit',{...input,reviewToken:review.reviewToken},201);
  const {gift}=await owner(fr+'/gifts/'+posted.giftIds[0]);
  assert.equal((await refund(gift,part(gift,1000,[[d1,2000]]))).gift.amountCents,2000);
  const {current}=await owner(fr+'/gift-imports/'+posted.batchId);
  assert.deepEqual([current.postedCount,current.postedCents,current.rows[0].amountCents,current.rows[0].status,current.rows[0].changed],[1,2000,2000,'posted',true]);
  assert.deepEqual(await owner(fr+'/gift-imports/commit',{...input,reviewToken:review.reviewToken}),{...posted,replayed:true});
  assert.equal((await stored(gift)).gift.amount,2000);
 });

 await t.test('gifts recorded on a record that was later merged can still be refunded, and the survivor total falls once',async()=>{
  const person=async name=>(await owner('/api/crm/people',{displayName:name,firstName:'Merge',lastName:'Person',status:'active'},201)).party.partyId;
  const earlier=await person('Anne Earlier'),survivor=await person('Anne Now');
  const some=await post({partyId:earlier}),all=await post({partyId:earlier},[[d1,3000]]);
  const split=await post({partyId:earlier},[[d1,600],[d2,400]]);
  await post({partyId:survivor},[[d1,500]]);
  const url=localDatabaseUrl();url.pathname='/'+database;
  const db=createPostgresPool({connectionString:url.toString(),max:1,acquireAttempts:1});
  const [{role}]=(await tenantPool.withTenantSession(tenantId,session=>session.query('SELECT current_user AS role'))).rows;
  assert.match(role,/^[a-z_][a-z0-9_]*$/);
  try{await db.withAdminSession(session=>session.query(`GRANT EXECUTE ON FUNCTION public.wimblo_crm_merge_review_v2(uuid,uuid),public.wimblo_crm_merge_commit_v2(uuid,jsonb,text,text,text,text) TO "${role}"`));}
  finally{await db.end();}
  const context={tenantId,identityId:a.owner.identityId,tenant:{status:'active'},membership:{status:'active',role:'owner',version:1}};
  await runWithAuditSession(context,()=>tenantPool.withTransaction(tenantId,async session=>{
   await session.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[a.owner.identityId]);
   const {rows:[{review}]}=await session.query('SELECT public.wimblo_crm_merge_review_v2($1,$2) AS review',[earlier,survivor]);
   assert.deepEqual(review.blockers,[]);
   await session.query('SELECT public.wimblo_crm_merge_commit_v2($1,$2::jsonb,$3,$4,$5,$6)',[randomUUID(),JSON.stringify(review),'Reviewed these duplicate records and confirmed the survivor',randomUUID(),'a'.repeat(64),'b'.repeat(64)]);
  }));
  const lifetime=async()=>(await owner(fr+'/parties/'+survivor+'/summary')).summary.lifetimeCents;
  assert.equal(await lifetime(),14500);
  assert.equal((await refund(some,part(some,4000,[[d1,6000]]))).gift.amountCents,6000);
  assert.equal(await lifetime(),10500);
  const trimmed=(await refund(split,part(split,200,[[d1,500],[d2,300]]))).gift;
  assert.equal(trimmed.amountCents,800);
  assert.equal(await lifetime(),10300);
  // PostgreSQL does not let a merged record's gift lose or gain a fund line, so both are refused before writing.
  const funds=/^This gift belongs to a record that was merged, so the funds it is split between cannot be changed\.$/;
  await refusedAndUnchanged(trimmed,part(trimmed,300,[[d1,500]]),409,funds);
  await refusedCorrection(trimmed,800,funds);
  const full=await refund(all,{expectedVersion:all.version,reason:'All of it',refundDate:today()});
  assert.equal(full.gift.status,'refunded');
  assert.equal(await lifetime(),7300);
 });

 await t.test('"today" is the workspace time zone, not the server\'s',async()=>{
  const url=localDatabaseUrl();url.pathname='/'+database;
  const db=createPostgresPool({connectionString:url.toString(),max:1,acquireAttempts:1});
  const setZone=zone=>db.withAdminSession(session=>session.query(
   "UPDATE wimblo_platform.tenant_modules SET config=config||jsonb_build_object('displayTimezone',$2::text) WHERE tenant_id=$1 AND module_key='core'",[tenantId,zone]));
  try{
   const gift=await post(),at=instant=>createFundraisingRepository({tenantPool,clock:()=>new Date(instant)});
   const input=(refundDate,over={})=>({tenantId,actorRole:'owner',actorIdentityId:a.owner.identityId,giftId:gift.giftId,expectedVersion:gift.version,reason:'Zone check',refundDate,
    requestId:randomUUID(),amountCents:1000,allocations:[{designationId:d1,amountCents:9000}],...over});
   assert.equal((await setZone('Pacific/Pago_Pago')).rowCount,1);
   await assert.rejects(at('2026-06-15T05:00:00.000Z').refundGift(input('2026-06-15')),{code:PERSISTENCE_CODES.INVALID});
   await setZone('Pacific/Kiritimati');
   assert.equal((await at('2026-06-15T11:00:00.000Z').refundGift(input('2026-06-16'))).gift.amountCents,9000);
  }finally{
   await setZone('UTC').catch(()=>{});
   await db.end();
  }
 });
});
