import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {
  MIGRATIONS,
  SCHEMA_VERSION,
  PERSISTENCE_CODES,
  applicationRoleGrants,
  applyMigrations,
  createPostgresPool
} from '../../server/persistence/index.js';

// Real-Postgres proof for migration 23 (grants pack v1). It needs the same local server as the other integration
// tests (npm run verify:postgres-boundaries); an absent server makes every test here fail, never pass quietly.
const BASE_URL=process.env.WIMBLO_FOUNDATION_VERIFY_PG_URL||'postgres://wimblo_admin:wimblo-foundation@127.0.0.1:57733/wimblo_foundation';

const identifier=value=>{
  if(!/^[a-z_][a-z0-9_]{0,62}$/.test(value))throw new Error(`Unsafe test identifier: ${value}`);
  return `"${value}"`;
};
const databaseUrl=(database,user,password)=>{
  const url=new URL(BASE_URL);
  url.pathname=`/${database}`;
  if(user)url.username=user;
  if(password)url.password=password;
  return url.toString();
};

const TABLES=Object.freeze(['grant_applications','grant_documents','grant_milestones','grant_gift_links','grant_events']);
const NO_DELETE=['grant_applications','grant_documents','grant_milestones','grant_gift_links'];

const disposables=[];
async function disposable(label){
  const parsed=new URL(BASE_URL);
  if(!['127.0.0.1','localhost','::1'].includes(parsed.hostname))throw new Error('Grants schema tests require a loopback PostgreSQL server.');
  const stamp=`${process.pid}_${Date.now().toString(36)}_${randomUUID().slice(0,8)}`.toLowerCase();
  const database=`wimblo_gr_${label}_${stamp}`,ownerRole=`wimblo_gr_o_${label}_${stamp}`,tenantRole=`wimblo_gr_t_${label}_${stamp}`,password='wimblo-local-grants';
  const admin=createPostgresPool({connectionString:BASE_URL,acquireAttempts:1,connectionTimeoutMs:3_000,applicationName:'wimblo-grants-admin'});
  await admin.withAdminSession(async session=>{
    await session.query(`CREATE ROLE ${identifier(ownerRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS PASSWORD '${password}'`);
    await session.query(`CREATE ROLE ${identifier(tenantRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${password}'`);
    await session.query(`CREATE DATABASE ${identifier(database)} OWNER ${identifier(ownerRole)}`);
  });
  const owner=createPostgresPool({connectionString:databaseUrl(database,ownerRole,password),max:2,applicationName:'wimblo-grants-owner'});
  const tenantPool=createPostgresPool({connectionString:databaseUrl(database,tenantRole,password),max:4,applicationName:'wimblo-grants-tenant'});
  const fixture={admin,owner,tenantPool,database,ownerRole,tenantRole};
  disposables.push(fixture);
  return fixture;
}
async function dispose(fixture){
  await fixture.tenantPool.end().catch(()=>{});
  await fixture.owner.end().catch(()=>{});
  await fixture.admin.withAdminSession(async session=>{
    await session.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()',[fixture.database]);
    await session.query(`DROP DATABASE IF EXISTS ${identifier(fixture.database)}`);
    await session.query(`DROP ROLE IF EXISTS ${identifier(fixture.tenantRole)}`);
    await session.query(`DROP ROLE IF EXISTS ${identifier(fixture.ownerRole)}`);
  }).catch(()=>{});
  await fixture.admin.end().catch(()=>{});
}

// Owner transaction: BYPASSRLS, so it proves the constraint or trigger itself rather than row-level security.
async function ownerTx(tenant,fn){
  return main.owner.withTransaction(tenant,fn);
}
const ownerQuery=(sql,values)=>main.owner.withAdminSession(session=>session.query(sql,values));

async function refused(operation,pgCode,pattern){
  let failure;
  try{await operation();}catch(error){failure=error;}
  assert.ok(failure,`the database accepted a write that must be refused with ${pgCode}`);
  assert.equal(failure.detail?.pgCode,pgCode,failure.message);
  if(pattern)assert.match(failure.message,pattern);
  return failure;
}
const insertRow=(session,table,row)=>{
  const keys=Object.keys(row);
  return session.query(`INSERT INTO ${table}(${keys.join(',')}) VALUES(${keys.map((_,index)=>`$${index+1}`).join(',')})`,keys.map(key=>row[key]));
};

async function insertLink(session,ctx,row){
  const {rowCount}=await session.query('SELECT 1 FROM fundraising_gifts WHERE tenant_id=$1 AND gift_id=$2',[ctx.tenant,row.gift_id]);
  if(!rowCount){
    await session.query("INSERT INTO fundraising_gifts(tenant_id,gift_id,party_id,gift_date,amount_cents,currency,gift_type,payment_method,recorded_by_identity_id) VALUES($1,$2,$3,'2026-05-02',1000,'USD','grant','check',$4)",[ctx.tenant,row.gift_id,ctx.funder,ctx.owner]);
    await session.query("INSERT INTO fundraising_gift_allocations(tenant_id,gift_id,designation_id,amount_cents,currency) VALUES($1,$2,$3,1000,'USD')",[ctx.tenant,row.gift_id,ctx.linkDesignation]);
  }
  return insertRow(session,'grant_gift_links',row);
}

