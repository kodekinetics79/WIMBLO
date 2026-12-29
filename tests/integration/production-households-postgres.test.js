// Households against real PostgreSQL: one current household per person, merges, isolation, history and totals.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createCrmHouseholds} from '../../server/production/crmHouseholds.js';
import {backup,code,funds,mergeFixture,refusesDamaged,restoresEqual} from './partyMergeFixture.js';

const REFUSED=code('23514','crm_household_conflict');
const refusal=match=>error=>error.status===409&&match.test(error.detail?.refusal??'');
const stale=error=>error.status===409&&!error.detail?.refusal;
const notFound=error=>error.status===404;

test('households on PostgreSQL',async t=>{
 const f=await mergeFixture(t),service=createCrmHouseholds(f.deps);
 const world=async()=>{
  const w=await f.world({modules:['core']});
  const create=(partyId,name='The Haddads',salutation='Dear Ana and Omar',householdId=randomUUID())=>
   w.run(auth=>service.create({auth,partyId,body:{householdId,name,salutation}})).then(r=>r.household);
  const add=(h,partyId)=>w.run(auth=>service.add({auth,householdId:h.householdId,body:{partyId,expectedVersion:h.version}})).then(r=>r.household);
  const remove=(h,partyId)=>w.run(auth=>service.remove({auth,householdId:h.householdId,partyId,body:{expectedVersion:h.version}})).then(r=>r.household);
  const update=(h,name,salutation)=>w.run(auth=>service.update({auth,householdId:h.householdId,body:{name,salutation,expectedVersion:h.version}})).then(r=>r.household);
  const read=partyId=>w.run(auth=>service.read({auth,partyId}));
  const giving=h=>w.run(auth=>service.giving({auth,householdId:h.householdId}));
  const organization=()=>w.run(()=>f.repository.createOrganization({...w.input(),displayName:'Org',legalName:'Org'})).then(p=>p.partyId);
  const inactive=id=>w.q("UPDATE parties SET status='inactive',version=version+1 WHERE party_id=$1",[id]);
  // Written straight to the table, so only the database can refuse it.
  const direct=(householdId,partyId)=>w.q('INSERT INTO crm_household_members(tenant_id,membership_id,household_id,party_id,joined_by_identity_id) VALUES($1,$2,$3,$4,$5)',[w.tenantId,randomUUID(),householdId,partyId,w.identityId]);
  return {...w,create,add,remove,update,read,giving,organization,inactive,direct};
 };
 const ids=household=>household.members.map(m=>m.partyId).sort();

 await t.test('create, add, rename and remove; each member shows the household',async()=>{
  const w=await world(),ana=await w.person('Ana'),omar=await w.person('Omar');
  assert.equal((await w.read(ana)).household,null);
  const first=await w.create(ana);
  assert.deepEqual([first.name,first.salutation,first.version,ids(first)],['The Haddads','Dear Ana and Omar',1,[ana]]);
  let h=await w.add(first,omar);assert.equal(h.version,2);
  for(const id of [ana,omar])assert.deepEqual(ids((await w.read(id)).household),[ana,omar].sort());
  await assert.rejects(()=>w.update(first,'X','Y'),stale);
  h=await w.update(h,'Haddad family','Dear friends');
  assert.deepEqual([h.name,h.salutation,h.version],['Haddad family','Dear friends',3]);
  h=await w.remove(h,omar);assert.deepEqual(ids(h),[ana]);
  assert.equal((await w.read(omar)).household,null);
  assert.equal((await w.q('SELECT count(*)::int n FROM crm_household_members WHERE party_id=$1 AND left_at IS NOT NULL',[omar]))[0].n,1,'the row is kept');
  h=await w.remove(h,ana);assert.deepEqual(h.members,[]);
  await assert.rejects(()=>w.add(h,ana),refusal(/ended/));
  await assert.rejects(()=>w.update(h,'X','Y'),refusal(/ended/));
  // The audit table has the platform schema, so the owner reads it.
  const audit=(await f.owner.withAdminSession(s=>s.query("SELECT * FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1 AND action LIKE 'household.%'",[w.tenantId]))).rows;
  assert.deepEqual(audit.map(r=>r.action).sort(),['household.created','household.member_added','household.member_removed','household.member_removed','household.updated']);
  assert.doesNotMatch(JSON.stringify(audit),/Haddad|friends|Omar/,'no names in the audit');
 });

 await t.test('the same creation twice makes one household; a changed one is refused',async()=>{
  const w=await world(),ana=await w.person('Ana'),id=randomUUID();
  const first=await w.create(ana,'A','B',id);assert.deepEqual(await w.create(ana,'A','B',id),first);
  await assert.rejects(()=>w.create(ana,'Other','B',id),error=>error.status===409);
  assert.equal((await w.q('SELECT count(*)::int n FROM crm_households'))[0].n,1);
 });

 await t.test('one current household per person, also when two staff ask at once',async()=>{
  const w=await world(),[ana,omar,lina]=await Promise.all(['Ana','Omar','Lina'].map(w.person));
  const one=await w.create(ana),two=await w.create(omar);
  await assert.rejects(()=>w.add(two,ana),refusal(/already in a household/));
  await assert.rejects(()=>w.create(ana),refusal(/already in a household/));
  const both=await Promise.allSettled([w.add(one,lina),w.add(two,lina)]);
  assert.deepEqual(both.map(r=>r.status).sort(),['fulfilled','rejected']);
  await assert.rejects(()=>w.direct(two.householdId,ana),REFUSED);
 });

 await t.test('who can join, and who can change',async()=>{
  const w=await world(),[ana,off,member]=await Promise.all(['Ana','Off','Kept'].map(w.person)),org=await w.organization();
  let h=await w.create(ana);
  await assert.rejects(()=>w.add(h,org),refusal(/Only a person/));
  await w.inactive(off);
  await assert.rejects(()=>w.add(h,off),refusal(/not active/));
  await assert.rejects(()=>w.add(h,randomUUID()),notFound);
  for(const party of [org,off])await assert.rejects(()=>w.direct(h.householdId,party),REFUSED);
  h=await w.add(h,member);await w.inactive(member);
  h=await w.remove(h,member);assert.deepEqual(ids(h),[ana],'an inactive member can still be removed');
  const denied=error=>error.status===403;
  await assert.rejects(()=>w.run(auth=>service.read({auth,partyId:ana}),w.helperAuth),denied);
  await assert.rejects(()=>w.run(auth=>service.remove({auth,householdId:h.householdId,partyId:ana,body:{expectedVersion:h.version}}),w.helperAuth),denied);
 });

 await t.test('history cannot be rewritten, and the app has no right to remove rows',async()=>{
  const w=await world(),ana=await w.person('Ana'),h=await w.create(ana);
  const [rights]=await w.q("SELECT has_table_privilege('crm_households','DELETE') a,has_table_privilege('crm_household_members','DELETE') b");
  assert.deepEqual(rights,{a:false,b:false});
  await assert.rejects(()=>w.q("UPDATE crm_household_members SET joined_at=now()-interval '1 day'"),REFUSED);
  await assert.rejects(()=>w.q("UPDATE crm_households SET name='Silent'"),REFUSED,'a change must move the version');
  await w.remove(h,ana);
  await assert.rejects(()=>w.q('UPDATE crm_household_members SET left_at=NULL,left_by_identity_id=NULL'),REFUSED,'an ended row stays ended');
 });

 await t.test('another workspace sees and changes nothing',async()=>{
  const a=await world(),b=await world(),ana=await a.person('Ana'),h=await a.create(ana),other=await b.person('Other');
  for(const table of ['crm_households','crm_household_members'])assert.equal((await b.q(`SELECT count(*)::int n FROM ${table}`))[0].n,0);
  for(const attempt of [()=>b.read(ana),()=>b.add(h,other),()=>b.remove(h,ana),()=>b.giving(h)])await assert.rejects(attempt,notFound);
 });

 await t.test('merge: different households block it, the same one or only one does not',async()=>{
  const w=await world(),[ana,ana2,omar,lina,lina2]=await Promise.all(['Ana','Ana again','Omar','Lina','Lina again'].map(w.person));
  let h=await w.create(ana);const other=await w.create(ana2);
  assert.deepEqual(await w.blockers(ana2,ana),['HOUSEHOLD_CONFLICT']);
  await w.remove(other,ana2);
  // Only the record merged away is in a household: the current record takes its place there.
  h=await w.add(h,lina2);await w.merge(lina2,lina);
  assert.deepEqual(ids((await w.read(lina)).household),[ana,lina].sort());
  assert.equal((await w.read(lina2)).survivorPartyId,lina);
  await assert.rejects(()=>w.create(lina),refusal(/already in a household/));
  await assert.rejects(()=>w.direct(other.householdId,lina),REFUSED);
  // Both in the same household: one person, listed once, and removing them ends both rows.
  h=await w.add(h,omar);h=await w.add(h,ana2);await w.merge(ana2,ana);
  h=(await w.read(ana)).household;assert.deepEqual(ids(h),[ana,lina,omar].sort());
  await assert.rejects(()=>w.add(h,ana2),error=>error.status===409&&error.detail?.survivorPartyId===ana);
  h=await w.remove(h,ana);assert.deepEqual(ids(h),[lina,omar].sort());
  assert.equal((await w.q('SELECT count(*)::int n FROM crm_household_members WHERE party_id=ANY($1::uuid[]) AND left_at IS NULL',[[ana,ana2]]))[0].n,0);
  h=await w.remove(h,lina);assert.deepEqual(ids(h),[omar]);
 });

 await t.test('totals count each gift once and never count recognition credit',async()=>{
  const w=await world(),[ana,ana2,omar,stranger]=await Promise.all(['Ana','Ana again','Omar','Stranger'].map(w.person));
  let h=await w.create(ana);
  assert.equal((await w.giving(h)).currency,null,'fundraising is not set up yet');
  const {gift}=await funds(f,w);
  const inKind=(party,amount)=>w.tx(async s=>{
   const id=randomUUID();
   await s.query("INSERT INTO fundraising_gifts(tenant_id,gift_id,party_id,gift_date,amount_cents,currency,gift_type,payment_method,recorded_by_identity_id) VALUES($1,$2,$3,'2025-03-01',$4,'USD','in_kind','in_kind',$5)",[w.tenantId,id,party,amount,w.identityId]);
   await s.query('INSERT INTO fundraising_gift_allocations SELECT $1,$2,designation_id,$3,currency FROM fundraising_designations,fundraising_gifts WHERE gift_id=$2',[w.tenantId,id,amount]);
  });
  h=await w.add(h,omar);h=await w.add(h,ana2);
  const shared=await gift(ana,10000);
  await gift(ana2,2500);await gift(omar,500);await inKind(omar,700);await gift(omar,9900,'fee_payment');await gift(stranger,77700);
  const voided=await gift(omar,4000);
  await w.q("UPDATE fundraising_gifts SET status='voided',status_reason='Entered twice',version=version+1 WHERE gift_id=$1",[voided]);
  await w.q("INSERT INTO fundraising_recognition_events(tenant_id,gift_id,revision,recognition_id,request_id,actor_identity_id,action,party_id,kind,expected_gift_version) VALUES($1,$2,1,$3,$4,$5,'grant',$6,'soft_credit',1)",[w.tenantId,shared,randomUUID(),randomUUID(),w.identityId,omar]);
  await w.merge(ana2,ana);
  const totals=await w.giving(h);
  assert.equal(totals.currency,'USD');
  assert.deepEqual(Object.fromEntries(totals.members.map(m=>[m.partyId,[m.giftCount,m.cashCents,m.noncashCents]])),{[ana]:[2,12500,0],[omar]:[2,500,700]});
  assert.deepEqual([totals.giftCount,totals.cashCents,totals.noncashCents],[4,13000,700]);
  h=await w.remove((await w.read(ana)).household,omar);
  assert.equal((await w.giving(h)).cashCents,12500,'a person who leaves takes their giving along');
 });

 await t.test('an import that made a member can no longer be undone',async()=>{
  const w=await world(),ana=await w.person('Ana');
  const batch=randomUUID(),hash='a'.repeat(64);
  await w.tx(async s=>{
   await s.query("INSERT INTO crm_subjects(tenant_id,subject_id,subject_type,party_id) VALUES($1,$2,'party',$2) ON CONFLICT DO NOTHING",[w.tenantId,ana]);
   await s.query(`INSERT INTO crm_import_batches(tenant_id,batch_id,idempotency_key,source_system,entity_type,source_sha256,mapping_sha256,preview_sha256,
    byte_count,row_count,valid_count,invalid_count,inserted_count,status,actor_identity_id,expires_at,committed_at)
    VALUES($1,$2,'home-import','legacy','people',$3,$3,$3,12,1,1,0,1,'committed',$4,now()+interval '1 day',now())`,[w.tenantId,batch,hash,w.identityId]);
   await s.query(`INSERT INTO crm_import_source_mappings(tenant_id,source_system,entity_type,external_key,target_subject_id,source_row_hash,target_version,last_batch_id)
    VALUES($1,'legacy','people','home',$2,$3,1,$4)`,[w.tenantId,ana,hash,batch]);
  });
  const check=()=>w.q('SELECT public.wimblo_crm_import_assert_party_reversible($1,$2)',[w.tenantId,ana]);
  await check();await w.create(ana);await assert.rejects(check,code('23514'));
 });

 await t.test('a backup restores households, ended rows and merged members, and refuses damage',async()=>{
  const w=await world(),[ana,ana2,omar]=await Promise.all(['Ana','Ana again','Omar'].map(w.person));
  let h=await w.create(ana);h=await w.add(h,ana2);h=await w.add(h,omar);await w.remove(h,omar);await w.merge(ana2,ana);
  const saved=await backup(f,w.tenantId);
  await refusesDamaged(saved,data=>{data.crm_household_members[0].household_id=randomUUID();},/./);
  await restoresEqual(saved);
 });
});
