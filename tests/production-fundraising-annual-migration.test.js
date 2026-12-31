import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {MIGRATIONS,SCHEMA_VERSION,MIGRATION_LEDGER_TABLE,applyMigrations,planMigrations} from '../server/persistence/index.js';
import {TENANT_TABLES,applicationRoleGrants,controlPlaneRoleGrants} from '../server/persistence/roles.js';

const NAME='fundraising-annual-receipts';
const VERSION=24;
const squash=sql=>sql.replace(/\s+/g,' ').trim();
const migration=()=>MIGRATIONS.find(entry=>entry.name===NAME);
const statements=()=>migration().statements.map(squash);
const recorded=list=>list.map(({version,name,checksum})=>({version,name,checksum}));
const read=path=>readFileSync(new URL(path,import.meta.url),'utf8');

const TABLES=Object.freeze({
 fundraising_annual_receipts:['tenant_id','annual_receipt_id','party_id','calendar_year','currency','status','receipt_number','profile_version','snapshot','snapshot_sha256','monetary_cents','gift_count','issue_date','issue_channel','printed','hand_signed','prior_receipt_id','reissue_reason','void_reason','prepared_by_identity_id','issued_by_identity_id','voided_by_identity_id','version','created_at'],
 fundraising_annual_receipt_gifts:['tenant_id','annual_receipt_id','gift_id','amount_cents','currency']
});
const NAMES=Object.keys(TABLES);

