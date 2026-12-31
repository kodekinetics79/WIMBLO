import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,PERSISTENCE_CODES} from '../server/persistence/index.js';
import {
 applicationRoleGrants,assertRowLevelSecurityEffective,TENANT_TABLES,TENANT_FOUNDATION_TABLES,CONTROL_PLANE_TABLES,
 TENANT_READ_ONLY_TABLES,OBJECT_METADATA_PROTECTED_COLUMNS,OBJECT_METADATA_TENANT_UPDATABLE_COLUMNS
} from '../server/persistence/roles.js';

const ROLE='wimblo_app';

// ---------------------------------------------------------------- grants
test('the tenant role can only read tenants: lifecycle, residency and status are owner-controlled',()=>{
 assert.deepEqual([...TENANT_READ_ONLY_TABLES],['tenants','crm_party_merges']);
 const grants=applicationRoleGrants(ROLE);
 assert.ok(grants.includes(`GRANT SELECT ON tenants TO ${ROLE}`));
 assert.equal(grants.some(sql=>/^GRANT .*\b(INSERT|UPDATE|DELETE|TRUNCATE|ALL)\b.* ON tenants TO /.test(sql)),false);
 // Re-running grants against an already-provisioned role must take the old broad grant away.
 const revoke=grants.indexOf(`REVOKE ALL PRIVILEGES ON tenants FROM ${ROLE}`),grant=grants.indexOf(`GRANT SELECT ON tenants TO ${ROLE}`);
 assert.ok(revoke>=0&&revoke<grant,'REVOKE must precede the narrower GRANT');
});

test('merge lineage is read-only to the runtime role and writable grants fail boot',async()=>{
 const grants=applicationRoleGrants(ROLE),table='crm_party_merges';
 assert.ok(grants.includes(`GRANT SELECT ON ${table} TO ${ROLE}`));
 assert.ok(grants.indexOf(`REVOKE ALL PRIVILEGES ON ${table} FROM ${ROLE}`)<grants.indexOf(`GRANT SELECT ON ${table} TO ${ROLE}`));
 assert.equal(grants.some(sql=>/^GRANT .*\b(INSERT|UPDATE|DELETE|TRUNCATE|ALL)\b.* ON crm_party_merges TO /.test(sql)),false);
 for(const privilege of ['INSERT','UPDATE','DELETE','TRUNCATE'])
  assert.match((await isolationFailure(tenantSession({privileges:[{target:table,privilege}]}))).message,new RegExp(`crm_party_merges.*${privilege}`));
});

test('object_metadata keeps legal hold, retention and lifecycle state out of the tenant role\'s reach',()=>{
 const grants=applicationRoleGrants(ROLE);
 assert.ok(grants.includes(`GRANT SELECT, INSERT ON object_metadata TO ${ROLE}`));
 assert.equal(grants.some(sql=>/^GRANT .*\b(DELETE|TRUNCATE|ALL)\b.* ON object_metadata TO /.test(sql)),false,'a held row must not be removable by the tenant role');
 assert.equal(grants.some(sql=>/^GRANT UPDATE ON object_metadata TO /.test(sql)),false,'table-level UPDATE would cover the protected columns');
 const columnGrant=grants.find(sql=>sql.startsWith('GRANT UPDATE (')&&sql.includes(' ON object_metadata TO '));
 assert.ok(columnGrant,'a column-level UPDATE grant is expected');
 const granted=columnGrant.slice(columnGrant.indexOf('(')+1,columnGrant.indexOf(')')).split(',').map(name=>name.trim());
 assert.deepEqual(granted,[...OBJECT_METADATA_TENANT_UPDATABLE_COLUMNS]);
 for(const column of ['legal_hold','retain_until','state'])assert.equal(granted.includes(column),false,column);
 assert.deepEqual([...OBJECT_METADATA_PROTECTED_COLUMNS].sort(),['legal_hold','retain_until','state']);
 const revoke=grants.indexOf(`REVOKE ALL PRIVILEGES ON object_metadata FROM ${ROLE}`);
 assert.ok(revoke>=0&&revoke<grants.indexOf(columnGrant));
});

