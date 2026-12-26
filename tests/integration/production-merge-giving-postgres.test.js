// Fundraising and grants after a v2 person merge: money stays on the earlier record; reads cover the whole group and count each cent once.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {applyMigrations,applicationRoleGrants,createPostgresPool} from '../../server/persistence/index.js';
import {createCrmRepository} from '../../server/production/crmRepository.js';
import {createCrmMergeService} from '../../server/production/crmMergeService.js';
import {createCrmReportingService} from '../../server/production/crmReportingService.js';
import {createFundraisingRepository} from '../../server/production/fundraisingRepository.js';
import {createFundraisingService} from '../../server/production/fundraisingService.js';
import {createFundraisingSummary} from '../../server/production/fundraisingSummary.js';
import {createFundraisingStatementService} from '../../server/production/fundraisingStatements.js';
import {createFundraisingReconciliationService} from '../../server/production/fundraisingReconciliation.js';
import {createAnnualReceiptService} from '../../server/production/fundraisingAnnualReceipts.js';
import {createFundraisingReceiptService} from '../../server/production/fundraisingReceipts.js';
import {listRecognition,readRecognition,writeRecognition} from '../../server/production/fundraisingRecognition.js';
import {inspectGiftImport,findLikelyDuplicates} from '../../server/production/fundraisingImportLedger.js';
import {checkGiftReceipts} from '../../server/production/fundraisingReceiptCheck.js';
import {createGrantsRepository} from '../../server/production/grantsRepository.js';
import {createGrantsService,giftReaderFor} from '../../server/production/grantsService.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createSensitiveAuditService} from '../../server/production/sensitiveAuditService.js';
import {runWithAuditSession} from '../../server/production/auditContext.js';

const baseValue=process.env.WIMBLO_FOUNDATION_VERIFY_PG_URL||'postgres://wimblo_admin:wimblo-foundation@127.0.0.1:57733/wimblo_foundation';
const identifier=value=>{assert.match(value,/^[a-z_][a-z0-9_]{0,62}$/);return `"${value}"`;};
const H='a'.repeat(64),reason='Reviewed these accidental duplicate records and confirmed the survivor';
const pg=error=>error.detail?.pgCode??error.code;

