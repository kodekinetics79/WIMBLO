import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createCrmRepository,createCrmService} from '../server/production/crmService.js';
import {PersistenceError,PERSISTENCE_CODES} from '../server/persistence/index.js';

const now='2026-11-11T22:00:00.000Z';
const clock=()=>new Date(now);
const tenantId=randomUUID(),actorIdentityId=randomUUID();

function scriptedPool(responder){
  const calls=[];
  const session={async query(sql,values=[]){
    const text=String(sql).trim();
    calls.push({sql:text,values});
    if(['BEGIN','COMMIT','ROLLBACK'].includes(text))return {rows:[],rowCount:0};
    if(text.includes('/*subject:register*/')){
      const [registeredTenantId,subjectId,subjectType]=values;
      return {rows:[{tenant_id:registeredTenantId,subject_id:subjectId,subject_type:subjectType,party_id:subjectType==='party'?subjectId:null,lead_id:null,opportunity_id:null}],rowCount:1};
    }
    if(text.includes('/*membership:active*/'))return {rows:[{active:true}],rowCount:1};
    const response=responder(text,values,calls);
    if(!response)throw new Error(`Unexpected CRM query: ${text}`);
    return response;
  }};
  return {calls,pool:{
    async withTenantSession(tenant,fn){assert.equal(tenant,tenantId);return fn(session);},
    async withTransaction(tenant,fn){
      assert.equal(tenant,tenantId);
      await session.query('BEGIN');
      try{const result=await fn(session);await session.query('COMMIT');return result;}
      catch(error){await session.query('ROLLBACK');throw error;}
    }
  }};
}

const personRow=(partyId,version=1)=>({
  tenant_id:tenantId,party_id:partyId,party_type:'person',display_name:'Ada Lovelace',status:'active',version,
  first_name:'Ada',middle_name:null,last_name:'Lovelace',preferred_name:null,birth_date:'1985-12-10',is_deceased:false,
  created_at:now,updated_at:now
});

const organizationRow=(partyId,version=1)=>({
  tenant_id:tenantId,party_id:partyId,party_type:'organization',display_name:'Wimblo Test Systems',status:'active',version,
  legal_name:'Wimblo Test Systems LLC',domain:'wimblo.test',industry:'technology',employee_count:12,founded_on:'2020-01-02',
  created_at:now,updated_at:now
});

test('relationship lifecycle is versioned and retains trusted actor, prior state and reason',async()=>{
 const relationshipId=randomUUID(),fromPartyId=randomUUID(),toPartyId=randomUUID();
 let saved={tenant_id:tenantId,relationship_id:relationshipId,from_party_id:fromPartyId,to_party_id:toPartyId,type:'employee',status:'active',effective_from:'2026-01-01',effective_to:null,version:1,created_at:now,updated_at:now};
 const f=scriptedPool((sql,values)=>{
  if(sql.includes('relationship:lock'))return {rows:[{...saved}],rowCount:1};
  if(sql.includes('relationship:update')){assert.deepEqual(values.slice(0,3),[tenantId,relationshipId,saved.version]);saved={...saved,status:values[3],effective_to:values[4],version:saved.version+1};return {rows:[saved],rowCount:1};}
  if(sql.includes('party-event:insert'))return {rows:[],rowCount:1};
 });
 const repository=createCrmRepository({tenantPool:f.pool,clock}),base={tenantId,relationshipId,actorIdentityId,reason:'Confirmed employment ended'};
 const ended=await repository.updateRelationship({...base,status:'ended',effectiveTo:'2026-02-01',expectedVersion:1});
 assert.equal(ended.version,2);assert.equal(ended.status,'ended');assert.equal(ended.effectiveTo,'2026-02-01');
 await assert.rejects(()=>repository.updateRelationship({...base,status:'active',effectiveTo:null,expectedVersion:1}),/version|conflict/i);
 const reopened=await repository.updateRelationship({...base,status:'active',effectiveTo:null,expectedVersion:2,reason:'Confirmed employment resumed'});
 assert.equal(reopened.version,3);assert.equal(reopened.effectiveTo,null);
 const events=f.calls.filter(call=>call.sql.includes('party-event:insert'));
 assert.equal(events.length,2);
 for(const event of events){assert.ok(event.values.includes(actorIdentityId));assert.ok(event.values.includes('relationship.updated'));}
 const detail=JSON.parse(events[0].values.find(value=>typeof value==='string'&&value.startsWith('{')));
 assert.equal(detail.reason,base.reason);assert.equal(detail.fromStatus,'active');assert.equal(detail.toStatus,'ended');assert.equal(detail.fromVersion,1);assert.equal(detail.toVersion,2);
});