test('the column grant lists stay in step with the object_metadata table definition',()=>{
 const ddl=MIGRATIONS.find(entry=>entry.version===4).statements.find(sql=>sql.startsWith('CREATE TABLE object_metadata'));
 const body=ddl.slice(ddl.indexOf('(')+1,ddl.lastIndexOf(')'));
 const columns=body.split('\n').map(line=>line.trim()).filter(line=>/^[a-z_0-9]+ (uuid|text|integer|bigint|char\(\d+\)|boolean|date|timestamptz)(\s|,|$)/.test(line)).map(line=>line.split(' ')[0]);
 assert.ok(columns.length>=20,`parsed ${columns.length} columns`);
 const keys=['tenant_id','object_id','revision'];
 const classified=[...keys,...OBJECT_METADATA_PROTECTED_COLUMNS,...OBJECT_METADATA_TENANT_UPDATABLE_COLUMNS];
 assert.equal(new Set(classified).size,classified.length,'a column is classified twice');
 assert.deepEqual([...classified].sort(),[...columns].sort(),'every object_metadata column must be classified as key, protected or updatable');
});

// ------------------------------------------------- boot assertion fixture
const FOUNDATION=[...TENANT_FOUNDATION_TABLES,'wimblo_platform.sensitive_audit'].map(name=>({nspname:'wimblo_platform',relname:name.split('.')[1]}));
const goodRows=()=>[...TENANT_TABLES.map(relname=>({nspname:'public',relname})),...FOUNDATION].map(row=>({...row,relrowsecurity:true,relforcerowsecurity:true,isolating_policies:1}));
const FUNCTIONS=['public.wimblo_crm_donor_portal(text)','public.wimblo_crm_donor_party(text)','public.wimblo_crm_donor_email()','public.wimblo_crm_donor_proof(uuid,text)',
 'public.wimblo_crm_giving_page(text)','public.wimblo_crm_giving_page_account(text)','public.wimblo_crm_giving_page_paypal(text)','public.wimblo_crm_giving_account_tenant(text,text)','public.wimblo_crm_membership_assigned_version(uuid,uuid)','public.wimblo_crm_event_helper_version(uuid)','public.wimblo_crm_event_page(text)','public.wimblo_crm_volunteer_page(text)','public.wimblo_crm_event_online_seats(uuid,uuid,uuid)','public.wimblo_crm_event_paid_online(uuid,uuid)','public.wimblo_sales_teams()','wimblo_platform.can_reverse_import(uuid,uuid)','wimblo_platform.workspace_operator_actions()','public.wimblo_crm_event_gift_in_use(uuid)','public.wimblo_crm_held_parties()','public.wimblo_crm_sms_block(text,uuid,uuid)','public.wimblo_crm_party_group(uuid)','public.wimblo_crm_giving_match(uuid,text,date,bigint)','public.wimblo_crm_unsubscribe_proof(uuid)','public.wimblo_crm_same_person(uuid,uuid)','public.wimblo_crm_payment_status(text,uuid[],text[])','public.wimblo_crm_payment_due(text,uuid,text)','public.wimblo_crm_workspace_today()','public.wimblo_crm_import_payment_dependency(uuid)','public.wimblo_crm_import_assert_party_reversible(uuid,uuid)','public.wimblo_crm_connection_enabled()','public.wimblo_crm_manager_granted(uuid,integer,text)','public.wimblo_crm_customization_role(uuid)','public.wimblo_crm_api_key_stamp(uuid)','public.wimblo_crm_schedule_role(uuid)','public.wimblo_crm_write_gate()','public.wimblo_crm_merge_authorize(uuid,boolean)','public.wimblo_crm_merge_review(uuid,uuid)','public.wimblo_crm_merge_commit(uuid,jsonb,text,text,text,text)','public.wimblo_crm_merge_review_v2(uuid,uuid)','public.wimblo_crm_merge_commit_v2(uuid,jsonb,text,text,text,text)','public.wimblo_current_tenant()','wimblo_platform.tenant_state(uuid)','wimblo_platform.runnable_tenant_ids()','wimblo_platform.dead_letter_count()','wimblo_platform.lock_first_owner_workspace(uuid)','wimblo_platform.active_membership(uuid,uuid)','wimblo_platform.membership_role(uuid,uuid)','wimblo_platform.object_lifecycle_update(uuid,text,integer,text,text,boolean,date,timestamptz)','wimblo_platform.append_sensitive_audit(uuid,text,text,text,jsonb)'];