const grantRow=(ctx,over={})=>({tenant_id:ctx.tenant,grant_id:randomUUID(),funder_party_id:ctx.funder,name:'Community Fund',currency:'USD',requested_cents:500000,application_deadline:'2026-09-30',created_by_identity_id:ctx.owner,...over});
const awardedRow=(ctx,over={})=>grantRow(ctx,{stage:'awarded',submitted_on:'2026-03-01',decision_date:'2026-04-01',awarded_cents:400000,...over});
const docRow=(ctx,grant,over={})=>({
  tenant_id:ctx.tenant,document_id:randomUUID(),grant_id:grant,title:'Interim report',category:'report',doc_status:'final',evidence_date:'2026-05-01',source:'external',
  external_location:'https://example.org/report.pdf',sha256:'a'.repeat(64),integrity_basis:'staff_supplied',added_by_identity_id:ctx.owner,...over
});
const milestoneRow=(ctx,grant,over={})=>({tenant_id:ctx.tenant,milestone_id:randomUUID(),grant_id:grant,name:'Interim report due',kind:'report',due_date:'2026-12-01',owner_identity_id:ctx.staff,created_by_identity_id:ctx.owner,...over});
const linkRow=(ctx,grant,over={})=>({tenant_id:ctx.tenant,link_id:randomUUID(),grant_id:grant,currency:'USD',gift_id:randomUUID(),amount_cents_at_link:1000,gift_date_at_link:'2026-05-02',linked_by_identity_id:ctx.owner,...over});
const eventRow=(ctx,grant,over={})=>({tenant_id:ctx.tenant,event_id:randomUUID(),grant_id:grant,target_type:'application',target_id:grant,action:'grant.created',actor_identity_id:ctx.owner,details:'{}',...over});
const objectRow=(tenant,objectId,revision=1)=>[
  "INSERT INTO object_metadata(tenant_id,object_id,revision,object_key,provider,bucket,namespace,region,residency_profile,custody,content_type,size_bytes,sha256,ciphertext_sha256,encryption_algorithm,encryption_key_id,state) VALUES($1,$2,$3,$4,'memory','private','grants','us-east-1','north-america','provider-managed-key','application/pdf',10,$5,$5,'AES-256-GCM','grants','active')",
  [tenant,objectId,revision,`tenants/${tenant}/grants/${objectId}/${revision}`,'b'.repeat(64)]
];

async function seedTenant(label){
  const ctx={
    tenant:randomUUID(),owner:randomUUID(),staff:randomUUID(),viewer:randomUUID(),suspended:randomUUID(),funder:randomUUID(),funder2:randomUUID(),person:randomUUID(),
    linkDesignation:randomUUID(),grant:randomUUID(),awarded:randomUUID(),milestone:randomUUID(),doc:randomUUID(),adminDoc:randomUUID(),link:randomUUID(),event:randomUUID(),label
  };
  return main.owner.withTransaction(ctx.tenant,async session=>{
  const q=(sql,values)=>session.query(sql,values);
  await q("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,$2,'north-america','us-east-1','us-east-1')",[ctx.tenant,`Grants ${label}`]);
  for(const [identity,role,status] of [[ctx.owner,'owner','active'],[ctx.staff,'staff','active'],[ctx.viewer,'viewer','active'],[ctx.suspended,'staff','suspended']]){
    await q("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,$3,'x')",[identity,`grants-${label}-${identity}@example.invalid`,`Member ${role}`]);
    await q('INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES(gen_random_uuid(),$1,$2,$3,$4)',[ctx.tenant,identity,role,status]);
  }
  await q("INSERT INTO parties(tenant_id,party_id,party_type,display_name) VALUES($1,$2,'organization','Acme Foundation'),($1,$3,'organization','Beta Trust'),($1,$4,'person','Pat Person')",[ctx.tenant,ctx.funder,ctx.funder2,ctx.person]);
  await q("INSERT INTO organizations(tenant_id,party_id,legal_name) VALUES($1,$2,'Acme Foundation'),($1,$3,'Beta Trust')",[ctx.tenant,ctx.funder,ctx.funder2]);
  await q("INSERT INTO fundraising_settings(tenant_id,base_currency) VALUES($1,'USD')",[ctx.tenant]);
  await q("INSERT INTO fundraising_designations(tenant_id,designation_id,name) VALUES($1,$2,'Linked gifts')",[ctx.tenant,ctx.linkDesignation]);
  await insertRow(session,'grant_applications',grantRow(ctx,{grant_id:ctx.grant}));
  await insertRow(session,'grant_applications',awardedRow(ctx,{grant_id:ctx.awarded}));
  await insertRow(session,'grant_documents',docRow(ctx,ctx.awarded,{document_id:ctx.doc}));
  await insertRow(session,'grant_documents',docRow(ctx,ctx.awarded,{document_id:ctx.adminDoc,visibility:'admin',title:'Board minutes'}));
  await insertRow(session,'grant_milestones',milestoneRow(ctx,ctx.awarded,{milestone_id:ctx.milestone}));
  await insertLink(session,ctx,linkRow(ctx,ctx.awarded,{link_id:ctx.link}));
  await insertRow(session,'grant_events',eventRow(ctx,ctx.grant,{event_id:ctx.event}));
  return ctx;
  });
}

let main,A,B;

before(async()=>{
  main=await disposable('main');
  await main.owner.withAdminSession(async session=>{
    await applyMigrations(session);
    for(const sql of applicationRoleGrants(main.tenantRole))await session.query(sql);
  });
  [A,B]=[await seedTenant('a'),await seedTenant('b')];
});

after(async()=>{
  for(const fixture of disposables.splice(0).reverse())await dispose(fixture);
});

test('the schema is at version 23 and every grants table exists with forced row-level security and a tenant policy',async()=>{
  assert.ok(SCHEMA_VERSION>=23);
  const {rows}=await ownerQuery(
    `SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity,
            (SELECT count(*) FROM pg_policy p WHERE p.polrelid=c.oid AND pg_get_expr(p.polqual,p.polrelid) LIKE '%wimblo_current_tenant()%' AND pg_get_expr(p.polwithcheck,p.polrelid) LIKE '%wimblo_current_tenant()%')::int AS policies
     FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=current_schema() AND c.relname=ANY($1) ORDER BY c.relname`,[[...TABLES]]);
  assert.deepEqual(rows.map(row=>row.relname),[...TABLES].sort());
  for(const row of rows){
    assert.equal(row.relrowsecurity,true,`${row.relname} RLS enabled`);
    assert.equal(row.relforcerowsecurity,true,`${row.relname} RLS forced`);
    assert.equal(row.policies,1,`${row.relname} has one tenant isolation policy`);
  }
  const ledger=await ownerQuery('SELECT version,name FROM wimblo_schema_migrations WHERE version=23');
  assert.deepEqual(ledger.rows[0],{version:23,name:'grants-pack-v1'});
});