async function fixture(t){
 const base=new URL(baseValue);assert.equal(base.hostname,'127.0.0.1');assert.equal(base.port,'57733');
 const stamp=`${process.pid}_${randomBytes(6).toString('hex')}`,ownerRole=`giving_o_${stamp}`,runtimeRole=`giving_t_${stamp}`,database=`giving_${stamp}`,password=randomBytes(24).toString('hex');
 const admin=createPostgresPool({connectionString:base.toString(),max:1,acquireAttempts:1}),pools=[];
 t.after(async()=>{
  for(const pool of pools)await pool.end().catch(()=>{});
  await admin.withAdminSession(async s=>{
   await s.query(`DROP DATABASE IF EXISTS ${identifier(database)} WITH (FORCE)`);
   await s.query(`DROP ROLE IF EXISTS ${identifier(runtimeRole)}`);await s.query(`DROP ROLE IF EXISTS ${identifier(ownerRole)}`);
  });
  await admin.end();
 });
 await admin.withAdminSession(async s=>{
  for(const [role,rls] of [[ownerRole,'BYPASSRLS'],[runtimeRole,'NOBYPASSRLS']])await s.query(`CREATE ROLE ${identifier(role)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE ${rls} PASSWORD '${password}'`);
  await s.query(`CREATE DATABASE ${identifier(database)} OWNER ${identifier(ownerRole)}`);
 });
 const poolFor=role=>{const url=new URL(base);url.pathname=`/${database}`;url.username=role;url.password=password;
  const pool=createPostgresPool({connectionString:url.toString(),max:6,acquireAttempts:1});pools.push(pool);return pool;};
 const owner=poolFor(ownerRole);
 await owner.withAdminSession(async s=>{await applyMigrations(s);for(const grant of applicationRoleGrants(runtimeRole))await s.query(grant);
  await s.query(`GRANT EXECUTE ON FUNCTION public.wimblo_crm_merge_review_v2(uuid,uuid),public.wimblo_crm_merge_commit_v2(uuid,jsonb,text,text,text,text) TO ${identifier(runtimeRole)}`);});
 const tenantPool=poolFor(runtimeRole),auditService=createSensitiveAuditService({tenantPool}),moduleService=createModuleService({tenantPool});
 const crm=createCrmRepository({tenantPool,auditService}),merges=createCrmMergeService({tenantPool,moduleService,auditService,reviewSecret:randomBytes(48).toString('hex')});
 const allow={authorize:async()=>({allowed:true,state:'enabled'})};
 const repo=createFundraisingRepository({tenantPool}),money={
  repo,
  fundraising:createFundraisingService({repository:repo,moduleService:allow}),
  summary:createFundraisingSummary({tenantPool,moduleService:allow}),
  statements:createFundraisingStatementService({tenantPool,moduleService:allow}),
  annual:createAnnualReceiptService({tenantPool,moduleService:allow}),
  receipts:createFundraisingReceiptService({tenantPool,moduleService:allow}),
  reporting:createCrmReportingService({tenantPool,moduleService:allow})
 };
 money.grants=createGrantsService({repository:createGrantsRepository({tenantPool}),moduleService:allow,giftReader:giftReaderFor(money.fundraising)});

 const world=async()=>{
  const T=randomUUID(),A=randomUUID(),des=randomUUID();
  const context={tenantId:T,identityId:A,tenant:{status:'active'},membership:{status:'active',role:'owner',version:1}};
  const run=fn=>runWithAuditSession(context,fn);
  const input={tenantId:T,actorIdentityId:A,actorRole:'owner',auditSession:context};
  const tx=fn=>tenantPool.withTransaction(T,async s=>{await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[A]);return fn(s);});
  const q=(sql,v=[])=>tx(async s=>(await s.query(sql,v)).rows);
  await owner.withAdminSession(async s=>{
   await s.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Giving fixture','north-america','us-east-1','us-east-1')",[T]);
   await s.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Actor','fixture')",[A,`${A}@example.invalid`]);
   await s.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,'owner','active')",[randomUUID(),T,A]);
  });
  await run(()=>moduleService.enable({tenantId:T,code:'core',expectedVersion:0,reason:'Verify giving after a merge',actorIdentityId:A}));
  await owner.withAdminSession(s=>s.query("INSERT INTO wimblo_platform.tenant_modules(tenant_id,module_key,state) VALUES($1,'fundraising','enabled') ON CONFLICT DO NOTHING",[T]));
  await q("INSERT INTO fundraising_settings(tenant_id,base_currency,fiscal_year_start_month) VALUES($1,'USD',7)",[T]);
  await q("INSERT INTO fundraising_designations(tenant_id,designation_id,name,department,account_code) VALUES($1,$2,'General','Dev','4000')",[T,des]);
  await q("INSERT INTO fundraising_receipt_profiles(tenant_id,profile_version,organization_name,address,tax_identifier,signature_label,approved_by_identity_id) VALUES($1,1,'Org','Addr','12-3','Sig',$2)",[T,A]);
  await q("INSERT INTO fundraising_receipt_policies(tenant_id,policy_version,jurisdiction_code,receipt_wording,statement_wording,statement_title,include_receipted_gifts,effective_from,approval_reference,approved_by_identity_id,approved_at) VALUES($1,1,'US','w','w','t',true,'2020-01-01','ref',$2,now())",[T,A]);
  const person=name=>run(()=>crm.createPerson({...input,displayName:name,firstName:'Merge',lastName:'Person'}));
  const organization=name=>run(()=>crm.createOrganization({...input,displayName:name,legalName:name}));
  const gift=(party,amount,o={})=>run(()=>tx(async s=>{const id=randomUUID();await s.query("INSERT INTO fundraising_gifts(tenant_id,gift_id,party_id,gift_date,amount_cents,currency,gift_type,payment_method,pledge_id,external_ref,recorded_by_identity_id) VALUES($1,$2,$3,$4,$5,'USD',$6,$7,$8,$9,$10)",[T,id,party,o.date||'2025-03-01',amount,o.type||'cash',o.method||'check',o.pledge||null,o.ref||null,A]);await s.query("INSERT INTO fundraising_gift_allocations VALUES($1,$2,$3,$4,'USD')",[T,id,des,amount]);return id;}));
  const pledge=async(party,amount)=>{const id=randomUUID();await q("INSERT INTO fundraising_pledges(tenant_id,pledge_id,party_id,name,amount_cents,currency,start_date,installments,frequency,created_by_identity_id) VALUES($1,$2,$3,'P',$4,'USD','2025-01-01',1,'annual',$5)",[T,id,party,amount,A]);return id;};
  const recognise=(giftId,action,extra)=>run(()=>tx(async s=>{
   const current=await readRecognition(s,{tenantId:T,giftId});
   return writeRecognition(s,{tenantId:T,giftId,identityId:A,stamp:new Date().toISOString(),input:{requestId:randomUUID(),action,expectedGiftVersion:current.giftVersion,expectedRevision:current.revision??0,...extra}});
  }));
  const credit=(giftId,partyId,kind='soft_credit')=>recognise(giftId,'grant',{partyId,kind});
  const merge=async(source,target)=>{const [{r}]=await q('SELECT public.wimblo_crm_merge_review_v2($1,$2) r',[source,target]);assert.deepEqual(r.blockers,[],JSON.stringify(r.blockers));
   await q('SELECT public.wimblo_crm_merge_commit_v2($1,$2::jsonb,$3,$4,$5,$6)',[randomUUID(),JSON.stringify(r),reason,randomUUID(),H,'b'.repeat(64)]);};
  const oldMerge=async(source,target)=>{const review=await run(()=>merges.preview({...input,sourcePartyId:source.partyId,targetPartyId:target.partyId,sourceVersion:source.version,targetVersion:target.version}));
   await run(()=>merges.commit({...input,reviewedToken:review.reviewedToken,reason,idempotencyKey:randomUUID()}));};
  return {T,A,des,input,run,tx,q,person,organization,gift,pledge,recognise,credit,merge,oldMerge};
 };
 return {owner,tenantPool,money,world};
}