function tenantSession({reach=[],rls=goodRows(),privileges=[],executes=[],lacks=[]}={}){
 const seen={rlsParams:null,privilegeParams:null};
 const session={seen,async query(sql,params=[]){
  if(sql.includes('/*role:unprotected-reach*/'))return {rows:reach.map(problem=>({problem}))};
  if(sql.includes('FROM pg_roles'))return {rows:[{name:'wimblo_tenant',rolsuper:false,rolbypassrls:false}]};
  if(sql.includes('/*role:rls-tables*/')){seen.rlsParams=params;return {rows:rls};}
  if(sql.includes('/*role:protected-privileges*/')){
   seen.privilegeParams=params;
   const probes=JSON.parse(params[0]);
   return {rows:probes.map(probe=>({...probe,granted:privileges.some(held=>held.target===probe.target&&held.privilege===probe.privilege&&(held.column_name??null)===(probe.column_name??null))}))};
  }
  if(sql.includes('has_table_privilege'))return {rows:[...CONTROL_PLANE_TABLES,'wimblo_platform.control_audit'].map(object_name=>({object_name,has_privilege:false}))};
  if(sql.includes('has_function_privilege'))return {rows:[...executes.filter(signature=>params[0].includes(signature)).map(signature=>({signature,executable:true})),...FUNCTIONS.map(signature=>({signature,executable:['public.wimblo_crm_donor_portal(text)','public.wimblo_crm_donor_party(text)','public.wimblo_crm_donor_email()','public.wimblo_crm_donor_proof(uuid,text)','public.wimblo_crm_giving_page(text)','public.wimblo_crm_giving_page_account(text)','public.wimblo_crm_giving_page_paypal(text)','public.wimblo_crm_giving_account_tenant(text,text)','public.wimblo_crm_membership_assigned_version(uuid,uuid)','public.wimblo_crm_event_helper_version(uuid)','public.wimblo_crm_event_page(text)','public.wimblo_crm_volunteer_page(text)','public.wimblo_crm_event_online_seats(uuid,uuid,uuid)','public.wimblo_crm_event_paid_online(uuid,uuid)','public.wimblo_sales_teams()','wimblo_platform.can_reverse_import(uuid,uuid)','wimblo_platform.workspace_operator_actions()','public.wimblo_crm_event_gift_in_use(uuid)','public.wimblo_crm_held_parties()','public.wimblo_crm_sms_block(text,uuid,uuid)','public.wimblo_crm_party_group(uuid)','public.wimblo_crm_giving_match(uuid,text,date,bigint)','public.wimblo_crm_unsubscribe_proof(uuid)','public.wimblo_crm_same_person(uuid,uuid)','public.wimblo_crm_payment_status(text,uuid[],text[])','public.wimblo_crm_payment_due(text,uuid,text)','public.wimblo_crm_workspace_today()','public.wimblo_crm_import_payment_dependency(uuid)','public.wimblo_crm_import_assert_party_reversible(uuid,uuid)','public.wimblo_crm_connection_enabled()','public.wimblo_crm_manager_granted(uuid,integer,text)','public.wimblo_crm_customization_role(uuid)','public.wimblo_crm_api_key_stamp(uuid)','public.wimblo_crm_schedule_role(uuid)','public.wimblo_crm_write_gate()','public.wimblo_crm_merge_authorize(uuid,boolean)','public.wimblo_crm_merge_review(uuid,uuid)','public.wimblo_crm_merge_commit(uuid,jsonb,text,text,text,text)','public.wimblo_crm_merge_review_v2(uuid,uuid)','public.wimblo_crm_merge_commit_v2(uuid,jsonb,text,text,text,text)','public.wimblo_current_tenant()','wimblo_platform.active_membership(uuid,uuid)','wimblo_platform.membership_role(uuid,uuid)','wimblo_platform.object_lifecycle_update(uuid,text,integer,text,text,boolean,date,timestamptz)','wimblo_platform.append_sensitive_audit(uuid,text,text,text,jsonb)'].includes(signature)&&!lacks.includes(signature)}))]};
  throw new Error(`Unexpected tenant-role assertion query: ${sql}`);
 }};
 return session;
}
async function isolationFailure(session){
 let failure;
 try{await assertRowLevelSecurityEffective(session);}catch(error){failure=error;}
 assert.ok(failure,'unsafe tenant database configuration unexpectedly passed boot');
 assert.equal(failure.code,PERSISTENCE_CODES.ISOLATION);
 return failure;
}