test('each tenant sees only its own rows in all five tables, writes for another tenant are refused, and no scope sees nothing',async()=>{
  for(const table of TABLES){
    const own=Number((await ownerQuery(`SELECT count(*)::int AS n FROM ${table} WHERE tenant_id=$1`,[A.tenant])).rows[0].n);
    assert.ok(own>=1,`${table} is seeded for both tenants`);
    const seenByA=await main.tenantPool.withTenantSession(A.tenant,session=>session.query(`SELECT count(*)::int AS n, count(*) FILTER (WHERE tenant_id<>$1)::int AS foreign_rows FROM ${table}`,[A.tenant]));
    assert.deepEqual([seenByA.rows[0].n,seenByA.rows[0].foreign_rows],[own,0],`${table} as tenant A`);
    const seenByB=await main.tenantPool.withTenantSession(B.tenant,session=>session.query(`SELECT count(*)::int AS n FROM ${table} WHERE tenant_id=$1`,[A.tenant]));
    assert.equal(seenByB.rows[0].n,0,`${table}: tenant B cannot read tenant A by naming it`);
    const nobody=await main.tenantPool.withTenantSession(randomUUID(),session=>session.query(`SELECT count(*)::int AS n FROM ${table}`));
    assert.equal(nobody.rows[0].n,0,`${table} for an unknown tenant`);
  }
  for(const [table,row] of [
    ['grant_applications',grantRow(B)],
    ['grant_events',eventRow(B,B.grant)],
    ['grant_gift_links',linkRow(B,B.awarded)]
  ]){
    const failure=await refused(()=>main.tenantPool.withTransaction(A.tenant,session=>insertRow(session,table,row)),'42501');
    assert.equal(failure.code,PERSISTENCE_CODES.ISOLATION);
  }
  const updated=await main.tenantPool.withTransaction(A.tenant,session=>session.query("UPDATE grant_applications SET name='Renamed',version=version+1 WHERE tenant_id=$1 AND grant_id=$2",[B.tenant,B.grant]));
  assert.equal(updated.rowCount,0,'tenant A cannot update tenant B rows');
});

test('the tenant role holds no DELETE or TRUNCATE on any grants table and no UPDATE on the append-only history',async()=>{
  for(const table of NO_DELETE){
    await refused(()=>main.tenantPool.withTransaction(A.tenant,session=>session.query(`DELETE FROM ${table} WHERE tenant_id=$1`,[A.tenant])),'42501');
  }
  await refused(()=>main.tenantPool.withTransaction(A.tenant,session=>session.query('DELETE FROM grant_events WHERE tenant_id=$1',[A.tenant])),'42501');
  await refused(()=>main.tenantPool.withTransaction(A.tenant,session=>session.query("UPDATE grant_events SET action='x.y' WHERE tenant_id=$1",[A.tenant])),'42501');
  for(const table of TABLES)await refused(()=>main.tenantPool.withTransaction(A.tenant,session=>session.query(`TRUNCATE ${table}`)),'42501');
  const {rows}=await ownerQuery(
    `SELECT c.relname,has_table_privilege($2::name,c.oid,'DELETE') AS can_delete,has_table_privilege($2::name,c.oid,'TRUNCATE') AS can_truncate,has_table_privilege($2::name,c.oid,'UPDATE') AS can_update,
            has_table_privilege($2::name,c.oid,'INSERT') AS can_insert,has_table_privilege($2::name,c.oid,'SELECT') AS can_select
     FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=current_schema() AND c.relname=ANY($1)`,[[...TABLES],main.tenantRole]);
  assert.equal(rows.length,5);
  for(const row of rows){
    assert.equal(row.can_delete,false,`${row.relname} DELETE`);assert.equal(row.can_truncate,false,`${row.relname} TRUNCATE`);
    assert.equal(row.can_insert&&row.can_select,true,`${row.relname} INSERT and SELECT`);
    assert.equal(row.can_update,row.relname!=='grant_events',`${row.relname} UPDATE`);
  }
});

test('composite foreign keys refuse a reference into another tenant, to a non-organization funder or to a non-member, whatever the row-level security state',async()=>{
  const cases=[
    ['grant for a funder that is a person',session=>insertRow(session,'grant_applications',grantRow(A,{funder_party_id:A.person}))],
    ['grant for a funder of another tenant',session=>insertRow(session,'grant_applications',grantRow(A,{funder_party_id:B.funder}))],
    ['grant created by an identity that is not a member of the tenant',session=>insertRow(session,'grant_applications',grantRow(A,{created_by_identity_id:B.owner}))],
    ['milestone owned by an identity that is not a member of the tenant',session=>insertRow(session,'grant_milestones',milestoneRow(A,A.awarded,{owner_identity_id:B.owner}))],
    ['milestone on a grant of another tenant',session=>insertRow(session,'grant_milestones',milestoneRow(A,B.awarded))],
    ['document on a grant of another tenant',session=>insertRow(session,'grant_documents',docRow(A,B.awarded))],
    ['document registered by a non-member',session=>insertRow(session,'grant_documents',docRow(A,A.awarded,{added_by_identity_id:B.owner}))],
    ['object evidence with no object revision',session=>insertRow(session,'grant_documents',docRow(A,A.awarded,{source:'object',object_id:'missing-object',object_revision:1,external_location:null,integrity_basis:'object_catalog'}))],
    ['document superseding a document of another grant',session=>insertRow(session,'grant_documents',docRow(A,A.grant,{supersedes_document_id:A.doc}))],
    ['link on a grant of another tenant',session=>insertLink(session,A,linkRow(A,B.awarded))],
    ['link whose currency differs from the grant currency',session=>insertLink(session,A,linkRow(A,A.awarded,{currency:'EUR'}))],
    ['link made by a non-member',session=>insertLink(session,A,linkRow(A,A.awarded,{linked_by_identity_id:B.owner}))],
    ['event on a grant of another tenant',session=>insertRow(session,'grant_events',eventRow(A,B.grant))],
    ['event by an actor that is not a member of the tenant',session=>insertRow(session,'grant_events',eventRow(A,A.grant,{actor_identity_id:B.owner}))]
  ];
  for(const [label,operation] of cases){
    const failure=await refused(()=>ownerTx(A.tenant,operation),'23503');
    assert.equal(failure.code,PERSISTENCE_CODES.INVALID,label);
  }
  // A milestone cannot be completed with a document that belongs to a different grant of the same tenant.
  const other=await ownerTx(A.tenant,async session=>{
    const row=awardedRow(A);
    await insertRow(session,'grant_applications',row);
    const document=docRow(A,row.grant_id);
    await insertRow(session,'grant_documents',document);
    return document;
  });
  await refused(()=>ownerTx(A.tenant,session=>session.query(
    "UPDATE grant_milestones SET status='completed',completed_on='2026-05-02',completion_document_id=$3,completion_reference='Other grant',completion_sha256=$4,completed_by_identity_id=$5,completed_at=now(),version=version+1 WHERE tenant_id=$1 AND milestone_id=$2",
    [A.tenant,A.milestone,other.document_id,'a'.repeat(64),A.owner])),'23503');
  // The grant currency cannot drift while links point at it (the guard trigger and the composite foreign key both stand in the way).
  await refused(()=>ownerTx(A.tenant,session=>session.query("UPDATE grant_applications SET currency='EUR' WHERE tenant_id=$1 AND grant_id=$2",[A.tenant,A.awarded])),'23514');
});

