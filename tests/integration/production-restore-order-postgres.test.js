import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createPostgresPool,createPostgresRepository,applyMigrations,applicationRoleGrants} from '../../server/persistence/index.js';
import {SELF_REFERENCES} from '../../server/persistence/postgresRepository.js';
import {TENANT_TABLES,TENANT_FOUNDATION_TABLES,SENSITIVE_AUDIT_TABLES} from '../../server/persistence/roles.js';

// A restore replays rows one at a time in the backup's order. A reference from a row to another row of the same
// table is checked at once, so the restore must write the named row first, however the backup happens to list them.
const BASE=process.env.WIMBLO_FOUNDATION_VERIFY_PG_URL||'postgres://wimblo_admin:wimblo-foundation@127.0.0.1:57733/wimblo_foundation';
const stamp=`${process.pid}_${randomUUID().replaceAll('-','').slice(0,12)}`,ownerRole=`order_o_${stamp}`,tenantRole=`order_t_${stamp}`;
const databases=[`order_source_${stamp}`,`order_target_${stamp}`],password='local-order-only',pools=[];
let admin,owner,restoreOwner,tenantPool;

before(async()=>{
 const parsed=new URL(BASE);
 if(!['127.0.0.1','localhost','[::1]'].includes(parsed.hostname))throw new Error('Restore order checks require a loopback PostgreSQL server.');
 admin=createPostgresPool({connectionString:BASE,acquireAttempts:1,connectionTimeoutMs:3000});
 await admin.withAdminSession(async s=>{
  await s.query(`CREATE ROLE ${ownerRole} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS PASSWORD '${password}'`);
  await s.query(`CREATE ROLE ${tenantRole} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${password}'`);
  for(const db of databases)await s.query(`CREATE DATABASE ${db} OWNER ${ownerRole}`);
 });
 const poolFor=(db,role)=>{const url=new URL(BASE);url.pathname='/'+db;url.username=role;url.password=password;const pool=createPostgresPool({connectionString:url.toString(),max:2});pools.push(pool);return pool;};
 [owner,restoreOwner]=databases.map(db=>poolFor(db,ownerRole));
 for(const pool of [owner,restoreOwner])await pool.withAdminSession(async s=>{await applyMigrations(s);for(const grant of applicationRoleGrants(tenantRole))await s.query(grant);});
 tenantPool=poolFor(databases[0],tenantRole);
});
after(async()=>{
 for(const pool of pools.reverse())await pool.end();
 await admin?.withAdminSession(async s=>{for(const db of databases)await s.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);for(const role of [tenantRole,ownerRole])await s.query(`DROP ROLE IF EXISTS ${role}`);});
 await admin?.end();
});

// Every row is inserted with the same timestamp, so the backup's by-value order falls through to the IDs.
const AT='2026-01-01T00:00:00.000Z';
const id=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const insert=(s,table,row)=>s.query(`INSERT INTO ${table}(${Object.keys(row).join(',')}) VALUES(${Object.keys(row).map((_,i)=>'$'+(i+1)).join(',')})`,Object.values(row));

