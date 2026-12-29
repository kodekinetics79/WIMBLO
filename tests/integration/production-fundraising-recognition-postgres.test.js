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
 return async(url,data,expected=200,method=data?'POST':'GET',extraHeaders={})=>{
  const response=await client.fetch(url,{method,data,headers:{'X-CSRF-Token':csrfToken,...extraHeaders}});
  const status=response.status(),body=await response.json();
  if(expected!==null)assert.equal(status,expected,method+' '+url+' '+JSON.stringify(body));
  if(status>=400&&status<500)assert.deepEqual(body,body.code==='CONFLICT_REFUSED'&&status===409?{error:String(body.error),code:'CONFLICT_REFUSED'}:{error:'This could not be done. Refresh the page, check what you entered and try again. If it still fails, ask your workspace owner.',code:'REQUEST_REFUSED'});
  return expected===null?{status,body}:body;
 };
}

const base='/api/fundraising';

test('Internal gift recognition stays private, reversible and financially neutral over HTTPS and PostgreSQL',async t=>{
 const {origin,accounts,tenantPool,grantMembership,database}=await createProductionHarness(root,cleanup=>t.after(cleanup),{includeStaff:true});
 const {desktop:a,mobile:b}=accounts,{tenantId}=a;
 const [owner,staff,viewer,other]=await Promise.all([a.owner,a.staff,a.viewer,b.owner].map(user=>login(t,origin,user)));
 const admin=await login(t,origin,b.viewer,()=>grantMembership({tenantId,identityId:b.viewer.identityId,role:'admin'}));
 const rows=async(sql,...params)=>(await tenantPool.withTenantSession(tenantId,db=>db.query(sql,[tenantId,...params]))).rows;
 const modules=createModuleService({tenantPool});
 const enable=account=>modules.enable({tenantId:account.tenantId,code:'fundraising',expectedVersion:0,actorIdentityId:account.owner.identityId,reason:'Recognition fixture'});
 const enabled=await enable(a);
 await enable(b);
 for(const actor of [owner,other])await actor(base+'/settings',{baseCurrency:'USD',fiscalYearStartMonth:7,acknowledgementTaskEnabled:false,expectedVersion:0},200,'PUT');
 const person=async(actor,name,status='active')=>(await actor('/api/crm/people',{firstName:name,lastName:'Test',displayName:name+' Test',status},201)).party.partyId;
 const partyId=await person(owner,'Donor'),recipient=await person(owner,'Alba'),inactive=await person(owner,'Inactive','inactive'),foreign=await person(other,'Foreign');
 const {designation:{designationId}}=await owner(base+'/designations',{name:'Community fund',accountCode:'4000'},201);
 const {pledge:{pledgeId}}=await owner(base+'/pledges',{partyId,name:'Annual pledge',amountCents:10000,startDate:'2025-01-01',
  installments:4,frequency:'quarterly',designationId},201);
 const postGift=async(externalRef,fields)=>(await owner(base+'/gifts',{partyId,giftDate:'2025-07-05',amountCents:3000,currency:'USD',
  paymentMethod:'check',externalRef,allocations:[{designationId,amountCents:3000}],...fields},201,'POST',{'Idempotency-Key':randomUUID()})).gift;
 const {giftId}=await postGift('ANNUAL-1',{giftType:'cash',giftKind:'pledge_payment',pledgeId});
 const fee=await postGift('FEE-1',{giftType:'fee_payment'});
 const gift=base+'/gifts/'+giftId,path=gift+'/recognition';
 const lookup=id=>base+'/recognition?partyId='+id;
 const grant=(expectedRevision,kind='soft_credit',id=recipient)=>({action:'grant',expectedRevision,expectedGiftVersion:1,requestId:randomUUID(),partyId:id,kind});
 const withdraw=(recognitionId,expectedRevision,expectedGiftVersion=1)=>({action:'withdraw',recognitionId,expectedRevision,expectedGiftVersion,requestId:randomUUID(),reason:'  Private correction  '});
 const summary=async id=>(await owner(base+'/parties/'+id+'/summary?asOf=2025-12-31')).summary;
 const finances=async()=>({
  donor:await summary(partyId),recipient:await summary(recipient),pledge:(await owner(base+'/pledges/'+pledgeId)).pledge,
  gifts:await rows('SELECT * FROM fundraising_gifts WHERE tenant_id=$1 ORDER BY gift_id'),
  allocations:await rows('SELECT * FROM fundraising_gift_allocations WHERE tenant_id=$1 ORDER BY gift_id,designation_id'),
  counts:await rows(`SELECT
    (SELECT count(*) FROM fundraising_receipts WHERE tenant_id=$1) AS receipts,
    (SELECT count(*) FROM fundraising_annual_receipts WHERE tenant_id=$1) AS annual,
    (SELECT count(*) FROM fundraising_receipt_counters WHERE tenant_id=$1) AS counters,
    (SELECT count(*) FROM fundraising_gift_adjustments WHERE tenant_id=$1) AS adjustments,
    (SELECT count(*) FROM crm_tasks WHERE tenant_id=$1) AS tasks,
    (SELECT count(*) FROM contact_points WHERE tenant_id=$1) AS contacts,
    (SELECT count(*) FROM wimblo_platform.durable_jobs WHERE tenant_id=$1) AS jobs`)
 });
 const trace=async()=>({
  events:await rows('SELECT * FROM fundraising_recognition_events WHERE tenant_id=$1 ORDER BY revision'),
  domain:await rows("SELECT * FROM fundraising_events WHERE tenant_id=$1 AND action LIKE 'gift.recognition%'"),
  audit:await rows("SELECT * FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1 AND action LIKE 'financial.gift.recognition%'")
 });
 const alternative=await person(owner,'Alternative');
 const mergeEligible=()=>tenantPool.withTransaction(tenantId,async session=>{
  await session.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[a.owner.identityId]);
  const {rows:[{review}]}=await session.query('SELECT public.wimblo_crm_merge_review($1,$2) AS review',[recipient,alternative]);
  return review.eligible;
 });
 assert.equal(await mergeEligible(),true);
 const csv='external_key,display_name,first_name,last_name\nR01,Imported Test,Imported,Test\n';
 const headers={'Content-Type':'text/csv','X-Entity-Type':'people','X-Source-System':'recognition-fixture','Idempotency-Key':randomUUID()};
 const {batch}=await owner('/api/crm/imports/preview',csv,201,'POST',headers);
 await owner('/api/crm/imports/'+batch.batchId+'/commit',csv,200,'POST',{...headers,'If-Match':String(batch.version),'X-Source-SHA256':batch.sourceSha256});
 const [{party_id:imported}]=await rows("SELECT party_id FROM parties WHERE tenant_id=$1 AND display_name='Imported Test'");
 const reversible=()=>tenantPool.withTransaction(tenantId,db=>db.query('SELECT public.wimblo_crm_import_assert_party_reversible($1,$2)',[tenantId,imported]));
 await reversible();
 const original=await finances();
 assert.equal(original.donor.lifetimeCents,3000);
 assert.equal(original.recipient.lifetimeCents,0);
 assert.equal(original.pledge.balanceCents,7000);
 const command=grant(0);
 const blank={events:[],domain:[],audit:[]};

 await t.test('viewer, foreign or unavailable records, bad terms and stale gift versions cannot create an association',async()=>{
  assert.deepEqual(await owner(path),{giftId,giftVersion:1,revision:0,entries:[]});
  assert.deepEqual(await staff(lookup(recipient)),{partyId:recipient,entries:[],hasMore:false});
  await viewer(path,undefined,403);
  await viewer(lookup(recipient),undefined,403);
  await viewer(path,command,403);
  await other(path,undefined,404);
  await other(path,grant(0,'in_memory',foreign),404);
  await other(lookup(recipient),undefined,404);
  await owner(lookup(randomUUID()),undefined,404);
  await owner(lookup(recipient)+'&limit=26',undefined,400);
  await owner(path,grant(0,'soft_credit',foreign),404);
  await staff(path,grant(0,'in_honor',inactive),409);
  await admin(path,grant(0,'soft_credit',partyId),409);
  await owner(base+'/gifts/'+fee.giftId+'/recognition',grant(0,'in_memory'),409);
  await owner(path,{...command,amountCents:1},400);
  await owner(path,{...command,expectedGiftVersion:2},409);
  await staff(path,withdraw(randomUUID(),0),404);
  assert.deepEqual(await trace(),blank);
 });

 await t.test('the database reserves event 100 for withdrawal even when another distinct grant would fit',async()=>{
  await tenantPool.withTransaction(tenantId,async db=>{
   await db.query('SAVEPOINT capacity_fixture');
   await db.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[a.owner.identityId]);
   const append=(revision,recognitionId,action,kind='in_honor')=>db.query(`INSERT INTO fundraising_recognition_events
    (tenant_id,gift_id,revision,recognition_id,request_id,actor_identity_id,action,party_id,kind,reason,expected_gift_version)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,1)`,
    [tenantId,giftId,revision,recognitionId,randomUUID(),a.owner.identityId,action,recipient,kind,action==='withdraw'?'Capacity fixture':null]);
   for(let revision=1;revision<99;revision+=2){
    const id=randomUUID();
    await append(revision,id,'grant');
    await append(revision+1,id,'withdraw');
   }
   const last=randomUUID();
   await append(99,last,'grant');
   await db.query('SAVEPOINT reserved_slot');
   await assert.rejects(()=>append(100,randomUUID(),'grant','in_memory'),error=>error.detail?.pgCode==='23514'&&/capacity/.test(error.message));
   await db.query('ROLLBACK TO SAVEPOINT reserved_slot');
   assert.equal((await append(100,last,'withdraw')).rowCount,1);
   await db.query('ROLLBACK TO SAVEPOINT capacity_fixture');
  });
  assert.deepEqual(await trace(),blank);
 });

 await t.test('failure of the audit mirror rolls back the recognition, domain event and replay key',async()=>{
  const url=localDatabaseUrl();url.pathname='/'+database;
  const db=createPostgresPool({connectionString:url.toString(),max:1,acquireAttempts:1});
  try{
   await db.withAdminSession(async session=>{
    await session.query(`CREATE FUNCTION reject_recognition_audit() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN IF NEW.action='financial.gift.recognition_granted' THEN RAISE EXCEPTION 'Synthetic audit failure'; END IF; RETURN NEW; END $$`);
    await session.query('CREATE TRIGGER reject_recognition_audit BEFORE INSERT ON wimblo_platform.sensitive_audit FOR EACH ROW EXECUTE FUNCTION reject_recognition_audit()');
   });
   const result=await staff(path,command,null);
   assert.ok([500,503].includes(result.status));
   assert.deepEqual(await trace(),blank);
  }finally{
   try{await db.withAdminSession(async session=>{
    await session.query('DROP TRIGGER IF EXISTS reject_recognition_audit ON wimblo_platform.sensitive_audit');
    await session.query('DROP FUNCTION IF EXISTS reject_recognition_audit()');
   });}finally{await db.end();}
  }
 });

 const simultaneous=await Promise.all([staff(path,command,null),staff(path,command,null)]);
 assert.deepEqual(simultaneous.map(r=>r.status).sort(),[200,201]);
 const first=simultaneous.find(r=>r.status===201).body;
 assert.deepEqual(first,{requestId:command.requestId,recognitionId:first.recognitionId,revision:1,replayed:false});
 assert.deepEqual(simultaneous.find(r=>r.status===200).body,{...first,replayed:true});
 await t.test('replays are exact and actor-bound, private links stay out of a viewer’s gift history and other tenants',async()=>{
  const state=await admin(path),[entry]=state.entries;
  assert.equal(state.revision,1);
  assert.equal(state.entries.length,1);
  assert.equal(new Date(entry.createdAt).toISOString(),entry.createdAt);
  assert.deepEqual(entry,{recognitionId:first.recognitionId,partyId:recipient,displayName:'Alba Test',kind:'soft_credit',status:'active',
   createdAt:entry.createdAt,withdrawnAt:null,reason:null});
  await owner(path,command,409);
  await staff(path,{...command,kind:'in_memory'},409);
  await owner(path,grant(1),409);
  await owner(path,grant(0,'in_honor'),409);
  await viewer(path,undefined,403);
  await viewer(lookup(recipient),undefined,403);
  const visible=JSON.stringify(await viewer(gift));
  for(const secret of [first.recognitionId,recipient,'gift.recognition','soft_credit','Alba Test'])assert.equal(visible.includes(secret),false);
  const hidden=await tenantPool.withTenantSession(b.tenantId,db=>db.query('SELECT recognition_id FROM fundraising_recognition_events'));
  assert.deepEqual(hidden.rows,[]);
  assert.deepEqual(await finances(),original);
 });

 const retract=withdraw(first.recognitionId,1);
 await t.test('withdrawal stays attributable and a retained link prevents merge and import reversal even after withdrawal',async()=>{
  assert.equal(await mergeEligible(),false);
  await admin(path,{...retract,reason:'  '},400);
  const result=await admin(path,retract,201);
  assert.deepEqual(result,{requestId:retract.requestId,recognitionId:first.recognitionId,revision:2,replayed:false});
  assert.deepEqual(await admin(path,retract),{...result,replayed:true});
  await admin(path,withdraw(first.recognitionId,2),409);
  assert.equal(await mergeEligible(),false);
  const [entry]=(await owner(path)).entries;
  assert.equal(entry.status,'withdrawn');
  assert.equal(entry.reason,'Private correction');
  assert.equal(new Date(entry.withdrawnAt).toISOString(),entry.withdrawnAt);
  const importedTribute=await staff(path,grant(2,'in_memory',imported),201);
  const protectedByHistory=()=>assert.rejects(reversible,error=>error.detail?.pgCode==='23514'&&/dependent records/.test(error.message));
  await protectedByHistory();
  await owner(path,withdraw(importedTribute.recognitionId,3),201);
  await protectedByHistory();
 });

 await t.test('two valid writers using a common revision produce one grant, with a paginated recipient history',async()=>{
  const attempts=await Promise.all([owner(path,grant(4,'in_honor'),null),admin(path,grant(4,'in_memory'),null)]);
  assert.deepEqual(attempts.map(r=>r.status).sort(),[201,409]);
  const winner=attempts.find(r=>r.status===201).body;
  const current=await staff(path);
  assert.equal(current.revision,5);
  assert.equal(current.entries[0].recognitionId,winner.recognitionId);
  assert.equal(current.entries[0].status,'active');
  const entries=current.entries.filter(e=>e.partyId===recipient).map(e=>({...e,giftId,giftDate:'2025-07-05',externalRef:'ANNUAL-1'}));
  assert.equal(entries.length,2);
  for(const offset of [0,1,2]){
   assert.deepEqual(await admin(lookup(recipient)+'&limit=1&offset='+offset),{partyId:recipient,entries:entries.slice(offset,offset+1),hasMore:offset===0});
  }
  // A withdrawn soft credit can be granted again, independently of the tribute.
  await staff(path,grant(5),201);
  assert.deepEqual(await finances(),original);
 });

 await t.test('inactive recipients and void gifts retain history but permit withdrawal only at the current versions',async()=>{
  const current=await owner(path);
  const [credit,tribute]=current.entries;
  assert.equal(credit.kind,'soft_credit');
  await owner('/api/crm/parties/'+recipient,{status:'inactive',expectedVersion:1},200,'PATCH');
  assert.deepEqual((await staff(path)).entries.map(e=>e.status),['ineligible','ineligible','withdrawn','withdrawn']);
  await admin(path,withdraw(credit.recognitionId,6),201);
  const {gift:voided}=await owner(gift+'/void',{expectedVersion:1,reason:'Synthetic duplicate check'});
  assert.equal(voided.version,2);
  await admin(path,{...grant(7,'in_memory',alternative),expectedGiftVersion:2},409);
  await staff(path,withdraw(tribute.recognitionId,7),409);
  const afterVoid=await finances();
  await staff(path,withdraw(tribute.recognitionId,7,2),201);
  assert.deepEqual(await finances(),afterVoid);
  const latest=await admin(path);
  assert.equal(latest.giftVersion,2);
  assert.equal(latest.revision,8);
  assert.deepEqual(latest.entries.map(e=>e.status),Array(4).fill('withdrawn'));
  assert.deepEqual(await staff(path,command),{...first,replayed:true});
  const visible=JSON.stringify(await viewer(gift));
  for(const secret of ['Private correction','recognition_',recipient,credit.recognitionId,tribute.recognitionId])assert.equal(visible.includes(secret),false);
 });

 await t.test('immutable rows have exactly one matching event and audit per request, without private reasons',async()=>{
  const {events,domain,audit}=await trace();
  assert.deepEqual(events.map(e=>e.revision),[1,2,3,4,5,6,7,8]);
  assert.equal(events[0].actor_identity_id,a.staff.identityId);
  assert.equal(events[1].actor_identity_id,b.viewer.identityId);
  assert.equal(events[3].actor_identity_id,a.owner.identityId);
  assert.equal(domain.length,events.length);
  assert.equal(audit.length,events.length);
  for(const e of events){
   const action=e.action==='grant'?'gift.recognition_granted':'gift.recognition_withdrawn';
   const event=domain.find(d=>d.action===action&&d.details.recognitionId===e.recognition_id);
   const mirror=audit.find(m=>m.transaction_key===e.request_id);
   assert.deepEqual(event.details,{recognitionId:e.recognition_id,kind:e.kind});
   assert.deepEqual([event.target_type,event.target_id,event.actor_identity_id],['gift',giftId,e.actor_identity_id]);
   assert.deepEqual([mirror.action,mirror.target_type,mirror.target_id,mirror.actor_identity_id],['financial.'+action,'gift',giftId,e.actor_identity_id]);
   assert.equal(mirror.details.eventId,event.event_id);
   assert.deepEqual(mirror.details.sourceDetails,event.details);
  }
  assert.equal(JSON.stringify(audit).includes('Private correction'),false);
  for(const statement of ['UPDATE fundraising_recognition_events SET reason=NULL','DELETE FROM fundraising_recognition_events']){
   await assert.rejects(()=>rows(statement+' WHERE tenant_id=$1 AND revision=2'),error=>['42501','23514'].includes(error.detail?.pgCode));
  }
  await modules.suspend({tenantId,code:'fundraising',reason:'Synthetic suspension',expectedVersion:enabled.version});
  await owner(path,undefined,403);
  await staff(lookup(recipient),undefined,403);
  await staff(path,command,403);
  assert.deepEqual((await trace()).events,events);
 });
});