test('grant checks and the stage guard trigger enforce the lifecycle (grant_applications_transition_check, frozen funder, award columns)',async()=>{
  const source=(await ownerQuery("SELECT prosrc FROM pg_proc WHERE proname='wimblo_grants_application_guard'")).rows[0].prosrc;
  for(const name of ['grant_applications_transition_check','grant_applications_frozen_check'])assert.ok(source.includes(name),`${name} is raised by the guard`);
  const move=(grant,set)=>ownerTx(A.tenant,session=>session.query(`UPDATE grant_applications SET ${set},version=version+1 WHERE tenant_id=$1 AND grant_id=$2`,[A.tenant,grant]));
  // The graph: prospect cannot jump to awarded or declined; staff-legal moves pass; closed reopens only to preparing or awarded.
  await refused(()=>move(A.grant,"stage='awarded',submitted_on='2026-03-01',decision_date='2026-04-01',awarded_cents=100"),'23514',/Illegal grant stage transition/);
  await refused(()=>move(A.grant,"stage='declined',submitted_on='2026-03-01',decision_date='2026-04-01'"),'23514',/Illegal grant stage transition/);
  const walker=await ownerTx(A.tenant,async session=>{const row=grantRow(A);await insertRow(session,'grant_applications',row);return row.grant_id;});
  await move(walker,"stage='submitted',submitted_on='2026-03-01'");
  await move(walker,"stage='declined',decision_date='2026-04-01'");
  await refused(()=>move(walker,"stage='awarded',awarded_cents=100"),'23514',/Illegal grant stage transition/);
  await move(walker,"stage='submitted',decision_date=NULL");
  await move(walker,"stage='awarded',decision_date='2026-04-01',awarded_cents=100");
  await move(walker,"stage='closed'");
  await refused(()=>move(walker,"stage='declined'"),'23514',/Illegal grant stage transition/);
  await move(walker,"stage='preparing',submitted_on=NULL,decision_date=NULL,awarded_cents=NULL");
  // Funder, currency, identity and creator freeze once the grant leaves prospect/preparing.
  await refused(()=>move(A.awarded,`funder_party_id='${A.funder2}'`),'23514',/frozen/);
  await move(A.grant,`funder_party_id='${A.funder2}'`);
  await refused(()=>move(A.grant,`created_by_identity_id='${A.staff}'`),'23514',/frozen/);
  // Column checks.
  const bad=(label,over,pattern)=>refused(()=>ownerTx(A.tenant,session=>insertRow(session,'grant_applications',grantRow(A,over))),'23514',pattern);
  await bad('awarded without an award',{stage:'awarded',submitted_on:'2026-03-01',decision_date:'2026-04-01'});
  await bad('award on a prospect',{awarded_cents:100});
  await bad('submitted without a submission date',{stage:'submitted'});
  await bad('prospect with a submission date',{submitted_on:'2026-03-01'});
  await bad('decided before it was submitted',{stage:'declined',submitted_on:'2026-04-01',decision_date:'2026-03-01'});
  await bad('award period ending before it starts',{stage:'awarded',submitted_on:'2026-03-01',decision_date:'2026-04-01',awarded_cents:100,award_period_start:'2026-06-01',award_period_end:'2026-05-01'});
  await bad('award period without an award',{award_period_start:'2026-06-01',award_period_end:'2026-07-01'});
  await bad('negative request',{requested_cents:-1});
  await bad('lowercase currency',{currency:'usd'});
  await bad('empty name',{name:''});
});

