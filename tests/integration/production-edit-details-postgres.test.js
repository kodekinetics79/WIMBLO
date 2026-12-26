import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createPostgresRepository,createTenantBackup,restoreTenantBackup,verifyRestore,applyMigrations,applicationRoleGrants,controlPlaneRoleGrants,createPostgresPool,PERSISTENCE_CODES} from '../../server/persistence/index.js';
import {createControlRepository} from '../../server/production/controlRepository.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createSensitiveAuditService} from '../../server/production/sensitiveAuditService.js';
import {createCrmImportService} from '../../server/production/crmImportService.js';
import {createCrmRepository} from '../../server/production/crmRepository.js';
import {createMarketingService} from '../../server/production/marketingService.js';
import {createContactPermissionService} from '../../server/production/contactPermissionService.js';
import {runWithAuditSession} from '../../server/production/auditContext.js';

const BASE_URL=process.env.WIMBLO_FOUNDATION_VERIFY_PG_URL||'postgres://wimblo_admin:wimblo-foundation@127.0.0.1:57733/wimblo_foundation';
const ident=value=>{assert.match(value,/^[a-z_][a-z0-9_]{0,62}$/);return '"'+value+'"';};
const dbUrl=(database,user,password)=>{const url=new URL(BASE_URL);url.pathname='/'+database;if(user)url.username=user;if(password)url.password=password;return url.toString();};
const {CONFLICT,INVALID,NOT_FOUND}=PERSISTENCE_CODES;
const reason='Checked with the person by phone';
const refusal=(expected,code=CONFLICT)=>error=>{assert.equal(error.code,code,error.message);if(expected)assert.match(error.detail?.refusal??error.message,expected);return true;};

