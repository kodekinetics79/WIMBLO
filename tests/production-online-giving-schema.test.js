import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,TENANT_TABLES,applicationRoleGrants,controlPlaneRoleGrants,planMigrations} from '../server/persistence/index.js';
import {PERSISTENCE_CODES as C} from '../server/persistence/contract.js';
import {classifyError} from '../server/persistence/pool.js';
import {createGivingRepository} from '../server/production/giving/givingRepository.js';

const TABLES=['giving_accounts','giving_pages','online_donations','online_donation_events'];
const sql=(MIGRATIONS[93]?.statements??[]).join('\n');
const table=name=>sql.match(new RegExp(`CREATE TABLE ${name}\\(([\\s\\S]*?)\\n \\)`))?.[1]??'';

test('migration 94 adds online giving after 93 without changing what came before',()=>{
 const history=MIGRATIONS.slice(0,93).map(({version,name,checksum})=>({version,name,checksum}));
 assert.equal(history.at(-1).checksum,'1df6da59c5752821ff5920915b8e7e101a6edded2c0ff67f7420a27d01b45f45');
 assert.deepEqual(planMigrations(history,MIGRATIONS.slice(0,94)).pending.map(row=>[row.version,row.name]),[[94,'crm-online-giving']]);
 for(const fragment of ['wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true','max(version) FROM public.wimblo_schema_migrations)=94'])assert.ok(sql.includes(fragment),fragment);
});