// One tenant per test, present in both databases with the same membership.
async function makeTenant(){
 const tenantId=randomUUID(),identityId=randomUUID(),partyId=randomUUID();
 for(const pool of [owner,restoreOwner])await pool.withAdminSession(async s=>{
  await s.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Order fixture','north-america','us-east-1','us-east-1')",[tenantId]);
  await s.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Order actor','fixture')",[identityId,`${identityId}@example.invalid`]);
  await insert(s,'wimblo_platform.memberships',{membership_id:randomUUID(),tenant_id:tenantId,identity_id:identityId,role:'owner',status:'active'});
 });
 return {tenantId,identityId,partyId};
}
async function seedDonor(s,{tenantId,identityId,partyId}){
 await insert(s,'parties',{tenant_id:tenantId,party_id:partyId,party_type:'person',display_name:'Order donor'});
 await insert(s,'people',{tenant_id:tenantId,party_id:partyId,first_name:'Order',last_name:'Donor'});
 await insert(s,'fundraising_settings',{tenant_id:tenantId,base_currency:'USD'});
 await insert(s,'fundraising_receipt_profiles',{tenant_id:tenantId,profile_version:1,organization_name:'Hope',address:'1 Main St',tax_identifier:'12-3456789',signature_label:'Treasurer',approved_by_identity_id:identityId,approved_at:AT});
}
async function seedGift(s,{tenantId,identityId,partyId}){
 const giftId=randomUUID(),designationId=randomUUID();
 await insert(s,'fundraising_designations',{tenant_id:tenantId,designation_id:designationId,name:'General fund',created_at:AT,updated_at:AT});
 await insert(s,'fundraising_gifts',{tenant_id:tenantId,gift_id:giftId,party_id:partyId,gift_date:'2025-03-15',amount_cents:2500,currency:'USD',gift_type:'cash',payment_method:'check',recorded_by_identity_id:identityId,idempotency_key:`order-${giftId}`,request_sha256:'0'.repeat(64)});
 await insert(s,'fundraising_gift_allocations',{tenant_id:tenantId,gift_id:giftId,designation_id:designationId,amount_cents:2500,currency:'USD'});
 return giftId;
}
// Replaced receipts are voided; only the newest one is still live.
let issued=0;
const receiptFacts=({tenantId,identityId,partyId},earlier,newest)=>({tenant_id:tenantId,party_id:partyId,currency:'USD',profile_version:1,snapshot:'{}',snapshot_sha256:'a'.repeat(64),monetary_cents:2500,prepared_by_identity_id:identityId,created_at:AT,
 prior_receipt_id:earlier,reissue_reason:earlier?'Corrected':null,
 // Only an issued receipt can be voided.
 ...(newest?{status:'prepared'}:{status:'voided',receipt_number:`ORDER-${++issued}`,issue_channel:'print',printed:true,hand_signed:true,issue_date:'2026-01-01',issued_by_identity_id:identityId,void_reason:'Replaced',voided_by_identity_id:identityId})});

// Each case seeds a chain: ids run from the first row to the last one, each naming the one before it.
const CASES={
 fundraising_receipts:{key:'receipt_id',seed:async(s,tenant,ids)=>{
  await seedDonor(s,tenant);
  const giftId=await seedGift(s,tenant);
  for(const [index,receiptId] of ids.entries())await insert(s,'fundraising_receipts',{...receiptFacts(tenant,ids[index-1]??null,index===ids.length-1),receipt_id:receiptId,gift_id:giftId});
 }},
 fundraising_annual_receipts:{key:'annual_receipt_id',seed:async(s,tenant,ids)=>{
  await seedDonor(s,tenant);
  for(const [index,receiptId] of ids.entries())await insert(s,'fundraising_annual_receipts',{...receiptFacts(tenant,ids[index-1]??null,index===ids.length-1),annual_receipt_id:receiptId,calendar_year:2025,gift_count:1});
 }},
 fundraising_designations:{key:'designation_id',seed:async(s,{tenantId},ids)=>{
  for(const [index,designationId] of ids.entries())await insert(s,'fundraising_designations',{tenant_id:tenantId,designation_id:designationId,name:`Fund ${index}`,parent_designation_id:ids[index-1]??null,created_at:AT,updated_at:AT});
 }},
 grant_documents:{key:'document_id',seed:async(s,{tenantId,identityId},ids)=>{
  const funder=randomUUID(),grantId=randomUUID();
  await insert(s,'parties',{tenant_id:tenantId,party_id:funder,party_type:'organization',display_name:'Order funder'});
  await insert(s,'organizations',{tenant_id:tenantId,party_id:funder,legal_name:'Order funder'});
  await insert(s,'grant_applications',{tenant_id:tenantId,grant_id:grantId,funder_party_id:funder,name:'Order grant',currency:'USD',requested_cents:1000,application_deadline:'2026-06-01',created_by_identity_id:identityId});
  for(const [index,documentId] of ids.entries())await insert(s,'grant_documents',{tenant_id:tenantId,document_id:documentId,grant_id:grantId,title:`Draft ${index}`,category:'proposal',doc_status:'draft',evidence_date:'2026-01-01',source:'external',external_location:'Shared drive',sha256:'b'.repeat(64),integrity_basis:'staff_supplied',supersedes_document_id:ids[index-1]??null,added_by_identity_id:identityId,created_at:AT});
 }},
 grant_expenditures:{key:'expenditure_id',seed:async(s,{tenantId,identityId},[entry,reversal])=>{
  const funder=randomUUID(),grantId=randomUUID();
  await insert(s,'parties',{tenant_id:tenantId,party_id:funder,party_type:'organization',display_name:'Order funder'});
  await insert(s,'organizations',{tenant_id:tenantId,party_id:funder,legal_name:'Order funder'});
  await insert(s,'grant_applications',{tenant_id:tenantId,grant_id:grantId,funder_party_id:funder,name:'Order grant',currency:'USD',requested_cents:1000,application_deadline:'2026-06-01',created_by_identity_id:identityId});
  const spending={tenant_id:tenantId,grant_id:grantId,currency:'USD',spent_on:'2026-01-01',category:'Supplies',description:'Books',actor_identity_id:identityId,at:AT};
  await insert(s,'grant_expenditures',{...spending,expenditure_id:entry,amount_cents:700});
  await insert(s,'grant_expenditures',{...spending,expenditure_id:reversal,amount_cents:-700,reverses_id:entry,reason:'Wrong grant'});
 }},
 fundraising_fiscal_assignments:{key:'assignment_id',seed:async(s,tenant,ids)=>{
  await seedDonor(s,tenant);
  const giftId=await seedGift(s,tenant);
  for(const [index,assignmentId] of ids.entries())await insert(s,'fundraising_fiscal_assignments',{tenant_id:tenant.tenantId,assignment_id:assignmentId,gift_id:giftId,assignment_version:index+1,fiscal_start_year:2025,fiscal_start_month:7,previous_assignment_id:ids[index-1]??null,reason:'Order check',assigned_by_identity_id:tenant.identityId,assigned_at:AT});
 }}
};