test('relationship changes refuse invalid calendar dates, forged merge states and missing reasons',async()=>{
 const f=scriptedPool(()=>{throw new Error('Validation must precede database access');}),repository=createCrmRepository({tenantPool:f.pool,clock});
 const base={tenantId,relationshipId:randomUUID(),actorIdentityId,expectedVersion:1,status:'ended',effectiveTo:'2026-02-01',reason:'Confirmed relationship ended'};
 for(const patch of [{effectiveTo:'2026-02-30'},{effectiveTo:null},{status:'merged'},{status:'active',effectiveTo:'2026-02-01'},{reason:'short'},{expectedVersion:0}])await assert.rejects(()=>repository.updateRelationship({...base,...patch}),error=>error instanceof PersistenceError&&error.code===PERSISTENCE_CODES.INVALID);
 for(const effectiveFrom of ['2026-02-30','2026-13-01'])await assert.rejects(()=>repository.createRelationship({tenantId,actorIdentityId,fromPartyId:randomUUID(),toPartyId:randomUUID(),type:'employee',effectiveFrom}),error=>error.code===PERSISTENCE_CODES.INVALID);
 assert.equal(f.calls.length,0);
});

test('repository creates one person party and its typed subtype in one transaction',async()=>{
  const partyId=randomUUID();
  const f=scriptedPool(sql=>sql.includes('INSERT INTO parties')?{rows:[personRow(partyId)],rowCount:1}:sql.includes('INSERT INTO people')?{rows:[{first_name:'Ada',middle_name:null,last_name:'Lovelace',preferred_name:null,birth_date:'1985-12-10',is_deceased:false}],rowCount:1}:{rows:[],rowCount:0});
  const repository=createCrmRepository({tenantPool:f.pool,clock});
  const created=await repository.createPerson({tenantId,partyId,displayName:' Ada Lovelace ',firstName:'Ada',lastName:'Lovelace',birthDate:'1985-12-10',actorIdentityId});
  assert.deepEqual(created,{
    tenantId,partyId,partyType:'person',displayName:'Ada Lovelace',status:'active',version:1,createdAt:now,updatedAt:now,
    person:{firstName:'Ada',middleName:null,lastName:'Lovelace',preferredName:null,birthDate:'1985-12-10',isDeceased:false}
  });
  assert.ok(f.calls.some(call=>call.sql.includes('/*party:insert*/ INSERT INTO parties')));
  assert.ok(f.calls.some(call=>call.sql.includes('/*person:insert*/ INSERT INTO people')));
  assert.ok(f.calls.some(call=>call.sql.includes('/*subject:register*/ INSERT INTO crm_subjects')));
  assert.ok(f.calls.some(call=>call.sql.includes('/*party-event:insert*/ INSERT INTO party_events')));
  assert.equal(f.calls.at(-1).sql,'COMMIT');
});

test('repository persists requested lifecycle status for new people and organizations',async()=>{
  const personId=randomUUID(),organizationId=randomUUID();
  const personFixture=scriptedPool(sql=>sql.includes('INSERT INTO parties')?{rows:[{...personRow(personId),status:'inactive'}],rowCount:1}:sql.includes('INSERT INTO people')?{rows:[{first_name:'Ada',middle_name:null,last_name:'Lovelace',preferred_name:null,birth_date:null,is_deceased:false}],rowCount:1}:{rows:[],rowCount:0});
  const personRepository=createCrmRepository({tenantPool:personFixture.pool,clock});
  const person=await personRepository.createPerson({tenantId,partyId:personId,displayName:'Ada',status:'inactive',firstName:'Ada',lastName:'Lovelace',actorIdentityId});
  const personInsert=personFixture.calls.find(call=>call.sql.includes('/*party:insert*/'));
  assert.equal(person.status,'inactive');
  assert.equal(personInsert.values[3],'inactive');

  const organizationFixture=scriptedPool(sql=>sql.includes('INSERT INTO parties')?{rows:[{...organizationRow(organizationId),status:'inactive'}],rowCount:1}:sql.includes('INSERT INTO organizations')?{rows:[{legal_name:'Wimblo Test Systems LLC',domain:null,industry:null,employee_count:null,founded_on:null}],rowCount:1}:{rows:[],rowCount:0});
  const organizationRepository=createCrmRepository({tenantPool:organizationFixture.pool,clock});
  const organization=await organizationRepository.createOrganization({tenantId,partyId:organizationId,displayName:'Wimblo',status:'inactive',legalName:'Wimblo Test Systems LLC',actorIdentityId});
  const organizationInsert=organizationFixture.calls.find(call=>call.sql.includes('/*party:insert*/'));
  assert.equal(organization.status,'inactive');
  assert.equal(organizationInsert.values[3],'inactive');
});