async function fixture(t){
 const parsed=new URL(BASE_URL);assert.equal(parsed.port,'57733');assert.equal(parsed.hostname,'127.0.0.1');assert.ok(['postgres:','postgresql:'].includes(parsed.protocol));assert.equal(parsed.search,'');
 const stamp=`${process.pid}_${Date.now().toString(36)}_${randomUUID().slice(0,8)}`.toLowerCase(),
 db='wimblo_ed_'+stamp,tenantRole='wimblo_ed_t_'+stamp,controlRole='wimblo_ed_c_'+stamp,password='local-edit-only';
 const admin=createPostgresPool({connectionString:BASE_URL,acquireAttempts:1,connectionTimeoutMs:3000}),pools=[];
 t.after(async()=>{
  for(const pool of pools.reverse())await pool.end().catch(()=>{});
  try{await admin.withAdminSession(async session=>{
   await session.query('DROP DATABASE IF EXISTS '+ident(db)+' WITH (FORCE)');await session.query('DROP ROLE IF EXISTS '+ident(tenantRole));await session.query('DROP ROLE IF EXISTS '+ident(controlRole));
  });}finally{await admin.end();}
 });
 await admin.withAdminSession(async session=>{
  await session.query("CREATE ROLE "+ident(tenantRole)+" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '"+password+"'");
  await session.query("CREATE ROLE "+ident(controlRole)+" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '"+password+"'");
  await session.query('CREATE DATABASE '+ident(db));
 });
 const owner=createPostgresPool({connectionString:dbUrl(db),max:2}),tenantPool=createPostgresPool({connectionString:dbUrl(db,tenantRole,password),max:6}),controlPool=createPostgresPool({connectionString:dbUrl(db,controlRole,password),max:3});pools.push(owner,tenantPool,controlPool);
 await owner.withAdminSession(async session=>{
  await applyMigrations(session);for(const sql of applicationRoleGrants(tenantRole))await session.query(sql);for(const sql of controlPlaneRoleGrants(controlRole))await session.query(sql);
  // Merge is switched off for the runtime role; tests grant it as the existing merge tests do.
  await session.query('GRANT EXECUTE ON FUNCTION public.wimblo_crm_merge_review_v2(uuid,uuid),public.wimblo_crm_merge_commit_v2(uuid,jsonb,text,text,text,text) TO '+ident(tenantRole));
 });
 const clock=()=>new Date('2026-11-11T12:00:00.000Z');
 const control=createControlRepository({pool:controlPool,clock}),modules=createModuleService({tenantPool,clock});
 const auditService=createSensitiveAuditService({tenantPool,clock});
 const repository=createCrmRepository({tenantPool,auditService,clock});
 const imports=createCrmImportService({tenantPool,moduleService:modules,auditService,clock,reconciliationSecret:'real-pg-edit-details-integration-secret'});
 const marketing=createMarketingService({tenantPool,moduleService:modules,auditService,clock});
 const permissions=createContactPermissionService({tenantPool,moduleService:modules,auditService,clock,controlRepository:control});
 async function world(){
  const tenantId=randomUUID(),identityId=randomUUID(),membershipId=randomUUID();
  await owner.withAdminSession(s=>s.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Edit details test','north-america','us-east-1','us-east-1')",[tenantId]));
  await control.createIdentity({identityId,email:identityId+'@example.invalid',displayName:'Synthetic editor',passwordHash:'synthetic-adaptive-hash'});
  const membership=await control.createMembership({membershipId,tenantId,identityId,role:'owner'});
  const auth={tenantId,identityId,tenant:{tenantId,status:'active'},membership};
  for(const code of ['core','marketing'])await modules.enable({tenantId,code,expectedVersion:0,reason:'Synthetic edit details integration',actorIdentityId:identityId});
  const w={control,tenantId,identityId,auth,input:{tenantId,actorIdentityId:identityId,actorRole:'owner'}};
  w.run=fn=>runWithAuditSession(auth,fn);
  w.person=(extra={})=>w.run(()=>repository.createPerson({...w.input,displayName:'Ada Local',firstName:'Ada',lastName:'Local',...extra}));
  w.organization=()=>w.run(()=>repository.createOrganization({...w.input,displayName:'Org Local',legalName:'Org Local Inc',domain:'org.invalid',industry:'Charity'}));
  w.contact=(partyId,value=`${randomUUID()}@example.invalid`,extra={})=>w.run(()=>repository.createContact({...w.input,partyId,type:'email',value,...extra}));
  w.details=(partyId,expectedVersion,changes,extra={})=>w.run(()=>repository.updateDetails({...w.input,partyId,expectedVersion,reason,changes,...extra}));
  w.change=(contactId,expectedVersion,action,value,extra={})=>w.run(()=>repository.updateContact({...w.input,contactId,expectedVersion,reason,action,...(value===undefined?{}:{value}),...extra}));
  w.q=(sql,values=[])=>tenantPool.withTransaction(tenantId,async s=>{await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[identityId]);return (await s.query(sql,values)).rows;});
  w.rows=(table,id,column='party_id')=>owner.withAdminSession(async s=>(await s.query(`SELECT * FROM ${table} WHERE tenant_id=$1 AND ${column}=$2`,[tenantId,id])).rows);
  w.history=()=>owner.withAdminSession(async s=>JSON.stringify([
   (await s.query("SELECT * FROM party_events WHERE tenant_id=$1 AND action IN ('party.details_corrected','contact.corrected','contact.updated')",[tenantId])).rows,
   (await s.query("SELECT * FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1 AND action IN ('access.party.details_corrected','access.contact.corrected','access.contact.updated')",[tenantId])).rows]));
  w.permission=contactId=>w.run(async()=>(await marketing.list({auth})).contacts.find(c=>c.contactId===contactId));
  w.decide=async(contactId,action)=>{const c=await w.permission(contactId);return w.run(()=>marketing.decide({auth,contactId,body:{requestId:randomUUID(),expectedVersion:c.version,contactVersion:c.contactVersion,partyVersion:c.partyVersion,action,reason:'Local synthetic evidence'}}));};
  // A yes recorded on a phone or address, which only contact permissions can hold.
  w.agree=async(partyId,contactId)=>{const [party]=await w.rows('parties',partyId);return w.run(()=>permissions.decide({auth,contactId,body:{requestId:randomUUID(),expectedVersion:0,contactVersion:1,partyVersion:party.version,action:'grant',reason:'Local synthetic evidence'}}));};
  w.merge=async(source,target)=>{const [{r}]=await w.q('SELECT public.wimblo_crm_merge_review_v2($1,$2) r',[source,target]);return ()=>w.q('SELECT public.wimblo_crm_merge_commit_v2($1,$2::jsonb,$3,$4,$5,$5)',[randomUUID(),JSON.stringify(r),'Both records are one person',randomUUID(),'a'.repeat(64)]);};
  return w;
 }
 return {owner,tenantPool,repository,imports,world};
}