test('every online giving table is tenant isolated, write guarded and cannot be cleared',()=>{
 for(const name of TABLES){
  for(const fragment of [`ALTER TABLE ${name} ENABLE ROW LEVEL SECURITY`,`ALTER TABLE ${name} FORCE ROW LEVEL SECURITY`,
   `CREATE POLICY ${name}_tenant_isolation ON ${name} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
   `CREATE POLICY ${name}_administrator ON ${name} AS RESTRICTIVE FOR SELECT`,
   `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON ${name}`,
   `CREATE TRIGGER online_giving_guard BEFORE INSERT OR UPDATE OR DELETE ON ${name}`,
   `CREATE TRIGGER online_giving_no_truncate BEFORE TRUNCATE ON ${name}`])assert.ok(sql.includes(fragment),fragment);
  assert.ok(!controlPlaneRoleGrants('wimblo_control').some(row=>row.startsWith('GRANT')&&row.includes(name)),name);
 }
});

test('the record holds no party, no secret and one account per workspace and per charity',()=>{
 for(const absent of ['party_id','gift_id','actor_identity_id'])assert.ok(!table('online_donations').includes(absent),absent);
 assert.doesNotMatch(sql,/secret|card_number|\bcvc\b/i);
 assert.ok(table('giving_accounts').includes('PRIMARY KEY (tenant_id,provider)'));
 assert.ok(table('giving_accounts').includes('UNIQUE (provider,provider_account_id)'));
 assert.ok(table('giving_pages').includes('UNIQUE (public_slug)'));
 assert.ok(table('online_donation_events').includes('PRIMARY KEY (tenant_id,provider,provider_event_id)'));
 assert.ok(table('online_donation_events').includes("body_sha256 text NOT NULL CHECK (body_sha256 ~ '^[0-9a-f]{64}$')"));
 // The two lookups that run before a workspace is known, and nothing else, step outside the tenant boundary.
 assert.deepEqual((MIGRATIONS[93]?.statements??[]).filter(row=>row.includes('SECURITY DEFINER')&&row.startsWith('CREATE FUNCTION')).map(row=>row.match(/FUNCTION (\S+?)\(/)[1]),
  ['public.wimblo_crm_giving_page','public.wimblo_crm_giving_account_tenant']);
 for(const row of (MIGRATIONS[93]?.statements??[]).filter(text=>text.startsWith('CREATE FUNCTION')))assert.match(row,/SET search_path=pg_catalog AS/);
});

test('the application role can add rows and change only the columns that move',()=>{
 for(const [before,after] of [['fundraising_designations','giving_pages'],['giving_accounts','online_donations'],['giving_pages','online_donations'],['online_donations','online_donation_events']])
  assert.ok(TENANT_TABLES.includes(before)&&TENANT_TABLES.indexOf(after)>TENANT_TABLES.indexOf(before),after);
 const grants=applicationRoleGrants('wimblo_app');
 for(const name of TABLES)assert.deepEqual(grants.filter(row=>new RegExp(`ON ${name} `).test(row)),[
  `REVOKE ALL PRIVILEGES ON ${name} FROM wimblo_app`,`GRANT SELECT, INSERT ON ${name} TO wimblo_app`,
  ...({giving_pages:['GRANT UPDATE (title, designation_id, minimum_minor, maximum_minor, daily_limit, status, version, actor_identity_id, updated_at) ON giving_pages TO wimblo_app'],
   online_donations:['GRANT UPDATE (session_id, provider_reference, status) ON online_donations TO wimblo_app']}[name]??[])]);
 for(const fn of ['public.wimblo_crm_giving_page(text)','public.wimblo_crm_giving_account_tenant(text,text)'])
  assert.ok(grants.some(row=>row.startsWith('GRANT EXECUTE')&&row.includes(fn)),fn);
});

const monthly=(MIGRATIONS[94]?.statements??[]).join('\n');
test('migration 95 adds monthly gifts and leaves migration 94 as it was applied',()=>{
 const history=MIGRATIONS.slice(0,94).map(({version,name,checksum})=>({version,name,checksum}));
 assert.equal(history.at(-1).checksum,'392f1f4bae6f07eb82616efff0542a5850576ad10edb423e63d56fdfe2973c68');
 assert.deepEqual(planMigrations(history,MIGRATIONS.slice(0,95)).pending.map(row=>[row.version,row.name]),[[95,'crm-monthly-gifts']]);
 for(const fragment of ['wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true','max(version) FROM public.wimblo_schema_migrations)=95',
  'ALTER TABLE online_monthly_gifts FORCE ROW LEVEL SECURITY','CREATE POLICY online_monthly_gifts_tenant_isolation','CREATE POLICY online_monthly_gifts_administrator ON online_monthly_gifts AS RESTRICTIVE FOR SELECT',
  'CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON online_monthly_gifts','CREATE TRIGGER online_giving_guard BEFORE INSERT OR UPDATE OR DELETE ON online_monthly_gifts',
  'CREATE TRIGGER online_giving_no_truncate BEFORE TRUNCATE ON online_monthly_gifts','UNIQUE (tenant_id,provider,subscription_id)',
  // A charge has the workspace, page, account and currency of its promise.
  'FOREIGN KEY (tenant_id,monthly_id,page_id,provider,provider_account_id,currency) REFERENCES online_monthly_gifts(tenant_id,monthly_id,page_id,provider,provider_account_id,currency)'])assert.ok(monthly.includes(fragment),fragment);
 assert.doesNotMatch(monthly,/party_id|gift_id|secret/i);
 assert.deepEqual([...monthly.matchAll(/CREATE FUNCTION (\S+?)\([^]*?SECURITY (DEFINER|INVOKER) SET search_path=pg_catalog/g)].map(row=>[row[1],row[2]]),
  [['public.wimblo_crm_monthly_gift_guard','INVOKER'],['public.wimblo_crm_giving_page_account','DEFINER']]);
});

test('the application role can change only the state and subscription of a monthly gift',()=>{
 assert.ok(TENANT_TABLES.indexOf('online_monthly_gifts')>TENANT_TABLES.indexOf('giving_pages'));
 assert.ok(TENANT_TABLES.indexOf('online_monthly_gifts')<TENANT_TABLES.indexOf('online_donations'));
 const grants=applicationRoleGrants('wimblo_app');
 assert.deepEqual(grants.filter(row=>/ON online_monthly_gifts /.test(row)),['REVOKE ALL PRIVILEGES ON online_monthly_gifts FROM wimblo_app',
  'GRANT SELECT, INSERT ON online_monthly_gifts TO wimblo_app','GRANT UPDATE (subscription_id, state, state_at, version) ON online_monthly_gifts TO wimblo_app']);
 assert.ok(grants.some(row=>row.startsWith('GRANT EXECUTE')&&row.includes('public.wimblo_crm_giving_page_account(text)')));
 assert.ok(!controlPlaneRoleGrants('wimblo_control').some(row=>row.startsWith('GRANT')&&row.includes('online_monthly_gifts')));
});

test('a refused giving write is a conflict, not an outage',()=>{
 for(const constraint of ['online_giving_conflict','online_giving_daily_limit'])
  assert.equal(classifyError(Object.assign(new Error('no'),{code:'23514',constraint})).code,C.CONFLICT,constraint);
});

test('bad input is refused before any database call',async()=>{
 const none=()=>assert.fail('No database call');
 const giving=createGivingRepository({tenantPool:{withTransaction:none,withAdminSession:none},moduleService:{},auditService:{}});
 const tenantId='11111111-1111-4111-8111-111111111111',good={tenantId,slug:'winter',donorName:'Sam Lee',donorEmail:'sam@example.invalid',amountMinor:2500};
 for(const bad of [{amountMinor:1.5},{amountMinor:0},{amountMinor:'2500'},{donorName:' '},{donorName:'Sam\nLee'},{donorEmail:'sam'},{donorEmail:'a b@example.invalid'},{extra:1}])
  await assert.rejects(async()=>giving.reserve({...good,...bad}),{code:C.INVALID},JSON.stringify(bad));
 for(const slug of ['','Winter','a b','../x','x'.repeat(81),null])assert.equal(await giving.publicPage(slug),null,String(slug));
 const event={eventId:'evt_1',type:'checkout.session.completed',account:'acct_A1',objectId:'cs_test_1'};
 for(const bad of [{outcome:'other'},{outcome:'paid',reference:null},{outcome:'review',reference:'ch_1'},{body:''},{event:{...event,account:null}}])
  await assert.rejects(async()=>giving.recordEvent({tenantId,event,body:'{}',outcome:'paid',reference:'ch_1',...bad}),{code:C.INVALID},JSON.stringify(bad));
});

test('migration 103 adds reported donations after 102, and gives the application role nothing new to change',()=>{
 const history=MIGRATIONS.slice(0,102).map(({version,name,checksum})=>({version,name,checksum}));
 assert.equal(history.at(-1).checksum,'4f9bf8f140881a848c79dbc64e3463cbbb2146d68fa3eb37baa18d45da0b7fa2');
 assert.deepEqual(planMigrations(history,MIGRATIONS.slice(0,103)).pending.map(row=>[row.version,row.name]),[[103,'crm-custom-connection']]);
 const reported=MIGRATIONS[102].statements.join('\n');
 for(const fragment of ['wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true','max(version) FROM public.wimblo_schema_migrations)=103'])assert.ok(reported.includes(fragment),fragment);
 assert.doesNotMatch(reported,/CREATE TABLE|GRANT|SECURITY DEFINER SET search_path=pg_catalog AS|payment_intents/);
 assert.match(reported,/ADD COLUMN donations_enabled boolean NOT NULL DEFAULT false/,'no credential that exists may send donations');
 assert.ok(!applicationRoleGrants('wimblo_app').some(row=>/UPDATE \([^)]*reported_/.test(row)));
});