test('repository creates organization parties with exact organization attributes',async()=>{
  const partyId=randomUUID();
  const f=scriptedPool(sql=>sql.includes('INSERT INTO parties')?{rows:[organizationRow(partyId)],rowCount:1}:sql.includes('INSERT INTO organizations')?{rows:[{legal_name:'Wimblo Test Systems LLC',domain:'wimblo.test',industry:'technology',employee_count:12,founded_on:'2020-01-02'}],rowCount:1}:{rows:[],rowCount:0});
  const repository=createCrmRepository({tenantPool:f.pool,clock});
  const created=await repository.createOrganization({tenantId,partyId,displayName:'Wimblo Test Systems',legalName:'Wimblo Test Systems LLC',domain:'Wimblo.test',industry:'technology',employeeCount:12,foundedOn:'2020-01-02',actorIdentityId});
  assert.equal(created.partyType,'organization');
  assert.deepEqual(created.organization,{legalName:'Wimblo Test Systems LLC',domain:'wimblo.test',industry:'technology',employeeCount:12,foundedOn:'2020-01-02'});
  assert.ok(f.calls.some(call=>call.sql.includes('/*organization:insert*/ INSERT INTO organizations')));
});

test('repository normalizes contacts once and preserves their display value',async()=>{
  const partyId=randomUUID(),contactId=randomUUID();
  const f=scriptedPool(sql=>sql.includes('INSERT INTO contact_points')?{rows:[{
    tenant_id:tenantId,contact_id:contactId,party_id:partyId,type:'email',normalized_value:'ada@example.invalid',display_value:'Ada <ada@example.invalid>',status:'active',is_primary:true,verified_at:null,version:1,created_at:now,updated_at:now
  }],rowCount:1}:{rows:[],rowCount:0});
  const repository=createCrmRepository({tenantPool:f.pool,clock});
  const created=await repository.createContact({tenantId,contactId,partyId,type:'email',value:'  ADA@Example.INVALID  ',isPrimary:true,actorIdentityId});
  assert.equal(created.normalizedValue,'ada@example.invalid');
  assert.equal(created.displayValue,'Ada <ada@example.invalid>');
  const call=f.calls.find(item=>item.sql.includes('/*contact:insert*/ INSERT INTO contact_points'));
  assert.equal(call.values.includes('ada@example.invalid'),true);
  assert.equal(call.values.includes('  ADA@Example.INVALID  '),false);
});

test('repository refuses self-linked relationships before any SQL and maps database conflicts safely',async()=>{
  const f=scriptedPool(()=>({rows:[],rowCount:0}));
  const repository=createCrmRepository({tenantPool:f.pool,clock});
  const partyId=randomUUID();
  await assert.rejects(()=>repository.createRelationship({tenantId,relationshipId:randomUUID(),fromPartyId:partyId,toPartyId:partyId,type:'other',effectiveFrom:'2026-01-02',actorIdentityId}),error=>{
    assert.equal(error.code,PERSISTENCE_CODES.INVALID);
    assert.match(error.message,/same party/i);
    return true;
  });
  assert.equal(f.calls.length,0);

  const duplicate=scriptedPool(sql=>{
    if(sql.includes('/*contact:insert*/ INSERT INTO contact_points'))throw new PersistenceError(PERSISTENCE_CODES.CONFLICT,'duplicate key');
    return {rows:[],rowCount:0};
  });
  await assert.rejects(()=>createCrmRepository({tenantPool:duplicate.pool,clock}).createContact({tenantId,contactId:randomUUID(),partyId,type:'email',value:'ada@example.invalid',actorIdentityId}),error=>{
    assert.equal(error.code,PERSISTENCE_CODES.CONFLICT);
    assert.equal(duplicate.calls.some(call=>call.sql==='ROLLBACK'),true);
    return true;
  });
});

test('repository list and detail queries stay tenant-scoped and honor bounded paging',async()=>{
  const partyId=randomUUID();
  const f=scriptedPool((sql,values)=>{
    if(sql.includes('/*party:get*/'))return {rows:[personRow(partyId)],rowCount:1};
    if(sql.includes('/*party:list*/')){assert.deepEqual(values,[tenantId,'person',null,25,0]);return {rows:[personRow(partyId)],rowCount:1};}
    return {rows:[],rowCount:0};
  });
  const repository=createCrmRepository({tenantPool:f.pool,clock});
  const found=await repository.getParty(tenantId,partyId);
  assert.equal(found.partyId,partyId);
  const listed=await repository.listParties(tenantId,{type:'person',limit:25,offset:0});
  assert.equal(listed.length,1);
  const listCall=f.calls.find(call=>call.sql.includes('/*party:list*/'));
  assert.match(listCall.sql,/WHERE p\.tenant_id=\$1/);
  assert.doesNotMatch(listCall.sql,/status<>'merged'/,'merged records stay in the default list');
});