test('staff correction of saved details and contacts on PostgreSQL',{timeout:600000},async t=>{
 const f=await fixture(t);

 await t.test('every person field can be corrected, partly changed and cleared',async()=>{
  const w=await f.world(),p=await w.person({birthDate:'1990-05-04'});
  assert.equal((await f.repository.getParty(w.tenantId,p.partyId)).person.birthDate,'1990-05-04','a calendar date stays a calendar date');
  const full=await w.details(p.partyId,1,{firstName:'Grace',middleName:'B',lastName:'Hopper',preferredName:'Amazing',birthDate:'1906-12-09',deceased:true});
  assert.equal(full.version,2);assert.equal(full.displayName,'Ada Local','the list name has its own tick box');
  assert.deepEqual(full.person,{firstName:'Grace',middleName:'B',lastName:'Hopper',preferredName:'Amazing',birthDate:'1906-12-09',isDeceased:true});
  const partial=await w.details(p.partyId,2,{middleName:null},{displayName:'Grace Hopper'});
  assert.equal(partial.displayName,'Grace Hopper');assert.equal(partial.person.middleName,null);assert.equal(partial.person.preferredName,'Amazing');assert.equal(partial.person.birthDate,'1906-12-09');
  const cleared=await w.details(p.partyId,3,{preferredName:null,birthDate:null,deceased:false});
  assert.deepEqual(cleared.person,{firstName:'Grace',middleName:null,lastName:'Hopper',preferredName:null,birthDate:null,isDeceased:false});
  const events=(await w.rows('party_events',p.partyId,'target_id')).filter(e=>e.action==='party.details_corrected').sort((a,b)=>a.details.toVersion-b.details.toVersion);
  assert.deepEqual(events.map(e=>e.details),[
   {changedFields:['birthDate','deceased','firstName','lastName','middleName','preferredName'],reason,toVersion:2},
   {changedFields:['displayName','middleName'],reason,toVersion:3},
   {changedFields:['birthDate','deceased','preferredName'],reason,toVersion:4}]);
 });

 await t.test('organization fields can be corrected and cleared',async()=>{
  const w=await f.world(),o=await w.organization();
  const saved=await w.details(o.partyId,1,{legalName:'Org Renamed Ltd',domain:null,industry:'Arts'});
  assert.equal(saved.organization.legalName,'Org Renamed Ltd');assert.equal(saved.organization.domain,null);assert.equal(saved.organization.industry,'Arts');assert.equal(saved.version,2);
 });

 await t.test('wrong or unknown fields, bad values, no change and short reasons are refused without a write',async()=>{
  const w=await f.world(),p=await w.person(),o=await w.organization();
  for(const [id,changes] of [[p.partyId,{legalName:'X'}],[o.partyId,{firstName:'X'}],[p.partyId,{partyType:'organization'}],[p.partyId,{}],
   [p.partyId,{firstName:''}],[p.partyId,{firstName:null}],[p.partyId,{firstName:'x'.repeat(121)}],[p.partyId,{lastName:'x'.repeat(161)}],[p.partyId,{middleName:'x'.repeat(121)}],
   [p.partyId,{preferredName:'x'.repeat(161)}],[p.partyId,{birthDate:'2026-02-30'}],[p.partyId,{birthDate:'2026-11-12'}],[p.partyId,{deceased:'yes'}],
   [o.partyId,{legalName:'x'.repeat(241)}],[o.partyId,{domain:'x'.repeat(254)}],[o.partyId,{industry:'x'.repeat(121)}]])
   await assert.rejects(w.details(id,1,changes),refusal(null,INVALID),JSON.stringify(changes));
  await assert.rejects(w.details(p.partyId,1,{firstName:'Ada'}),refusal(/Nothing changed/,INVALID));
  await assert.rejects(w.details(p.partyId,1,{firstName:'Zed'},{reason:'too short'}),refusal(null,INVALID));
  for(const id of [p.partyId,o.partyId])assert.equal((await w.rows('parties',id))[0].version,1);
 });

 await t.test('a stale version, a merged record and a reversed import are refused',async()=>{
  const w=await f.world(),p=await w.person();
  await w.details(p.partyId,1,{firstName:'Bee'});
  await assert.rejects(w.details(p.partyId,1,{firstName:'Cee'}),refusal(/Someone changed this record/));
  const source=await w.person(),sourceContact=await w.contact(source.partyId),target=await w.person();
  await (await w.merge(source.partyId,target.partyId))();
  const merged=error=>{refusal(/merged into another one/)(error);assert.equal(error.detail.survivorPartyId,target.partyId);return true;};
  await assert.rejects(w.details(source.partyId,2,{firstName:'Cee'}),merged);
  await assert.rejects(w.change(sourceContact.contactId,1,'retire'),error=>error.code===CONFLICT||error.code===NOT_FOUND);
  const actor={...w.input,auditSession:w.auth};
  const commit=async(entityType,csv)=>{
   const input={...actor,entityType,csv,sourceSystem:'edit-fixture',idempotencyKey:randomUUID()},preview=await f.imports.previewEntity(input);
   return f.imports.commitEntity({...input,batchId:preview.batchId,expectedVersion:preview.version,expectedSourceSha256:preview.sourceSha256});
  };
  const people=await commit('people','external_key,display_name,first_name,last_name\nKay,Kay Local,Kay,Local\n');
  const contacts=await commit('contacts','external_key,party_type,party_external_key,type,value\nkay1,people,Kay,email,kay@example.invalid\n');
  const [{party_id,contact_id}]=await w.q("SELECT party_id,contact_id FROM contact_points WHERE tenant_id=$1 AND normalized_value='kay@example.invalid'",[w.tenantId]);
  const reviewed=await f.imports.reviewReversal({...actor,batchId:contacts.batchId});
  await f.imports.reverseImport({...actor,batchId:contacts.batchId,idempotencyKey:randomUUID(),reviewedToken:reviewed.reviewedToken,reason:'Duplicate synthetic import'});
  for(const [action,value] of [['restore'],['correct','other@example.invalid'],['retire'],['make_primary']])
   await assert.rejects(w.change(contact_id,2,action,value),refusal(/import/i),action);
  assert.ok(people.batchId&&party_id);
  const solo=await commit('people','external_key,display_name,first_name,last_name\nLou,Lou Local,Lou,Local\n');
  const [{party_id:lou}]=await w.q("SELECT party_id FROM parties WHERE tenant_id=$1 AND display_name='Lou Local'",[w.tenantId]);
  const review=await f.imports.reviewReversal({...actor,batchId:solo.batchId});
  await f.imports.reverseImport({...actor,batchId:solo.batchId,idempotencyKey:randomUUID(),reviewedToken:review.reviewedToken,reason:'Duplicate synthetic import'});
  await assert.rejects(w.details(lou,2,{firstName:'Cee'}),refusal(/reversed import/));
  await assert.rejects(w.contact(lou),error=>error.code!==undefined);
 });

 await t.test('import reversal of a corrected person is still refused, and a later import follows its own rules',async()=>{
  const w=await f.world(),actor={...w.input,auditSession:w.auth};
  const input={...actor,entityType:'people',csv:'external_key,display_name,first_name,last_name\nMo,Mo Local,Mo,Local\n',sourceSystem:'edit-fixture',idempotencyKey:randomUUID()};
  const preview=await f.imports.previewEntity(input),batch=await f.imports.commitEntity({...input,batchId:preview.batchId,expectedVersion:preview.version,expectedSourceSha256:preview.sourceSha256});
  const [{party_id}]=await w.q('SELECT party_id FROM parties WHERE tenant_id=$1',[w.tenantId]);
  await w.details(party_id,1,{firstName:'Morgan'});
  await assert.rejects(f.imports.reviewReversal({...actor,batchId:batch.batchId}),/not eligible for reversal/);
  // The import mapping still expects version 1, so the same key is held for review instead of overwriting the correction.
  await assert.rejects(f.imports.previewEntity({...input,csv:input.csv.replace('Mo,Local\n','Moe,Local\n'),idempotencyKey:randomUUID()}),{status:409});
  assert.equal((await w.rows('people',party_id))[0].first_name,'Morgan');
 });

 await t.test('contacts can be corrected, made main, retired and used again, each advancing the version',async()=>{
  const w=await f.world(),p=await w.person();
  const first=await w.contact(p.partyId,'one@example.invalid',{isPrimary:true,verifiedAt:'2026-01-01T00:00:00Z'}),second=await w.contact(p.partyId,'two@example.invalid');
  const corrected=(await w.change(first.contactId,1,'correct','  One.New@Example.invalid ')).contact;
  assert.equal(corrected.version,2);assert.equal(corrected.normalizedValue,'one.new@example.invalid');assert.equal(corrected.displayValue,'One.New@Example.invalid');assert.equal(corrected.verifiedAt,null);assert.equal(corrected.isPrimary,true);
  await assert.rejects(w.change(first.contactId,1,'retire'),refusal(/Someone changed this record/));
  const main=(await w.change(second.contactId,1,'make_primary')).contact;assert.equal(main.isPrimary,true);assert.equal(main.version,2);
  const [demoted]=await w.rows('contact_points',first.contactId,'contact_id');assert.equal(demoted.is_primary,false);assert.equal(demoted.version,3);
  await assert.rejects(w.change(second.contactId,2,'make_primary'),refusal(/Nothing changed/,INVALID));
  const retired=(await w.change(second.contactId,2,'retire')).contact;assert.equal(retired.status,'retired');assert.equal(retired.isPrimary,false);assert.equal(retired.version,3);
  await assert.rejects(w.change(second.contactId,3,'retire'),refusal(/Nothing changed/,INVALID));
  await assert.rejects(w.change(second.contactId,3,'correct','three@example.invalid'),refusal(/retired/i));
  await assert.rejects(w.change(second.contactId,3,'make_primary'),refusal(/retired/i));
  const restored=(await w.change(second.contactId,3,'restore')).contact;assert.equal(restored.status,'active');assert.equal(restored.isPrimary,false);assert.equal(restored.version,4);
  await assert.rejects(w.change(second.contactId,4,'restore'),refusal(/Nothing changed/,INVALID));
  const [after]=await w.rows('contact_points',first.contactId,'contact_id');assert.equal(after.is_primary,false,'nothing is promoted by accident');
  await assert.rejects(w.change(first.contactId,3,'correct','One.New@Example.invalid'),refusal(/Nothing changed/,INVALID));
  for(const [action,value] of [['correct',undefined],['correct',''],['correct','x'.repeat(501)],['correct','x'.repeat(321)],['retire','x@example.invalid'],['delete']])
   await assert.rejects(w.change(first.contactId,3,action,value),refusal(null,INVALID),action+' '+String(value).length);
  const events=(await w.rows('party_events',second.contactId,'target_id')).filter(e=>e.action==='contact.corrected').sort((a,b)=>a.details.toVersion-b.details.toVersion);
  assert.deepEqual(events.map(e=>e.details),[{type:'email',action:'make_primary',reason,toVersion:2},{type:'email',action:'retire',reason,toVersion:3},{type:'email',action:'restore',reason,toVersion:4}]);
 });

 await t.test('a taken value is refused without naming the other record, and a freed value can be added again with no answer',async()=>{
  const w=await f.world(),p=await w.person(),q=await w.person({displayName:'Private Person'});
  await w.contact(q.partyId,'taken@example.invalid');
  const mine=await w.contact(p.partyId,'mine@example.invalid');await w.contact(p.partyId,'also@example.invalid');
  await assert.rejects(w.change(mine.contactId,1,'correct','TAKEN@example.invalid'),error=>{
   refusal(/This email is already on another record\./)(error);assert.doesNotMatch(JSON.stringify(error.detail),/Private Person|taken@/);assert.ok(!JSON.stringify(error.detail).includes(q.partyId));return true;});
  await assert.rejects(w.change(mine.contactId,1,'correct','also@example.invalid'),refusal(/already saved on this record/));
  await w.decide(mine.contactId,'grant').catch(()=>{});
  await w.change(mine.contactId,1,'correct','moved@example.invalid');
  const again=await w.contact(p.partyId,'mine@example.invalid');assert.equal((await w.permission(again.contactId)).consent,'unknown');
 });

 await t.test('a yes stops counting after correct, main change or retire; a no stays',async()=>{
  const w=await f.world();
  const yes=async(isPrimary=true)=>{const p=await w.person(),c=await w.contact(p.partyId,`${randomUUID()}@example.invalid`,{isPrimary});await w.decide(c.contactId,'grant');return {p,c};};
  const corrected=await yes();assert.equal((await w.permission(corrected.c.contactId)).eligible,true);
  const result=await w.change(corrected.c.contactId,1,'correct',`${randomUUID()}@example.invalid`);
  assert.equal(result.consentWasGiven,true);assert.equal((await w.permission(corrected.c.contactId)).consent,'unknown');assert.equal((await w.permission(corrected.c.contactId)).eligible,false);
  const demoted=await yes(),other=await w.contact(demoted.p.partyId);
  await w.change(other.contactId,1,'make_primary');
  assert.equal((await w.permission(demoted.c.contactId)).consent,'unknown');assert.equal((await w.permission(demoted.c.contactId)).eligible,false);
  const retired=await yes();await w.change(retired.c.contactId,1,'retire');
  assert.equal((await w.permission(retired.c.contactId)).eligible,false);
  await w.change(retired.c.contactId,2,'restore');assert.equal((await w.permission(retired.c.contactId)).consent,'unknown');
  for(const action of ['correct','make_primary','retire']){
   const p=await w.person(),c=await w.contact(p.partyId,`${randomUUID()}@example.invalid`,{isPrimary:action!=='make_primary'});
   await w.decide(c.contactId,'withdraw');
   const done=await w.change(c.contactId,1,action,action==='correct'?`${randomUUID()}@example.invalid`:undefined);
   assert.equal(done.consentWasGiven,false);assert.equal((await w.permission(c.contactId)).consent,'withdrawn',action+' '+p.partyId);
  }
 });

 await t.test('a yes that lapses with a corrected phone or address is reported too',async()=>{
  const w=await f.world();
  for(const [type,value,next] of [['phone','+1 555 010 0100','+1 555 010 0111'],['address','1 High Street','2 Low Road']]){
   const p=await w.person(),c=await w.contact(p.partyId,value,{type});
   await w.agree(p.partyId,c.contactId);
   assert.equal((await w.change(c.contactId,1,'correct',next)).consentWasGiven,true,type);
   assert.equal((await w.change(c.contactId,2,'correct',value)).consentWasGiven,false,`${type}: that yes had already ended`);
  }
 });

 await t.test('correcting an invalid contact makes it usable without breaking the one-main rule or reviving a yes',async()=>{
  const w=await f.world();
  const invalidate=id=>w.q("UPDATE contact_points SET status='invalid',version=version+1 WHERE tenant_id=$1 AND contact_id=$2",[w.tenantId,id]);
  const row=async id=>(await w.rows('contact_points',id,'contact_id'))[0];
  const fresh=()=>`${randomUUID()}@example.invalid`;
  const seed=async(isPrimary,decision)=>{const p=await w.person(),c=await w.contact(p.partyId,fresh(),{isPrimary});if(decision)await w.decide(c.contactId,decision);await invalidate(c.contactId);return {p,c};};

  const plain=await seed(false),usable=(await w.change(plain.c.contactId,2,'correct',fresh())).contact;
  assert.equal(usable.status,'active');assert.equal(usable.isPrimary,false,'a non-main contact stays non-main');

  const alone=await seed(true,'grant'),kept=await w.change(alone.c.contactId,2,'correct',fresh());
  assert.equal(kept.contact.status,'active');assert.equal(kept.contact.isPrimary,true,'with no other active main it stays main');
  assert.equal(kept.consentWasGiven,false,'marking it invalid had already ended that yes');const after=await w.permission(alone.c.contactId);assert.equal(after.consent,'unknown');assert.equal(after.eligible,false);

  const crowded=await seed(true),other=await w.contact(crowded.p.partyId,fresh(),{isPrimary:true});
  const yielded=(await w.change(crowded.c.contactId,2,'correct',fresh())).contact;
  assert.equal(yielded.status,'active');assert.equal(yielded.isPrimary,false,'the main contact in use stays main');
  const main=await row(other.contactId);assert.equal(main.is_primary,true);assert.equal(main.version,1,'the other contact is not touched');

  const refused=await seed(true,'withdraw');await w.change(refused.c.contactId,2,'correct',fresh());
  assert.equal((await w.permission(refused.c.contactId)).consent,'withdrawn');

  const phone=await w.person(),number=await w.contact(phone.partyId,'+1 555 0100',{type:'phone'});await invalidate(number.contactId);
  await assert.rejects(w.change(number.contactId,2,'correct','+1 555 0100'),refusal(/Nothing changed/,INVALID));
  assert.equal((await row(number.contactId)).status,'invalid','an unchanged value stays marked');
 });

 await t.test('a suspended member can correct nothing',async()=>{
  const w=await f.world(),p=await w.person(),c=await w.contact(p.partyId),staffId=randomUUID(),membershipId=randomUUID();
  await w.control.createIdentity({identityId:staffId,email:staffId+'@example.invalid',displayName:'Suspended editor',passwordHash:'synthetic-adaptive-hash'});
  const membership=await w.control.createMembership({membershipId,tenantId:w.tenantId,identityId:staffId,role:'staff'});
  await w.control.changeMembership({membershipId,status:'suspended',expectedVersion:membership.version});
  const as={actorIdentityId:staffId,actorRole:'staff'},auth={tenantId:w.tenantId,identityId:staffId,tenant:{tenantId:w.tenantId,status:'active'},membership};
  const refused=error=>error.code===PERSISTENCE_CODES.ISOLATION;
  await assert.rejects(runWithAuditSession(auth,()=>f.repository.updateDetails({...w.input,...as,partyId:p.partyId,expectedVersion:1,reason,changes:{firstName:'Zed'}})),refused);
  await assert.rejects(runWithAuditSession(auth,()=>f.repository.updateContact({...w.input,...as,contactId:c.contactId,expectedVersion:1,reason,action:'retire'})),refused);
  assert.equal((await w.rows('parties',p.partyId))[0].version,1);assert.equal((await w.rows('contact_points',c.contactId,'contact_id'))[0].version,1);
 });

 await t.test('create and list return the birth date as a calendar date',async()=>{
  const w=await f.world(),p=await w.person({birthDate:'1990-05-04'});
  assert.equal(p.person.birthDate,'1990-05-04');
  assert.equal((await f.repository.listParties(w.tenantId,{type:'person'}))[0].person.birthDate,'1990-05-04');
 });

 await t.test('an invalid contact needs a different value, not a change of letter case',async()=>{
  const w=await f.world(),p=await w.person(),c=await w.contact(p.partyId,'bounced@example.invalid');
  await w.q("UPDATE contact_points SET status='invalid',version=version+1 WHERE tenant_id=$1 AND contact_id=$2",[w.tenantId,c.contactId]);
  await assert.rejects(w.change(c.contactId,2,'correct','Bounced@Example.invalid'),refusal(/marked invalid\. Enter a different value/));
  const [row]=await w.rows('contact_points',c.contactId,'contact_id');assert.equal(row.status,'invalid');assert.equal(row.version,2);
 });

 await t.test('undoing "This person has died" lets the earlier yes count again, because the mark was a mistake',async()=>{
  const w=await f.world(),p=await w.person(),c=await w.contact(p.partyId,'living@example.invalid',{isPrimary:true});
  await w.decide(c.contactId,'grant');assert.equal((await w.permission(c.contactId)).eligible,true);
  await w.details(p.partyId,1,{deceased:true});assert.notEqual((await w.permission(c.contactId))?.eligible,true);
  await w.details(p.partyId,2,{deceased:false});const back=await w.permission(c.contactId);assert.equal(back.consent,'granted');assert.equal(back.eligible,true);
 });

 await t.test('history and its audit mirror carry no old or new value',async()=>{
  const w=await f.world(),p=await w.person({firstName:'MARKEROLD',birthDate:'1911-11-11'}),o=await w.organization();
  const c=await w.contact(p.partyId,'markerold@example.invalid',{isPrimary:true}),d=await w.contact(p.partyId,'markertwo@example.invalid');
  await w.details(p.partyId,1,{firstName:'MARKERNEW',birthDate:'1922-02-02',preferredName:'MARKERPREF'},{displayName:'MARKERNAME'});
  await w.details(o.partyId,1,{legalName:'MARKERLEGAL',domain:'marker.invalid',industry:'MARKERWORK'});
  await w.change(c.contactId,1,'correct','markernew@example.invalid');
  await w.change(d.contactId,1,'make_primary');await w.change(d.contactId,2,'retire');await w.change(d.contactId,3,'restore');
  const stored=await w.history();
  assert.match(stored,/party\.details_corrected/);assert.match(stored,/contact\.corrected/);
  assert.doesNotMatch(stored,/marker|1911-11-11|1922-02-02/i);
 });

 await t.test('other tenant IDs are not found',async()=>{
  const w=await f.world(),other=await f.world(),p=await w.person(),c=await w.contact(p.partyId);
  await assert.rejects(other.details(p.partyId,1,{firstName:'X'}),refusal(null,NOT_FOUND));
  await assert.rejects(other.change(c.contactId,1,'retire'),refusal(null,NOT_FOUND));
  assert.equal((await w.rows('parties',p.partyId))[0].version,1);assert.equal((await w.rows('contact_points',c.contactId,'contact_id'))[0].version,1);
 });

 await t.test('two corrections at once have one winner',async()=>{
  const w=await f.world(),p=await w.person(),c=await w.contact(p.partyId);
  for(const pair of [()=>[w.details(p.partyId,1,{firstName:'One'}),w.details(p.partyId,1,{firstName:'Two'})],
   ()=>[w.change(c.contactId,1,'correct','a-race@example.invalid'),w.change(c.contactId,1,'correct','b-race@example.invalid')]]){
   const results=await Promise.allSettled(pair());
   assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
   assert.equal(results.find(r=>r.status==='rejected').reason.code,CONFLICT);
  }
 });

 await t.test('correction against merge ends with one consistent outcome and no deadlock',async()=>{
  const w=await f.world();
  for(const first of ['correction','merge']){
   const source=await w.person(),target=await w.person(),commit=await w.merge(source.partyId,target.partyId);
   const correct=()=>w.details(source.partyId,1,{firstName:'Raced'});
   const results=first==='correction'?await Promise.allSettled([correct(),commit()]):await Promise.allSettled([commit(),correct()]);
   assert.equal(results.filter(r=>r.status==='fulfilled').length,1,JSON.stringify(results.map(r=>r.reason?.message)));
   assert.equal(results.find(r=>r.status==='rejected').reason.code,CONFLICT);
  }
 });
});