test('boot accepts a correctly provisioned tenant role and asks about the platform tables by schema and name',async()=>{
 const session=tenantSession();
 const result=await assertRowLevelSecurityEffective(session);
 assert.equal(result.forced,true);
 assert.equal(result.tables,TENANT_TABLES.length+TENANT_FOUNDATION_TABLES.length+1);
 assert.deepEqual(session.seen.rlsParams[1],[...TENANT_FOUNDATION_TABLES,'wimblo_platform.sensitive_audit'].map(name=>name.split('.')[1]));
});

// The server calls the _v2 pair. The older pair stays required so that this role also suits the previous release's calls.
for(const signature of ['public.wimblo_crm_merge_review_v2(uuid,uuid)','public.wimblo_crm_merge_commit_v2(uuid,jsonb,text,text,text,text)','public.wimblo_crm_merge_review(uuid,uuid)','public.wimblo_crm_merge_commit(uuid,jsonb,text,text,text,text)']){
 test(`boot refuses a tenant role that may not run ${signature}`,async()=>{
  const failure=await isolationFailure(tenantSession({lacks:[signature]}));
  assert.ok(failure.message.includes(`${signature} (required execute missing)`),failure.message);
 });
}

for(const table of TENANT_FOUNDATION_TABLES){
 const name=table.split('.')[1];
 test(`boot refuses to serve when ${table} is not protected`,async()=>{
  const variants=[
   ['row-level security disabled',row=>({...row,relrowsecurity:false})],
   ['row-level security not forced',row=>({...row,relforcerowsecurity:false})],
   ['no tenant-isolating policy',row=>({...row,isolating_policies:0})]
  ];
  for(const [expected,mutate] of variants){
   const rows=goodRows().map(row=>row.nspname==='wimblo_platform'&&row.relname===name?mutate(row):row);
   const failure=await isolationFailure(tenantSession({rls:rows}));
   assert.match(failure.message,new RegExp(table.replace('.','\\.')));
   assert.match(failure.message,new RegExp(expected));
  }
  const missing=goodRows().filter(row=>!(row.nspname==='wimblo_platform'&&row.relname===name));
  assert.match((await isolationFailure(tenantSession({rls:missing}))).message,new RegExp(`${table.replace('.','\\.')} \\(missing\\)`));
 });
}

test('a same-named table in the wrong schema does not satisfy the platform check',async()=>{
 const rows=goodRows().map(row=>row.relname==='tenant_modules'?{...row,nspname:'public'}:row);
 assert.match((await isolationFailure(tenantSession({rls:rows}))).message,/wimblo_platform\.tenant_modules \(missing\)/);
});