test('documents are frozen after registration, archive in one step, and an object revision is registered once per grant',async()=>{
  const source=(await ownerQuery("SELECT prosrc FROM pg_proc WHERE proname='wimblo_grants_document_guard'")).rows[0].prosrc;
  assert.ok(source.includes('grant_documents_frozen_check'));
  await refused(()=>ownerTx(A.tenant,session=>insertRow(session,'grant_documents',docRow(A,A.awarded,{external_location:null}))),'23514');
  await refused(()=>ownerTx(A.tenant,session=>insertRow(session,'grant_documents',docRow(A,A.awarded,{category:'invoice'}))),'23514');
  await refused(()=>ownerTx(A.tenant,session=>insertRow(session,'grant_documents',docRow(A,A.awarded,{sha256:'XYZ'}))),'23514');
  await refused(()=>ownerTx(A.tenant,session=>insertRow(session,'grant_documents',docRow(A,A.awarded,{integrity_basis:'object_catalog'}))),'23514');
  const selfId=randomUUID();
  await refused(()=>ownerTx(A.tenant,session=>insertRow(session,'grant_documents',docRow(A,A.awarded,{document_id:selfId,supersedes_document_id:selfId}))),'23514');
  await refused(()=>ownerTx(A.tenant,session=>session.query("UPDATE grant_documents SET title='Edited',version=version+1 WHERE tenant_id=$1 AND document_id=$2",[A.tenant,A.doc])),'23514',/frozen/);
  await refused(()=>ownerTx(A.tenant,session=>session.query("UPDATE grant_documents SET archived_at=now() WHERE tenant_id=$1 AND document_id=$2",[A.tenant,A.doc])),'23514');
  const target=await ownerTx(A.tenant,async session=>{const row=docRow(A,A.awarded,{title:'To archive'});await insertRow(session,'grant_documents',row);return row.document_id;});
  await ownerTx(A.tenant,session=>session.query("UPDATE grant_documents SET archived_at=now(),archived_by_identity_id=$3,archive_reason='Superseded',version=version+1 WHERE tenant_id=$1 AND document_id=$2",[A.tenant,target,A.owner]));
  await refused(()=>ownerTx(A.tenant,session=>session.query('UPDATE grant_documents SET version=version+1 WHERE tenant_id=$1 AND document_id=$2',[A.tenant,target])),'23514',/archived document cannot change/);
  // Object revisions: one registration per grant, the same revision may serve another grant.
  await ownerTx(A.tenant,async session=>{await session.query(...objectRow(A.tenant,'obj-1'));});
  const objectDoc=(grant,over={})=>docRow(A,grant,{source:'object',object_id:'obj-1',object_revision:1,external_location:null,integrity_basis:'object_catalog',sha256:'b'.repeat(64),...over});
  await ownerTx(A.tenant,session=>insertRow(session,'grant_documents',objectDoc(A.awarded)));
  await refused(()=>ownerTx(A.tenant,session=>insertRow(session,'grant_documents',objectDoc(A.awarded))),'23505');
  await ownerTx(A.tenant,session=>insertRow(session,'grant_documents',objectDoc(A.grant)));
});

test('milestones: open on insert, completion columns as a unit, frozen when completed, admin evidence and admin-only are sticky (grant_milestones_admin_only_sticky_check)',async()=>{
  const source=(await ownerQuery("SELECT prosrc FROM pg_proc WHERE proname='wimblo_grants_milestone_guard'")).rows[0].prosrc;
  for(const name of ['grant_milestones_admin_only_sticky_check','grant_milestones_completed_frozen_check','grant_milestones_admin_evidence_check','grant_milestones_open_on_insert_check','grant_milestones_frozen_check'])assert.ok(source.includes(name),name);
  const fresh=async(over={})=>ownerTx(A.tenant,async session=>{const row=milestoneRow(A,A.awarded,over);await insertRow(session,'grant_milestones',row);return row.milestone_id;});
  await refused(()=>ownerTx(A.tenant,session=>insertRow(session,'grant_milestones',milestoneRow(A,A.awarded,{status:'completed'}))),'23514',/created open/);
  await refused(()=>ownerTx(A.tenant,session=>insertRow(session,'grant_milestones',milestoneRow(A,A.awarded,{kind:'audit'}))),'23514');
  for(const days of [0,91])await refused(()=>ownerTx(A.tenant,session=>insertRow(session,'grant_milestones',milestoneRow(A,A.awarded,{reminder_days_before:days}))),'23514');
  const complete=(id,document,extra='')=>ownerTx(A.tenant,session=>session.query(
    `UPDATE grant_milestones SET status='completed',completed_on='2026-05-02',completion_document_id=$3,completion_reference='Report v2',completion_sha256=$4,completed_by_identity_id=$5,completed_at=now()${extra},version=version+1 WHERE tenant_id=$1 AND milestone_id=$2`,
    [A.tenant,id,document,'a'.repeat(64),A.owner]));
  const partial=await fresh();
  await refused(()=>ownerTx(A.tenant,session=>session.query("UPDATE grant_milestones SET status='completed',version=version+1 WHERE tenant_id=$1 AND milestone_id=$2",[A.tenant,partial])),'23514');
  await refused(()=>ownerTx(A.tenant,session=>session.query("UPDATE grant_milestones SET completed_on='2026-05-02',version=version+1 WHERE tenant_id=$1 AND milestone_id=$2",[A.tenant,partial])),'23514');
  // Completed with staff evidence, then frozen until reopened; reopening clears the columns together.
  await complete(partial,A.doc);
  await refused(()=>ownerTx(A.tenant,session=>session.query("UPDATE grant_milestones SET completion_reference='Changed',version=version+1 WHERE tenant_id=$1 AND milestone_id=$2",[A.tenant,partial])),'23514',/completed milestone is frozen/);
  await ownerTx(A.tenant,session=>session.query(
    "UPDATE grant_milestones SET status='open',completed_on=NULL,completion_document_id=NULL,completion_reference=NULL,completion_sha256=NULL,completed_by_identity_id=NULL,completed_at=NULL,version=version+1 WHERE tenant_id=$1 AND milestone_id=$2",[A.tenant,partial]));
  // Admin evidence forces admin_only, and admin_only never goes back.
  const hidden=await fresh();
  await refused(()=>complete(hidden,A.adminDoc),'23514',/admin evidence must be admin-only|admin-only/);
  await complete(hidden,A.adminDoc,',admin_only=true');
  await ownerTx(A.tenant,session=>session.query("UPDATE grant_milestones SET status='open',completed_on=NULL,completion_document_id=NULL,completion_reference=NULL,completion_sha256=NULL,completed_by_identity_id=NULL,completed_at=NULL,version=version+1 WHERE tenant_id=$1 AND milestone_id=$2",[A.tenant,hidden]));
  await refused(()=>ownerTx(A.tenant,session=>session.query('UPDATE grant_milestones SET admin_only=false,version=version+1 WHERE tenant_id=$1 AND milestone_id=$2',[A.tenant,hidden])),'23514',/stays admin-only/);
  await refused(()=>ownerTx(A.tenant,session=>session.query('UPDATE grant_milestones SET grant_id=$3,version=version+1 WHERE tenant_id=$1 AND milestone_id=$2',[A.tenant,partial,A.grant])),'23514',/frozen/);
  await refused(()=>ownerTx(A.tenant,session=>session.query('UPDATE grant_milestones SET created_by_identity_id=$3,version=version+1 WHERE tenant_id=$1 AND milestone_id=$2',[A.tenant,partial,A.staff])),'23514',/frozen/);
});