const relations=[...TENANT_TABLES,...TENANT_FOUNDATION_TABLES,...SENSITIVE_AUDIT_TABLES].filter(name=>name!=='tenants');
const rowsOf=(pool,table,tenantId)=>pool.withAdminSession(async s=>(await s.query(`SELECT row_to_json(t)::text AS row FROM ${table} t WHERE tenant_id=$1 ORDER BY 1`,[tenantId])).rows.map(r=>r.row));
async function assertNothingLeft(tenantId){
 for(const table of relations)assert.deepEqual(await rowsOf(restoreOwner,table,tenantId),[],`failed restore leaves no rows: ${table}`);
}
async function backupOf(table,count){
 const tenant=await makeTenant(),{key,seed}=CASES[table];
 // Later rows get smaller IDs, so the backup lists them before the rows they name.
 const ids=Array.from({length:count},(_,index)=>id(count-index));
 await owner.withTransaction(tenant.tenantId,s=>seed(s,tenant,ids));
 const source=await createPostgresRepository({pool:tenantPool,tenantId:tenant.tenantId,ensureTenant:false});
 const dump=await source.exportTenant();
 const listed=dump.tenantData[table].map(row=>row[key]).filter(value=>ids.includes(value));
 assert.deepEqual(listed,[...ids].reverse(),'premise: the backup lists the later row first');
 const target=await createPostgresRepository({pool:restoreOwner,tenantId:tenant.tenantId,ensureTenant:false,requireRowLevelSecurity:false,allowOwnerRestore:true});
 return {...tenant,key,ids,dump,target};
}
async function assertRestores(table,count){
 const {tenantId,dump,target}=await backupOf(table,count);
 await target.importTenant(dump);
 const original=await rowsOf(owner,table,tenantId);
 assert.ok(original.length>=count);
 assert.deepEqual(await rowsOf(restoreOwner,table,tenantId),original);
}

for(const table of Object.keys(CASES))test(`${table}: a row listed before the row it names restores`,()=>assertRestores(table,2));
for(const table of ['fundraising_designations','fundraising_receipts'])test(`${table}: a chain of three listed newest first restores`,()=>assertRestores(table,3));