test('boot still refuses a public tenant table without forced row-level security',async()=>{
 const rows=goodRows().map(row=>row.relname==='parties'?{...row,relforcerowsecurity:false}:row);
 assert.match((await isolationFailure(tenantSession({rls:rows}))).message,/parties \(row-level security not forced/);
});

test('boot refuses a tenant role that can write tenants or remove object metadata',async()=>{
 for(const [held,pattern] of [
  [{target:'tenants',privilege:'INSERT'},/tenants.*INSERT/],
  [{target:'tenants',privilege:'UPDATE'},/tenants.*UPDATE/],
  [{target:'tenants',privilege:'DELETE'},/tenants.*DELETE/],
  [{target:'object_metadata',privilege:'DELETE'},/object_metadata.*DELETE/]
 ]){
  const failure=await isolationFailure(tenantSession({privileges:[held]}));
  assert.match(failure.message,pattern);
 }
});

test('boot refuses a tenant role that can UPDATE legal hold, retention or lifecycle state',async()=>{
 for(const column of ['legal_hold','retain_until','state']){
  const failure=await isolationFailure(tenantSession({privileges:[{target:'object_metadata',column_name:column,privilege:'UPDATE'}]}));
  assert.match(failure.message,new RegExp(`object_metadata\\.${column}`));
 }
});

test('the protected-privilege probe covers table-level and column-level grants for every protected column',async()=>{
 const session=tenantSession();
 await assertRowLevelSecurityEffective(session);
 const probes=JSON.parse(session.seen.privilegeParams[0]);
 const has=(target,privilege,column=null)=>probes.some(probe=>probe.target===target&&probe.privilege===privilege&&(probe.column_name??null)===column);
 for(const privilege of ['INSERT','UPDATE','DELETE','TRUNCATE'])assert.ok(has('tenants',privilege),`tenants ${privilege}`);
 for(const privilege of ['DELETE','TRUNCATE'])assert.ok(has('object_metadata',privilege),`object_metadata ${privilege}`);
 for(const column of ['legal_hold','retain_until','state'])assert.ok(has('object_metadata','UPDATE',column),column);
});

test('startup refuses a role that can change or delete the contact hold history',async()=>{
 for(const privilege of ['UPDATE','DELETE','TRUNCATE'])
  assert.match((await isolationFailure(tenantSession({privileges:[{target:'party_contact_holds',privilege}]}))).message,new RegExp('party_contact_holds '+privilege));
});

test('startup refuses schedule deletion, truncation and updates to immutable scheduling fields',async()=>{
 const table='crm_report_schedules';
 for(const privilege of ['DELETE','TRUNCATE'])
  assert.match((await isolationFailure(tenantSession({privileges:[{target:table,privilege}]}))).message,new RegExp(table+'.*'+privilege));
 for(const column_name of ['tenant_id','schedule_id','report_id','report_version','owner_identity_id','due_at','created_at','series_id','series_index','series_count','frequency'])
  assert.match((await isolationFailure(tenantSession({privileges:[{target:table,column_name,privilege:'UPDATE'}]}))).message,new RegExp(table+'.*'+column_name));
});

test('boot refuses a tenant role that can reach anything off its list, and names it',async()=>{
 assert.match((await isolationFailure(tenantSession({reach:['relation public.leaky_view','membership in role neon_superuser']}))).message,
  /leaky_view, membership in role neon_superuser/);
});

for(const table of TENANT_FOUNDATION_TABLES){
 const name=table.split('.')[1];
 test(`boot refuses to serve when ${table} is not protected`,async()=>{
  const variants=[
   ['row-level security disabled',row=>({...row,relrowsecurity:false})],
   ['row-level security not forced',row=>({...row,relforcerowsecurity:false})],
   ['no tenant-isolating policy',row=>({...row,isolating_policies:0})]
  ];
  for(const [expected,mutate] of variants){
   const rows=goodRows().map(row=>row.nspname==='wimblo_platform'&&row.relname===name?mutate(row):row);
   const failure=await isolationFailure(tenantSession({rls:rows}));
   assert.match(failure.message,new RegExp(table.replace('.','\\.')));
   assert.match(failure.message,new RegExp(expected));
  }
  const missing=goodRows().filter(row=>!(row.nspname==='wimblo_platform'&&row.relname===name));
  assert.match((await isolationFailure(tenantSession({rls:missing}))).message,new RegExp(`${table.replace('.','\\.')} \\(missing\\)`));
 });
}