test('gift links unlink once, keep their amount snapshot, allow one active link per gift, and a gift may be linked again after an unlink',async()=>{
  const source=(await ownerQuery("SELECT prosrc FROM pg_proc WHERE proname='wimblo_grants_gift_link_guard'")).rows[0].prosrc;
  assert.ok(source.includes('grant_gift_links_frozen_check'));
  const giftId=randomUUID(),first=randomUUID();
  await refused(()=>ownerTx(A.tenant,session=>insertLink(session,A,linkRow(A,A.awarded,{amount_cents_at_link:0}))),'23514');
  await refused(()=>ownerTx(A.tenant,session=>insertLink(session,A,linkRow(A,A.awarded,{currency:'usd'}))),'23514');
  await ownerTx(A.tenant,session=>insertLink(session,A,linkRow(A,A.awarded,{link_id:first,gift_id:giftId})));
  await refused(()=>ownerTx(A.tenant,session=>insertLink(session,A,linkRow(A,A.awarded,{gift_id:giftId}))),'23505',/active_gift/);
  await refused(()=>ownerTx(A.tenant,session=>insertLink(session,A,linkRow(B,B.awarded,{gift_id:giftId,tenant_id:A.tenant}))),'23505',/active_gift/);
  await ownerTx(B.tenant,session=>insertLink(session,B,linkRow(B,B.awarded,{gift_id:giftId})));
  await refused(()=>ownerTx(A.tenant,session=>session.query('UPDATE grant_gift_links SET amount_cents_at_link=5 WHERE tenant_id=$1 AND link_id=$2',[A.tenant,first])),'23514',/only unlinking/);
  await refused(()=>ownerTx(A.tenant,session=>session.query('UPDATE grant_gift_links SET unlinked_at=now(),version=version+1 WHERE tenant_id=$1 AND link_id=$2',[A.tenant,first])),'23514');
  await ownerTx(A.tenant,session=>session.query("UPDATE grant_gift_links SET unlinked_at=now(),unlinked_by_identity_id=$3,unlink_reason='Gift reversed',version=version+1 WHERE tenant_id=$1 AND link_id=$2",[A.tenant,first,A.owner]));
  await refused(()=>ownerTx(A.tenant,session=>session.query('UPDATE grant_gift_links SET version=version+1 WHERE tenant_id=$1 AND link_id=$2',[A.tenant,first])),'23514',/unlinked gift link cannot change/);
  await ownerTx(A.tenant,session=>insertLink(session,A,linkRow(A,A.awarded,{gift_id:giftId})));
});

test('grant history is append-only for every role and rejects non-object or oversized details',async()=>{
  assert.ok((await ownerQuery("SELECT 1 FROM pg_trigger WHERE tgname IN ('grant_events_append_only','grant_events_no_truncate') HAVING count(*)=2")).rowCount===1);
  await main.tenantPool.withTransaction(A.tenant,session=>insertRow(session,'grant_events',eventRow(A,A.grant,{details:JSON.stringify({note:'ok'})})));
  await refused(()=>ownerTx(A.tenant,session=>session.query("UPDATE grant_events SET action='tampered' WHERE tenant_id=$1 AND event_id=$2",[A.tenant,A.event])),'55000');
  await refused(()=>ownerTx(A.tenant,session=>session.query('DELETE FROM grant_events WHERE tenant_id=$1 AND event_id=$2',[A.tenant,A.event])),'55000');
  await refused(()=>ownerTx(A.tenant,session=>session.query('TRUNCATE grant_events')),'55000');
  await refused(()=>ownerTx(A.tenant,session=>insertRow(session,'grant_events',eventRow(A,A.grant,{details:'[]'}))),'23514');
  await refused(()=>ownerTx(A.tenant,session=>session.query(
    "INSERT INTO grant_events(tenant_id,event_id,grant_id,target_type,target_id,action,actor_identity_id,details) SELECT $1,gen_random_uuid(),$2,'application',$2,'x.y',$3,jsonb_build_object('blob',string_agg(md5(g::text),'')) FROM generate_series(1,12000) g",[A.tenant,A.grant,A.owner])),'23514');
  await refused(()=>ownerTx(A.tenant,session=>insertRow(session,'grant_events',eventRow(A,A.grant,{target_type:'tenant'}))),'23514');
  await refused(()=>ownerTx(A.tenant,session=>insertRow(session,'grant_events',eventRow(A,A.grant,{action:''}))),'23514');
  const surviving=await ownerQuery('SELECT count(*)::int AS n FROM grant_events WHERE tenant_id=$1 AND event_id=$2',[A.tenant,A.event]);
  assert.equal(surviving.rows[0].n,1,'the seeded event is untouched');
});