const sum=rows=>rows.reduce((total,row)=>total+row.amountCents,0);
const ids=(rows,key)=>rows.map(row=>row[key]).sort();

// Everything one donor's staff screens read, in cents and counts.
async function donor(f,w,partyId){
 const {repo}=f.money,at='2025-12-31';
 const gifts=(await repo.listGifts(w.T,{partyId,limit:100})).gifts,pledges=await repo.listPledges(w.T,{partyId,asOf:at}),s=await repo.getDonorSummary(w.T,partyId,{asOf:at});
 const report=await f.money.reporting.executeReport({...w.input,definition:{dataset:'gifts',columns:['amountCents','partyId'],filters:[{field:'partyId',operator:'eq',value:partyId}]}});
 const receipts=await f.money.receipts.listReceipts({...w.input,partyId});
 const annual=(await f.money.annual.listAnnualReceipts({...w.input,partyId})).annualReceipts;
 const statements=(await f.money.statements.listStatements({...w.input,partyId})).statements;
 return {giftIds:ids(gifts,'giftId'),giftCents:sum(gifts),pledgeIds:ids(pledges,'pledgeId'),balanceCents:pledges.reduce((n,p)=>n+p.balanceCents,0),
  receivedCents:pledges.reduce((n,p)=>n+p.receivedCents,0),lifetimeCents:s.lifetimeCents,giftCount:s.giftCount,largestCents:s.largestGiftCents,
  currentCents:s.currentFiscalYear.totalCents,previousCents:s.previousFiscalYear.totalCents,openCents:s.openPledgeBalanceCents,overdueCents:s.overduePledgeCents,
  reportCents:report.rows.reduce((n,r)=>n+Number(r.amountCents),0),receiptIds:ids(receipts,'receiptId'),annualIds:ids(annual,'annualReceiptId'),statementIds:ids(statements,'statementId')};
}
const combine=(...views)=>Object.fromEntries(Object.keys(views[0]).map(key=>[key,Array.isArray(views[0][key])?views.flatMap(v=>v[key]).sort():
 key==='largestCents'?Math.max(...views.map(v=>v[key])):views.reduce((n,v)=>n+v[key],0)]));
const summaries=async(f,w)=>Object.fromEntries(await Promise.all(['campaign','designation','fiscal_year','month'].map(async groupBy=>[groupBy,await f.money.summary.summarize({...w.input,groupBy})])));
const moneyOnly=result=>Object.fromEntries(Object.entries(result).map(([k,v])=>[k,{...v,rows:v.rows.map(({donorCount,...row})=>row),totals:{...v.totals,donorCount:undefined}}]));
const credits=async(f,w,partyId)=>(await w.tx(s=>listRecognition(s,{tenantId:w.T,partyId,limit:50}))).entries;
const statementFor=(f,w,partyId)=>f.money.statements.previewStatement({...w.input,partyId,basis:'calendar',year:2025});
const annualFor=(f,w,partyId)=>f.money.annual.previewAnnualReceipt({...w.input,partyId,calendarYear:2025,currency:'USD'});
const receiptFor=(f,w,giftId)=>w.run(()=>f.money.receipts.prepareReceipt({...w.input,giftId,profileVersion:1,benefitsAssessment:'None provided',revenueClassification:'Contribution'}));

