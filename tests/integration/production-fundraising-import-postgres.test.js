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
 return async(url,data,expected=200,method=data?'POST':'GET')=>{
  const response=await client.fetch(url,{method,data,headers:{'X-CSRF-Token':csrfToken}});
  const status=response.status(),body=await response.json();
  if(expected!==null)assert.equal(status,expected,method+' '+url+' '+JSON.stringify(body));
  if(status>=400&&status<500)assert.deepEqual(body,body.code==='CONFLICT_REFUSED'&&status===409?{error:String(body.error),code:'CONFLICT_REFUSED'}:{error:'This could not be done. Refresh the page, check what you entered and try again. If it still fails, ask your workspace owner.',code:'REQUEST_REFUSED'});
  return expected===null?{status,body}:body;
 };
}

const base='/api/fundraising';
const preview=base+'/gift-imports/preview',commit=base+'/gift-imports/commit';
const header='external_ref,party_id,gift_date,amount_cents,currency,payment_method,designation_id,pledge_id,receipt_status';

test('Historical gift import reconciles one authorized CSV batch over HTTPS and PostgreSQL',async t=>{
 const {origin,accounts,tenantPool,grantMembership,database}=await createProductionHarness(root,cleanup=>t.after(cleanup),{includeStaff:true});
 const {desktop:a,mobile:b}=accounts,{tenantId}=a;
 const [owner,staff,viewer,other]=await Promise.all([a.owner,a.staff,a.viewer,b.owner].map(user=>login(t,origin,user)));
 const admin=await login(t,origin,b.viewer,()=>grantMembership({tenantId,identityId:b.viewer.identityId,role:'admin'}));
 const rows=async(sql,...params)=>(await tenantPool.withTenantSession(tenantId,db=>db.query(sql,[tenantId,...params]))).rows;
 const modules=createModuleService({tenantPool});
 const enable=account=>modules.enable({tenantId:account.tenantId,code:'fundraising',expectedVersion:0,actorIdentityId:account.owner.identityId,reason:'Historical giving fixture'});
 const enabled=await enable(a);
 await enable(b);
 for(const actor of [owner,other])await actor(base+'/settings',{baseCurrency:'USD',fiscalYearStartMonth:7,acknowledgementTaskEnabled:true,expectedVersion:0},200,'PUT');
 const donor=async(actor,status='active')=>(await actor('/api/crm/people',{firstName:'Ana',lastName:'García',displayName:'Ana García',status},201)).party.partyId;
 const partyId=await donor(owner),inactive=await donor(owner,'inactive'),foreign=await donor(other);
 const {designation:{designationId}}=await owner(base+'/designations',{name:'Community fund',accountCode:'4000'},201);
 const {pledge:{pledgeId}}=await owner(base+'/pledges',{partyId,name:'Annual pledge',amountCents:10000,startDate:'2025-01-01',
  installments:4,frequency:'quarterly',designationId},201);
 const balance=async()=> (await owner(base+'/pledges/'+pledgeId)).pledge;
 const line=(ref,amount,{donorId=partyId,method='check',pledge=pledgeId,receipt='none',currency='USD'}={})=>
  [ref,donorId,'2025-07-05',amount,currency,method,designationId,pledge,receipt].join(',');
 const batch=(total,...lines)=>({source:[header,...lines].join('\n'),expectedCount:lines.length,expectedCents:total});
 const input=batch(5075,line('ARCH-101',3000),line('ARCH-102',2000,{method:'ach'}),line('ARCH-103',75,{method:'credit_card',pledge:''}));
 const inspect=async()=> (await rows(`SELECT
   (SELECT count(*)::int FROM fundraising_gifts WHERE tenant_id=$1) AS gifts,
   (SELECT count(*)::int FROM fundraising_gift_allocations WHERE tenant_id=$1) AS allocations,
   (SELECT count(*)::int FROM fundraising_gift_imports WHERE tenant_id=$1) AS batches,
   (SELECT count(*)::int FROM fundraising_events WHERE tenant_id=$1 AND target_type='gift') AS events,
   (SELECT count(*)::int FROM fundraising_receipts WHERE tenant_id=$1) AS receipts,
   (SELECT count(*)::int FROM fundraising_annual_receipts WHERE tenant_id=$1) AS annual,
   (SELECT count(*)::int FROM wimblo_platform.durable_jobs WHERE tenant_id=$1 AND kind='fundraising.acknowledgement_task') AS acknowledgements,
   (SELECT count(*)::int FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1 AND action IN ('financial.gift.imported','financial.gift_import.committed')) AS audits`))[0];
 const empty={gifts:0,allocations:0,batches:0,events:0,receipts:0,annual:0,acknowledgements:0,audits:0};

 await t.test('authorization, donor scope, pledge capacity, prior receipts and reconciliation fail before posting',async()=>{
  for(const denied of [staff,viewer])await denied(preview,input,403);
  await other(preview,input,409);
  for(const bad of [{...input,expectedCents:5076},{...input,expectedCount:2},batch(2,line('DUP',1),line('DUP',1)),
   batch(1,line('ISSUED',1,{receipt:'issued'})),batch(5,line('EUR',5,{currency:'EUR'}))])await owner(preview,bad,400);
  for(const bad of [batch(1,line('INACTIVE',1,{donorId:inactive,pledge:''})),batch(1,line('FOREIGN',1,{donorId:foreign,pledge:''})),
   batch(10001,line('EXCESS-A',7000),line('EXCESS-B',3001))])await admin(preview,bad,409);
  assert.deepEqual(await inspect(),empty);
 });

 const review=await owner(preview,input);
 const command={...input,reviewToken:review.reviewToken};
 await t.test('preview binds source, exact totals and actor to the reviewed pledge and designation balances',async()=>{
  assert.equal(review.committed,false);
  assert.equal(review.count,3);
  assert.equal(review.totalCents,5075);
  assert.equal(review.currency,'USD');
  assert.equal(review.receiptCount,0);
  assert.deepEqual(review.rows.map(r=>[r.externalRef,r.donorName,r.amountCents]),[['ARCH-101','Ana García',3000],['ARCH-102','Ana García',2000],['ARCH-103','Ana García',75]]);
  assert.deepEqual(review.designations,[{designationId,name:'Community fund',amountCents:5075}]);
  assert.deepEqual(review.pledges,[{pledgeId,name:'Annual pledge',beforeCents:10000,afterCents:5000}]);
  await owner(commit,{...command,source:input.source.replace('ARCH-103','ARCH-104')},409);
  await admin(commit,command,409);
  for(const denied of [staff,viewer])await denied(commit,command,403);
  assert.equal((await balance()).balanceCents,10000);
  assert.deepEqual(await inspect(),empty);
 });

 await t.test('failed batch audit rolls back gifts, allocations, pledge credit, per-gift audits and history',async()=>{
  const url=localDatabaseUrl();url.pathname='/'+database;
  const db=createPostgresPool({connectionString:url.toString(),max:1,acquireAttempts:1});
  try{
   await db.withAdminSession(async session=>{
    await session.query(`CREATE FUNCTION reject_import_audit() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN IF NEW.action='financial.gift_import.committed' THEN RAISE EXCEPTION 'Synthetic batch audit failure'; END IF; RETURN NEW; END $$`);
    await session.query('CREATE TRIGGER reject_import_audit BEFORE INSERT ON wimblo_platform.sensitive_audit FOR EACH ROW EXECUTE FUNCTION reject_import_audit()');
   });
   const result=await owner(commit,command,null);
   assert.ok([500,503].includes(result.status));
   assert.deepEqual(await inspect(),empty);
   assert.equal((await balance()).balanceCents,10000);
  }finally{
   try{await db.withAdminSession(async session=>{
    await session.query('DROP TRIGGER IF EXISTS reject_import_audit ON wimblo_platform.sensitive_audit');
    await session.query('DROP FUNCTION IF EXISTS reject_import_audit()');
   });}finally{await db.end();}
  }
 });

 const pending=batch(100,line('OTHER',100));
 const stale=await admin(preview,pending);
 await t.test('concurrent commit, identical replay and re-preview post one batch with no receipts or outbound jobs',async()=>{
  const attempts=await Promise.all([owner(commit,command,null),owner(commit,command,null)]);
  assert.deepEqual(attempts.map(r=>r.status).sort(),[200,201]);
  const posted=attempts.find(r=>r.status===201).body,replayed=attempts.find(r=>r.status===200).body;
  assert.equal(posted.committed,true);
  assert.equal(posted.replayed,false);
  assert.equal(posted.receiptCount,0);
  assert.equal(new Set(posted.giftIds).size,3);
  assert.deepEqual(replayed,{...posted,replayed:true});
  assert.deepEqual(await owner(preview,input),replayed);
  assert.deepEqual(await owner(commit,command),replayed);
  assert.deepEqual(await inspect(),{...empty,gifts:3,allocations:3,events:3,batches:1,audits:4});
  const pledge=await balance();
  assert.equal(pledge.receivedCents,5000);
  assert.equal(pledge.balanceCents,5000);
  const records=await rows(`SELECT g.gift_id,g.external_ref,g.amount_cents::int AS amount,a.amount_cents::int AS allocated,
   a.designation_id,g.pledge_id,g.status,g.acknowledged_on,e.actor_identity_id AS actor
   FROM fundraising_gifts g JOIN fundraising_gift_allocations a USING(tenant_id,gift_id)
   JOIN fundraising_events e ON e.tenant_id=g.tenant_id AND e.target_id=g.gift_id AND e.action='gift.imported'
   WHERE g.tenant_id=$1 ORDER BY g.external_ref`);
  assert.deepEqual(records,review.rows.map((r,i)=>({gift_id:posted.giftIds[i],external_ref:r.externalRef,amount:r.amountCents,
   allocated:r.amountCents,designation_id:designationId,pledge_id:i<2?pledgeId:null,status:'posted',acknowledged_on:null,actor:a.owner.identityId})));
  const audits=await rows(`SELECT target_id FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1 AND actor_identity_id=$2
   AND ((target_type='gift' AND action='financial.gift.imported') OR (target_type='gift_import' AND action='financial.gift_import.committed'))`,a.owner.identityId);
  assert.deepEqual(audits.map(r=>r.target_id).sort(),[...posted.giftIds,posted.batchId].sort());
  const [batchRow]=await rows('SELECT summary FROM fundraising_gift_imports WHERE tenant_id=$1 AND batch_id=$2',posted.batchId);
  assert.deepEqual(batchRow.summary.giftIds,posted.giftIds);
  assert.equal(JSON.stringify(batchRow.summary).includes('external_ref,party_id'),false);
  const hidden=await tenantPool.withTenantSession(b.tenantId,db=>db.query('SELECT batch_id FROM fundraising_gift_imports'));
  assert.equal(hidden.rows.length,0);
 });

 const history=base+'/gift-imports';
 const [{batch_id:batchId,created_at:createdAt,summary}]=await rows('SELECT batch_id,created_at,summary FROM fundraising_gift_imports WHERE tenant_id=$1');
 const detail=history+'/'+batchId;
 const metadata={batchId,createdAt:new Date(createdAt).toISOString(),count:3,currency:'USD',totalCents:5075};
 const original={rows:review.rows,designations:review.designations,pledges:review.pledges,giftIds:summary.giftIds,receiptCount:0};
 const [firstId,secondId]=summary.giftIds;
 const safeHistory=value=>{
  const text=JSON.stringify(value);
  assert.doesNotMatch(text,/reviewToken|source_sha256|sourceSha256|snapshotSha256|external_ref,party_id|taxIdentifier|signatureLabel|idempotencyKey|actorIdentityId|cardNumber/i);
  assert.equal(text.includes(review.reviewToken),false);
  assert.equal(text.includes(a.owner.identityId),false);
 };

 await t.test('list and detail authorize active owners and admins and withhold raw import and review data',async()=>{
  for(const denied of [staff,viewer]){
   await denied(history,undefined,403);
   await denied(detail,undefined,403);
  }
  assert.deepEqual(await other(history),{batches:[],hasMore:false});
  assert.deepEqual(await other(history+'?batchId='+batchId),{batches:[],hasMore:false});
  await other(detail,undefined,404);
  await owner(history+'/'+randomUUID(),undefined,404);
  for(const q of ['?limit=26','?offset=-1','?tenantId='+b.tenantId,'?batchId=bad'])await owner(history+q,undefined,400);
  const list=await owner(history);
  assert.deepEqual(list,{batches:[metadata],hasMore:false});
  safeHistory(list);
  const snapshot=await admin(detail);
  assert.deepEqual(snapshot,await owner(detail));
  safeHistory(snapshot);
  const {current,original:source,...facts}=snapshot;
  assert.deepEqual(facts,metadata);
  assert.deepEqual(source,original);
  assert.equal(current.postedCount,3);
  assert.equal(current.postedCents,5075);
  assert.deepEqual(current.designations,original.designations);
  assert.deepEqual(current.pledges,[{pledgeId,name:'Annual pledge',outstandingCents:5000}]);
  assert.deepEqual(current.rows.map(row=>row.giftId),original.giftIds);
  for(const row of current.rows){
   assert.equal(row.changed,false);
   assert.equal(row.giftType,'cash');
   assert.equal(row.giftKind,row.pledgeId?'pledge_payment':'one_time');
   assert.equal(row.campaignId,null);
   assert.equal(row.campaignName,null);
   assert.equal(row.status,'posted');
   assert.deepEqual(row.receipts,[]);
   assert.deepEqual(row.allocations,[{designationId,name:'Community fund',amountCents:row.amountCents}]);
  }
 });

 await t.test('newest-first pages and exact ID search isolate batches but share a live pledge balance',async()=>{
  const extra=batch(250,line('ARCH-104',250));
  const {reviewToken}=await admin(preview,extra);
  const more=await admin(commit,{...extra,reviewToken},201);
  const first=await owner(history+'?limit=1&offset=0');
  assert.equal(first.hasMore,true);
  assert.equal(first.batches.length,1);
  assert.equal(first.batches[0].batchId,more.batchId);
  assert.equal(first.batches[0].totalCents,250);
  assert.deepEqual(await admin(history+'?limit=1&offset=1'),{batches:[metadata],hasMore:false});
  assert.deepEqual(await owner(history+'?batchId='+batchId),{batches:[metadata],hasMore:false});
  const current=await owner(detail);
  assert.deepEqual(current.original,original);
  assert.equal(current.current.postedCents,5075);
  assert.equal(current.current.pledges[0].outstandingCents,4750);
  assert.equal(current.current.rows.some(r=>r.changed),false);
 });

 const compare=history+'/receipt-check';
 const checkInput=(...entries)=>({
  source:['external_ref,party_id,gift_date,amount_cents,currency,receipt_number,issue_date,receipt_status',
   ...entries.map(r=>[r.externalRef,r.partyId,r.giftDate,r.amountCents,r.currency,r.receiptNumber,r.issueDate,r.receiptStatus].join(','))].join('\n'),
  expectedCount:entries.length,expectedCents:entries.reduce((total,r)=>total+r.amountCents,0)
 });
 const checkState=async()=>({
  counts:await inspect(),history:await owner(detail),
  numbers:await rows('SELECT * FROM fundraising_receipt_counters WHERE tenant_id=$1'),
  events:await rows('SELECT count(*)::int AS n FROM fundraising_events WHERE tenant_id=$1'),
  audits:await rows('SELECT count(*)::int AS n FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1')
 });
 let issuedRow;
 await t.test('receipt trail on a synthetic profile distinguishes preparation, issue, void and replacement from a changed gift',async receiptTest=>{
  await owner(base+'/receipt-profile',{organizationName:'Local Test Foundation',address:'1 Example Street',taxIdentifier:'00-0000000',
   signatureLabel:'Fixture treasurer',customFooter:'Test only',approved:true,expectedProfileVersion:0},201);
  await owner(base+'/receipt-policy',{jurisdictionCode:'US-CA',receiptWording:'Synthetic receipt wording for tests only.',statementWording:'Synthetic statement wording for tests only.',
   statementTitle:'Giving statement',includeReceiptedGifts:true,effectiveFrom:'2025-01-01',approvalReference:'SYNTHETIC-TEST-1',approved:true,expectedVersion:0},201);
  const receipts=base+'/receipts';
  const terms={profileVersion:1,benefitsAssessment:'None provided',revenueClassification:'Contribution'};
  const {receipt:prepared}=await owner(receipts,{...terms,giftId:secondId},201);
  const receiptView=receipt=>({kind:'individual',receiptId:receipt.receiptId,status:receipt.status,
   receiptNumber:receipt.receiptNumber,issueDate:receipt.issueDate});
  const trail=async()=>{
   const snapshot=await owner(detail);
   safeHistory(snapshot);
   assert.deepEqual(snapshot.original,original);
   assert.equal(snapshot.current.postedCents,5075);
   assert.equal(snapshot.current.rows[1].changed,false);
   assert.deepEqual(snapshot.current.rows[0].receipts,[]);
   return snapshot.current.rows[1].receipts;
  };
  assert.deepEqual(await trail(),[receiptView(prepared)]);
  // Exercise the local test service with synthetic acknowledgements, no real delivery.
  const url=receipts+'/'+prepared.receiptId;
  const {receipt:issued}=await owner(url+'/issue',{expectedVersion:prepared.version,snapshotSha256:prepared.snapshotSha256,
   issueDate:'2025-07-06',channel:'print',printed:true,handSigned:true});
  assert.equal(issued.status,'issued');
  assert.deepEqual(await trail(),[receiptView(issued)]);
  issuedRow={externalRef:'ARCH-102',partyId,giftDate:'2025-07-05',amountCents:2000,currency:'USD',
   receiptNumber:issued.receiptNumber,issueDate:issued.issueDate,receiptStatus:'issued'};
  await receiptTest.test('prior receipt checks isolate tenants, enforce role and file controls, and return only source facts and exceptions',async()=>{
   const before=await checkState();
   const exact=checkInput(issuedRow);
   for(const denied of [staff,viewer])await denied(compare,exact,403);
   const unrelated=await other(compare,exact);
   assert.deepEqual(unrelated.rows,[{...issuedRow,issues:['missing_gift']}]);
   assert.equal(unrelated.matchedCount,0);
   await admin(compare,{...exact,expectedCents:1999},400);
   const unreceipted={...issuedRow,externalRef:'ARCH-101',amountCents:3000,receiptNumber:'MISSING-1'};
   const absent={...issuedRow,externalRef:'UNKNOWN',amountCents:750,receiptNumber:'MISSING-2'};
   await admin(compare,checkInput(issuedRow,{...unreceipted,receiptNumber:issued.receiptNumber}),400);
   const result=await owner(compare,checkInput(unreceipted,issuedRow,absent));
   assert.deepEqual(result,{count:3,totalCents:5750,currency:'USD',matchedCount:1,matchedCents:2000,rows:[
    {...unreceipted,issues:['receipt_missing']},{...issuedRow,issues:[]},{...absent,issues:['missing_gift']}
   ]});
   safeHistory(result);
   for(const [change,issue] of [
    [{externalRef:'ARCH-101',amountCents:3000},'number_conflict'],
    [{partyId:inactive},'donor_mismatch'],
    [{amountCents:2001},'gift_mismatch'],
    [{issueDate:'2025-07-07'},'receipt_mismatch']
   ]){
    const discrepant={...issuedRow,...change};
    const report=await admin(compare,checkInput(discrepant));
    assert.equal(report.matchedCents,0);
    assert.equal(report.matchedCount,0);
    assert.ok(report.rows[0].issues.includes(issue),issue);
    assert.deepEqual(report.rows,[{...discrepant,issues:report.rows[0].issues}]);
   }
   assert.deepEqual(await checkState(),before);
  });
  const reason='Synthetic receipt correction';
  const {receipt:voided}=await owner(url+'/void',{expectedVersion:issued.version,reason});
  const {receipt:replacement}=await owner(url+'/reissue',{...terms,reason},201);
  assert.equal(voided.status,'voided');
  assert.equal(replacement.status,'prepared');
  assert.deepEqual(await trail(),[receiptView(replacement),receiptView(voided)]);
  await receiptTest.test('an issued source becomes stale after voiding and a prepared replacement cannot replace the numbered history',async()=>{
   const before=await checkState();
   const mismatch=await admin(compare,checkInput(issuedRow));
   assert.deepEqual(mismatch.rows,[{...issuedRow,issues:['receipt_mismatch']}]);
   assert.equal(mismatch.matchedCents,0);
   const prior={...issuedRow,receiptStatus:'voided'};
   const result=await owner(compare,checkInput(prior));
   assert.deepEqual(result,{count:1,totalCents:2000,currency:'USD',matchedCount:1,matchedCents:2000,rows:[{...prior,issues:[]}]});
   assert.deepEqual(await checkState(),before);
  });
 });

 await t.test('voiding one linked gift revises the live totals but an identical import replay retains the original facts',async()=>{
  const url=base+'/gifts/'+firstId+'/void';
  const change={expectedVersion:1,reason:'Synthetic duplicate correction'};
  await owner(url,change);
  await owner(url,change,409);
  const after=await admin(detail);
  safeHistory(after);
  assert.deepEqual(after.original,original);
  assert.equal(after.current.postedCount,2);
  assert.equal(after.current.postedCents,2075);
  assert.deepEqual(after.current.designations,[{designationId,name:'Community fund',amountCents:2075}]);
  assert.deepEqual(after.current.pledges,[{pledgeId,name:'Annual pledge',outstandingCents:7750}]);
  assert.equal((await balance()).balanceCents,7750);
  assert.deepEqual(after.current.rows.map(r=>[r.status,r.changed]),[['voided',true],['posted',false],['posted',false]]);
  assert.deepEqual(await owner(commit,command),{...summary,replayed:true});
  assert.deepEqual(await owner(detail),after);
 });

 await t.test('a campaign-only correction changes the live row without rewriting the imported gift or amounts',async()=>{
  const before=await owner(detail);
  const {campaign}=await owner(base+'/campaigns',{name:'Community appeal',campaignType:'annual'},201);
  const giftId=original.giftIds[2];
  await owner(base+'/gifts/'+giftId+'/corrections',{expectedVersion:1,campaignId:campaign.campaignId,reason:'Assign historical appeal'});
  const after=await admin(detail);
  safeHistory(after);
  assert.deepEqual(after.original,original);
  const expected=structuredClone(before.current);
  Object.assign(expected.rows[2],{campaignId:campaign.campaignId,campaignName:'Community appeal',changed:true});
  assert.deepEqual(after.current,expected);
 });

 await t.test('actor mismatch, stale balance, duplicate posted reference and suspension cannot post additional gifts',async()=>{
  const persisted=await inspect();
  await admin(commit,{...pending,reviewToken:stale.reviewToken},409);
  await admin(preview,input,409);
  await admin(preview,batch(10,line('ARCH-102',10)),409);
  await modules.suspend({tenantId,code:'fundraising',reason:'Synthetic suspension',expectedVersion:enabled.version});
  await owner(history,undefined,403);
  await admin(detail,undefined,403);
  await admin(compare,checkInput(issuedRow),403);
  await owner(preview,input,403);
  await owner(commit,command,403);
  assert.deepEqual(await inspect(),persisted);
 });
});

