import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {MIGRATIONS,SCHEMA_VERSION,MIGRATION_LEDGER_TABLE,applyMigrations,planMigrations} from '../server/persistence/index.js';
import {TENANT_TABLES,applicationRoleGrants,controlPlaneRoleGrants} from '../server/persistence/roles.js';
import {CAPABILITY_CATALOG} from '../server/production/moduleService.js';

const NAME='fundraising-pack-v1';
const VERSION=22;
const LATEST=115;
const squash=sql=>sql.replace(/\s+/g,' ').trim();
const migration=()=>MIGRATIONS.find(entry=>entry.name===NAME);
const statements=()=>migration().statements.map(squash);
const recorded=list=>list.map(({version,name,checksum})=>({version,name,checksum}));
const read=path=>readFileSync(new URL(path,import.meta.url),'utf8');

// The contract three other agents code against: table names and column names, in declaration order.
const TABLES=Object.freeze({
 fundraising_settings:['tenant_id','base_currency','fiscal_year_start_month','acknowledgement_task_enabled','version','created_at','updated_at'],
 fundraising_receipt_profiles:['tenant_id','profile_version','organization_name','address','tax_identifier','signature_label','custom_footer','approved_by_identity_id','approved_at'],
 fundraising_receipt_counters:['tenant_id','prefix','next_number'],
 fundraising_campaigns:['tenant_id','campaign_id','name','campaign_type','goal_cents','currency','start_date','end_date','status','description','version','created_at','updated_at'],
 fundraising_designations:['tenant_id','designation_id','name','department','parent_designation_id','account_code','description','status','version','created_at','updated_at'],
 fundraising_pledges:['tenant_id','pledge_id','party_id','name','amount_cents','currency','start_date','installments','frequency','designation_id','campaign_id','status','notes','created_by_identity_id','version','created_at','updated_at'],
 fundraising_gifts:['tenant_id','gift_id','party_id','gift_date','amount_cents','currency','gift_type','payment_method','gift_kind','status','status_reason','status_changed_at','refund_date','campaign_id','pledge_id','external_ref','notes','acknowledged_on','acknowledgement_channel','acknowledgement_notes','idempotency_key','request_sha256','recorded_by_identity_id','version','created_at','updated_at'],
 fundraising_gift_allocations:['tenant_id','gift_id','designation_id','amount_cents','currency'],
 fundraising_receipts:['tenant_id','receipt_id','gift_id','party_id','status','receipt_number','profile_version','snapshot','snapshot_sha256','monetary_cents','currency','issue_date','issue_channel','printed','hand_signed','prior_receipt_id','reissue_reason','void_reason','prepared_by_identity_id','issued_by_identity_id','voided_by_identity_id','version','created_at'],
 fundraising_events:['tenant_id','event_id','target_type','target_id','action','actor_identity_id','details','at']
});
const NAMES=Object.keys(TABLES);
const APPEND_ONLY=['fundraising_events','fundraising_receipt_profiles'];
const NO_DELETE=['fundraising_settings','fundraising_receipt_counters','fundraising_campaigns','fundraising_designations','fundraising_pledges','fundraising_gifts','fundraising_receipts'];
const FULL_CRUD=['fundraising_gift_allocations'];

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
const tableStatement=name=>statements().find(sql=>sql.startsWith(`CREATE TABLE ${name}(`));
function describe(name){
 const sql=tableStatement(name);
 assert.ok(sql,`${name} is created`);
 const parts=splitTopLevel(sql.slice(sql.indexOf('(')+1,sql.lastIndexOf(')')));
 const columns=[],keys=[];
 for(const part of parts){
  const bare=part.replace(/^CONSTRAINT \w+ /,'');
  if(/^(PRIMARY KEY|UNIQUE|FOREIGN KEY) \(/.test(bare))keys.push({kind:bare.split(' (')[0],columns:splitTopLevel(bare.match(/\((.*?)\)/)[1]),text:bare});
  else if(/^CHECK \(/.test(bare))keys.push({kind:'CHECK',text:bare});
  else columns.push({name:part.split(' ')[0],text:part});
 }
 return {sql,columns,keys,checks:keys.filter(key=>key.kind==='CHECK').map(key=>key.text),text:sql};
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
const isPrefix=(shorter,longer)=>shorter.length<=longer.length&&shorter.every((column,position)=>column===longer[position]);

test('the fundraising migration is version 22, history is checksum-pinned except migration 20, and later migrations append after it',()=>{
 assert.equal(SCHEMA_VERSION,LATEST);
 assert.deepEqual(MIGRATIONS.map(entry=>entry.version),Array.from({length:LATEST},(_,index)=>index+1));
 assert.equal(MIGRATIONS[VERSION-1].name,NAME);
 assert.equal(MIGRATIONS[22].name,'grants-pack-v1');
 assert.equal(MIGRATIONS[28].name,'sensitive-audit-completeness-and-tamper-resistance');
 assert.equal(MIGRATIONS[29].name,'core-private-documents-revisions-and-scan-custody');
 assert.equal(MIGRATIONS[30].name,'core-reviewed-unreferenced-party-merge');
 assert.equal(MIGRATIONS[31].name,'core-scheduled-report-snapshots');
 assert.equal(MIGRATIONS[32].name,'core-directory-customization');
 assert.equal(MIGRATIONS[33].name,'core-teams-and-permission-profiles');
 assert.equal(MIGRATIONS[34].name,'core-connections-and-outbound-notices');
 assert.equal(MIGRATIONS[35].name,'core-typed-imports-and-reviewed-reversal');
 assert.equal(MIGRATIONS[36].name,'object-deletion-durable-confirmation');
 assert.equal(MIGRATIONS[37].name,'core-bounded-report-series');
 assert.equal(MIGRATIONS[38].name,'core-first-owner-workspace-lock');
 assert.equal(MIGRATIONS[39].name,'core-reusable-manager-roles');
 assert.equal(MIGRATIONS[40].name,'core-scheduled-report-work-scope');
 assert.equal(MIGRATIONS[41].name,'sales-product-catalog');
 assert.equal(MIGRATIONS[42].name,'sales-quote-drafts');
 assert.equal(MIGRATIONS[45].name,'sales-currency-scale');
 assert.equal(MIGRATIONS[46].name,'fundraising-gift-imports');
 assert.equal(MIGRATIONS[47].name,'fundraising-recognition');
 assert.equal(MIGRATIONS[48].name,'grants-evidence-files');
 assert.equal(MIGRATIONS[49].name,'grants-pledge-exclusivity');
 assert.equal(MIGRATIONS[50].name,'events-registration');
 assert.equal(MIGRATIONS[51].name,'event-helper-access');
 assert.equal(MIGRATIONS[52].name,'event-follow-ups');
 assert.equal(MIGRATIONS[53].name,'event-sponsorships');
 assert.equal(MIGRATIONS[54].name,'volunteer-scheduling');
 assert.equal(MIGRATIONS[55].name,'volunteer-hours');
 assert.equal(MIGRATIONS[56].name,'volunteer-self-access');
 assert.equal(MIGRATIONS[57].name,'volunteer-reminders');
 assert.equal(MIGRATIONS[58].name,'marketing-consent');
 assert.equal(MIGRATIONS[59].name,'marketing-definitions');
 assert.equal(MIGRATIONS[60].name,'marketing-campaigns');
 assert.equal(MIGRATIONS[61].name,'marketing-runs');
 assert.equal(MIGRATIONS[62].name,'membership-terms');
 assert.equal(MIGRATIONS[63].name,'membership-self');
 assert.equal(MIGRATIONS[64].name,'membership-dues');
 assert.equal(MIGRATIONS[65].name,'service-cases');
 assert.equal(MIGRATIONS[66].name,'service-deadlines');
 assert.equal(MIGRATIONS[67].name,'service-tasks');
 assert.equal(MIGRATIONS[68].name,'payment-intents');
 assert.equal(MIGRATIONS[69].name,'payment-adjustments');
 assert.equal(MIGRATIONS[70].name,'payment-settlements');
 assert.equal(MIGRATIONS[71].name,'payment-sources');
 assert.equal(MIGRATIONS[72].name,'intelligence-priorities');
 assert.equal(MIGRATIONS[76].name,'fundraising-ledger-guard-repair');
 assert.equal(MIGRATIONS[77].name,'fundraising-receipt-policy');
 assert.equal(MIGRATIONS[78].name,'fundraising-giving-statements');
 assert.equal(MIGRATIONS[79].name,'fundraising-document-files');
 assert.equal(MIGRATIONS.filter(entry=>entry.name===NAME).length,1);
 assert.equal(migration().version,VERSION);
 // Migration 20 comes from another change set that may still be edited, so it is deliberately left out of the pin.
 const history=MIGRATIONS.filter(entry=>entry.version<=21&&entry.version!==20).map(entry=>entry.checksum);
 assert.equal(history.length,20);
 assert.equal(createHash('sha256').update(history.join('\n')).digest('hex'),'fdcc83485339042c7e7ea015f6bcd726fee4246e31fb047ca29f05539153b952');
 assert.deepEqual(planMigrations(recorded(MIGRATIONS.slice(0,21))).pending.map(entry=>entry.version),[VERSION,23,24,25,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,41,42,43,44,45,46,47,48,49,50,51,52,53,54,55,56,57,58,59,60,61,62,63,64,65,66,67,68,69,70,71,72,73,74,75,76,77,78,79,80,81,82,83,84,85,86,87,88,89,90,91,92,93,94,95,96,97,98,99,100,101,102,103,104,105,106,107,108,109,110,111,112,113,114,LATEST],'a v21 database upgrades by applying migrations 22 through 93 in order');
 assert.deepEqual(planMigrations(recorded(MIGRATIONS.slice(0,19))).pending.map(entry=>entry.version),[20,21,VERSION,23,24,25,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,41,42,43,44,45,46,47,48,49,50,51,52,53,54,55,56,57,58,59,60,61,62,63,64,65,66,67,68,69,70,71,72,73,74,75,76,77,78,79,80,81,82,83,84,85,86,87,88,89,90,91,92,93,94,95,96,97,98,99,100,101,102,103,104,105,106,107,108,109,110,111,112,113,114,LATEST]);
});

test('exactly ten fundraising tables are created, in dependency order, with the contracted column names',()=>{
 const created=statements().filter(sql=>sql.startsWith('CREATE TABLE ')).map(sql=>sql.match(/^CREATE TABLE (\w+)\(/)[1]);
 assert.deepEqual(created,NAMES,'no other table is created and none is missing');
 for(const [name,expected] of Object.entries(TABLES))assert.deepEqual(describe(name).columns.map(column=>column.name),expected,`${name} columns`);
});

test('tenant_id is the first column of every table, references tenants, and leads every key and index',()=>{
 for(const name of NAMES){
  const table=describe(name);
  assert.match(table.columns[0].text,/^tenant_id uuid NOT NULL REFERENCES tenants\(tenant_id\) ON DELETE RESTRICT$/,`${name} tenant column`);
  assert.ok(table.keys.some(key=>key.kind==='PRIMARY KEY'),`${name} has a primary key`);
  for(const key of table.keys.filter(item=>item.kind!=='CHECK'))assert.equal(key.columns[0],'tenant_id',`${name}: ${key.text} must lead with tenant_id`);
 }
 const created=indexesOf(migration().statements);
 assert.ok(created.length>=15);
 for(const index of created){
  assert.equal(index.columns[0],'tenant_id',`${index.name} must lead with tenant_id`);
  assert.ok(NAMES.includes(index.table),`${index.name} is on a fundraising table`);
 }
});

test('every composite foreign key is tenant-scoped and uses RESTRICT, and actors reference memberships',()=>{
 const expected={
  fundraising_campaigns:['(tenant_id, currency) REFERENCES fundraising_settings(tenant_id, base_currency)'],
  fundraising_designations:['(tenant_id, parent_designation_id) REFERENCES fundraising_designations(tenant_id, designation_id)'],
  fundraising_pledges:['(tenant_id, party_id) REFERENCES parties(tenant_id, party_id)','(tenant_id, designation_id) REFERENCES fundraising_designations(tenant_id, designation_id)','(tenant_id, campaign_id) REFERENCES fundraising_campaigns(tenant_id, campaign_id)','(tenant_id, currency) REFERENCES fundraising_settings(tenant_id, base_currency)','(tenant_id, created_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id)'],
  fundraising_gifts:['(tenant_id, party_id) REFERENCES parties(tenant_id, party_id)','(tenant_id, campaign_id) REFERENCES fundraising_campaigns(tenant_id, campaign_id)','(tenant_id, pledge_id, party_id) REFERENCES fundraising_pledges(tenant_id, pledge_id, party_id)','(tenant_id, currency) REFERENCES fundraising_settings(tenant_id, base_currency)','(tenant_id, recorded_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id)'],
  fundraising_gift_allocations:['(tenant_id, gift_id, currency) REFERENCES fundraising_gifts(tenant_id, gift_id, currency)','(tenant_id, designation_id) REFERENCES fundraising_designations(tenant_id, designation_id)'],
  fundraising_receipts:['(tenant_id, gift_id, currency) REFERENCES fundraising_gifts(tenant_id, gift_id, currency)','(tenant_id, party_id) REFERENCES parties(tenant_id, party_id)','(tenant_id, profile_version) REFERENCES fundraising_receipt_profiles(tenant_id, profile_version)','(tenant_id, prior_receipt_id, gift_id) REFERENCES fundraising_receipts(tenant_id, receipt_id, gift_id)','(tenant_id, prepared_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id)','(tenant_id, issued_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id)','(tenant_id, voided_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id)'],
  fundraising_receipt_profiles:['(tenant_id, approved_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id)'],
  fundraising_events:['(tenant_id, actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id)']
 };
 for(const name of NAMES){
  const foreign=describe(name).keys.filter(key=>key.kind==='FOREIGN KEY').map(key=>key.text);
  for(const key of foreign)assert.match(key,/ON DELETE RESTRICT$/,`${name}: ${key}`);
  const wanted=expected[name]??[];
  assert.equal(foreign.length,wanted.length,`${name} foreign key count`);
  for(const fragment of wanted)assert.ok(foreign.some(key=>key.startsWith(`FOREIGN KEY ${fragment}`)),`${name} needs FOREIGN KEY ${fragment}`);
 }
 // A parent key a composite FK points at must exist as a constraint on that table.
 assert.ok(describe('fundraising_settings').keys.some(key=>key.kind==='UNIQUE'&&key.columns.join()==='tenant_id,base_currency'));
 assert.ok(describe('fundraising_pledges').keys.some(key=>key.kind==='UNIQUE'&&key.columns.join()==='tenant_id,pledge_id,party_id'));
 assert.ok(describe('fundraising_gifts').keys.some(key=>key.kind==='UNIQUE'&&key.columns.join()==='tenant_id,gift_id,currency'));
 assert.ok(describe('fundraising_receipts').keys.some(key=>key.kind==='UNIQUE'&&key.columns.join()==='tenant_id,receipt_id,gift_id'));
});

test('money is bigint minor units with an ISO-shaped currency, and mutable tables carry a version',()=>{
 for(const name of NAMES){
  const table=describe(name);
  for(const column of table.columns.filter(item=>/_cents$/.test(item.name)||item.name==='next_number'))assert.match(column.text,/^\w+ bigint /,`${name}.${column.name} is bigint`);
  for(const column of table.columns.filter(item=>/(^|_)currency$/.test(item.name)))assert.match(column.text,/^\w+ char\(3\) NOT NULL.*CHECK \(\w+ ~ '\^\[A-Z\]\{3\}\$'\)|^\w+ char\(3\) NOT NULL$/,`${name}.${column.name}`);
 }
 for(const name of ['fundraising_settings','fundraising_campaigns','fundraising_designations','fundraising_pledges','fundraising_gifts','fundraising_receipts'])
  assert.ok(describe(name).columns.some(column=>column.text==='version integer NOT NULL DEFAULT 1 CHECK (version >= 1)'),`${name} version`);
 for(const name of ['fundraising_settings','fundraising_gifts','fundraising_pledges','fundraising_campaigns']){
  const currency=describe(name).columns.find(column=>/currency$/.test(column.name));
  assert.match(currency.text,/CHECK \(\w+ ~ '\^\[A-Z\]\{3\}\$'\)/,`${name} currency shape`);
 }
 assert.match(describe('fundraising_gifts').columns.find(column=>column.name==='amount_cents').text,/CHECK \(amount_cents BETWEEN 1 AND 1000000000000\)/);
 assert.match(describe('fundraising_pledges').columns.find(column=>column.name==='amount_cents').text,/CHECK \(amount_cents BETWEEN 1 AND 1000000000000\)/);
 assert.match(describe('fundraising_gift_allocations').columns.find(column=>column.name==='amount_cents').text,/CHECK \(amount_cents BETWEEN 1 AND 1000000000000\)/);
});

test('the gift table carries every constraint the plan lists',()=>{
 const gifts=describe('fundraising_gifts'),text=gifts.text;
 for(const fragment of [
  "gift_type text NOT NULL CHECK (gift_type IN ('cash','in_kind','grant','fee_payment','employee_giving','sponsorship'))",
  "payment_method text NOT NULL CHECK (payment_method IN ('check','cash','credit_card','ach','payroll','in_kind'))",
  "gift_kind text NOT NULL DEFAULT 'one_time' CHECK (gift_kind IN ('one_time','recurring','pledge_payment','matching','planned'))",
  "status text NOT NULL DEFAULT 'posted' CHECK (status IN ('posted','voided','refunded'))",
  "acknowledgement_channel text CHECK (acknowledgement_channel IN ('email','phone','meeting','post'))",
  'CHECK (char_length(external_ref) BETWEEN 1 AND 200)',
  'CHECK (char_length(idempotency_key) BETWEEN 1 AND 200)',
  "CHECK (request_sha256 ~ '^[a-f0-9]{64}$')",
  "CHECK ((gift_type = 'in_kind') = (payment_method = 'in_kind'))",
  "CHECK ((status = 'refunded') = (refund_date IS NOT NULL))",
  "CHECK (status = 'posted' OR status_reason IS NOT NULL)",
  "CHECK (pledge_id IS NULL OR gift_type NOT IN ('in_kind','fee_payment'))",
  'CHECK (acknowledged_on IS NULL OR acknowledged_on >= gift_date)',
  'CHECK (refund_date IS NULL OR refund_date >= gift_date)',
  'CHECK ((idempotency_key IS NULL) = (request_sha256 IS NULL))'
 ])assert.ok(text.includes(fragment),`fundraising_gifts is missing: ${fragment}`);
 assert.ok(gifts.keys.some(key=>key.kind==='UNIQUE'&&key.columns.join()==='tenant_id,idempotency_key'),'idempotency key is unique per tenant');
 assert.equal(gifts.keys.filter(key=>key.kind==='PRIMARY KEY')[0].columns.join(),'tenant_id,gift_id');
});

test('pledges, campaigns, designations, settings, counters and receipts carry their contracted constraints',()=>{
 const must=(name,fragments)=>{const text=describe(name).text;for(const fragment of fragments)assert.ok(text.includes(fragment),`${name} is missing: ${fragment}`);};
 must('fundraising_settings',['fiscal_year_start_month smallint NOT NULL DEFAULT 7 CHECK (fiscal_year_start_month BETWEEN 1 AND 12)','acknowledgement_task_enabled boolean NOT NULL DEFAULT false','PRIMARY KEY (tenant_id)','UNIQUE (tenant_id, base_currency)']);
 must('fundraising_receipt_counters',["prefix text NOT NULL DEFAULT 'R-' CHECK (prefix ~ '^[A-Z0-9-]{1,10}$')",'next_number bigint NOT NULL DEFAULT 1 CHECK (next_number >= 1','PRIMARY KEY (tenant_id)']);
 must('fundraising_receipt_profiles',['PRIMARY KEY (tenant_id, profile_version)','profile_version integer NOT NULL CHECK (profile_version >= 1)']);
 must('fundraising_campaigns',["campaign_type text NOT NULL CHECK (campaign_type IN ('annual','capital','major_gifts','planned_giving','matching_gifts','peer_to_peer'))","status text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','active','completed'))",'CHECK (char_length(name) BETWEEN 1 AND 250)','CHECK (goal_cents >= 0','CHECK (char_length(description) <= 8000)','CHECK (end_date IS NULL OR start_date IS NULL OR end_date >= start_date)']);
 must('fundraising_designations',['CHECK (char_length(account_code) BETWEEN 1 AND 100)',"status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive'))",'CHECK (parent_designation_id IS NULL OR parent_designation_id <> designation_id)']);
 must('fundraising_pledges',['installments integer NOT NULL CHECK (installments BETWEEN 1 AND 120)',"frequency text NOT NULL CHECK (frequency IN ('monthly','quarterly','annual'))","status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','cancelled'))",'UNIQUE (tenant_id, pledge_id, party_id)','created_by_identity_id uuid NOT NULL']);
 must('fundraising_gift_allocations',['PRIMARY KEY (tenant_id, gift_id, designation_id)']);
 must('fundraising_receipts',[
  "status text NOT NULL DEFAULT 'prepared' CHECK (status IN ('prepared','issued','voided'))",
  "issue_channel text CHECK (issue_channel IN ('print'))",
  "CHECK ((status = 'prepared') = (receipt_number IS NULL))",
  'UNIQUE (tenant_id, receipt_number)',
  'octet_length(snapshot::text) <= 1048576',
  "CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$')",
  'CHECK (monetary_cents >= 0',
  'printed boolean NOT NULL DEFAULT false','hand_signed boolean NOT NULL DEFAULT false',
  'UNIQUE (tenant_id, receipt_id, gift_id)'
 ]);
 must('fundraising_events',["target_type text NOT NULL CHECK (target_type IN ('settings','campaign','designation','pledge','gift','receipt'))",'CHECK (char_length(action) BETWEEN 1 AND 120)',"details jsonb NOT NULL DEFAULT '{}'::jsonb",'PRIMARY KEY (tenant_id, event_id)']);
});

test('an issued receipt cannot exist without being printed, hand signed, dated and attributed',()=>{
 const text=describe('fundraising_receipts').text;
 assert.match(text,/CHECK \(status = 'prepared' OR \(issue_channel = 'print' AND printed AND hand_signed AND issue_date IS NOT NULL AND issued_by_identity_id IS NOT NULL\)\)/);
 assert.match(text,/CHECK \(\(status = 'voided'\) = \(void_reason IS NOT NULL\)\)/);
 assert.match(text,/CHECK \(\(status = 'voided'\) = \(voided_by_identity_id IS NOT NULL\)\)/);
 assert.match(text,/CHECK \(\(prior_receipt_id IS NULL\) = \(reissue_reason IS NULL\)\)/);
});

test('the receipt indexes enforce one issued receipt per gift and per replaced receipt, and a number is unique per tenant',()=>{
 const found=indexesOf(migration().statements);
 const one=found.find(index=>index.name==='fundraising_receipts_one_issued_per_gift');
 assert.deepEqual([one.unique,one.columns,one.partial],[true,['tenant_id','gift_id'],"status = 'issued'"]);
 const prior=found.find(index=>index.name==='fundraising_receipts_one_issued_per_prior');
 assert.deepEqual([prior.unique,prior.columns,prior.partial],[true,['tenant_id','prior_receipt_id'],"status = 'issued'"]);
 const ref=found.find(index=>index.name==='fundraising_gifts_external_ref');
 assert.deepEqual([ref.unique,ref.columns,ref.partial],[true,['tenant_id','external_ref'],'external_ref IS NOT NULL']);
 // The number is unique over every row of the tenant (NULL numbers of prepared receipts never collide in PostgreSQL).
 assert.ok(describe('fundraising_receipts').keys.some(key=>key.kind==='UNIQUE'&&key.columns.join()==='tenant_id,receipt_number'));
});

test('the planned indexes exist with the planned shape',()=>{
 const byName=new Map(indexesOf(migration().statements).map(index=>[index.name,index]));
 const expect=(name,table,columns,{include=[],partial=null,unique=false}={})=>{
  const index=byName.get(name);
  assert.ok(index,`${name} is created`);
  assert.deepEqual([index.table,index.columns,index.include,index.partial,index.unique],[table,columns,include,partial,unique],name);
 };
 expect('fundraising_gifts_party_date','fundraising_gifts',['tenant_id','party_id','gift_date DESC'],{include:['amount_cents','status','gift_type']});
 expect('fundraising_gifts_date','fundraising_gifts',['tenant_id','gift_date'],{include:['amount_cents','status','gift_type','campaign_id']});
 expect('fundraising_gifts_campaign_date','fundraising_gifts',['tenant_id','campaign_id','gift_date'],{partial:'campaign_id IS NOT NULL'});
 expect('fundraising_gifts_pledge','fundraising_gifts',['tenant_id','pledge_id'],{partial:'pledge_id IS NOT NULL'});
 expect('fundraising_gifts_external_ref','fundraising_gifts',['tenant_id','external_ref'],{partial:'external_ref IS NOT NULL',unique:true});
 expect('fundraising_allocations_designation','fundraising_gift_allocations',['tenant_id','designation_id'],{include:['amount_cents']});
 expect('fundraising_pledges_party','fundraising_pledges',['tenant_id','party_id']);
 expect('fundraising_pledges_status_start','fundraising_pledges',['tenant_id','status','start_date']);
 expect('fundraising_designations_parent','fundraising_designations',['tenant_id','parent_designation_id']);
 expect('fundraising_designations_name','fundraising_designations',['tenant_id','name']);
 expect('fundraising_campaigns_status_start','fundraising_campaigns',['tenant_id','status','start_date']);
 expect('fundraising_receipts_party_created','fundraising_receipts',['tenant_id','party_id','created_at DESC']);
 expect('fundraising_receipts_gift','fundraising_receipts',['tenant_id','gift_id']);
 expect('fundraising_events_target','fundraising_events',['tenant_id','target_type','target_id','at DESC']);
 assert.equal(byName.size,16,'no index beyond the planned ones (and the two partial unique receipt indexes)');
});

// Returns one message per problem so the same rule can be proven against a planted duplicate.
function overlaps(created,constraintIndexes){
 const problems=[];
 for(const [position,index] of created.entries()){
  for(const other of created.slice(position+1).filter(candidate=>candidate.table===index.table&&candidate.partial===index.partial)){
   if(isPrefix(index.columns,other.columns)||isPrefix(other.columns,index.columns))problems.push(`${index.name} and ${other.name} overlap`);
  }
  for(const constraint of constraintIndexes.filter(candidate=>candidate.table===index.table&&!index.partial)){
   if(isPrefix(index.columns,constraint.columns)&&!index.unique)problems.push(`${index.name} is a prefix of (or equal to) a constraint index on ${index.table}`);
  }
 }
 return problems;
}
const constraintIndexesOf=()=>NAMES.flatMap(name=>describe(name).keys.filter(key=>key.kind==='PRIMARY KEY'||key.kind==='UNIQUE').map(key=>({table:name,columns:key.columns})));

test('no new index duplicates, prefix-shadows or is shadowed by another index or a key, and names are unique and short',()=>{
 const created=indexesOf(migration().statements);
 assert.deepEqual(overlaps(created,constraintIndexesOf()),[]);
 const earlier=new Set(MIGRATIONS.slice(0,VERSION-1).flatMap(entry=>entry.statements).map(squash).map(sql=>sql.match(/^CREATE (?:UNIQUE )?INDEX (\w+) /)?.[1]).filter(Boolean));
 const names=created.map(index=>index.name);
 assert.equal(new Set(names).size,names.length,'duplicate index name');
 for(const name of names){assert.equal(earlier.has(name),false,`${name} reuses an earlier index name`);assert.ok(name.length<=63,`${name} exceeds the identifier limit`);}
});

test('the overlap rule is not vacuous: it flags a planted duplicate and a prefix of a key',()=>{
 const planted=indexesOf(['CREATE INDEX a_one ON widgets(tenant_id, kind)','CREATE INDEX a_two ON widgets(tenant_id, kind, at DESC)','CREATE INDEX a_key ON widgets(tenant_id, widget_id)']);
 assert.deepEqual(overlaps(planted,[{table:'widgets',columns:['tenant_id','widget_id','extra']}]),['a_one and a_two overlap','a_key is a prefix of (or equal to) a constraint index on widgets']);
});

test('every table has row-level security enabled and forced, with the tenant isolation policy, after it is created',()=>{
 const sql=statements();
 for(const name of NAMES){
  const created=sql.findIndex(statement=>statement.startsWith(`CREATE TABLE ${name}(`));
  const enable=sql.indexOf(`ALTER TABLE ${name} ENABLE ROW LEVEL SECURITY`),force=sql.indexOf(`ALTER TABLE ${name} FORCE ROW LEVEL SECURITY`);
  const policy=sql.indexOf(`CREATE POLICY ${name}_tenant_isolation ON ${name} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`);
  assert.ok(created>=0&&enable>created&&force>enable&&policy>force,`${name}: create, enable, force, policy in that order`);
 }
 assert.equal(sql.filter(statement=>/ROW LEVEL SECURITY/.test(statement)).length,NAMES.length*2,'nothing disables or relaxes row-level security');
 assert.equal(sql.filter(statement=>/^CREATE POLICY/.test(statement)).length,NAMES.length,'one policy per table, no permissive extras');
 assert.doesNotMatch(sql.join('\n'),/NO FORCE|DISABLE ROW LEVEL|BYPASSRLS|USING \(true\)/i);
});

test('every fundraising table is a tenant table and receives exactly the grants of its list',()=>{
 for(const name of NAMES)assert.ok(TENANT_TABLES.includes(name),`${name} is in TENANT_TABLES`);
 assert.equal(new Set(TENANT_TABLES).size,TENANT_TABLES.length);
 const grants=applicationRoleGrants('wimblo_app');
 for(const name of NAMES){
  const own=grants.filter(sql=>new RegExp(`\\bON ${name} TO wimblo_app$`).test(sql));
  const expected=APPEND_ONLY.includes(name)?'SELECT, INSERT':NO_DELETE.includes(name)?'SELECT, INSERT, UPDATE':'SELECT, INSERT, UPDATE, DELETE';
  assert.deepEqual(own,[`GRANT ${expected} ON ${name} TO wimblo_app`],name);
 }
 assert.deepEqual([...NAMES].sort(),[...APPEND_ONLY,...NO_DELETE,...FULL_CRUD].sort(),'every table is classified exactly once');
 const control=controlPlaneRoleGrants('wimblo_control');
 for(const name of NAMES)assert.ok(control.includes(`REVOKE ALL PRIVILEGES ON ${name} FROM wimblo_control`),`${name} stays hidden from the control plane`);
 assert.equal(grants.some(sql=>/TRUNCATE|GRANT ALL|REFERENCES|TRIGGER/.test(sql)&&/fundraising_/.test(sql)),false);
});

const functionBody=name=>statements().find(sql=>sql.startsWith(`CREATE FUNCTION ${name}(`));

test('trigger functions run as the invoking role with a fixed search path, so they cannot widen row-level security',()=>{
 const functions=statements().filter(sql=>sql.startsWith('CREATE FUNCTION '));
 assert.equal(functions.length,5);
 for(const fn of functions){
  assert.match(fn,/RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS \$fn\$/,fn.slice(0,80));
  assert.doesNotMatch(fn,/SECURITY DEFINER|set_config|row_security/i);
 }
 assert.doesNotMatch(statements().join('\n'),/SECURITY DEFINER/);
});

test('events and receipt profiles are append-only by trigger (update, delete and truncate), not only by grant',()=>{
 const fn=functionBody('wimblo_fundraising_append_only');
 assert.ok(fn);
 assert.match(fn,/ERRCODE = '55000'/);
 for(const table of APPEND_ONLY){
  assert.ok(statements().includes(`CREATE TRIGGER ${table}_append_only BEFORE UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION wimblo_fundraising_append_only()`),`${table} row trigger`);
  assert.ok(statements().includes(`CREATE TRIGGER ${table}_no_truncate BEFORE TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION wimblo_fundraising_append_only()`),`${table} truncate trigger`);
 }
});

test('a pledge donor is immutable and a gift leaves posted only once',()=>{
 const pledge=functionBody('wimblo_fundraising_pledge_party_immutable');
 assert.match(pledge,/NEW\.party_id IS DISTINCT FROM OLD\.party_id/);
 assert.match(pledge,/ERRCODE = '23514'/);
 assert.ok(statements().includes('CREATE TRIGGER fundraising_pledge_party_immutable BEFORE UPDATE OF party_id ON fundraising_pledges FOR EACH ROW EXECUTE FUNCTION wimblo_fundraising_pledge_party_immutable()'));
 const gift=functionBody('wimblo_fundraising_gift_status_terminal');
 assert.match(gift,/OLD\.status <> 'posted' AND NEW\.status IS DISTINCT FROM OLD\.status/);
 assert.match(gift,/ERRCODE = '23514'/);
 assert.ok(statements().includes('CREATE TRIGGER fundraising_gift_status_terminal BEFORE UPDATE OF status ON fundraising_gifts FOR EACH ROW EXECUTE FUNCTION wimblo_fundraising_gift_status_terminal()'));
});

test('a receipt freezes its snapshot, digest, identity and number, and only moves prepared to issued to voided',()=>{
 const fn=functionBody('wimblo_fundraising_receipt_frozen');
 for(const column of ['gift_id','party_id','prior_receipt_id','snapshot','snapshot_sha256','monetary_cents','currency','profile_version'])assert.match(fn,new RegExp(`NEW\\.${column} IS DISTINCT FROM OLD\\.${column}`),column);
 assert.match(fn,/OLD\.receipt_number IS NOT NULL AND NEW\.receipt_number IS DISTINCT FROM OLD\.receipt_number/);
 assert.match(fn,/OLD\.status = 'prepared' AND NEW\.status = 'issued'/);
 assert.match(fn,/OLD\.status = 'issued' AND NEW\.status = 'voided'/);
 assert.match(fn,/ERRCODE = '23514'/);
 assert.ok(statements().includes('CREATE TRIGGER fundraising_receipt_frozen BEFORE UPDATE ON fundraising_receipts FOR EACH ROW EXECUTE FUNCTION wimblo_fundraising_receipt_frozen()'));
});

test('allocations must equal the gift amount at commit: deferred constraint triggers on gifts and allocations, SQLSTATE 23514',()=>{
 const fn=functionBody('wimblo_fundraising_allocations_balance');
 assert.match(fn,/ERRCODE = '23514'/);
 assert.match(fn,/v_count < 1 OR v_count > 100 OR v_allocated <> v_amount/);
 assert.match(fn,/tenant_id = v_tenants\[v_index\]/,'the check is tenant-bounded');
 assert.match(fn,/TG_OP = 'DELETE'/,'a deleted allocation re-checks its gift without reading NEW');
 assert.ok(statements().includes('CREATE CONSTRAINT TRIGGER fundraising_allocations_sum AFTER INSERT OR UPDATE OR DELETE ON fundraising_gift_allocations DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION wimblo_fundraising_allocations_balance()'));
 assert.ok(statements().includes('CREATE CONSTRAINT TRIGGER fundraising_gifts_allocation_sum AFTER INSERT OR UPDATE OF amount_cents ON fundraising_gifts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION wimblo_fundraising_allocations_balance()'));
});

test('the crm_saved_reports dataset check is widened with the expand pattern: add NOT VALID, validate, drop old, rename',()=>{
 const sql=statements();
 const add=sql.findIndex(statement=>statement.startsWith('ALTER TABLE crm_saved_reports ADD CONSTRAINT crm_saved_reports_dataset_expand_check'));
 assert.ok(add>=0);
 assert.match(sql[add],/CHECK \(dataset IN \('parties','leads','opportunities','tasks','activities','gifts','pledges'\)\) NOT VALID$/);
 const validate=sql.indexOf('ALTER TABLE crm_saved_reports VALIDATE CONSTRAINT crm_saved_reports_dataset_expand_check');
 const drop=sql.indexOf('ALTER TABLE crm_saved_reports DROP CONSTRAINT crm_saved_reports_dataset_check');
 const rename=sql.indexOf('ALTER TABLE crm_saved_reports RENAME CONSTRAINT crm_saved_reports_dataset_expand_check TO crm_saved_reports_dataset_check');
 assert.ok(add<validate&&validate<drop&&drop<rename,'order: add, validate, drop, rename');
 // The old definition is the one migration 16 created, so the widened list must be a strict superset of it.
 const original=MIGRATIONS.find(entry=>entry.version===16).statements.map(squash).find(statement=>statement.startsWith('CREATE TABLE crm_saved_reports('));
 assert.match(original,/dataset text NOT NULL CHECK \(dataset IN \('parties','leads','opportunities','tasks','activities'\)\)/);
 assert.equal(sql.filter(statement=>/crm_saved_reports/.test(statement)&&!/^ALTER TABLE crm_saved_reports/.test(statement)&&!/CREATE POLICY|CREATE INDEX/.test(statement)).length,0);
});

test('the catalog drops the membership dependency for fundraising in the database and in the application catalog',()=>{
 const update=statements().filter(sql=>/module_catalog/.test(sql));
 assert.deepEqual(update,["UPDATE wimblo_platform.module_catalog SET dependencies = '[\"core\"]'::jsonb, updated_at = now() WHERE module_key = 'fundraising'"]);
 assert.deepEqual(CAPABILITY_CATALOG.find(item=>item.code==='fundraising').dependencies,['core']);
 assert.deepEqual(CAPABILITY_CATALOG.find(item=>item.code==='membership').dependencies,['core'],'membership itself is untouched');
 const original=MIGRATIONS.find(entry=>entry.version===7).statements.join('\n');
 assert.match(original,/\('fundraising','Fundraising',1,'\["core","membership"\]'::jsonb\)/,'migration 7 is not rewritten; the change is a forward statement');
});

test('the migration is expand-only: it creates, widens one check and updates one catalog row, and nothing is dropped, renamed or truncated',()=>{
 const sql=statements();
 // The append-only guards legitimately mention TRUNCATE and DELETE; only plain DDL and DML statements are inspected here.
 const risky=sql.filter(statement=>!/^CREATE (TRIGGER|FUNCTION)/.test(statement)&&/\b(DROP|TRUNCATE|DELETE FROM|RENAME|ALTER COLUMN|SET NOT NULL|CONCURRENTLY|lock_timeout)\b/i.test(statement));
 assert.deepEqual(risky,[
  'ALTER TABLE crm_saved_reports DROP CONSTRAINT crm_saved_reports_dataset_check',
  'ALTER TABLE crm_saved_reports RENAME CONSTRAINT crm_saved_reports_dataset_expand_check TO crm_saved_reports_dataset_check'
 ]);
 const touched=new Set(sql.filter(statement=>/^(ALTER TABLE|UPDATE)/.test(statement)).map(statement=>statement.split(' ').slice(0,3).join(' ')));
 for(const entry of touched)assert.ok(/ALTER TABLE (crm_saved_reports|fundraising_\w+)|UPDATE wimblo_platform\.module_catalog/.test(entry),entry);
 // New empty tables need no NOT VALID/VALIDATE; the only validated constraint is the widened existing check.
 assert.equal(sql.filter(statement=>/NOT VALID|VALIDATE CONSTRAINT/.test(statement)).length,2);
 assert.equal(sql.filter(statement=>/^ALTER TABLE fundraising_/.test(statement)).length,NAMES.length*2);
});

test('applying it runs after a bounded lock wait in one transaction, requires a bypassing owner, and records one ledger row',async()=>{
 const log=[];
 const session={async query(text){
  const sql=text.trim();log.push(sql);
  if(sql.includes('FROM pg_roles'))return {rows:[{name:'owner',rolsuper:false,rolbypassrls:true}]};
  if(sql.startsWith('SELECT version'))return {rows:recorded(MIGRATIONS.slice(0,21))};
  return {rows:[],rowCount:0};
 }};
 const result=await applyMigrations(session,{list:MIGRATIONS.slice(0,VERSION)});
 assert.deepEqual(result.applied.map(entry=>entry.version),[VERSION]);
 const begin=log.indexOf('BEGIN');
 assert.equal(log[begin+1],"SET LOCAL lock_timeout = '3s'");
 assert.deepEqual(log.slice(begin+2,begin+2+migration().statements.length),migration().statements);
 assert.ok(log.some(sql=>sql.includes('FROM pg_roles')),'the owner is checked before forced-RLS schema is installed');
 assert.equal(log.filter(sql=>sql.startsWith(`INSERT INTO ${MIGRATION_LEDGER_TABLE}`)).length,1);
 assert.equal(log.at(-1),'COMMIT');
});

test('a failure part-way rolls the whole migration back and records nothing',async()=>{
 const log=[];
 const session={async query(text){
  const sql=text.trim();log.push(sql);
  if(sql.includes('FROM pg_roles'))return {rows:[{name:'owner',rolsuper:false,rolbypassrls:true}]};
  if(sql.startsWith('SELECT version'))return {rows:recorded(MIGRATIONS.slice(0,21))};
  if(sql.startsWith('CREATE TABLE fundraising_gifts('))throw Object.assign(new Error('canceling statement due to lock timeout'),{code:'55P03'});
  return {rows:[],rowCount:0};
 }};
 await assert.rejects(()=>applyMigrations(session,{list:MIGRATIONS.slice(0,VERSION)}),/Migration 22 \(fundraising-pack-v1\) failed and was rolled back/);
 assert.ok(log.includes('ROLLBACK'));
 assert.equal(log.some(sql=>sql.startsWith(`INSERT INTO ${MIGRATION_LEDGER_TABLE}`)),false);
});

test('the real-Postgres schema test exists, covers the schema risks, and fails (never silently skips) without a database',()=>{
 const text=read('./integration/production-fundraising-schema-postgres.test.js');
 assert.match(text,/WIMBLO_FOUNDATION_VERIFY_PG_URL\|\|'postgres:\/\/wimblo_admin:[^']*@127\.0\.0\.1:57733\//,'same default local server as the other integration tests');
 assert.doesNotMatch(text,/\bskip\b/i);
 assert.doesNotMatch(text,/if\s*\([^)]*process\.env[^)]*\)\s*\{?\s*return/,'an absent database must fail, not pass');
 for(const name of NAMES)assert.ok(text.includes(name),`${name} is exercised`);
 for(const needle of ['relforcerowsecurity','SET CONSTRAINTS ALL IMMEDIATE','23514','23503','23505','fundraising_events','receipt_number','MIGRATIONS.slice(0,21)'])assert.ok(text.includes(needle),`integration test covers ${needle}`);
});


test('migration 25 adds append-only fiscal reassignment facts without changing the gift transaction date',()=>{
 const entry=MIGRATIONS.find(item=>item.name==='fundraising-fiscal-assignments');
 assert.ok(entry,'fiscal assignment migration exists');
 assert.equal(entry.version,25);
 const sql=squash(entry.statements.join('\n'));
 assert.match(sql,/CREATE TABLE fundraising_fiscal_assignments\(/);
 for(const fragment of [
  'tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT',
  'assignment_id uuid NOT NULL',
  'gift_id uuid NOT NULL',
  'assignment_version integer NOT NULL CHECK (assignment_version >= 1)',
  'fiscal_start_year integer NOT NULL CHECK (fiscal_start_year BETWEEN 1900 AND 9998)',
  'fiscal_start_month smallint NOT NULL CHECK (fiscal_start_month BETWEEN 1 AND 12)',
  'previous_assignment_id uuid',
  'reason text NOT NULL CHECK (char_length(reason) BETWEEN 3 AND 2000)',
  'assigned_by_identity_id uuid NOT NULL',
  'PRIMARY KEY (tenant_id, assignment_id)',
  'UNIQUE (tenant_id, gift_id, assignment_version)',
  'FOREIGN KEY (tenant_id, gift_id) REFERENCES fundraising_gifts(tenant_id, gift_id) ON DELETE RESTRICT',
  'FOREIGN KEY (tenant_id, assigned_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT',
  'ALTER TABLE fundraising_fiscal_assignments ENABLE ROW LEVEL SECURITY',
  'ALTER TABLE fundraising_fiscal_assignments FORCE ROW LEVEL SECURITY',
  'CREATE POLICY fundraising_fiscal_assignments_tenant_isolation ON fundraising_fiscal_assignments',
  'BEFORE UPDATE OR DELETE ON fundraising_fiscal_assignments',
  'BEFORE TRUNCATE ON fundraising_fiscal_assignments'
 ])assert.ok(sql.includes(fragment),`missing ${fragment}`);
 assert.match(sql,/CREATE INDEX fundraising_fiscal_assignments_gift ON fundraising_fiscal_assignments\(tenant_id, gift_id, assignment_version DESC\)/);
});


test('migration 26 replaces per-row allocation rescans with statement-scoped validation and a deferred empty-gift guard',()=>{
 const entry=MIGRATIONS.find(item=>item.version===26);
 assert.equal(entry.name,'fundraising-set-based-allocation-balance');
 const sql=squash(entry.statements.join('\n'));
 assert.match(sql,/DROP TRIGGER IF EXISTS fundraising_allocations_sum/);
 assert.match(sql,/DROP TRIGGER IF EXISTS fundraising_gifts_allocation_sum/);
 assert.match(sql,/CREATE OR REPLACE FUNCTION wimblo_fundraising_allocations_balance/);
 assert.match(sql,/CREATE OR REPLACE FUNCTION wimblo_fundraising_gift_requires_allocation/);
 assert.match(sql,/CREATE CONSTRAINT TRIGGER fundraising_gifts_allocation_sum AFTER INSERT OR UPDATE OR DELETE ON fundraising_gifts DEFERRABLE INITIALLY DEFERRED/);
 assert.match(sql,/CREATE CONSTRAINT TRIGGER fundraising_allocations_sum AFTER INSERT OR UPDATE OR DELETE ON fundraising_gift_allocations DEFERRABLE INITIALLY DEFERRED/);
});


test('migration 27 adds an append-only adjustment ledger and a receipt source lock',()=>{
 const entry=MIGRATIONS.find(item=>item.version===27);
 assert.ok(entry,'financial adjustment migration exists');
 assert.equal(entry.name,'fundraising-financial-adjustments');
 const sql=squash(entry.statements.join('\n'));
 for(const fragment of [
  'CREATE TABLE fundraising_gift_adjustments(',
  'adjustment_id uuid NOT NULL',
  'gift_id uuid NOT NULL',
  'kind text NOT NULL CHECK (kind IN (\'correction\',\'void\',\'refund\'))',
  'effective_date date NOT NULL',
  'amount_cents bigint NOT NULL CHECK (amount_cents BETWEEN 1 AND 1000000000000)',
  'before_facts jsonb NOT NULL',
  'after_facts jsonb NOT NULL',
  'reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 2000)',
  'actor_identity_id uuid NOT NULL',
  'PRIMARY KEY (tenant_id, adjustment_id)',
  'FOREIGN KEY (tenant_id, gift_id, currency) REFERENCES fundraising_gifts(tenant_id, gift_id, currency) ON DELETE RESTRICT',
  'ALTER TABLE fundraising_gift_adjustments ENABLE ROW LEVEL SECURITY',
  'ALTER TABLE fundraising_gift_adjustments FORCE ROW LEVEL SECURITY',
  'CREATE TRIGGER fundraising_gift_adjustments_append_only BEFORE UPDATE OR DELETE',
  'CREATE FUNCTION wimblo_fundraising_issued_gift_lock()',
  'CREATE TRIGGER fundraising_issued_gift_lock BEFORE UPDATE ON fundraising_gifts'
 ])assert.ok(sql.includes(fragment),fragment);
});


test('migration 28 enforces pledge gift capacity and indexes active grant gift lookup',()=>{
 const entry=MIGRATIONS.find(item=>item.version===28);
 assert.ok(entry,'financial cross-link migration exists');
 assert.equal(entry.name,'financial-cross-link-integrity');
 const sql=squash(entry.statements.join('\n'));
 for(const fragment of [
  'CREATE FUNCTION wimblo_pledge_linked_gift_guard()',
  'v_received+NEW.amount_cents>v_pledge.amount_cents',
  'A cancelled pledge cannot receive a gift',
  'A pledge gift must match donor and currency',
  'CREATE TRIGGER fundraising_gift_pledge_capacity BEFORE INSERT OR UPDATE OF pledge_id,amount_cents,party_id,currency,status',
  'CREATE INDEX grant_gift_links_active_gift_lookup ON grant_gift_links(tenant_id,gift_id) WHERE unlinked_at IS NULL'
 ])assert.ok(sql.includes(fragment),fragment);
});