test('membership_role returns the role of an active member of the current tenant only, and is not callable by PUBLIC',async()=>{
  const call=(scope,tenant,identity)=>main.tenantPool.withTenantSession(scope,async session=>(await session.query(
    'SELECT wimblo_platform.membership_role(requested.tenant_id,$2::uuid) AS role FROM (SELECT $1::uuid AS tenant_id) AS requested',[tenant,identity])).rows[0].role);
  assert.equal(await call(A.tenant,A.tenant,A.owner),'owner');
  assert.equal(await call(A.tenant,A.tenant,A.staff),'staff');
  assert.equal(await call(A.tenant,A.tenant,A.viewer),'viewer');
  assert.equal(await call(A.tenant,A.tenant,A.suspended),null,'a suspended member has no role');
  assert.equal(await call(A.tenant,A.tenant,B.owner),null,'a member of another tenant has no role here');
  assert.equal(await call(A.tenant,A.tenant,randomUUID()),null,'an unknown identity has no role');
  assert.equal(await call(A.tenant,B.tenant,B.owner),null,'a session cannot ask about a tenant other than its own');
  assert.equal(await call(B.tenant,B.tenant,B.owner),'owner');
  const {rows}=await ownerQuery(
    `SELECT p.prosecdef,COALESCE((SELECT bool_or(a.grantee=0) FROM aclexplode(p.proacl) a),false) AS public_execute,has_function_privilege($1::name,p.oid,'EXECUTE') AS tenant_execute
     FROM pg_proc p WHERE p.oid='wimblo_platform.membership_role(uuid,uuid)'::regprocedure`,[main.tenantRole]);
  assert.deepEqual(rows[0],{prosecdef:true,public_execute:false,tenant_execute:true});
});

test('migration 23 applies forward on a populated version 22 database without changing any existing row',async()=>{
  const db=await disposable('upgrade');
  const tenant=randomUUID(),identity=randomUUID(),party=randomUUID(),report=randomUUID();
  await db.owner.withAdminSession(session=>applyMigrations(session,{list:MIGRATIONS.slice(0,22)}));
  const version=await db.owner.withAdminSession(session=>session.query('SELECT max(version)::int AS version FROM wimblo_schema_migrations'));
  assert.equal(version.rows[0].version,22);
  await db.owner.withAdminSession(async session=>{
    const q=(sql,values)=>session.query(sql,values);
    await q("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Upgrade','north-america','us-east-1','us-east-1')",[tenant]);
    await q("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,'grants-upgrade@example.invalid','Upgrade','x')",[identity]);
    await q("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES(gen_random_uuid(),$1,$2,'owner','active')",[tenant,identity]);
    await q("INSERT INTO parties(tenant_id,party_id,party_type,display_name) VALUES($1,$2,'organization','Existing funder')",[tenant,party]);
    await q("INSERT INTO organizations(tenant_id,party_id,legal_name) VALUES($1,$2,'Existing funder')",[tenant,party]);
    await q("INSERT INTO crm_saved_reports(tenant_id,report_id,name,dataset,definition,owner_identity_id) VALUES($1,$2,'Existing report','gifts','{}'::jsonb,$3)",[tenant,report,identity]);
    await q("INSERT INTO wimblo_platform.tenant_modules(tenant_id,module_key,state,enabled_at) VALUES($1,'core','enabled',now()),($1,'fundraising','enabled',now())",[tenant]);
  });
  const snapshot=()=>db.owner.withAdminSession(session=>session.query(
    `SELECT (SELECT md5(string_agg(t::text,'|' ORDER BY t.party_id)) FROM parties t) AS parties,
            (SELECT md5(string_agg(t::text,'|' ORDER BY t.party_id)) FROM organizations t) AS organizations,
            (SELECT md5(string_agg(t::text,'|' ORDER BY t.report_id)) FROM crm_saved_reports t) AS reports,
            (SELECT md5(string_agg(t::text,'|' ORDER BY t.module_key)) FROM wimblo_platform.tenant_modules t) AS modules,
            (SELECT md5(string_agg(t::text,'|' ORDER BY t.membership_id)) FROM wimblo_platform.memberships t) AS memberships`)).then(result=>result.rows[0]);
  const before=await snapshot();
  const result=await db.owner.withAdminSession(session=>applyMigrations(session,{list:MIGRATIONS.slice(0,23)}));
  assert.deepEqual(result.applied.map(entry=>entry.version),[23]);
  assert.deepEqual(await snapshot(),before,'existing rows are untouched');
  const again=await db.owner.withAdminSession(session=>applyMigrations(session,{list:MIGRATIONS.slice(0,23)}));
  assert.deepEqual(again.applied,[],'applying again changes nothing');
  for(const table of TABLES){
    const {rows}=await db.owner.withAdminSession(session=>session.query(`SELECT count(*)::int AS n FROM ${table}`));
    assert.equal(rows[0].n,0,`${table} starts empty`);
  }
  // The existing report still satisfies the widened check and the two new datasets are accepted; an unknown one is not.
  for(const dataset of ['grants','grant_milestones'])await db.owner.withAdminSession(session=>session.query("INSERT INTO crm_saved_reports(tenant_id,report_id,name,dataset,definition,owner_identity_id) VALUES($1,gen_random_uuid(),$2,$2,'{}'::jsonb,$3)",[tenant,dataset,identity]));
  await refused(()=>db.owner.withAdminSession(session=>session.query("INSERT INTO crm_saved_reports(tenant_id,report_id,name,dataset,definition,owner_identity_id) VALUES($1,gen_random_uuid(),'Bad','invoices','{}'::jsonb,$2)",[tenant,identity])),'23514');
  const {rows}=await db.owner.withAdminSession(session=>session.query("SELECT conname,convalidated,pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid='crm_saved_reports'::regclass AND contype='c' AND pg_get_constraintdef(oid) LIKE '%dataset%'"));
  assert.equal(rows.length,1,'exactly one dataset check remains');
  assert.equal(rows[0].conname,'crm_saved_reports_dataset_check');assert.equal(rows[0].convalidated,true);
  for(const dataset of ['parties','leads','opportunities','tasks','activities','gifts','pledges','grants','grant_milestones'])assert.ok(rows[0].definition.includes(`'${dataset}'`),dataset);
  // Grants work end to end on the upgraded database.
  await db.owner.withAdminSession(session=>insertRow(session,'grant_applications',grantRow({tenant,funder:party,owner:identity})));
});