test('Campaign attribution survives replay and correction while foreign campaigns are refused',async t=>{
 const {origin,accounts,tenantPool}=await createProductionHarness(root,cleanup=>t.after(cleanup));
 const {desktop:a,mobile:b}=accounts,{tenantId}=a;
 const [owner,other]=await Promise.all([a.owner,b.owner].map(user=>login(t,origin,user)));
 const modules=createModuleService({tenantPool});
 for(const account of [a,b])await modules.enable({tenantId:account.tenantId,code:'fundraising',expectedVersion:0,actorIdentityId:account.owner.identityId,reason:'Archive campaign fixture'});
 for(const actor of [owner,other])await actor(base+'/settings',{baseCurrency:'USD',fiscalYearStartMonth:7,acknowledgementTaskEnabled:false,expectedVersion:0},200,'PUT');
 const {party:{partyId}}=await owner('/api/crm/people',{firstName:'Archive',lastName:'Donor',displayName:'Archive Donor',status:'active'},201);
 const {designation:{designationId}}=await owner(base+'/designations',{name:'Archive fund',accountCode:'4000'},201);
 const rows=async(sql,...params)=>(await tenantPool.withTenantSession(tenantId,db=>db.query(sql,[tenantId,...params]))).rows;
 const line=(ref,amount)=>[ref,partyId,'2025-07-05',amount,'USD','check',designationId,'','none'].join(',');
 const history=base+'/gift-imports';
 const inspect=()=>rows('SELECT gift_id FROM fundraising_gifts WHERE tenant_id=$1');
  const {campaign:own}=await owner(base+'/campaigns',{name:'Archive appeal',campaignType:'annual'},201);
  const {campaign:outside}=await other(base+'/campaigns',{name:'Other appeal',campaignType:'annual'},201);
  const campaignBatch=id=>({source:[header+',campaign_id',line('ARCH-CAMPAIGN',125,{pledge:''})+','+id].join('\n'),expectedCount:1,expectedCents:125});
  const persisted=await inspect();
  await owner(preview,campaignBatch(outside.campaignId),409);
  await owner(preview,campaignBatch(randomUUID()),409);
  assert.deepEqual(await inspect(),persisted);
  const input=campaignBatch(own.campaignId),review=await owner(preview,input);
  assert.equal(review.rows[0].campaignId,own.campaignId);
  assert.equal(review.rows[0].campaignName,'Archive appeal');
  const command={...input,reviewToken:review.reviewToken};
  const posted=await owner(commit,command,201);
  assert.deepEqual(await owner(commit,command),{...posted,replayed:true});
  const [giftId]=posted.giftIds;
  assert.deepEqual(await rows('SELECT campaign_id FROM fundraising_gifts WHERE tenant_id=$1 AND gift_id=$2',giftId),[{campaign_id:own.campaignId}]);
  const path=history+'/'+posted.batchId,before=await owner(path);
  assert.deepEqual(before.original.rows,review.rows);
  assert.equal(before.current.rows[0].changed,false);
  assert.equal(before.current.rows[0].campaignId,own.campaignId);
  const {campaign:replacement}=await owner(base+'/campaigns',{name:'Correct archive appeal',campaignType:'annual'},201);
  await owner(base+'/gifts/'+giftId+'/corrections',{expectedVersion:1,campaignId:replacement.campaignId,reason:'Correct archive attribution'});
  const after=await owner(path);
  assert.deepEqual(after.original,before.original);
  assert.equal(after.current.rows[0].campaignId,replacement.campaignId);
  assert.equal(after.current.rows[0].changed,true);
  assert.equal(after.current.postedCents,125);
 });