test('giving after a merge is read as one person and counted once',async t=>{
 const f=await fixture(t),w=await f.world(),other=await f.world(),{repo}=f.money;
 const [c,a,b,s]=[await w.person('Chain Oldest'),await w.person('Anne Earlier'),await w.person('Anne Now'),await w.person('Stranger Donor')].map(p=>p.partyId);
 const x={};
 x.pa=await w.pledge(a,1000);x.ga=await w.gift(a,400,{pledge:x.pa,ref:'EXT-A'});x.ea=await w.gift(a,70,{type:'employee_giving',method:'payroll'});x.ra=await w.gift(a,90,{ref:'EXT-RA'});
 x.gb=await w.gift(b,300,{date:'2025-04-01'});x.eb=await w.gift(b,80,{type:'employee_giving',method:'payroll'});x.gc=await w.gift(c,25,{date:'2024-03-01'});x.gs=await w.gift(s,100);
 // Soft credits: two records hold credit on one gift; one record's credit on the other's gift becomes a credit to the giver.
 x.ca=await w.credit(x.gs,a);x.cb=await w.credit(x.gs,b);x.own=await w.credit(x.gb,a);x.memorial=await w.credit(x.gs,a,'in_memory');

 const before={},all=[c,a,b];
 for(const p of all)before[p]=await donor(f,w,p);
 const beforeSummary=await summaries(f,w),beforeStatements={},beforeAnnual={};
 for(const p of all){beforeStatements[p]=await statementFor(f,w,p);beforeAnnual[p]=await annualFor(f,w,p);}
 assert.equal(beforeSummary.month.totals.donorCount,4);

 await w.merge(c,a);await w.merge(a,b);
 const expected=combine(...all.map(p=>before[p]));
 assert.equal(expected.lifetimeCents,965);

 await t.test('every read by person covers the chain of three, from any of the three records',async()=>{
  for(const p of all)assert.deepEqual(await donor(f,w,p),expected,p);
 });
 await t.test('a row from an earlier record says which name it was recorded under',async()=>{
  const {gifts}=await repo.listGifts(w.T,{partyId:b,limit:100}),by=id=>gifts.find(g=>g.giftId===id);
  assert.deepEqual([by(x.ga).partyId,by(x.ga).recordedName,by(x.ga).personPartyId],[a,'Anne Earlier',b]);
  assert.equal(by(x.gc).recordedName,'Chain Oldest');assert.equal('recordedName' in by(x.gb),false);
  assert.equal((await repo.getGift(w.T,x.ga)).gift.recordedName,'Anne Earlier');
  assert.equal((await repo.getPledge(w.T,x.pa,{asOf:'2025-12-31'})).recordedName,'Anne Earlier');
  assert.deepEqual([...(await repo.getDonorSummary(w.T,b)).earlierNames].sort(),['Anne Earlier','Chain Oldest']);
  assert.equal((await repo.getGiftForJob(w.T,x.ga)).personPartyId,b);
 });
 await t.test('grouped reports keep every cent and count one donor',async()=>{
  const after=await summaries(f,w);
  assert.deepEqual(moneyOnly(after),moneyOnly(beforeSummary));
  assert.equal(after.month.totals.donorCount,2);
  for(const result of Object.values(after))for(const row of result.rows)assert.ok(row.donorCount<=2,row.key);
 });
 await t.test('statements and annual receipts cover the group for the survivor only',async()=>{
  const lines=p=>p.snapshot.lines.map(g=>g.amountCents).reduce((n,v)=>n+v,0);
  const statement=await statementFor(f,w,b);
  assert.deepEqual(statement.blockers,[]);assert.equal(lines(statement),lines(beforeStatements[a])+lines(beforeStatements[b]));
  assert.deepEqual((await statementFor(f,w,a)).blockers.map(z=>z.code),['PARTY_MERGED']);
  const annual=await annualFor(f,w,b);
  assert.deepEqual(annual.blockers,[]);assert.equal(annual.eligible[0].totalCents,150);
  assert.deepEqual((await annualFor(f,w,a)).blockers.map(z=>z.code),['PARTY_MERGED']);
  const prepared=await w.run(()=>f.money.annual.prepareAnnualReceipt({...w.input,partyId:b,calendarYear:2025,currency:'USD',profileVersion:1}));
  assert.equal(prepared.monetaryCents,150);
  for(const p of all)assert.deepEqual((await f.money.annual.listAnnualReceipts({...w.input,partyId:p})).annualReceipts.map(r=>r.annualReceiptId),[prepared.annualReceiptId]);
 });
 await t.test('soft credits from both records count once and a credit to the giver does not count',async()=>{
  const entries=await credits(f,w,b),of=(giftId,kind)=>entries.filter(e=>e.giftId===giftId&&e.kind===kind);
  assert.equal(entries.length,4);assert.deepEqual(await credits(f,w,a),entries,'the earlier record shows the same credits');
  assert.deepEqual(of(x.gs,'soft_credit').map(e=>e.status).sort(),['active','ineligible']);
  assert.equal(of(x.gs,'soft_credit').find(e=>e.status==='ineligible').countedElsewhere,true);
  assert.deepEqual(of(x.gs,'in_memory').map(e=>[e.status,e.partyId,e.displayName,e.recordedName]),[['active',b,'Anne Now','Anne Earlier']]);
  assert.deepEqual(of(x.gb,'soft_credit').map(e=>e.status),['ineligible']);
  const detail=(await w.tx(s=>readRecognition(s,{tenantId:w.T,giftId:x.gs}))).entries;
  assert.equal(detail.filter(e=>e.kind==='soft_credit'&&e.status==='active').length,1);
  assert.equal((await w.q('SELECT count(*)::int n FROM fundraising_recognition_events'))[0].n,4,'rows stay');
 });
 await t.test('recognition never goes to an earlier record, and not twice to the person',async()=>{
  const g=await w.gift(s,50,{date:'2023-01-01'});
  await assert.rejects(()=>w.credit(g,a),/surviving record/);
  await w.credit(g,b);await assert.rejects(()=>w.credit(g,b),/already exists/);
  await assert.rejects(()=>w.credit(x.gs,b,'in_memory'),/already exists/);
  const inactive=(await w.person('Left Unmerged')).partyId;
  await w.q("UPDATE parties SET status='inactive',version=version+1 WHERE party_id=$1",[inactive]);
  await assert.rejects(()=>w.credit(g,inactive),/not eligible/);
 });
 await t.test('recognition on an earlier record\'s own gift can still be given and withdrawn',async()=>{
  const given=await w.credit(x.ga,s);
  assert.equal((await credits(f,w,s)).filter(e=>e.giftId===x.ga&&e.status==='active').length,1);
  await w.recognise(x.ga,'withdraw',{recognitionId:given.recognitionId,reason:'Entered in error'});
  assert.equal((await credits(f,w,s)).find(e=>e.recognitionId===given.recognitionId).status,'withdrawn');
 });
 await t.test('a retained person\'s gift can be receipted in their own name and nobody else\'s',async()=>{
  const receipt=await receiptFor(f,w,x.ra);
  assert.deepEqual([receipt.partyId,receipt.monetaryCents],[a,90]);
  for(const p of all)assert.deepEqual((await f.money.receipts.listReceipts({...w.input,partyId:p})).map(r=>r.receiptId),[receipt.receiptId]);
  // The person is never an input: it is always the gift's own, so another donor's gift cannot reach this record.
  const theirs=await receiptFor(f,w,x.gs);assert.equal(theirs.partyId,s);
  for(const p of all)assert.deepEqual((await f.money.receipts.listReceipts({...w.input,partyId:p})).map(r=>r.receiptId),[receipt.receiptId]);
 });
 await t.test('the survivor pays the earlier pledge; one cent too much is refused',async()=>{
  const give=amountCents=>w.run(()=>repo.createGift({idempotencyKey:randomUUID(),tenantId:w.T,actorIdentityId:w.A,partyId:b,giftDate:'2025-05-01',amountCents,currency:'USD',giftType:'cash',paymentMethod:'check',pledgeId:x.pa,allocations:[{designationId:w.des,amountCents}]}));
  await assert.rejects(()=>give(601),/pledge/i);
  await give(600);
  const pledge=await repo.getPledge(w.T,x.pa,{asOf:'2025-12-31'});
  assert.deepEqual([pledge.receivedCents,pledge.balanceCents],[1000,0]);
  await assert.rejects(()=>w.run(()=>repo.createGift({idempotencyKey:randomUUID(),tenantId:w.T,actorIdentityId:w.A,partyId:s,giftDate:'2025-05-01',amountCents:1,currency:'USD',giftType:'cash',paymentMethod:'check',pledgeId:x.pa,allocations:[{designationId:w.des,amountCents:1}]})),/same donor/);
 });
 await t.test('import and receipt checks know the earlier record is the same donor',async()=>{
  const open=await w.pledge(b,500);
  const row={externalRef:'NEW-1',partyId:b,giftDate:'2025-03-01',amountCents:90,currency:'USD',paymentMethod:'check',pledgeId:open,allocations:[{designationId:w.des,amountCents:90}]};
  const duplicates=await w.tx(db=>findLikelyDuplicates(db,{tenantId:w.T,gifts:[row]}));
  assert.ok(duplicates.items.some(item=>item.existingGiftId===x.ra),JSON.stringify(duplicates));
  const paid=await w.pledge(b,500);
  await w.q('UPDATE fundraising_pledges SET party_id=party_id WHERE pledge_id=$1',[paid]);
  const earlier=(await w.q("SELECT pledge_id FROM fundraising_pledges WHERE party_id=$1",[a]))[0].pledge_id;
  await w.q("UPDATE fundraising_pledges SET amount_cents=amount_cents+100,version=version+1 WHERE pledge_id=$1",[earlier]);
  const inspected=await w.run(()=>w.tx(db=>inspectGiftImport(db,{tenantId:w.T,gifts:[{...row,externalRef:'NEW-2',pledgeId:earlier}]})));
  assert.equal(inspected.pledges[0].afterCents,10);
  const check=await w.tx(db=>checkGiftReceipts(db,{tenantId:w.T,rows:[{externalRef:'EXT-RA',partyId:b,giftDate:'2025-03-01',amountCents:90,currency:'USD',receiptNumber:'NONE-1',issueDate:'2026-01-02',receiptStatus:'issued'}]}));
  assert.equal(check.rows[0].issues.includes('donor_mismatch'),false,JSON.stringify(check.rows[0].issues));
 });
 await t.test('a grant funder and linked gifts follow the merge',async()=>{
  const [old,kept,third]=[(await w.organization('Funder')).partyId,(await w.organization('Funder Now')).partyId,(await w.organization('Unrelated')).partyId],grant=randomUUID();
  await w.q("INSERT INTO grant_applications(tenant_id,grant_id,funder_party_id,name,currency,requested_cents,stage,application_deadline,submitted_on,decision_date,awarded_cents,created_by_identity_id) VALUES($1,$2,$3,'Grant','USD',1000,'awarded','2030-01-01','2025-01-01','2025-02-01',1000,$4)",[w.T,grant,old,w.A]);
  const earlier=await w.gift(old,40,{type:'grant'});await w.merge(old,kept);
  const later=await w.gift(kept,50,{type:'grant'}),unrelated=await w.gift(third,60,{type:'grant'});
  for(const p of [old,kept])assert.deepEqual((await f.money.grants.listGrants({...w.input,funderPartyId:p})).grants.map(g=>g.grantId),[grant]);
  const view=(await f.money.grants.getGrant({...w.input,grantId:grant})).grant;
  assert.deepEqual([view.funderPartyId,view.funderPersonId,view.funderRecordedName],[old,kept,'Funder']);
  assert.equal(view.funderPersonName,'Funder Now');
  const search=async excludeMerged=>(await createCrmRepository({tenantPool:f.tenantPool}).listParties(w.T,{search:'Funder',limit:1,excludeMerged})).map(z=>z.partyId);
  assert.deepEqual([await search(false),await search(true)],[[old],[kept]]);
  const link=async giftId=>{const current=(await f.money.grants.getGrant({...w.input,grantId:grant})).grant;
   return w.run(()=>f.money.grants.linkGift({...w.input,grantId:grant,giftId,expectedGiftVersion:1,expectedGrantVersion:current.version}));};
  await assert.rejects(()=>link(unrelated),/funder/);
  await link(later);await link(earlier);
  assert.equal((await f.money.grants.getGrant({...w.input,grantId:grant})).giftLinks.reduce((n,l)=>n+l.amountCentsAtLink,0),90);
 });
 await t.test('another tenant sees nothing',async()=>{
  for(const p of all){
   assert.deepEqual((await repo.listGifts(other.T,{partyId:p})).gifts,[]);
   assert.deepEqual(await repo.listPledges(other.T,{partyId:p}),[]);
   await assert.rejects(()=>repo.getDonorSummary(other.T,p));
  }
  await assert.rejects(()=>repo.getGift(other.T,x.ga));
  assert.equal((await f.money.summary.summarize({...other.input,groupBy:'month'})).totals.totalCents,0);
 });
 await t.test('the survivor annual receipt leaves out gifts the earlier record already had receipted',async()=>{
  const v=await f.world(),early=(await v.person('Receipted Earlier')).partyId,now=(await v.person('Receipted Now')).partyId;
  const payroll={type:'employee_giving',method:'payroll'};
  await v.gift(early,70,payroll);
  const prepared=await v.run(()=>f.money.annual.prepareAnnualReceipt({...v.input,partyId:early,calendarYear:2025,currency:'USD',profileVersion:1}));
  await v.run(()=>f.money.annual.issueAnnualReceipt({...v.input,annualReceiptId:prepared.annualReceiptId,expectedVersion:prepared.version,preparationDigest:prepared.snapshotSha256,issueDate:'2026-01-15',channel:'print',printed:true,handSigned:true}));
  await v.gift(now,80,payroll);
  await v.merge(early,now);
  const preview=await annualFor(f,v,now);
  assert.deepEqual(preview.blockers,[]);assert.equal(preview.eligible[0].totalCents,80);
  const next=await v.run(()=>f.money.annual.prepareAnnualReceipt({...v.input,partyId:now,calendarYear:2025,currency:'USD',profileVersion:1}));
  assert.equal(next.monetaryCents,80);
 });
 await t.test('an old-style merge and an unmerged person read as before',async()=>{
  const v=await f.world(),first=await v.person('Old Source'),second=await v.person('Old Target'),lone=(await v.person('Lone')).partyId;
  await v.gift(lone,11);
  const alone=await donor(f,v,lone),target=await donor(f,v,second.partyId);
  await v.oldMerge(first,second);
  assert.deepEqual(await donor(f,v,lone),alone);
  assert.deepEqual(await donor(f,v,second.partyId),target);
  assert.equal('earlierNames' in await repo.getDonorSummary(v.T,lone),false);
 });
});