for(const table of Object.keys(CASES))test(`${table}: a damaged backup is refused and leaves nothing`,async()=>{
 const {tenantId,key,ids:[first,later],dump,target}=await backupOf(table,2);
 const earlier={fundraising_designations:'parent_designation_id',grant_documents:'supersedes_document_id',grant_expenditures:'reverses_id',fundraising_fiscal_assignments:'previous_assignment_id'}[table]??'prior_receipt_id';
 const missing=structuredClone(dump);
 missing.tenantData[table].find(row=>row[key]===later)[earlier]=randomUUID();
 await assert.rejects(target.importTenant(missing),/foreign key/i);
 await assertNothingLeft(tenantId);
 // Two rows naming each other: give the first row what the later one carries about its predecessor.
 const loop=structuredClone(dump),rows=loop.tenantData[table];
 const head=rows.find(row=>row[key]===first),tail=rows.find(row=>row[key]===later);
 head[earlier]=later;
 if('reissue_reason' in head)head.reissue_reason=tail.reissue_reason;
 if('assignment_version' in head)head.assignment_version=3;
 if('reverses_id' in head)Object.assign(head,{reason:tail.reason,amount_cents:tail.amount_cents});
 await assert.rejects(target.importTenant(loop),/foreign key/i);
 await assertNothingLeft(tenantId);
});

test('a backup restores opportunity gift links with their whole history',async()=>{
 const tenant=await makeTenant(),{tenantId,identityId,partyId}=tenant;
 await owner.withTransaction(tenantId,async s=>{
  await seedDonor(s,tenant);
  const giftId=await seedGift(s,tenant),pipelineId=randomUUID(),stageId=randomUUID(),opportunityId=randomUUID();
  await insert(s,'pipelines',{tenant_id:tenantId,pipeline_id:pipelineId,name:'Major gifts'});
  await insert(s,'pipeline_stages',{tenant_id:tenantId,stage_id:stageId,pipeline_id:pipelineId,name:'Asked',kind:'open',position:1,probability:50});
  await insert(s,'opportunities',{tenant_id:tenantId,opportunity_id:opportunityId,party_id:partyId,pipeline_id:pipelineId,stage_id:stageId,name:'Ask',amount_cents:10000,currency:'USD',probability:50,expected_close_date:'2027-01-01'});
  for(const [version,linked] of [[1,true],[2,false],[3,true]])await s.query(`INSERT INTO opportunity_gift_links
   (tenant_id,record_id,version,linked,opportunity_id,gift_id,reason,actor_identity_id,request_id,request_sha256,at)
   VALUES($1,$2,$3,$4,$5,$2,$6,$7,$8,$9,$10)`,[tenantId,giftId,version,linked,opportunityId,linked?null:'Order check',identityId,randomUUID(),'a'.repeat(64),AT]);
 });
 const source=await createPostgresRepository({pool:tenantPool,tenantId,ensureTenant:false});
 const dump=await source.exportTenant();
 const target=await createPostgresRepository({pool:restoreOwner,tenantId,ensureTenant:false,requireRowLevelSecurity:false,allowOwnerRestore:true});
 await target.importTenant(dump);
 const original=await rowsOf(owner,'opportunity_gift_links',tenantId);
 assert.equal(original.length,3);
 assert.deepEqual(await rowsOf(restoreOwner,'opportunity_gift_links',tenantId),original);
});

test('every replayed table with an immediately checked reference to itself is declared for ordering',async()=>{
 const {rows}=await owner.withAdminSession(s=>s.query(`SELECT CASE WHEN n.nspname='public' THEN c.relname ELSE n.nspname||'.'||c.relname END AS name,
   named.attname AS key,pointer.attname AS earlier
  FROM pg_constraint f JOIN pg_class c ON c.oid=f.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
  CROSS JOIN LATERAL unnest(f.conkey,f.confkey) AS pair(from_column,to_column)
  JOIN pg_attribute pointer ON pointer.attrelid=c.oid AND pointer.attnum=pair.from_column
  JOIN pg_attribute named ON named.attrelid=c.oid AND named.attnum=pair.to_column
  WHERE f.contype='f' AND f.conrelid=f.confrelid AND NOT f.condeferred AND pair.from_column<>pair.to_column`));
 const found=rows.filter(row=>relations.includes(row.name)).map(({name,key,earlier})=>`${name}: ${earlier} -> ${key}`).sort();
 const declared=Object.entries(SELF_REFERENCES).map(([name,[key,earlier]])=>`${name}: ${earlier} -> ${key}`).sort();
 assert.deepEqual(found,declared);
});