test('Split gifts reconcile exact allocation cents once and preserve correction history',async t=>{
 const {origin,accounts,tenantPool}=await createProductionHarness(root,cleanup=>t.after(cleanup));
 const {desktop:a,mobile:b}=accounts,{tenantId}=a;
 const [owner,other]=await Promise.all([a.owner,b.owner].map(user=>login(t,origin,user)));
 const modules=createModuleService({tenantPool});
 for(const account of [a,b])await modules.enable({tenantId:account.tenantId,code:'fundraising',expectedVersion:0,actorIdentityId:account.owner.identityId,reason:'Split gift fixture'});
 for(const actor of [owner,other])await actor(base+'/settings',{baseCurrency:'USD',fiscalYearStartMonth:7,acknowledgementTaskEnabled:false,expectedVersion:0},200,'PUT');
 const {party:{partyId}}=await owner('/api/crm/people',{firstName:'Split',lastName:'Donor',displayName:'Split Donor',status:'active'},201);
 const fund=async(actor,name,accountCode)=>(await actor(base+'/designations',{name,accountCode},201)).designation.designationId;
 const one=await fund(owner,'Archive education','4000'),two=await fund(owner,'Archive services','4001'),foreign=await fund(other,'Other tenant fund','4000');
 const rows=async(sql,...params)=>(await tenantPool.withTenantSession(tenantId,db=>db.query(sql,[tenantId,...params]))).rows;
 const counts=()=>rows('SELECT (SELECT count(*)::int FROM fundraising_gifts WHERE tenant_id=$1) gifts,(SELECT count(*)::int FROM fundraising_gift_allocations WHERE tenant_id=$1) allocations,(SELECT count(*)::int FROM fundraising_gift_imports WHERE tenant_id=$1) batches');
 const make=(split,designation='',pledge='')=>({source:[header+',campaign_id,split_allocations',
   ['ARCH-SPLIT',partyId,'2025-07-05',125,'USD','check',designation,pledge,'none','',split].join(',')].join('\n'),expectedCount:1,expectedCents:125});
 const baseline=await counts();
 for(const bad of [make(one+':100;'+one+':25'),make(one+':100;'+two+':24'),make(one+':100;'+two+':25',one),make(one+':100;'+two+':25','',randomUUID())])await owner(preview,bad,400);
 await owner(preview,make(one+':100;'+foreign+':25'),409);
 assert.deepEqual(await counts(),baseline);
 const input=make(two+':25;'+one+':100'),report=await owner(preview,input),expected=[{designationId:one,name:'Archive education',amountCents:100},{designationId:two,name:'Archive services',amountCents:25}].sort((x,y)=>x.designationId.localeCompare(y.designationId));
 assert.deepEqual(report.rows[0].allocations,expected);
 assert.equal(Object.hasOwn(report.rows[0],'designationId'),false);
 assert.deepEqual([...report.designations].sort((x,y)=>x.designationId.localeCompare(y.designationId)),expected);
 const command={...input,reviewToken:report.reviewToken};
 await owner(commit,{...make(two+':26;'+one+':99'),reviewToken:report.reviewToken},409);
 assert.deepEqual(await counts(),baseline);
 const posted=await owner(commit,command,201);
 assert.deepEqual(await owner(commit,command),{...posted,replayed:true});
 await owner(preview,make(two+':26;'+one+':99'),409);
 assert.deepEqual(await counts(),[{gifts:1,allocations:2,batches:1}]);
 const [giftId]=posted.giftIds;
 const [audit]=await rows(`SELECT
  (SELECT count(*)::int FROM fundraising_events WHERE tenant_id=$1 AND target_type='gift' AND target_id=$2 AND action='gift.imported') AS events,
  (SELECT count(*)::int FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1 AND target_id=$2::text AND action='financial.gift.imported') AS audits,
  (SELECT count(*)::int FROM fundraising_receipts WHERE tenant_id=$1 AND gift_id=$2) AS receipts`,giftId);
 assert.deepEqual(audit,{events:1,audits:1,receipts:0});
 const actual=await rows('SELECT designation_id AS "designationId",amount_cents::int AS "amountCents" FROM fundraising_gift_allocations WHERE tenant_id=$1 AND gift_id=$2 ORDER BY designation_id',giftId);
 assert.deepEqual(actual,expected.map(({designationId,amountCents})=>({designationId,amountCents})));
 const path=base+'/gift-imports/'+posted.batchId,before=await owner(path);
 assert.deepEqual(before.original.rows,report.rows);
 assert.deepEqual(before.current.rows[0].allocations,expected);
 assert.equal(before.current.rows[0].changed,false);
 assert.equal(before.current.postedCents,125);
 await owner(base+'/gifts/'+giftId+'/corrections',{expectedVersion:1,reason:'Correct allocation breakdown',allocations:[{designationId:one,amountCents:90},{designationId:two,amountCents:35}]});
 const after=await owner(path);
 assert.deepEqual(after.original,before.original);
 assert.equal(after.current.rows[0].changed,true);
 assert.equal(after.current.postedCents,125);
 assert.deepEqual(after.current.rows[0].allocations,expected.map(a=>({...a,amountCents:a.designationId===one?90:35})));
});