const issueFor=(f,w,partyId,previewSha256)=>w.run(()=>f.money.statements.issueStatement({...w.input,partyId,basis:'calendar',year:2025,previewSha256,requestId:randomUUID()}));

test('the gaps a merge opens in recognition, statements, exports and names',async t=>{
 const f=await fixture(t),{repo}=f.money;

 await t.test('a credit both records hold on a voided gift is still marked as a second copy',async()=>{
  const w=await f.world(),a=(await w.person('Twice Earlier')).partyId,b=(await w.person('Twice Now')).partyId,g=(await w.person('Giver')).partyId;
  const gift=await w.gift(g,100);await w.credit(gift,a);await w.credit(gift,b);await w.merge(a,b);
  await w.run(()=>repo.voidGift({tenantId:w.T,actorIdentityId:w.A,giftId:gift,expectedVersion:1,reason:'Entered in error'}));
  for(const entries of [await credits(f,w,b),(await w.tx(s=>readRecognition(s,{tenantId:w.T,giftId:gift}))).entries]){
   assert.deepEqual(entries.map(e=>e.status),['ineligible','ineligible']);
   assert.equal(entries.filter(e=>e.countedElsewhere).length,1);
  }
 });
 await t.test('a credit both records hold on the gift of the person they merged into is marked too',async()=>{
  const w=await f.world(),a=(await w.person('Self One')).partyId,c=(await w.person('Self Two')).partyId,g=(await w.person('Self Giver')).partyId;
  const gift=await w.gift(g,100);await w.credit(gift,a);await w.credit(gift,c);await w.merge(a,g);await w.merge(c,g);
  const entries=await credits(f,w,g);
  assert.deepEqual(entries.map(e=>e.status),['ineligible','ineligible']);
  assert.equal(entries.filter(e=>e.countedElsewhere).length,1);
 });
 await t.test('two issued statements: the earlier one is named and has to be voided before the survivor\'s is replaced',async()=>{
  const w=await f.world(),a=(await w.person('Stated Earlier')).partyId,b=(await w.person('Stated Now')).partyId;
  await w.gift(a,10);await w.gift(b,20);
  const earlier=await issueFor(f,w,a,(await statementFor(f,w,a)).previewSha256),own=await issueFor(f,w,b,(await statementFor(f,w,b)).previewSha256);
  await w.merge(a,b);
  const both=await statementFor(f,w,b);
  assert.deepEqual(both.blockers.map(z=>z.code),['EARLIER_ISSUED','ALREADY_ISSUED']);
  assert.match(both.blockers[0].message,/void the earlier statement first/i);
  const replace=previewSha256=>w.run(()=>f.money.statements.reissueStatement({...w.input,statementId:own.statement.statementId,partyId:b,basis:'calendar',year:2025,previewSha256,requestId:randomUUID(),reasonCode:'other'}));
  await assert.rejects(()=>replace(both.previewSha256),/void the earlier statement first/i);
  await assert.rejects(()=>issueFor(f,w,b,both.previewSha256),/void the earlier statement first/i);
  await w.run(()=>f.money.statements.voidStatement({...w.input,statementId:earlier.statement.statementId,reasonCode:'other'}));
  const cleared=await statementFor(f,w,b);
  assert.deepEqual(cleared.blockers.map(z=>z.code),['ALREADY_ISSUED']);
  assert.equal((await replace(cleared.previewSha256)).statement.cashCents,30);
 });
 await t.test('a statement issue that waits on a merge of its donor is refused',async()=>{
  const w=await f.world(),a=(await w.person('Racing Earlier')).partyId,b=(await w.person('Racing Now')).partyId;
  await w.gift(a,10);await w.gift(b,20);
  const preview=await statementFor(f,w,a);
  const [{r}]=await w.q('SELECT public.wimblo_crm_merge_review_v2($1,$2) r',[a,b]);
  let merged,issue,settled=false;
  const committed=new Promise(resolve=>{merged=resolve;});
  const merging=w.tx(async s=>{
   await s.query('SELECT public.wimblo_crm_merge_commit_v2($1,$2::jsonb,$3,$4,$5,$6)',[randomUUID(),JSON.stringify(r),reason,randomUUID(),H,'b'.repeat(64)]);
   issue=issueFor(f,w,a,preview.previewSha256).then(()=>'issued',error=>error.message).finally(()=>{settled=true;});
   // Hold the merge open until the database shows the issue waiting for it.
   const waiting=async()=>(await f.owner.withAdminSession(o=>o.query("SELECT count(*)::int n FROM pg_locks l JOIN pg_stat_activity a USING(pid) WHERE NOT l.granted AND a.datname=current_database()"))).rows[0].n;
   const until=Date.now()+15000;
   while(!await waiting()){assert.equal(settled,false,'the issue did not wait for the merge');assert.ok(Date.now()<until,'no lock wait seen');}
   merged();
  });
  await Promise.all([merging,committed]);
  assert.notEqual(await issue,'issued');
  assert.equal((await w.q("SELECT count(*)::int n FROM fundraising_giving_statements WHERE party_id=$1",[a]))[0].n,0);
 });
 await t.test('an earlier record with no giving of its own is not named as the source of any',async()=>{
  const w=await f.world(),a=(await w.person('Gave Before')).partyId,quiet=(await w.person('Never Gave')).partyId,b=(await w.person('Kept Record')).partyId;
  await w.gift(a,10);await w.merge(quiet,b);
  assert.equal('earlierNames' in await repo.getDonorSummary(w.T,b),false);
  await w.merge(a,b);
  assert.deepEqual((await repo.getDonorSummary(w.T,b)).earlierNames,['Gave Before']);
 });
 await t.test('a merge changes neither the CSV export of the person nor the reconciliation',async()=>{
  const w=await f.world(),a=(await w.person('Export Earlier')).partyId,b=(await w.person('Export Now')).partyId;
  await w.gift(a,10);await w.gift(b,20);
  await issueFor(f,w,a,(await statementFor(f,w,a)).previewSha256);
  const reconcile=()=>createFundraisingReconciliationService({tenantPool:f.tenantPool,moduleService:{authorize:async()=>({allowed:true})}}).exportReconciliation({...w.input,basis:'calendar',year:2025});
  const exported=partyId=>f.money.reporting.exportReport({...w.input,definition:{dataset:'gifts',columns:['amountCents','partyId'],filters:[{field:'partyId',operator:'eq',value:partyId}]}});
  const before=await reconcile(),separate=[await exported(a),await exported(b)];
  await w.merge(a,b);
  const after=await reconcile(),person=await exported(b);
  assert.equal(after.csv,before.csv);assert.deepEqual([after.manifest.status,after.manifest.totals],['matched',before.manifest.totals]);
  assert.equal(person.rowCount,separate[0].rowCount+separate[1].rowCount);
  assert.equal((await exported(a)).csv,person.csv);
 });
});