test('every new access path is usable by the planner at a realistic volume, for the exact shapes the repository sends',async()=>{
  const volume=await seedTenant('volume');
  await ownerTx(volume.tenant,async session=>{
    const ctx=volume;
    await session.query(
      `INSERT INTO grant_applications(tenant_id,grant_id,funder_party_id,name,currency,requested_cents,application_deadline,created_by_identity_id)
       SELECT $1::uuid,gen_random_uuid(),CASE WHEN g%2=0 THEN $2::uuid ELSE $4::uuid END,'Volume '||g,'USD',1000,date '2026-01-01'+(g%300),$3::uuid FROM generate_series(1,600) g`,[ctx.tenant,ctx.funder,ctx.owner,ctx.funder2]);
    await session.query(
      `INSERT INTO grant_milestones(tenant_id,milestone_id,grant_id,name,kind,due_date,owner_identity_id,created_by_identity_id)
       SELECT a.tenant_id,gen_random_uuid(),a.grant_id,'Milestone '||s,'report',date '2026-01-01'+((s*37)%400),CASE WHEN s%2=0 THEN $2::uuid ELSE $3::uuid END,$2::uuid
       FROM grant_applications a CROSS JOIN generate_series(1,4) s WHERE a.tenant_id=$1`,[ctx.tenant,ctx.owner,ctx.staff]);
    await session.query(
      `INSERT INTO grant_events(tenant_id,event_id,grant_id,target_type,target_id,action,actor_identity_id)
       SELECT a.tenant_id,gen_random_uuid(),a.grant_id,'application',a.grant_id,'grant.updated',$2::uuid FROM grant_applications a CROSS JOIN generate_series(1,3) s WHERE a.tenant_id=$1`,[ctx.tenant,ctx.owner]);
    await session.query(
      `INSERT INTO grant_documents(tenant_id,document_id,grant_id,title,category,doc_status,evidence_date,source,external_location,sha256,integrity_basis,added_by_identity_id)
       SELECT a.tenant_id,gen_random_uuid(),a.grant_id,'Doc '||s,'report','final',date '2026-05-01','external','https://example.org/'||s,$3,'staff_supplied',$2::uuid
       FROM grant_applications a CROSS JOIN generate_series(1,2) s WHERE a.tenant_id=$1 AND a.stage='awarded'`,[ctx.tenant,ctx.owner,'a'.repeat(64)]);
    return ctx;
  });
  for(const table of TABLES)await main.owner.withAdminSession(session=>session.query(`VACUUM (ANALYZE) ${table}`));
  const plan=async(sql,values)=>{
    const {rows}=await main.tenantPool.withTransaction(volume.tenant,async session=>{
      await session.query('SET LOCAL enable_seqscan = off');
      return session.query(`EXPLAIN (FORMAT JSON) ${sql}`,values);
    });
    const indexes=new Set(),walk=node=>{if(node['Index Name'])indexes.add(node['Index Name']);for(const child of node.Plans??[])walk(child);};
    walk(rows[0]['QUERY PLAN'][0].Plan);
    return indexes;
  };
  const expectations=[
    ['grant_applications_deadline','SELECT grant_id FROM grant_applications WHERE tenant_id=$1 AND application_deadline>=$2::date ORDER BY application_deadline,grant_id LIMIT 51',[volume.tenant,'2026-03-01']],
    ['grant_applications_stage_deadline','SELECT grant_id FROM grant_applications WHERE tenant_id=$1 AND stage=$2 ORDER BY application_deadline LIMIT 51',[volume.tenant,'awarded']],
    ['grant_applications_funder_deadline','SELECT grant_id FROM grant_applications WHERE tenant_id=$1 AND funder_party_id=$2 ORDER BY application_deadline LIMIT 51',[volume.tenant,volume.funder]],
    ['grant_documents_grant_created','SELECT document_id FROM grant_documents WHERE tenant_id=$1 AND grant_id=$2 ORDER BY created_at DESC,document_id',[volume.tenant,volume.awarded]],
    ['grant_milestones_due','SELECT milestone_id FROM grant_milestones WHERE tenant_id=$1 AND due_date>=$2::date AND due_date<=$3::date ORDER BY due_date,milestone_id LIMIT 51',[volume.tenant,'2026-03-01','2026-04-01']],
    ['grant_milestones_grant_due','SELECT milestone_id FROM grant_milestones WHERE tenant_id=$1 AND grant_id=$2 ORDER BY due_date',[volume.tenant,volume.awarded]],
    ['grant_milestones_owner_open',"SELECT milestone_id FROM grant_milestones WHERE tenant_id=$1 AND owner_identity_id=$2 AND status='open' ORDER BY due_date LIMIT 51",[volume.tenant,volume.staff]],
    ['grant_gift_links_active_gift_lookup','SELECT link_id FROM grant_gift_links WHERE tenant_id=$1 AND gift_id=$2 AND unlinked_at IS NULL',[volume.tenant,randomUUID()]],
    ['active_grant','SELECT link_id FROM grant_gift_links WHERE tenant_id=$1 AND grant_id=$2 AND unlinked_at IS NULL',[volume.tenant,volume.awarded]],
    ['grant_events_grant_at','SELECT event_id FROM grant_events WHERE tenant_id=$1 AND grant_id=$2 ORDER BY at DESC LIMIT 101',[volume.tenant,volume.grant]],
    ['grant_events_target','SELECT event_id FROM grant_events WHERE tenant_id=$1 AND target_type=$2 AND target_id=$3 ORDER BY at DESC',[volume.tenant,'application',volume.grant]]
  ];
  for(const [name,sql,values] of expectations){
    const used=await plan(sql,values);
    const valid=name==='active_grant'?[...used].some(index=>index==='grant_gift_links_active_grant'||index.endsWith('_active_gift_lookup')):used.has(name);
    assert.ok(valid,`${name} is not used for: ${sql} (planner used ${[...used].join(', ')||'no index'})`);
  }
});
