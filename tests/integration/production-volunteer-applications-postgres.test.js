// Volunteer applications against real PostgreSQL: the public lookup and submit, the daily limit, what staff decide, and
// that the new tables keep tenants apart, survive a merge and come back from a backup.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createVolunteerApplicationRepository} from '../../server/production/volunteerApplications/applicationRepository.js';
import {createVolunteerApplicationService} from '../../server/production/volunteerApplications/applicationService.js';
import {PERSISTENCE_CODES as C} from '../../server/persistence/contract.js';
import {mergeFixture,backup,restoresEqual} from './partyMergeFixture.js';
import {member} from './eventTicketFixture.js';

const conflict={code:C.CONFLICT},missing={code:C.NOT_FOUND},isolated={code:C.ISOLATION};
const daily=error=>error.code===C.CONFLICT&&error.detail?.constraint==='volunteer_apply_daily_limit';
// A refusal staff are meant to read.
const told=words=>error=>error.code===C.CONFLICT&&words.test(error.detail?.refusal??'');

async function setup(t){
 const f=await mergeFixture(t),repository=createVolunteerApplicationRepository({...f.deps,crmRepository:f.repository});
 const service=createVolunteerApplicationService({repository});
 const admin=(sql,values=[])=>f.owner.withAdminSession(s=>s.query(sql,values)).then(result=>result.rows);
 // Changes only the owner can make: the guards are off, but the tenant still has to be named.
 const force=(w,table,trigger,sql,values=[])=>f.owner.withAdminSession(async s=>{
  await s.query("SELECT set_config('wimblo.tenant_id',$1,false)",[w.tenantId]);
  await s.query(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`);
  await s.query(sql,values);
  await s.query(`ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`);
  await s.query("SELECT set_config('wimblo.tenant_id','',false)");
 });
 const charity=async()=>{
  const w=await f.world({modules:['core','volunteer']});
  const staff=async role=>w.context(await member(f,w,role),role);
  const list=(auth,query={})=>w.run(a=>service.list({auth:a,query}),auth);
  const setPage=(status,expectedVersion,auth,more={})=>w.run(a=>service.setPage({auth:a,body:{status,expectedVersion,...more}}),auth);
  const removeDetails=(applicationId,auth)=>w.run(a=>service.removeDetails({auth:a,applicationId,body:{}}),auth);
  const approve=(applicationId,body,auth)=>w.run(a=>service.approve({auth:a,applicationId,body}),auth);
  const decline=(applicationId,auth)=>w.run(a=>service.decline({auth:a,applicationId,body:{}}),auth);
  const open=async()=>{
   const {page}=await setPage('open',0);
   const apply=(over={})=>service.apply(page.slug,{firstName:'Ada',lastName:'Okafor',email:'ada@example.invalid',consent:true,...over});
   return {slug:page.slug,apply};
  };
  const waiting=async()=>(await list()).applications;
  const rows=()=>admin('SELECT * FROM volunteer_applications WHERE tenant_id=$1 ORDER BY created_at,application_id',[w.tenantId]);
  const count=async table=>(await admin(`SELECT count(*)::int n FROM ${table} WHERE tenant_id=$1`,[w.tenantId]))[0].n;
  return {...w,staff,list,setPage,removeDetails,approve,decline,open,waiting,rows,count};
 };
 return {f,repository,service,admin,force,charity};
}

test('the page exists only while an owner or administrator leaves it open and volunteering is on',async t=>{
 const {repository,charity,admin}=await setup(t),a=await charity();
 assert.equal((await a.list()).page,null);
 for(const role of ['staff','viewer']){const auth=await a.staff(role);await assert.rejects(async()=>a.setPage('open',0,auth),isolated,role);}
 const {slug,apply}=await a.open();
 assert.match(slug,/^[a-z0-9-]{8,80}$/);
 assert.deepEqual(await repository.publicPage(slug),{tenantId:a.tenantId,name:'Merge fixture'});
 assert.equal(await repository.publicPage('no-such-page'),null);
 await assert.rejects(a.setPage('closed',0),conflict,'an old view does not overwrite');
 const off=async(sql,undo)=>{await admin(sql,[a.tenantId]);assert.equal(await repository.publicPage(slug),null,sql);
  await assert.rejects(apply(),missing,sql);
  await assert.rejects(repository.submit({tenantId:a.tenantId,slug,firstName:'A',lastName:'B',email:'a@b.co',phone:null,message:null}),missing,sql);
  await admin(undo,[a.tenantId]);};
 await off("UPDATE tenants SET status='suspended' WHERE tenant_id=$1","UPDATE tenants SET status='active' WHERE tenant_id=$1");
 const module=state=>`UPDATE wimblo_platform.tenant_modules SET state='${state}' WHERE tenant_id=$1 AND module_key='volunteer'`;
 await off(module('suspended'),module('enabled'));
 await a.setPage('closed',1);
 assert.equal(await repository.publicPage(slug),null);
 assert.equal((await a.setPage('open',2)).page.slug,slug,'the address stays');
});

test('applying makes no record of a person, and one address has at most three applications waiting, answered the same',async t=>{
 const {charity}=await setup(t),a=await charity(),{apply}=await a.open();
 await a.person('Existing Person');
 const before=await a.count('parties');
 const first=await apply({phone:'+44 20 7946 0000',message:'Weekends.\nAny task.'});
 for(const firstName of ['Grace','Alan','Fourth'])assert.deepEqual(await apply({firstName,email:'ADA@example.invalid'}),first);
 assert.deepEqual(first,{received:true});
 assert.equal(await a.count('parties'),before);
 assert.deepEqual((await a.waiting()).map(x=>[x.firstName,x.phone]),[['Ada','+44 20 7946 0000'],['Grace',null],['Alan',null]]);
});

test('the daily limit answers the same for a new and a waiting address',async t=>{
 const {charity,force}=await setup(t),a=await charity(),{apply}=await a.open();
 await apply();
 await force(a,'volunteer_application_pages','volunteer_page_guard','UPDATE volunteer_application_pages SET daily_limit=1');
 await assert.rejects(apply(),daily);
 await assert.rejects(apply({email:'new@example.invalid'}),daily);
 assert.equal(await a.count('volunteer_applications'),1);
});

test('the database refuses what the application would never ask for',async t=>{
 const {charity}=await setup(t),a=await charity(),{apply}=await a.open();
 await apply();
 const viewer=await a.staff('viewer');
 const insert=status=>a.q(`INSERT INTO volunteer_applications(tenant_id,application_id,status,first_name,last_name,email,party_id,decided_by_identity_id,decided_at)
  VALUES($1,$2,$3,'A','B','x@example.invalid',$4,$5,now())`,[a.tenantId,randomUUID(),status,status==='approved'?randomUUID():null,a.identityId]);
 for(const status of ['approved','declined'])await assert.rejects(insert(status),status);
 // The application's database role may never remove either record.
 for(const table of ['volunteer_applications','volunteer_application_pages'])
  assert.deepEqual(await a.q("SELECT has_table_privilege(current_user,$1,'DELETE') AS removes",[table]),[{removes:false}],table);
 for(const sql of ["UPDATE volunteer_applications SET first_name='Changed'","UPDATE volunteer_applications SET status='declined'"])
  await assert.rejects(a.q(sql),sql);
 // A viewer acting on the database directly is refused too.
 await assert.rejects(a.tx(async s=>{
  await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[viewer.identityId]);
  await s.query(`UPDATE volunteer_applications SET status='declined',first_name=NULL,last_name=NULL,email=NULL,decided_by_identity_id=$1,decided_at=transaction_timestamp()`,[viewer.identityId]);
 }));
 assert.equal((await a.rows())[0].status,'new');
});

test('approving creates the person with their email and phone once, or links the record staff choose',async t=>{
 const {charity,admin}=await setup(t),a=await charity(),{apply}=await a.open(),staff=await a.staff('staff');
 await apply({phone:'+44 20 7946 0000',message:'secret words'});
 const [application]=await a.waiting();
 assert.deepEqual(application.matches,[]);
 const results=await Promise.allSettled([a.approve(application.applicationId,{createRecord:true},staff),a.approve(application.applicationId,{createRecord:true})]);
 assert.deepEqual(results.map(r=>r.status).sort(),['fulfilled','rejected']);
 assert.equal(results.find(r=>r.status==='rejected').reason.code,C.CONFLICT);
 const {partyId,createdRecord}=results.find(r=>r.status==='fulfilled').value;
 assert.equal(createdRecord,true);
 assert.equal(await a.count('parties'),1);
 assert.deepEqual(await admin('SELECT type,normalized_value,is_primary FROM contact_points WHERE party_id=$1 ORDER BY type',[partyId]),
  [{type:'email',normalized_value:'ada@example.invalid',is_primary:true},{type:'phone',normalized_value:'+442079460000',is_primary:true}]);
 const list=await a.list();
 assert.deepEqual([list.applications,list.approved.map(x=>[x.name,x.partyId])],[[],[['Ada Okafor',partyId]]]);
 // The same address again: staff are shown the record that has it, and linking it makes nothing new.
 await apply();
 const [next]=await a.waiting();
 assert.deepEqual(next.matches,[{partyId,displayName:'Ada Okafor'}]);
 assert.deepEqual(await a.approve(next.applicationId,{partyId}),{applicationId:next.applicationId,partyId,createdRecord:false});
 assert.equal(await a.count('parties'),1);
 assert.equal(await a.count('contact_points'),2);
 const audit=await admin("SELECT * FROM wimblo_platform.sensitive_audit WHERE action LIKE 'volunteer.application%'");
 assert.ok(audit.length>=3);
 assert.doesNotMatch(JSON.stringify(audit),/secret words|ada@example|Okafor|7946/i);
});

test('a deceased or merged record cannot be chosen, and an approved application follows a merge',async t=>{
 const {charity,force}=await setup(t),a=await charity(),{apply}=await a.open();
 await apply();
 const [application]=await a.waiting();
 const gone=await a.person('Gone'),duplicate=await a.person('Duplicate'),kept=await a.person('Kept');
 await force(a,'people','USER','UPDATE people SET is_deceased=true WHERE party_id=$1',[gone]);
 await assert.rejects(a.approve(application.applicationId,{partyId:gone}),conflict);
 await assert.rejects(a.approve(application.applicationId,{partyId:randomUUID()}),conflict);
 await a.approve(application.applicationId,{partyId:duplicate});
 await a.merge(duplicate,kept);
 await apply({email:'two@example.invalid'});
 const [next]=await a.waiting();
 await assert.rejects(a.approve(next.applicationId,{partyId:duplicate}),conflict);
 assert.equal((await a.list()).approved.length,1);
});

test('declining removes everything the applicant wrote, and only staff can see or decide',async t=>{
 const {charity}=await setup(t),a=await charity(),{apply}=await a.open();
 await apply({phone:'0700 900123',message:'private'});
 const [application]=await a.waiting();
 for(const role of ['viewer','helper']){
  const auth=await a.staff(role);
  await assert.rejects(async()=>a.list(auth),isolated,role);
  await assert.rejects(async()=>a.decline(application.applicationId,auth),isolated,role);
  await assert.rejects(async()=>a.approve(application.applicationId,{createRecord:true},auth),isolated,role);
 }
 await a.decline(application.applicationId,await a.staff('staff'));
 const [row]=await a.rows();
 assert.deepEqual([row.status,row.first_name,row.last_name,row.email,row.phone,row.message,row.party_id],['declined',null,null,null,null,null,null]);
 await assert.rejects(a.decline(application.applicationId),conflict);
 await assert.rejects(a.approve(application.applicationId,{createRecord:true}),conflict);
 assert.equal(await a.count('parties'),0);
 await apply();
 assert.equal((await a.waiting()).length,1,'they may apply again');
});

test('both tables force row level security, tenants stay apart and a backup restores every row',async t=>{
 const {f,charity,admin}=await setup(t),a=await charity(),b=await charity(),{apply}=await a.open();
 const other=await b.open();
 await apply();await apply({email:'two@example.invalid'});await apply({email:'three@example.invalid'});await other.apply();
 const [one,two]=await a.waiting();
 await a.approve(one.applicationId,{createRecord:true});await a.decline(two.applicationId);
 for(const table of ['volunteer_application_pages','volunteer_applications']){
  assert.deepEqual(await admin('SELECT relrowsecurity,relforcerowsecurity FROM pg_class WHERE oid=$1::regclass',[table]),[{relrowsecurity:true,relforcerowsecurity:true}],table);
  assert.deepEqual((await b.q(`SELECT DISTINCT tenant_id FROM ${table}`)).map(r=>r.tenant_id),[b.tenantId],table);
  await assert.rejects(f.tenantPool.withAdminSession(s=>s.query(`SELECT * FROM ${table}`)),isolated,table+' without a tenant');
 }
 await assert.rejects(b.approve(one.applicationId,{createRecord:true}),missing);
 await assert.rejects(b.decline(one.applicationId),missing);
 await restoresEqual(await backup(f,a.tenantId));
});

test('the daily limit counts only what is still waiting, and a fourth try from one address is answered like a new one',async t=>{
 const {charity}=await setup(t),a=await charity(),{apply}=await a.open();
 await a.setPage('open',1,undefined,{dailyLimit:3});
 for(const firstName of ['Ada','Grace','Alan'])await apply({firstName});
 await assert.rejects(apply(),daily);
 await assert.rejects(apply({email:'new@example.invalid'}),daily);
 const [one]=await a.waiting();
 await a.decline(one.applicationId);
 await apply({email:'new@example.invalid'});
 await assert.rejects(apply({email:'other@example.invalid'}),daily);
});

test('only an owner or administrator changes the daily limit or replaces the public address',async t=>{
 const {charity,repository,admin}=await setup(t),a=await charity(),{slug,apply}=await a.open();
 assert.equal((await a.list()).page.dailyLimit,100);
 const staff=await a.staff('staff');
 await assert.rejects(async()=>a.setPage('open',1,staff,{dailyLimit:5}),isolated);
 await assert.rejects(async()=>a.setPage('open',1,undefined,{dailyLimit:0}),{code:C.INVALID});
 const changed=(await a.setPage('open',1,await a.staff('admin'),{dailyLimit:5,newAddress:true})).page;
 assert.notEqual(changed.slug,slug);
 assert.deepEqual([changed.dailyLimit,changed.version],[5,2]);
 assert.deepEqual((await a.list()).page,changed);
 assert.equal(await repository.publicPage(slug),null);
 await assert.rejects(apply(),missing,'the old address has stopped working');
 assert.equal((await repository.publicPage(changed.slug)).tenantId,a.tenantId);
 assert.equal((await a.setPage('closed',2)).page.dailyLimit,5,'turning it off keeps the limit');
 const [{n}]=await admin("SELECT count(*)::int n FROM wimblo_platform.sensitive_audit WHERE action='volunteer.application_page_address_replaced'");
 assert.equal(n,1);
});

test('newer applications are reached past the first fifty',async t=>{
 const {charity}=await setup(t),a=await charity(),{apply}=await a.open();
 for(let n=0;n<51;n++)await apply({firstName:'P'+n,email:`p${n}@example.invalid`});
 const first=await a.list(),next=await a.list(undefined,{offset:'50'});
 assert.deepEqual([first.applications.length,first.more,next.applications.length,next.more],[50,true,1,false]);
 assert.equal(next.applications[0].firstName,'P50');
 await assert.rejects(async()=>a.list(undefined,{offset:'-1'}),{code:C.INVALID});
 await assert.rejects(async()=>a.list(undefined,{other:'1'}),{code:C.INVALID});
});

test('a new record is not made over a taken email, and a taken phone is left off and said so',async t=>{
 const {charity,admin}=await setup(t),a=await charity(),{apply}=await a.open();
 const holder=await a.person('Holder');
 await a.q("INSERT INTO contact_points(tenant_id,contact_id,party_id,type,normalized_value,display_value,status) VALUES($1,$2,$3,'email',$4,$4,'retired')",[a.tenantId,randomUUID(),holder,'ada@example.invalid']);
 await a.q("INSERT INTO contact_points(tenant_id,contact_id,party_id,type,normalized_value,display_value) VALUES($1,$2,$3,'phone','07009001234','0700 900 1234')",[a.tenantId,randomUUID(),holder]);
 await apply({phone:'0700 900 1234'});
 const [application]=await a.waiting();
 assert.deepEqual(application.matches,[],'a retired address offers no one');
 const before=await a.count('parties');
 await assert.rejects(a.approve(application.applicationId,{createRecord:true}),told(/email address/));
 assert.equal(await a.count('parties'),before);
 assert.equal((await a.rows())[0].status,'new');
 await apply({email:'free@example.invalid',phone:'0700 900 1234'});
 const next=(await a.waiting())[1];
 const result=await a.approve(next.applicationId,{createRecord:true});
 assert.equal(result.phoneSkipped,true);
 assert.deepEqual(await admin('SELECT type,normalized_value FROM contact_points WHERE party_id=$1',[result.partyId]),[{type:'email',normalized_value:'free@example.invalid'}]);
 await assert.rejects(a.approve(next.applicationId,{createRecord:true}),told(/already decided/));
});

test('linking adds the email and phone the record lacks, and staff keep seeing what was sent',async t=>{
 const {charity,admin}=await setup(t),a=await charity(),{apply}=await a.open();
 const bare=await a.person('Bare'),full=await a.person('Full');
 await a.q("INSERT INTO contact_points(tenant_id,contact_id,party_id,type,normalized_value,display_value,is_primary) VALUES($1,$2,$3,'email','kept@example.invalid','kept@example.invalid',true)",[a.tenantId,randomUUID(),full]);
 const contacts=party=>admin('SELECT type,normalized_value,is_primary FROM contact_points WHERE party_id=$1 ORDER BY type,normalized_value',[party]);
 await apply({phone:'0700 900 111',message:'Mornings.'});
 await apply({email:'two@example.invalid',phone:'0700 900 111'});
 const [one,two]=await a.waiting();
 await a.approve(one.applicationId,{partyId:bare});
 assert.deepEqual(await contacts(bare),[{type:'email',normalized_value:'ada@example.invalid',is_primary:true},{type:'phone',normalized_value:'0700900111',is_primary:true}]);
 await a.approve(two.applicationId,{partyId:full});
 assert.deepEqual(await contacts(full),[{type:'email',normalized_value:'kept@example.invalid',is_primary:true}],'their own email stays; the taken phone is not added');
 const sent=(await a.list()).approved.find(x=>x.applicationId===one.applicationId);
 assert.deepEqual([sent.email,sent.phone,sent.message,sent.name],['ada@example.invalid','0700 900 111','Mornings.','Ada Okafor']);
});

test('an import that created a person with an approved application cannot be reversed',async t=>{
 const {charity}=await setup(t),a=await charity(),{apply}=await a.open();
 const partyId=await a.person('Imported');
 // The import's own record of that person.
 const batchId=randomUUID(),hash='a'.repeat(64);
 await a.q(`INSERT INTO crm_import_batches(tenant_id,batch_id,idempotency_key,source_system,entity_type,source_sha256,mapping_sha256,preview_sha256,byte_count,row_count,valid_count,invalid_count,inserted_count,actor_identity_id,expires_at)
  VALUES($1,$2,'k','test','people',$3,$3,$3,1,1,1,0,1,$4,now()+interval '1 day')`,[a.tenantId,batchId,hash,a.identityId]);
 await a.q(`INSERT INTO crm_import_source_mappings(tenant_id,source_system,entity_type,external_key,target_subject_id,source_row_hash,target_version,last_batch_id)
  VALUES($1,'test','people','1',$2,$3,1,$4)`,[a.tenantId,partyId,hash,batchId]);
 const reversible=()=>a.q('SELECT public.wimblo_crm_import_assert_party_reversible($1,$2)',[a.tenantId,partyId]);
 await reversible();
 // Their address is already on another record, so linking adds nothing that would hold the import on its own.
 await a.q("INSERT INTO contact_points(tenant_id,contact_id,party_id,type,normalized_value,display_value) VALUES($1,$2,$3,'email','ada@example.invalid','ada@example.invalid')",[a.tenantId,randomUUID(),await a.person('Other')]);
 await apply();
 const [application]=await a.waiting();
 await a.approve(application.applicationId,{partyId});
 await assert.rejects(reversible(),/dependent records/);
});

test('an owner or administrator removes what an approved applicant sent',async t=>{
 const {charity,admin}=await setup(t),a=await charity(),{apply}=await a.open(),staff=await a.staff('staff');
 await apply({phone:'0700 900 222',message:'secret words'});
 await apply({email:'two@example.invalid'});
 const [application,waiting]=await a.waiting();
 const {partyId}=await a.approve(application.applicationId,{createRecord:true});
 await assert.rejects(async()=>a.removeDetails(application.applicationId,staff),isolated);
 await assert.rejects(a.tx(async s=>{
  await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[staff.identityId]);
  await s.query('UPDATE volunteer_applications SET first_name=NULL,last_name=NULL,email=NULL,phone=NULL,message=NULL WHERE application_id=$1',[application.applicationId]);
 }),'the database refuses staff too');
 await assert.rejects(a.removeDetails(waiting.applicationId),told(/approved/));
 await a.removeDetails(application.applicationId,await a.staff('admin'));
 const row=(await a.rows()).find(x=>x.application_id===application.applicationId);
 assert.deepEqual([row.status,row.party_id,row.first_name,row.last_name,row.email,row.phone,row.message],['approved',partyId,null,null,null,null,null]);
 const [shown]=(await a.list()).approved;
 assert.deepEqual([shown.name,shown.email,shown.detailsRemoved],['Ada Okafor',null,true]);
 await assert.rejects(a.removeDetails(application.applicationId),told(/already/));
 const audit=await admin("SELECT * FROM wimblo_platform.sensitive_audit WHERE action='volunteer.application_details_removed'");
 assert.equal(audit.length,1);
 assert.doesNotMatch(JSON.stringify(audit),/secret words|ada@example|Okafor|900 222|900222/i);
});