function splitTopLevel(text){
 const parts=[];let depth=0,quoted=false,current='';
 for(const char of text){
  if(char==='\'')quoted=!quoted;
  if(!quoted&&char==='(')depth++;
  if(!quoted&&char===')')depth--;
  if(!quoted&&char===','&&depth===0){parts.push(current.trim());current='';continue;}
  current+=char;
 }
 if(current.trim())parts.push(current.trim());
 return parts;
}
function describe(name){
 const sql=statements().find(statement=>statement.startsWith(`CREATE TABLE ${name}(`));
 assert.ok(sql,`${name} is created`);
 const parts=splitTopLevel(sql.slice(sql.indexOf('(')+1,sql.lastIndexOf(')')));
 const columns=[],keys=[];
 for(const part of parts){
  const bare=part.replace(/^CONSTRAINT \w+ /,'');
  const named=part.match(/^CONSTRAINT (\w+) /)?.[1]??null;
  if(/^(PRIMARY KEY|UNIQUE|FOREIGN KEY) \(/.test(bare))keys.push({kind:bare.split(' (')[0],columns:splitTopLevel(bare.match(/\((.*?)\)/)[1]),text:bare,name:named});
  else if(/^CHECK \(/.test(bare))keys.push({kind:'CHECK',text:bare,name:named});
  else columns.push({name:part.split(' ')[0],text:part});
 }
 return {sql,columns,keys,text:sql};
}
const normalizeColumn=column=>column.replace(/\s+/g,' ').replace(/ ASC$/i,'').trim();
function indexesOf(list){
 const indexes=[];
 for(const raw of list){
  const sql=squash(raw);
  const match=sql.match(/^CREATE (UNIQUE )?INDEX (\w+) ON (\w+) ?\((.*?)\)(?: INCLUDE \((.*?)\))?(?: WHERE (.*))?$/);
  if(match)indexes.push({name:match[2],table:match[3],unique:Boolean(match[1]),columns:splitTopLevel(match[4]).map(normalizeColumn),include:match[5]?splitTopLevel(match[5]):[],partial:match[6]??null});
 }
 return indexes;
}
const functionBody=name=>statements().find(sql=>sql.startsWith(`CREATE FUNCTION ${name}(`));

test('migration 24 is appended after 23, history 1-23 is checksum-pinned except migration 20, and SCHEMA_VERSION follows',()=>{
 assert.equal(SCHEMA_VERSION,115);
 assert.deepEqual(MIGRATIONS.map(entry=>entry.version),Array.from({length:SCHEMA_VERSION},(_,index)=>index+1));
 assert.equal(MIGRATIONS.find(entry=>entry.version===VERSION).name,NAME);
 assert.equal(MIGRATIONS.filter(entry=>entry.name===NAME).length,1);
 assert.equal(migration().version,VERSION);
 assert.equal(MIGRATIONS[22].name,'grants-pack-v1');
 const history=MIGRATIONS.filter(entry=>entry.version<=23&&entry.version!==20).map(entry=>entry.checksum);
 assert.equal(history.length,22);
 assert.equal(createHash('sha256').update(history.join('\n')).digest('hex'),'c6e888e68888f689f95b7fe629cc7c36eea8b3b7b2a457194f12301d6d8ef112');
 assert.deepEqual(planMigrations(recorded(MIGRATIONS.slice(0,23))).pending.map(entry=>entry.version),[VERSION,25,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,41,42,43,44,45,46,47,48,49,50,51,52,53,54,55,56,57,58,59,60,61,62,63,64,65,66,67,68,69,70,71,72,73,74,75,76,77,78,79,80,81,82,83,84,85,86,87,88,89,90,91,92,93,94,95,96,97,98,99,100,101,102,103,104,105,106,107,108,109,110,111,112,113,114,115],'a v23 database upgrades by applying this migration and later forward migrations');
 assert.deepEqual(planMigrations(recorded(MIGRATIONS.slice(0,21))).pending.map(entry=>entry.version),[22,23,VERSION,25,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,41,42,43,44,45,46,47,48,49,50,51,52,53,54,55,56,57,58,59,60,61,62,63,64,65,66,67,68,69,70,71,72,73,74,75,76,77,78,79,80,81,82,83,84,85,86,87,88,89,90,91,92,93,94,95,96,97,98,99,100,101,102,103,104,105,106,107,108,109,110,111,112,113,114,115]);
});

test('exactly two tables are created with the contracted column names, tenant_id first, referencing tenants',()=>{
 const created=statements().filter(sql=>sql.startsWith('CREATE TABLE ')).map(sql=>sql.match(/^CREATE TABLE (\w+)\(/)[1]);
 assert.deepEqual(created,NAMES);
 for(const [name,expected] of Object.entries(TABLES)){
  const table=describe(name);
  assert.deepEqual(table.columns.map(column=>column.name),expected,`${name} columns`);
  assert.equal(table.columns[0].text,'tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT');
  for(const key of table.keys.filter(item=>item.kind!=='CHECK'))assert.equal(key.columns[0],'tenant_id',`${name}: ${key.text} leads with tenant_id`);
 }
 for(const index of indexesOf(migration().statements))assert.equal(index.columns[0],'tenant_id',`${index.name} leads with tenant_id`);
});

test('annual receipts: keys, composite foreign keys (party, profile, prior with same party/year/currency, three actors) and column ranges',()=>{
 const table=describe('fundraising_annual_receipts'),text=table.text;
 assert.deepEqual(table.keys.find(key=>key.kind==='PRIMARY KEY').columns,['tenant_id','annual_receipt_id']);
 const uniques=table.keys.filter(key=>key.kind==='UNIQUE').map(key=>key.columns.join());
 assert.deepEqual(uniques,['tenant_id,receipt_number','tenant_id,annual_receipt_id,party_id,calendar_year,currency']);
 const foreign=table.keys.filter(key=>key.kind==='FOREIGN KEY').map(key=>key.text);
 for(const key of foreign)assert.match(key,/ON DELETE RESTRICT$/);
 assert.deepEqual(foreign.map(key=>key.replace(/ ON DELETE RESTRICT$/,'')),[
  'FOREIGN KEY (tenant_id, party_id) REFERENCES parties(tenant_id, party_id)',
  'FOREIGN KEY (tenant_id, profile_version) REFERENCES fundraising_receipt_profiles(tenant_id, profile_version)',
  'FOREIGN KEY (tenant_id, prior_receipt_id, party_id, calendar_year, currency) REFERENCES fundraising_annual_receipts(tenant_id, annual_receipt_id, party_id, calendar_year, currency)',
  'FOREIGN KEY (tenant_id, prepared_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id)',
  'FOREIGN KEY (tenant_id, issued_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id)',
  'FOREIGN KEY (tenant_id, voided_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id)'
 ]);
 for(const fragment of [
  'calendar_year integer NOT NULL CHECK (calendar_year BETWEEN 1900 AND 9998)',"currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$')",
  "status text NOT NULL DEFAULT 'prepared' CHECK (status IN ('prepared','issued','voided'))",'receipt_number text CHECK (char_length(receipt_number) BETWEEN 1 AND 40)',
  "snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object' AND octet_length(snapshot::text) <= 1048576)","snapshot_sha256 char(64) NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$')",
  'monetary_cents bigint NOT NULL CHECK (monetary_cents BETWEEN 0 AND 1000000000000)','gift_count integer NOT NULL CHECK (gift_count BETWEEN 1 AND 10000)',
  'issue_date date',"issue_channel text CHECK (issue_channel IN ('print'))",'printed boolean NOT NULL DEFAULT false','hand_signed boolean NOT NULL DEFAULT false',
  'reissue_reason text CHECK (char_length(reissue_reason) BETWEEN 1 AND 2000)','void_reason text CHECK (char_length(void_reason) BETWEEN 1 AND 2000)',
  'version integer NOT NULL DEFAULT 1 CHECK (version >= 1)','created_at timestamptz NOT NULL DEFAULT now()'
 ])assert.ok(text.includes(fragment),`missing: ${fragment}`);
 for(const column of ['prepared_by_identity_id uuid NOT NULL','issued_by_identity_id uuid','voided_by_identity_id uuid','prior_receipt_id uuid'])assert.ok(table.columns.some(item=>item.text===column),column);
});

test('annual receipts: named CHECKs carry the contracted rule text and follow the status model (draft void allowed, issued is printed and signed)',()=>{
 const named=Object.fromEntries(describe('fundraising_annual_receipts').keys.filter(key=>key.name).map(key=>[key.name,key.text]));
 assert.deepEqual(Object.keys(named).sort(),[
  'fundraising_annual_receipts_issued_is_printed_and_signed','fundraising_annual_receipts_not_own_prior','fundraising_annual_receipts_number_matches_issue_date','fundraising_annual_receipts_number_matches_status',
  'fundraising_annual_receipts_reissue_reason_matches_prior','fundraising_annual_receipts_void_reason_matches_status','fundraising_annual_receipts_voided_by_matches_status'
 ]);
 assert.equal(named.fundraising_annual_receipts_number_matches_status,"CHECK ((status = 'prepared' AND receipt_number IS NULL) OR (status = 'issued' AND receipt_number IS NOT NULL) OR status = 'voided')");
 assert.equal(named.fundraising_annual_receipts_number_matches_issue_date,'CHECK ((receipt_number IS NULL) = (issue_date IS NULL))');
 assert.equal(named.fundraising_annual_receipts_issued_is_printed_and_signed,"CHECK (receipt_number IS NULL OR (issue_channel = 'print' AND printed AND hand_signed AND issue_date IS NOT NULL AND issued_by_identity_id IS NOT NULL))");
 assert.equal(named.fundraising_annual_receipts_void_reason_matches_status,"CHECK ((status = 'voided') = (void_reason IS NOT NULL))");
 assert.equal(named.fundraising_annual_receipts_voided_by_matches_status,"CHECK ((status = 'voided') = (voided_by_identity_id IS NOT NULL))");
 assert.equal(named.fundraising_annual_receipts_reissue_reason_matches_prior,'CHECK ((prior_receipt_id IS NULL) = (reissue_reason IS NULL))');
 assert.equal(named.fundraising_annual_receipts_not_own_prior,'CHECK (prior_receipt_id IS NULL OR prior_receipt_id <> annual_receipt_id)');
});

test('annual receipt gifts: append-only join rows with the composite keys the contract names',()=>{
 const table=describe('fundraising_annual_receipt_gifts');
 assert.deepEqual(table.keys.find(key=>key.kind==='PRIMARY KEY').columns,['tenant_id','annual_receipt_id','gift_id']);
 assert.deepEqual(table.keys.filter(key=>key.kind==='FOREIGN KEY').map(key=>key.text),[
  'FOREIGN KEY (tenant_id, annual_receipt_id) REFERENCES fundraising_annual_receipts(tenant_id, annual_receipt_id) ON DELETE RESTRICT',
  'FOREIGN KEY (tenant_id, gift_id, currency) REFERENCES fundraising_gifts(tenant_id, gift_id, currency) ON DELETE RESTRICT'
 ]);
 assert.ok(table.columns.some(column=>column.text==='amount_cents bigint NOT NULL CHECK (amount_cents BETWEEN 1 AND 1000000000000)'));
 assert.ok(table.columns.some(column=>column.text==="currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$')"));
 const sql=statements();
 assert.ok(sql.includes('CREATE TRIGGER fundraising_annual_receipt_gifts_append_only BEFORE UPDATE OR DELETE ON fundraising_annual_receipt_gifts FOR EACH ROW EXECUTE FUNCTION wimblo_fundraising_append_only()'));
 assert.ok(sql.includes('CREATE TRIGGER fundraising_annual_receipt_gifts_no_truncate BEFORE TRUNCATE ON fundraising_annual_receipt_gifts FOR EACH STATEMENT EXECUTE FUNCTION wimblo_fundraising_append_only()'));
 assert.equal(functionBody('wimblo_fundraising_append_only'),undefined,'the append-only function from migration 22 is reused, not redefined');
});

test('no explicitly named CHECK collides with the automatic name of an inline column CHECK (PostgreSQL would refuse the whole migration)',()=>{
 const tables=statements().filter(statement=>/^CREATE TABLE fundraising_annual_/.test(statement));
 assert.equal(tables.length,2);
 for(const sql of tables){
  const table=sql.match(/^CREATE TABLE (\w+)/)[1],items=splitTopLevel(sql.slice(sql.indexOf('(')+1,sql.lastIndexOf(')')));
  const automatic=new Set(),named=[];
  for(const item of items){
   if(/^CONSTRAINT /i.test(item)){named.push(item.split(/\s+/)[1]);continue;}
   const column=item.match(/^(\w+) /)?.[1];
   if(column&&!/^(PRIMARY|FOREIGN|UNIQUE|CHECK)$/i.test(column)&&/ CHECK \(/.test(item))automatic.add(`${table}_${column}_check`);
  }
  assert.ok(automatic.size>=(table==='fundraising_annual_receipts'?10:2),`${table}: the scan must see the inline CHECKs`);
  for(const name of named)assert.ok(!automatic.has(name),`${table}: explicit constraint ${name} collides with an inline column CHECK name`);
 }
 assert.ok(!/CONSTRAINT fundraising_annual_receipts_(status|currency|calendar_year|version|receipt_number|snapshot|snapshot_sha256|monetary_cents|gift_count|issue_channel|reissue_reason|void_reason)_check\b/.test(migration().statements.join('\n')));
});

test('indexes: one issued receipt per party, year and currency; gift lookup; list and party history; each preceded by a comment; no shadowing',()=>{
 const indexes=indexesOf(migration().statements),byName=new Map(indexes.map(index=>[index.name,index]));
 const expect=(name,table,columns,{partial=null,unique=false}={})=>{
  const index=byName.get(name);
  assert.ok(index,`${name} is created`);
  assert.deepEqual([index.table,index.columns,index.include,index.partial,index.unique],[table,columns,[],partial,unique],name);
 };
 expect('fundraising_annual_receipts_one_issued','fundraising_annual_receipts',['tenant_id','party_id','calendar_year','currency'],{partial:"status = 'issued'",unique:true});
 expect('fundraising_annual_receipts_party_year','fundraising_annual_receipts',['tenant_id','party_id','calendar_year','created_at DESC']);
 expect('fundraising_annual_receipts_created','fundraising_annual_receipts',['tenant_id','created_at DESC','annual_receipt_id DESC']);
 expect('fundraising_annual_receipt_gifts_gift','fundraising_annual_receipt_gifts',['tenant_id','gift_id']);
 assert.equal(indexes.length,4,'no index beyond the planned ones');
 const earlier=new Set(MIGRATIONS.filter(entry=>entry.version<24).flatMap(entry=>entry.statements).map(squash).map(sql=>sql.match(/^CREATE (?:UNIQUE )?INDEX (\w+) /)?.[1]).filter(Boolean));
 for(const index of indexes){assert.equal(earlier.has(index.name),false,`${index.name} reuses an earlier index name`);assert.ok(index.name.length<=63);}
 const source=read('../server/persistence/migrations.js'),block=source.slice(source.indexOf("migration(24,'fundraising-annual-receipts'"));
 for(const index of indexes){
  const at=block.indexOf(`CREATE ${index.unique?'UNIQUE ':''}INDEX ${index.name} `),before=block.slice(0,block.lastIndexOf('`',at)).trimEnd();
  assert.match(before.split('\n').at(-1),/^\s*\/\/ \S/,`${index.name} is preceded by a // comment line naming its query`);
 }
});

test('both tables have row-level security enabled and forced with the tenant isolation policy, after creation',()=>{
 const sql=statements();
 for(const name of NAMES){
  const created=sql.findIndex(statement=>statement.startsWith(`CREATE TABLE ${name}(`));
  const enable=sql.indexOf(`ALTER TABLE ${name} ENABLE ROW LEVEL SECURITY`),force=sql.indexOf(`ALTER TABLE ${name} FORCE ROW LEVEL SECURITY`);
  const policy=sql.indexOf(`CREATE POLICY ${name}_tenant_isolation ON ${name} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`);
  assert.ok(created>=0&&enable>created&&force>enable&&policy>force,`${name}: create, enable, force, policy in that order`);
 }
 assert.equal(sql.filter(statement=>/ROW LEVEL SECURITY/.test(statement)).length,4);
 assert.equal(sql.filter(statement=>/^CREATE POLICY/.test(statement)).length,2);
 assert.doesNotMatch(sql.join('\n'),/NO FORCE|DISABLE ROW LEVEL|BYPASSRLS|USING \(true\)/i);
});

test('roles: both tables are tenant tables; the join table is append-only (SELECT, INSERT), the receipts table is mutable without DELETE',()=>{
 for(const name of NAMES)assert.ok(TENANT_TABLES.includes(name),`${name} is in TENANT_TABLES`);
 assert.equal(new Set(TENANT_TABLES).size,TENANT_TABLES.length);
 const grants=applicationRoleGrants('wimblo_app'),own=name=>grants.filter(sql=>new RegExp(`\\bON ${name} TO wimblo_app$`).test(sql));
 assert.deepEqual(own('fundraising_annual_receipt_gifts'),['GRANT SELECT, INSERT ON fundraising_annual_receipt_gifts TO wimblo_app']);
 assert.deepEqual(own('fundraising_annual_receipts'),['GRANT SELECT, INSERT, UPDATE ON fundraising_annual_receipts TO wimblo_app']);
 const control=controlPlaneRoleGrants('wimblo_control');
 for(const name of NAMES)assert.ok(control.includes(`REVOKE ALL PRIVILEGES ON ${name} FROM wimblo_control`),`${name} stays hidden from the control plane`);
});

test('trigger functions are SECURITY INVOKER with a fixed search path and raise only 23514 with a named constraint',()=>{
 const functions=statements().filter(sql=>sql.startsWith('CREATE FUNCTION '));
 assert.deepEqual(functions.map(sql=>sql.match(/^CREATE FUNCTION (\w+)/)[1]),['wimblo_fundraising_annual_receipt_frozen','wimblo_fundraising_annual_receipt_issue_guard','wimblo_fundraising_annual_gift_guard']);
 for(const fn of functions){
  assert.match(fn,/RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS \$fn\$/,fn.slice(0,80));
  assert.doesNotMatch(fn,/SECURITY DEFINER|set_config|row_security/i);
  const raises=[...fn.matchAll(/RAISE EXCEPTION[^;]*?USING ERRCODE = '(\d+)'(, CONSTRAINT = '(\w+)')?/g)];
  assert.ok(raises.length>=1);
  for(const raise of raises){assert.equal(raise[1],'23514');assert.match(raise[3],/^fundraising_annual_receipt/);}
  assert.doesNotMatch(fn,/public\.\w+(?<!fundraising_annual_receipts|fundraising_annual_receipt_gifts|fundraising_gifts|fundraising_receipts)\b(?![\w.])/,'only fundraising tables are read');
 }
 assert.equal(statements().filter(sql=>/SECURITY DEFINER/.test(sql)).length,0,'no definer function is added');
});

test('the frozen guard: status graph, frozen facts, number and issue facts frozen once set; one BEFORE UPDATE row trigger',()=>{
 const fn=functionBody('wimblo_fundraising_annual_receipt_frozen');
 for(const column of ['annual_receipt_id','party_id','calendar_year','currency','prior_receipt_id','snapshot','snapshot_sha256','monetary_cents','gift_count','profile_version'])
  assert.ok(fn.includes(`NEW.${column} IS DISTINCT FROM OLD.${column}`),`${column} is frozen`);
 assert.match(fn,/NEW\.receipt_number IS DISTINCT FROM OLD\.receipt_number AND \(OLD\.receipt_number IS NOT NULL OR NOT/);
 assert.match(fn,/OLD\.issue_date IS NOT NULL AND \(NEW\.issue_date IS DISTINCT FROM OLD\.issue_date OR NEW\.issued_by_identity_id IS DISTINCT FROM OLD\.issued_by_identity_id\)/);
 assert.match(fn,/NEW\.status IS DISTINCT FROM OLD\.status AND NOT \(\(OLD\.status = 'prepared' AND NEW\.status IN \('issued','voided'\)\) OR \(OLD\.status = 'issued' AND NEW\.status = 'voided'\)\)/);
 assert.match(fn,/CONSTRAINT = 'fundraising_annual_receipt_frozen'/);
 assert.ok(statements().includes('CREATE TRIGGER fundraising_annual_receipts_frozen BEFORE UPDATE ON fundraising_annual_receipts FOR EACH ROW EXECUTE FUNCTION wimblo_fundraising_annual_receipt_frozen()'));
});

test('the issue backstop is immediate (never deferred): refuses overlap with another issued annual receipt or an issued individual receipt, and wrong totals',()=>{
 const fn=functionBody('wimblo_fundraising_annual_receipt_issue_guard');
 assert.ok(fn);
 assert.match(fn,/fundraising_annual_receipt_gifts mine JOIN public\.fundraising_annual_receipt_gifts other ON other\.tenant_id = mine\.tenant_id AND other\.gift_id = mine\.gift_id AND other\.annual_receipt_id <> mine\.annual_receipt_id JOIN public\.fundraising_annual_receipts r ON r\.tenant_id = other\.tenant_id AND r\.annual_receipt_id = other\.annual_receipt_id AND r\.status = 'issued' WHERE mine\.tenant_id = NEW\.tenant_id AND mine\.annual_receipt_id = NEW\.annual_receipt_id/);
 assert.match(fn,/fundraising_annual_receipt_gifts mine JOIN public\.fundraising_receipts i ON i\.tenant_id = mine\.tenant_id AND i\.gift_id = mine\.gift_id AND i\.status = 'issued' WHERE mine\.tenant_id = NEW\.tenant_id AND mine\.annual_receipt_id = NEW\.annual_receipt_id/);
 assert.match(fn,/CONSTRAINT = 'fundraising_annual_receipts_gift_overlap_check'/);
 assert.match(fn,/count\(\*\), COALESCE\(sum\(g\.amount_cents\), 0\)/);
 assert.match(fn,/CONSTRAINT = 'fundraising_annual_receipts_totals_check'/);
 assert.ok(statements().includes("CREATE TRIGGER fundraising_annual_receipts_issue_guard BEFORE UPDATE OF status ON fundraising_annual_receipts FOR EACH ROW WHEN (OLD.status = 'prepared' AND NEW.status = 'issued') EXECUTE FUNCTION wimblo_fundraising_annual_receipt_issue_guard()"));
 assert.equal(statements().some(sql=>/CONSTRAINT TRIGGER|DEFERRABLE|INITIALLY DEFERRED/.test(sql)),false,'a deferred trigger would surface as an ambiguous commit');
});

test('the gift guard checks every row at INSERT: prepared receipt only, same party, calendar year, currency, amount, and an eligible posted payroll gift',()=>{
 const fn=functionBody('wimblo_fundraising_annual_gift_guard');
 assert.ok(fn);
 assert.match(fn,/FROM public\.fundraising_annual_receipts r WHERE r\.tenant_id = NEW\.tenant_id AND r\.annual_receipt_id = NEW\.annual_receipt_id/);
 assert.match(fn,/FROM public\.fundraising_gifts g WHERE g\.tenant_id = NEW\.tenant_id AND g\.gift_id = NEW\.gift_id/);
 for(const needle of ["v_receipt.status <> 'prepared'",'v_gift.party_id <> v_receipt.party_id','extract(year FROM v_gift.gift_date)','v_receipt.calendar_year','v_gift.currency <> v_receipt.currency',"v_gift.status <> 'posted'","v_gift.gift_type <> 'employee_giving'","v_gift.payment_method <> 'payroll'",'v_gift.amount_cents <> NEW.amount_cents','NEW.currency <> v_receipt.currency'])
  assert.ok(fn.includes(needle),`gift guard checks ${needle}`);
 for(const name of ['fundraising_annual_receipt_gifts_prepared_check','fundraising_annual_receipt_gifts_eligible_check'])assert.ok(fn.includes(`CONSTRAINT = '${name}'`),name);
 assert.ok(statements().includes('CREATE TRIGGER fundraising_annual_receipt_gifts_guard BEFORE INSERT ON fundraising_annual_receipt_gifts FOR EACH ROW EXECUTE FUNCTION wimblo_fundraising_annual_gift_guard()'));
});

test('the migration is expand-only: it creates tables, indexes, functions and triggers, touches no earlier table and writes no data',()=>{
 const sql=statements();
 const risky=sql.filter(statement=>!/^CREATE (TRIGGER|FUNCTION)/.test(statement)&&/\b(DROP|TRUNCATE|DELETE FROM|RENAME|ALTER COLUMN|SET NOT NULL|CONCURRENTLY|lock_timeout|NOT VALID|VALIDATE)\b/i.test(statement));
 assert.deepEqual(risky,[]);
 for(const statement of sql.filter(item=>/^(ALTER TABLE|UPDATE|INSERT|DELETE|DROP)/.test(item)))assert.match(statement,/^ALTER TABLE fundraising_annual_receipts?(_gifts)? (ENABLE|FORCE) ROW LEVEL SECURITY$/,statement);
 assert.equal(sql.filter(statement=>/^(UPDATE|INSERT|DELETE)\b/.test(statement)).length,0);
 for(const statement of sql.filter(item=>/^CREATE TRIGGER/.test(item)))assert.match(statement,/ON fundraising_annual_receipts?(_gifts)? /,statement);
});

test('upgrading from version 23 requires a bypassing owner, bounds the lock wait, and records each migration in order',async()=>{
 const log=[],ledgerVersions=[];
 const session={async query(text,params){
  const sql=text.trim();log.push(sql);
  if(sql.startsWith(`INSERT INTO ${MIGRATION_LEDGER_TABLE}`))ledgerVersions.push(params[0]);
  if(sql.includes('FROM pg_roles'))return {rows:[{name:'owner',rolsuper:false,rolbypassrls:true}]};
  if(sql.startsWith('SELECT version'))return {rows:recorded(MIGRATIONS.slice(0,23))};
  return {rows:[],rowCount:0};
 }};
 const result=await applyMigrations(session);
 const expected=[VERSION,25,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,41,42,43,44,45,46,47,48,49,50,51,52,53,54,55,56,57,58,59,60,61,62,63,64,65,66,67,68,69,70,71,72,73,74,75,76,77,78,79,80,81,82,83,84,85,86,87,88,89,90,91,92,93,94,95,96,97,98,99,100,101,102,103,104,105,106,107,108,109,110,111,112,113,114,115];
 assert.deepEqual(result.applied.map(entry=>entry.version),expected);
 const begin=log.indexOf('BEGIN');
 assert.equal(log[begin+1],"SET LOCAL lock_timeout = '3s'");
 assert.deepEqual(log.slice(begin+2,begin+2+migration().statements.length),migration().statements);
 assert.ok(log.some(sql=>sql.includes('FROM pg_roles')));
 assert.deepEqual(ledgerVersions,expected);
 assert.equal(log.at(-1),'COMMIT');
});

test('a failure part-way rolls the whole migration back and records nothing',async()=>{
 const log=[];
 const session={async query(text){
  const sql=text.trim();log.push(sql);
  if(sql.includes('FROM pg_roles'))return {rows:[{name:'owner',rolsuper:false,rolbypassrls:true}]};
  if(sql.startsWith('SELECT version'))return {rows:recorded(MIGRATIONS.slice(0,23))};
  if(sql.startsWith('CREATE TABLE fundraising_annual_receipt_gifts('))throw Object.assign(new Error('canceling statement due to lock timeout'),{code:'55P03'});
  return {rows:[],rowCount:0};
 }};
 await assert.rejects(()=>applyMigrations(session),/Migration 24 \(fundraising-annual-receipts\) failed and was rolled back/);
 assert.ok(log.includes('ROLLBACK'));
 assert.equal(log.some(sql=>sql.startsWith(`INSERT INTO ${MIGRATION_LEDGER_TABLE}`)),false);
});

test('the real-Postgres test exists, covers the schema risks, fails without a database and runs in verify:postgres-boundaries',()=>{
 const text=read('./integration/production-fundraising-annual-receipts-postgres.test.js');
 assert.match(text,/WIMBLO_FOUNDATION_VERIFY_PG_URL\|\|'postgres:\/\/wimblo_admin:[^']*@127\.0\.0\.1:57733\//);
 assert.doesNotMatch(text,/\bskip\b/i);
 assert.doesNotMatch(text,/if\s*\([^)]*process\.env[^)]*\)\s*\{?\s*return/,'an absent database must fail, not pass');
 for(const name of NAMES)assert.ok(text.includes(name),`${name} is exercised`);
 for(const needle of ['relforcerowsecurity','23514','23503','23505','55000','MIGRATIONS.slice(0,23)','fundraising_annual_receipts_gift_overlap_check','fundraising_annual_receipts_totals_check','fundraising_annual_receipt_gifts_eligible_check','fundraising_annual_receipt_frozen','createAnnualReceiptService','createFundraisingReceiptService','Promise.allSettled'])
  assert.ok(text.includes(needle),`integration test covers ${needle}`);
 const pkg=JSON.parse(read('../package.json')).scripts['verify:postgres-boundaries'];
 assert.ok(pkg.split(/\s+/).includes('tests/integration/*.test.js'),'all shipped integration files run in verify:postgres-boundaries');
});

test('a receipt number can only be set by issuing, and the issue facts stay frozen on a voided once-issued annual receipt',()=>{
 const fn=functionBody('wimblo_fundraising_annual_receipt_frozen');
 assert.match(fn,/NEW\.receipt_number IS DISTINCT FROM OLD\.receipt_number AND \(OLD\.receipt_number IS NOT NULL OR NOT \(OLD\.status = 'prepared' AND NEW\.status = 'issued'\)\)/,'a number is set only by prepared to issued and never changes after');
 assert.match(fn,/OLD\.receipt_number IS NOT NULL AND \(NEW\.issue_channel IS DISTINCT FROM OLD\.issue_channel OR NEW\.printed IS DISTINCT FROM OLD\.printed OR NEW\.hand_signed IS DISTINCT FROM OLD\.hand_signed\)/,'channel, printed and hand-signed freeze once a number exists');
});