test('merged records can be left out of a party search before the limit is applied',async()=>{
  const f=scriptedPool(()=>({rows:[],rowCount:0})),repository=createCrmRepository({tenantPool:f.pool,clock});
  await repository.listParties(tenantId,{search:'ann',limit:8,excludeMerged:true});
  const {sql,values}=f.calls.find(call=>call.sql.includes('/*party:list*/'));
  assert.ok(sql.indexOf("p.status<>'merged'")>0&&sql.indexOf("p.status<>'merged'")<sql.indexOf('LIMIT'));
  assert.deepEqual(values,[tenantId,null,'ann',8,0]);
  await assert.rejects(()=>repository.listParties(tenantId,{excludeMerged:'yes'}),{code:PERSISTENCE_CODES.INVALID});
});

test('repository stale party updates roll back without event history',async()=>{
  const f=scriptedPool(sql=>sql.includes('/*party:update*/')?{rows:[],rowCount:0}:{rows:[],rowCount:0});
  const repository=createCrmRepository({tenantPool:f.pool,clock});
  await assert.rejects(()=>repository.updateParty({tenantId,partyId:randomUUID(),displayName:'Changed',expectedVersion:2,actorIdentityId}),error=>{
    assert.equal(error.code,PERSISTENCE_CODES.CONFLICT);
    assert.match(error.message,/version conflict/i);
    return true;
  });
  assert.equal(f.calls.some(call=>call.sql.includes('/*party-event:insert*/ INSERT INTO party_events')),false);
  assert.match(f.calls.find(call=>call.sql.includes('/*party:update*/')).sql,/AND version=\$6/);
  assert.equal(f.calls.at(-1).sql,'ROLLBACK');
});

test('service denies disabled core and viewer writes, but permits enabled staff writes',async()=>{
  const partyId=randomUUID();
  const f=scriptedPool(sql=>sql.includes('INSERT INTO parties')?{rows:[personRow(partyId)],rowCount:1}:sql.includes('INSERT INTO people')?{rows:[{first_name:'Ada',middle_name:null,last_name:'Lovelace',preferred_name:null,birth_date:'1985-12-10',is_deceased:false}],rowCount:1}:{rows:[],rowCount:0});
  const repository=createCrmRepository({tenantPool:f.pool,clock});
  const moduleService={authorize:async({tenantId:tenant,code,action})=>({allowed:tenant===tenantId&&code==='core'&&action!=='write'})};
  const service=createCrmService({repository,moduleService});
  await assert.rejects(()=>service.createPerson({tenantId,partyId,displayName:'Ada',firstName:'Ada',lastName:'Lovelace',actorRole:'staff',actorIdentityId}),error=>{
    assert.equal(error.code,PERSISTENCE_CODES.ISOLATION);
    assert.match(error.message,/capability/i);
    return true;
  });
  assert.deepEqual(await service.listParties({tenantId,actorRole:'viewer'}),[]);
  const enabled={authorize:async()=>({allowed:true,state:'enabled'})};
  const allowedService=createCrmService({repository,moduleService:enabled});
  const created=await allowedService.createPerson({tenantId,partyId,displayName:'Ada',firstName:'Ada',lastName:'Lovelace',actorRole:'staff',actorIdentityId});
  assert.equal(created.partyId,partyId);
  await assert.rejects(()=>allowedService.createPerson({tenantId,partyId:randomUUID(),displayName:'No',firstName:'No',lastName:'Write',actorRole:'viewer',actorIdentityId}),error=>{
    assert.equal(error.code,PERSISTENCE_CODES.ISOLATION);
    assert.match(error.message,/role/i);
    return true;
  });
});

test('import retirement is visible in CRM projections and a reversed relationship cannot be reactivated',async()=>{
 const partyId=randomUUID(),relationshipId=randomUUID();
 const f=scriptedPool(sql=>{
  if(sql.includes('party:get'))return {rows:[{...personRow(partyId),status:'inactive',import_retired_at:now}]};
  if(sql.includes('contact:list')||sql.includes('relationship:list')||sql.includes('relationship:lock')){
   assert.match(sql,/import_retired_at/);
   return {rows:[{party_id:partyId,relationship_id:relationshipId,status:'ended',version:2,import_retired_at:now}]};
  }
  throw new Error('Retired rows must remain historical');
 });
 const repo=createCrmRepository({tenantPool:f.pool,clock});
 assert.equal((await repo.getParty(tenantId,partyId)).importRetiredAt,now);
 assert.equal((await repo.listContacts(tenantId,{partyId}))[0].importRetiredAt,now);
 assert.equal((await repo.listRelationships(tenantId,{partyId}))[0].importRetiredAt,now);
 await assert.rejects(()=>repo.updateRelationship({tenantId,relationshipId,actorIdentityId,expectedVersion:2,status:'active',reason:'Requested reactivation'}),error=>error.code===PERSISTENCE_CODES.CONFLICT);
});
