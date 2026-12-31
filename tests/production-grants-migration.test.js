import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {MIGRATIONS,SCHEMA_VERSION,MIGRATION_LEDGER_TABLE,applyMigrations,planMigrations} from '../server/persistence/index.js';
import {TENANT_TABLES,applicationRoleGrants,controlPlaneRoleGrants} from '../server/persistence/roles.js';
import {CAPABILITY_CATALOG} from '../server/production/moduleService.js';

const NAME='grants-pack-v1';
const VERSION=23;
const squash=sql=>sql.replace(/\s+/g,' ').trim();
const migration=()=>MIGRATIONS.find(entry=>entry.name===NAME);
const statements=()=>migration().statements.map(squash);
const recorded=list=>list.map(({version,name,checksum})=>({version,name,checksum}));
const read=path=>readFileSync(new URL(path,import.meta.url),'utf8');

// The contract B and C code against: table and column names, in declaration order.
const TABLES=Object.freeze({
 grant_applications:['tenant_id','grant_id','funder_party_id','name','currency','requested_cents','stage','application_deadline','submitted_on','decision_date','awarded_cents','award_period_start','award_period_end','external_ref','notes','created_by_identity_id','version','created_at','updated_at'],
 grant_documents:['tenant_id','document_id','grant_id','title','category','doc_status','evidence_date','visibility','source','object_id','object_revision','external_location','file_name','content_type','size_bytes','sha256','integrity_basis','supersedes_document_id','added_by_identity_id','archived_at','archived_by_identity_id','archive_reason','version','created_at'],
 grant_milestones:['tenant_id','milestone_id','grant_id','name','kind','due_date','owner_identity_id','status','reminder_days_before','completed_on','completion_document_id','completion_reference','completion_sha256','completed_by_identity_id','completed_at','admin_only','created_by_identity_id','version','created_at','updated_at'],
 grant_gift_links:['tenant_id','link_id','grant_id','currency','gift_id','amount_cents_at_link','gift_date_at_link','linked_by_identity_id','linked_at','unlinked_at','unlinked_by_identity_id','unlink_reason','version'],
 grant_events:['tenant_id','event_id','grant_id','target_type','target_id','action','actor_identity_id','details','at']
});
const NAMES=Object.keys(TABLES);
const APPEND_ONLY=['grant_events'];
const NO_DELETE=['grant_applications','grant_documents','grant_milestones','grant_gift_links'];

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
const isPrefix=(shorter,longer)=>shorter.length<=longer.length&&shorter.every((column,position)=>column===longer[position]);
const functionBody=name=>statements().find(sql=>sql.startsWith(`CREATE FUNCTION ${name}(`));
const checkNames=name=>describe(name).keys.filter(key=>key.name).map(key=>key.name);

test('the grants migration is appended as version 23, history 1-22 is checksum-pinned except migration 20, and SCHEMA_VERSION follows',()=>{
 assert.equal(SCHEMA_VERSION,115);
 assert.deepEqual(MIGRATIONS.map(entry=>entry.version),Array.from({length:115},(_,index)=>index+1));
 assert.equal(MIGRATIONS[VERSION-1].name,NAME);
 assert.equal(MIGRATIONS.find(item=>item.version===24).name,'fundraising-annual-receipts');
 assert.equal(MIGRATIONS.filter(entry=>entry.name===NAME).length,1);
 assert.equal(migration().version,VERSION);
 // Migration 20 comes from another change set that may still be edited, so it is deliberately left out of the pin.
 const history=MIGRATIONS.filter(entry=>entry.version<=22&&entry.version!==20).map(entry=>entry.checksum);
 assert.equal(history.length,21);
 assert.equal(createHash('sha256').update(history.join('\n')).digest('hex'),'f98406f2889dd788e657aafaaad6bc104380ab00094eb02eaaefb837e351c775');
 assert.deepEqual(planMigrations(recorded(MIGRATIONS.slice(0,22))).pending.map(entry=>entry.version),[VERSION,24,25,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,41,42,43,44,45,46,47,48,49,50,51,52,53,54,55,56,57,58,59,60,61,62,63,64,65,66,67,68,69,70,71,72,73,74,75,76,77,78,79,80,81,82,83,84,85,86,87,88,89,90,91,92,93,94,95,96,97,98,99,100,101,102,103,104,105,106,107,108,109,110,111,112,113,114,115],'a v22 database upgrades by applying migrations 23 through 85 in order');
 assert.deepEqual(planMigrations(recorded(MIGRATIONS.slice(0,20))).pending.map(entry=>entry.version),[21,22,VERSION,24,25,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,41,42,43,44,45,46,47,48,49,50,51,52,53,54,55,56,57,58,59,60,61,62,63,64,65,66,67,68,69,70,71,72,73,74,75,76,77,78,79,80,81,82,83,84,85,86,87,88,89,90,91,92,93,94,95,96,97,98,99,100,101,102,103,104,105,106,107,108,109,110,111,112,113,114,115]);
});

test('exactly five grants tables are created, in dependency order, with the contracted column names',()=>{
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
 assert.ok(created.length>=10);
 for(const index of created){
  assert.equal(index.columns[0],'tenant_id',`${index.name} must lead with tenant_id`);
  assert.ok(NAMES.includes(index.table),`${index.name} is on a grants table`);
 }
});

test('every actor column is a composite membership foreign key, and every foreign key is tenant-scoped with RESTRICT',()=>{
 const expected={
  grant_applications:['(tenant_id, funder_party_id) REFERENCES organizations(tenant_id, party_id)','(tenant_id, created_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id)'],
  grant_documents:['(tenant_id, grant_id) REFERENCES grant_applications(tenant_id, grant_id)','(tenant_id, object_id, object_revision) REFERENCES object_metadata(tenant_id, object_id, revision)',
   '(tenant_id, grant_id, supersedes_document_id) REFERENCES grant_documents(tenant_id, grant_id, document_id)','(tenant_id, added_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id)',
   '(tenant_id, archived_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id)'],
  grant_milestones:['(tenant_id, grant_id) REFERENCES grant_applications(tenant_id, grant_id)','(tenant_id, grant_id, completion_document_id) REFERENCES grant_documents(tenant_id, grant_id, document_id)',
   '(tenant_id, owner_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id)','(tenant_id, completed_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id)',
   '(tenant_id, created_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id)'],
  grant_gift_links:['(tenant_id, grant_id, currency) REFERENCES grant_applications(tenant_id, grant_id, currency)','(tenant_id, linked_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id)',
   '(tenant_id, unlinked_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id)'],
  grant_events:['(tenant_id, grant_id) REFERENCES grant_applications(tenant_id, grant_id)','(tenant_id, actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id)']
 };
 for(const name of NAMES){
  const foreign=describe(name).keys.filter(key=>key.kind==='FOREIGN KEY').map(key=>key.text);
  for(const key of foreign)assert.match(key,/ON DELETE RESTRICT/,`${name}: ${key}`);
  const wanted=expected[name];
  assert.equal(foreign.length,wanted.length,`${name} foreign key count`);
  for(const fragment of wanted)assert.ok(foreign.some(key=>key.startsWith(`FOREIGN KEY ${fragment}`)),`${name} needs FOREIGN KEY ${fragment}`);
 }
 assert.match(describe('grant_gift_links').keys.find(key=>key.text.includes('REFERENCES grant_applications')).text,/ON DELETE RESTRICT ON UPDATE RESTRICT$/);
 // A parent key a composite FK points at must exist as a constraint on that table.
 assert.ok(describe('grant_applications').keys.some(key=>key.kind==='UNIQUE'&&key.columns.join()==='tenant_id,grant_id,currency'));
 assert.ok(describe('grant_documents').keys.some(key=>key.kind==='UNIQUE'&&key.columns.join()==='tenant_id,grant_id,document_id'));
 assert.deepEqual(describe('grant_applications').keys.filter(key=>key.kind==='PRIMARY KEY')[0].columns,['tenant_id','grant_id']);
 for(const [name,id] of [['grant_documents','document_id'],['grant_milestones','milestone_id'],['grant_gift_links','link_id'],['grant_events','event_id']])
  assert.deepEqual(describe(name).keys.filter(key=>key.kind==='PRIMARY KEY')[0].columns,['tenant_id',id],name);
});

test('the funder foreign key targets organizations, never parties, and no grant table copies party data',()=>{
 const text=describe('grant_applications').text;
 assert.match(text,/FOREIGN KEY \(tenant_id, funder_party_id\) REFERENCES organizations\(tenant_id, party_id\) ON DELETE RESTRICT/);
 assert.doesNotMatch(text,/REFERENCES parties/);
 assert.ok(!NAMES.some(name=>/funder|party|organization/.test(name)),'no funder or party table is created');
});

test('gift_id is a soft reference: no foreign key to fundraising, and no statement touches fundraising or records',()=>{
 const links=describe('grant_gift_links');
 const gift=links.columns.find(column=>column.name==='gift_id');
 assert.equal(gift.text,'gift_id uuid NOT NULL');
 assert.doesNotMatch(links.text,/fundraising_/);
 assert.equal(links.keys.some(key=>key.kind==='FOREIGN KEY'&&key.columns.includes('gift_id')),false);
 for(const sql of statements()){
  assert.doesNotMatch(sql,/fundraising_/,sql.slice(0,80));
  assert.doesNotMatch(sql,/\brecords\b/,sql.slice(0,80));
 }
});

test('money is bigint minor units with an ISO-shaped currency, and mutable tables carry a version',()=>{
 for(const name of NAMES){
  const table=describe(name);
  for(const column of table.columns.filter(item=>/_cents(_at_link)?$/.test(item.name)))assert.match(column.text,/^\w+ bigint /,`${name}.${column.name} is bigint`);
  for(const column of table.columns.filter(item=>/(^|_)currency$/.test(item.name)))assert.match(column.text,/^currency char\(3\) NOT NULL CHECK \(currency ~ '\^\[A-Z\]\{3\}\$'\)$/,`${name}.${column.name}`);
 }
 for(const name of NO_DELETE)assert.ok(describe(name).columns.some(column=>column.text==='version integer NOT NULL DEFAULT 1 CHECK (version >= 1)'),`${name} version`);
 for(const name of ['grant_applications','grant_milestones'])for(const column of ['created_at','updated_at'])assert.ok(describe(name).columns.some(item=>item.name===column&&/timestamptz NOT NULL DEFAULT now\(\)$/.test(item.text)),`${name}.${column}`);
 const text=name=>describe(name).text;
 assert.match(text('grant_applications'),/requested_cents bigint NOT NULL CHECK \(requested_cents BETWEEN 0 AND 1000000000000\)/);
 assert.match(text('grant_applications'),/awarded_cents bigint CHECK \(awarded_cents BETWEEN 1 AND 1000000000000\)/);
 assert.match(text('grant_gift_links'),/amount_cents_at_link bigint NOT NULL CHECK \(amount_cents_at_link BETWEEN 1 AND 1000000000000\)/);
 for(const name of NAMES)for(const column of describe(name).columns.filter(item=>/(_on|_date|_deadline|_start|_end|date_at_link)$/.test(item.name)&&!/timestamptz/.test(item.text)))assert.match(column.text,/ date( |$)/,`${name}.${column.name} is a plain date`);
});

test('grant_applications carries every constraint the contract names, with the contracted rule text',()=>{
 const grants=describe('grant_applications'),text=grants.text;
 for(const fragment of [
  "stage text NOT NULL DEFAULT 'prospect' CHECK (stage IN ('prospect','preparing','submitted','awarded','declined','closed'))",
  'name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 250)','application_deadline date NOT NULL',
  'external_ref text CHECK (char_length(external_ref) BETWEEN 1 AND 200)','notes text CHECK (char_length(notes) <= 8000)',
  'UNIQUE (tenant_id, grant_id, currency)'
 ])assert.ok(text.includes(fragment),`grant_applications is missing: ${fragment}`);
 const named=Object.fromEntries(grants.keys.filter(key=>key.name).map(key=>[key.name,key.text]));
 assert.deepEqual(Object.keys(named).sort(),['grant_applications_award_period_check','grant_applications_award_stage_check','grant_applications_awarded_requires_award_check','grant_applications_decision_check','grant_applications_decision_order_check','grant_applications_submitted_check']);
 assert.equal(named.grant_applications_award_stage_check,"CHECK (awarded_cents IS NULL OR stage IN ('awarded','closed'))");
 assert.equal(named.grant_applications_awarded_requires_award_check,"CHECK (stage <> 'awarded' OR (awarded_cents IS NOT NULL AND decision_date IS NOT NULL))");
 assert.equal(named.grant_applications_submitted_check,"CHECK ((stage IN ('prospect','preparing') AND submitted_on IS NULL) OR (stage IN ('submitted','awarded','declined') AND submitted_on IS NOT NULL) OR stage = 'closed')");
 assert.equal(named.grant_applications_decision_check,"CHECK ((stage IN ('prospect','preparing','submitted') AND decision_date IS NULL) OR (stage IN ('awarded','declined') AND decision_date IS NOT NULL) OR stage = 'closed')");
 assert.equal(named.grant_applications_decision_order_check,'CHECK (decision_date IS NULL OR submitted_on IS NULL OR decision_date >= submitted_on)');
 assert.equal(named.grant_applications_award_period_check,'CHECK ((award_period_start IS NULL AND award_period_end IS NULL) OR (awarded_cents IS NOT NULL AND award_period_start IS NOT NULL AND award_period_end IS NOT NULL AND award_period_end >= award_period_start))');
});

test('grant_documents: source, archive and self-supersede checks; vocabularies; hash shape',()=>{
 const docs=describe('grant_documents'),text=docs.text;
 for(const fragment of [
  "category text NOT NULL CHECK (category IN ('proposal','report','agreement','other'))","doc_status text NOT NULL CHECK (doc_status IN ('draft','final','submitted'))",
  "visibility text NOT NULL DEFAULT 'staff' CHECK (visibility IN ('staff','admin'))","source text NOT NULL CHECK (source IN ('object','external'))",
  "integrity_basis text NOT NULL CHECK (integrity_basis IN ('object_catalog','staff_supplied'))","sha256 char(64) NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$')",
  'external_location text CHECK (char_length(external_location) BETWEEN 1 AND 2000)','file_name text CHECK (char_length(file_name) BETWEEN 1 AND 255)',
  'content_type text CHECK (char_length(content_type) BETWEEN 1 AND 200)','size_bytes bigint CHECK (size_bytes >= 0)','archive_reason text CHECK (char_length(archive_reason) BETWEEN 1 AND 2000)',
  'title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 250)','evidence_date date NOT NULL','UNIQUE (tenant_id, grant_id, document_id)'
 ])assert.ok(text.includes(fragment),`grant_documents is missing: ${fragment}`);
 const named=Object.fromEntries(docs.keys.filter(key=>key.name).map(key=>[key.name,key.text]));
 assert.deepEqual(Object.keys(named).sort(),['grant_documents_archive_check','grant_documents_source_shape_check','grant_documents_supersedes_self_check']);
 assert.equal(named.grant_documents_source_shape_check,"CHECK ((source = 'object' AND object_id IS NOT NULL AND object_revision IS NOT NULL AND external_location IS NULL AND integrity_basis = 'object_catalog') OR (source = 'external' AND object_id IS NULL AND object_revision IS NULL AND external_location IS NOT NULL AND integrity_basis = 'staff_supplied'))");
 assert.equal(named.grant_documents_archive_check,'CHECK ((archived_at IS NULL AND archived_by_identity_id IS NULL AND archive_reason IS NULL) OR (archived_at IS NOT NULL AND archived_by_identity_id IS NOT NULL AND archive_reason IS NOT NULL))');
 assert.equal(named.grant_documents_supersedes_self_check,'CHECK (supersedes_document_id IS NULL OR supersedes_document_id <> document_id)');
});

test('grant_milestones: completion check, vocabularies, reminder range and the evidence same-grant key',()=>{
 const ms=describe('grant_milestones'),text=ms.text;
 for(const fragment of [
  "kind text NOT NULL CHECK (kind IN ('application','report','agreement'))","status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','completed'))",
  'reminder_days_before smallint CHECK (reminder_days_before BETWEEN 1 AND 90)','due_date date NOT NULL','admin_only boolean NOT NULL DEFAULT false',
  'completion_reference text CHECK (char_length(completion_reference) BETWEEN 1 AND 2000)',"completion_sha256 char(64) CHECK (completion_sha256 ~ '^[0-9a-f]{64}$')",
  'name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 250)'
 ])assert.ok(text.includes(fragment),`grant_milestones is missing: ${fragment}`);
 const named=Object.fromEntries(ms.keys.filter(key=>key.name).map(key=>[key.name,key.text]));
 assert.deepEqual(Object.keys(named),['grant_milestones_completion_check']);
 assert.equal(named.grant_milestones_completion_check,"CHECK ((status = 'open' AND completed_on IS NULL AND completion_document_id IS NULL AND completion_reference IS NULL AND completion_sha256 IS NULL AND completed_by_identity_id IS NULL AND completed_at IS NULL) OR (status = 'completed' AND completed_on IS NOT NULL AND completion_document_id IS NOT NULL AND completion_reference IS NOT NULL AND completion_sha256 IS NOT NULL AND completed_by_identity_id IS NOT NULL AND completed_at IS NOT NULL))");
});

test('grant_gift_links: unlink trio check and amount range; grant_events: vocabulary, bounded details and an actor',()=>{
 const links=describe('grant_gift_links'),named=Object.fromEntries(links.keys.filter(key=>key.name).map(key=>[key.name,key.text]));
 assert.deepEqual(Object.keys(named),['grant_gift_links_unlink_check']);
 assert.equal(named.grant_gift_links_unlink_check,'CHECK ((unlinked_at IS NULL AND unlinked_by_identity_id IS NULL AND unlink_reason IS NULL) OR (unlinked_at IS NOT NULL AND unlinked_by_identity_id IS NOT NULL AND unlink_reason IS NOT NULL))');
 assert.match(links.text,/unlink_reason text CHECK \(char_length\(unlink_reason\) BETWEEN 1 AND 2000\)/);
 const events=describe('grant_events').text;
 for(const fragment of ["target_type text NOT NULL CHECK (target_type IN ('application','milestone','document','gift_link'))",'action text NOT NULL CHECK (char_length(action) BETWEEN 1 AND 120)',
  'actor_identity_id uuid NOT NULL','pg_column_size(details) <= 262144',"jsonb_typeof(details) = 'object'",'at timestamptz NOT NULL DEFAULT now()'])assert.ok(events.includes(fragment),`grant_events is missing: ${fragment}`);
});

test('every named CHECK follows <table>_<rule>_check and is unique',()=>{
 const all=NAMES.flatMap(checkNames);
 assert.equal(new Set(all).size,all.length);
 for(const name of NAMES)for(const constraint of checkNames(name))assert.match(constraint,new RegExp(`^${name}_[a-z_]+_check$`),constraint);
 const triggered=statements().filter(sql=>/CONSTRAINT = '/.test(sql)).flatMap(sql=>[...sql.matchAll(/CONSTRAINT = '(\w+)'/g)].map(match=>match[1]));
 assert.ok(triggered.length>=10);
 for(const constraint of triggered)assert.match(constraint,/^grant_(applications|documents|milestones|gift_links)_[a-z_]+_check$/,constraint);
});

test('the planned indexes exist with the planned shape and each is preceded by a comment naming the query it serves',()=>{
 const byName=new Map(indexesOf(migration().statements).map(index=>[index.name,index]));
 const expect=(name,table,columns,{partial=null,unique=false}={})=>{
  const index=byName.get(name);
  assert.ok(index,`${name} is created`);
  assert.deepEqual([index.table,index.columns,index.include,index.partial,index.unique],[table,columns,[],partial,unique],name);
 };
 expect('grant_applications_deadline','grant_applications',['tenant_id','application_deadline','grant_id']);
 expect('grant_applications_stage_deadline','grant_applications',['tenant_id','stage','application_deadline']);
 expect('grant_applications_funder_deadline','grant_applications',['tenant_id','funder_party_id','application_deadline']);
 expect('grant_documents_grant_created','grant_documents',['tenant_id','grant_id','created_at DESC']);
 expect('grant_documents_object_revision','grant_documents',['tenant_id','grant_id','object_id','object_revision'],{partial:"source = 'object'",unique:true});
 expect('grant_milestones_due','grant_milestones',['tenant_id','due_date','milestone_id']);
 expect('grant_milestones_grant_due','grant_milestones',['tenant_id','grant_id','due_date']);
 expect('grant_milestones_owner_open','grant_milestones',['tenant_id','owner_identity_id','due_date'],{partial:"status = 'open'"});
 expect('grant_gift_links_active_gift','grant_gift_links',['tenant_id','gift_id'],{partial:'unlinked_at IS NULL',unique:true});
 expect('grant_gift_links_active_grant','grant_gift_links',['tenant_id','grant_id'],{partial:'unlinked_at IS NULL'});
 expect('grant_events_grant_at','grant_events',['tenant_id','grant_id','at DESC']);
 expect('grant_events_target','grant_events',['tenant_id','target_type','target_id','at DESC']);
 assert.equal(byName.size,12,'no index beyond the planned ones');
 const source=read('../server/persistence/migrations.js'),block=source.slice(source.indexOf("migration(23,'grants-pack-v1'"));
 for(const index of byName.values()){
  const at=block.indexOf(`CREATE ${index.unique?'UNIQUE ':''}INDEX ${index.name} `),before=block.slice(0,block.lastIndexOf('`',at)).trimEnd();
  assert.match(before.split('\n').at(-1),/^\s*\/\/ \S/,`${index.name} is preceded by a // comment line naming its query`);
 }
});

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

test('no index duplicates, prefix-shadows or is shadowed by another index or key, and names are unique and short',()=>{
 const created=indexesOf(migration().statements);
 assert.deepEqual(overlaps(created,constraintIndexesOf()),[]);
 const earlier=new Set(MIGRATIONS.slice(0,VERSION-1).flatMap(entry=>entry.statements).map(squash).map(sql=>sql.match(/^CREATE (?:UNIQUE )?INDEX (\w+) /)?.[1]).filter(Boolean));
 const names=created.map(index=>index.name);
 assert.equal(new Set(names).size,names.length);
 for(const name of names){assert.equal(earlier.has(name),false,`${name} reuses an earlier index name`);assert.ok(name.length<=63,`${name} exceeds the identifier limit`);}
});

test('every table has row-level security enabled and forced, with the tenant isolation policy, after it is created',()=>{
 const sql=statements();
 for(const name of NAMES){
  const created=sql.findIndex(statement=>statement.startsWith(`CREATE TABLE ${name}(`));
  const enable=sql.indexOf(`ALTER TABLE ${name} ENABLE ROW LEVEL SECURITY`),force=sql.indexOf(`ALTER TABLE ${name} FORCE ROW LEVEL SECURITY`);
  const policy=sql.indexOf(`CREATE POLICY ${name}_tenant_isolation ON ${name} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`);
  assert.ok(created>=0&&enable>created&&force>enable&&policy>force,`${name}: create, enable, force, policy in that order`);
 }
 assert.equal(sql.filter(statement=>/ROW LEVEL SECURITY/.test(statement)).length,NAMES.length*2);
 assert.equal(sql.filter(statement=>/^CREATE POLICY/.test(statement)).length,NAMES.length);
 assert.doesNotMatch(sql.join('\n'),/NO FORCE|DISABLE ROW LEVEL|BYPASSRLS|USING \(true\)/i);
});

test('every grants table is a tenant table and receives exactly the grants of its list: no DELETE anywhere',()=>{
 for(const name of NAMES)assert.ok(TENANT_TABLES.includes(name),`${name} is in TENANT_TABLES`);
 assert.equal(new Set(TENANT_TABLES).size,TENANT_TABLES.length);
 const grants=applicationRoleGrants('wimblo_app');
 for(const name of NAMES){
  const own=grants.filter(sql=>new RegExp(`\\bON ${name} TO wimblo_app$`).test(sql));
  const expected=APPEND_ONLY.includes(name)?'SELECT, INSERT':'SELECT, INSERT, UPDATE';
  assert.deepEqual(own,[`GRANT ${expected} ON ${name} TO wimblo_app`],name);
 }
 assert.deepEqual([...NAMES].sort(),[...APPEND_ONLY,...NO_DELETE].sort(),'every table is classified exactly once');
 const control=controlPlaneRoleGrants('wimblo_control');
 for(const name of NAMES)assert.ok(control.includes(`REVOKE ALL PRIVILEGES ON ${name} FROM wimblo_control`),`${name} stays hidden from the control plane`);
 assert.equal(grants.some(sql=>/TRUNCATE|GRANT ALL|REFERENCES|TRIGGER/.test(sql)&&/grant_/.test(sql)),false);
});

test('membership_role is a tenant-bound, stable SECURITY DEFINER lookup, revoked from PUBLIC and granted to the tenant role',()=>{
 const fn=functionBody('wimblo_platform.membership_role');
 assert.ok(fn,'the function is created');
 assert.match(fn,/^CREATE FUNCTION wimblo_platform\.membership_role\(requested_tenant uuid, ?requested_identity uuid\) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, wimblo_platform AS \$fn\$/);
 assert.match(fn,/SELECT m\.role FROM wimblo_platform\.memberships m WHERE requested_tenant = public\.wimblo_current_tenant\(\) AND m\.tenant_id = requested_tenant AND m\.identity_id = requested_identity AND m\.status = 'active'/);
 assert.ok(statements().includes('REVOKE ALL ON FUNCTION wimblo_platform.membership_role(uuid,uuid) FROM PUBLIC'));
 assert.ok(applicationRoleGrants('wimblo_app').includes('GRANT EXECUTE ON FUNCTION wimblo_platform.membership_role(uuid,uuid) TO wimblo_app'));
 assert.ok(statements().indexOf('REVOKE ALL ON FUNCTION wimblo_platform.membership_role(uuid,uuid) FROM PUBLIC')>statements().indexOf(fn),'revoke follows create');
 const definers=statements().filter(sql=>/SECURITY DEFINER/.test(sql));
 assert.equal(definers.length,1,'membership_role is the only definer function');
});

test('trigger functions run as the invoking role with a fixed search path, so they cannot widen row-level security',()=>{
 const functions=statements().filter(sql=>sql.startsWith('CREATE FUNCTION ')&&!sql.startsWith('CREATE FUNCTION wimblo_platform.'));
 assert.equal(functions.length,5,'application guard, document guard, milestone guard, link guard, append-only');
 for(const fn of functions){
  assert.match(fn,/RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS \$fn\$/,fn.slice(0,80));
  assert.doesNotMatch(fn,/SECURITY DEFINER|set_config|row_security/i);
  for(const match of fn.matchAll(/RAISE EXCEPTION[^;]*?USING ERRCODE = '(\d+)'/g))assert.match(match[1],/^(23514|55000)$/);
 }
});

test('events are append-only by trigger (update, delete and truncate), not only by grant',()=>{
 const fn=functionBody('wimblo_grants_append_only');
 assert.ok(fn);
 assert.match(fn,/ERRCODE = '55000'/);
 assert.ok(statements().includes('CREATE TRIGGER grant_events_append_only BEFORE UPDATE OR DELETE ON grant_events FOR EACH ROW EXECUTE FUNCTION wimblo_grants_append_only()'));
 assert.ok(statements().includes('CREATE TRIGGER grant_events_no_truncate BEFORE TRUNCATE ON grant_events FOR EACH STATEMENT EXECUTE FUNCTION wimblo_grants_append_only()'));
});

test('the application guard enforces the stage graph, freezes funder, currency and creator, and names its constraints',()=>{
 const fn=functionBody('wimblo_grants_application_guard');
 assert.ok(fn);
 const graph={prospect:['preparing','submitted','closed'],preparing:['prospect','submitted','closed'],submitted:['preparing','awarded','declined','closed'],awarded:['closed','submitted'],declined:['submitted'],closed:['preparing','awarded']};
 for(const [from,targets] of Object.entries(graph))assert.ok(fn.includes(`OLD.stage = '${from}' AND NEW.stage IN (${targets.map(t=>`'${t}'`).join(',')})`),`${from} edges`);
 assert.match(fn,/NEW\.stage IS DISTINCT FROM OLD\.stage AND NOT/);
 assert.match(fn,/CONSTRAINT = 'grant_applications_transition_check'/);
 assert.match(fn,/OLD\.stage NOT IN \('prospect','preparing'\) AND \(NEW\.funder_party_id IS DISTINCT FROM OLD\.funder_party_id OR NEW\.currency IS DISTINCT FROM OLD\.currency\)/);
 assert.match(fn,/CONSTRAINT = 'grant_applications_frozen_check'/);
 assert.match(fn,/NEW\.created_by_identity_id IS DISTINCT FROM OLD\.created_by_identity_id/);
 assert.ok(statements().includes('CREATE TRIGGER grant_applications_guard BEFORE UPDATE ON grant_applications FOR EACH ROW EXECUTE FUNCTION wimblo_grants_application_guard()'));
});

test('the document guard freezes every column but the archive trio and version, and archive happens once',()=>{
 const fn=functionBody('wimblo_grants_document_guard');
 assert.ok(fn);
 assert.match(fn,/OLD\.archived_at IS NOT NULL/);
 for(const column of ['tenant_id','document_id','grant_id','title','category','doc_status','evidence_date','visibility','source','object_id','object_revision','external_location','file_name','content_type','size_bytes','sha256','integrity_basis','supersedes_document_id','added_by_identity_id','created_at'])
  assert.ok(fn.includes(`NEW.${column}`)&&fn.includes(`OLD.${column}`),`${column} is frozen`);
 for(const column of ['archived_at','archived_by_identity_id','archive_reason'])assert.doesNotMatch(fn,new RegExp(`NEW\\.${column} IS DISTINCT`),`${column} may change`);
 assert.match(fn,/CONSTRAINT = 'grant_documents_frozen_check'/);
 assert.ok(statements().includes('CREATE TRIGGER grant_documents_guard BEFORE UPDATE ON grant_documents FOR EACH ROW EXECUTE FUNCTION wimblo_grants_document_guard()'));
});

test('the milestone guard: open on insert, immutable grant and creator, sticky admin_only, completed rows frozen, admin evidence needs admin_only',()=>{
 const fn=functionBody('wimblo_grants_milestone_guard');
 assert.ok(fn);
 assert.match(fn,/TG_OP = 'INSERT'/);
 assert.match(fn,/NEW\.status <> 'open'/);
 assert.match(fn,/NEW\.grant_id IS DISTINCT FROM OLD\.grant_id OR NEW\.created_by_identity_id IS DISTINCT FROM OLD\.created_by_identity_id/);
 assert.match(fn,/OLD\.admin_only AND NOT NEW\.admin_only/);
 assert.match(fn,/OLD\.status = 'completed' AND NEW\.status = 'completed'/);
 assert.match(fn,/NEW\.status = 'completed' AND NOT NEW\.admin_only AND EXISTS \(SELECT 1 FROM public\.grant_documents d WHERE d\.tenant_id = NEW\.tenant_id AND d\.grant_id = NEW\.grant_id AND d\.document_id = NEW\.completion_document_id AND d\.visibility = 'admin'\)/);
 for(const name of ['grant_milestones_admin_only_sticky_check','grant_milestones_completed_frozen_check','grant_milestones_admin_evidence_check'])assert.ok(fn.includes(`CONSTRAINT = '${name}'`),name);
 assert.ok(statements().includes('CREATE TRIGGER grant_milestones_guard BEFORE INSERT OR UPDATE ON grant_milestones FOR EACH ROW EXECUTE FUNCTION wimblo_grants_milestone_guard()'));
 assert.ok(fn.indexOf("TG_OP = 'INSERT'")<fn.indexOf('OLD.'),'OLD is never read on INSERT');
});

test('the link guard allows only the one-time null-to-set unlink',()=>{
 const fn=functionBody('wimblo_grants_gift_link_guard');
 assert.ok(fn);
 assert.match(fn,/OLD\.unlinked_at IS NOT NULL/);
 for(const column of ['tenant_id','link_id','grant_id','currency','gift_id','amount_cents_at_link','gift_date_at_link','linked_by_identity_id','linked_at'])assert.ok(fn.includes(`NEW.${column}`)&&fn.includes(`OLD.${column}`),`${column} is frozen`);
 assert.match(fn,/CONSTRAINT = 'grant_gift_links_frozen_check'/);
 assert.ok(statements().includes('CREATE TRIGGER grant_gift_links_guard BEFORE UPDATE ON grant_gift_links FOR EACH ROW EXECUTE FUNCTION wimblo_grants_gift_link_guard()'));
});

test('the crm_saved_reports dataset check is widened to nine values with the expand pattern',()=>{
 const sql=statements();
 const add=sql.findIndex(statement=>statement.startsWith('ALTER TABLE crm_saved_reports ADD CONSTRAINT crm_saved_reports_dataset_expand_check'));
 assert.ok(add>=0);
 assert.match(sql[add],/CHECK \(dataset IN \('parties','leads','opportunities','tasks','activities','gifts','pledges','grants','grant_milestones'\)\) NOT VALID$/);
 const validate=sql.indexOf('ALTER TABLE crm_saved_reports VALIDATE CONSTRAINT crm_saved_reports_dataset_expand_check');
 const drop=sql.indexOf('ALTER TABLE crm_saved_reports DROP CONSTRAINT crm_saved_reports_dataset_check');
 const rename=sql.indexOf('ALTER TABLE crm_saved_reports RENAME CONSTRAINT crm_saved_reports_dataset_expand_check TO crm_saved_reports_dataset_check');
 assert.ok(add<validate&&validate<drop&&drop<rename,'order: add, validate, drop, rename');
 const previous=MIGRATIONS.find(entry=>entry.version===22).statements.map(squash).find(statement=>statement.startsWith('ALTER TABLE crm_saved_reports ADD CONSTRAINT'));
 assert.match(previous,/'gifts','pledges'\)\) NOT VALID$/,'the old list is the migration 22 list, a strict subset of the new one');
 assert.equal(sql.filter(statement=>/crm_saved_reports/.test(statement)).length,4);
});

test('the catalog already declares grants with a core-only dependency; migration 23 does not touch it',()=>{
 assert.deepEqual(CAPABILITY_CATALOG.find(item=>item.code==='grants').dependencies,['core']);
 const seed=MIGRATIONS.find(entry=>entry.version===7).statements.join('\n');
 assert.match(seed,/\('grants','Grants',1,'\["core"\]'::jsonb\)/);
 assert.doesNotMatch(statements().join('\n'),/module_catalog|tenant_modules/);
});

test('the migration is expand-only: it creates, widens one check, and nothing is dropped, renamed or truncated besides that',()=>{
 const sql=statements();
 const risky=sql.filter(statement=>!/^CREATE (TRIGGER|FUNCTION)/.test(statement)&&/\b(DROP|TRUNCATE|DELETE FROM|RENAME|ALTER COLUMN|SET NOT NULL|CONCURRENTLY|lock_timeout)\b/i.test(statement));
 assert.deepEqual(risky,[
  'ALTER TABLE crm_saved_reports DROP CONSTRAINT crm_saved_reports_dataset_check',
  'ALTER TABLE crm_saved_reports RENAME CONSTRAINT crm_saved_reports_dataset_expand_check TO crm_saved_reports_dataset_check'
 ]);
 const touched=new Set(sql.filter(statement=>/^(ALTER TABLE|UPDATE|INSERT)/.test(statement)).map(statement=>statement.split(' ').slice(0,3).join(' ')));
 for(const entry of touched)assert.ok(/ALTER TABLE (crm_saved_reports|grant_\w+)/.test(entry),entry);
 assert.equal(sql.filter(statement=>/NOT VALID|VALIDATE CONSTRAINT/.test(statement)).length,2);
 assert.equal(sql.filter(statement=>/^(UPDATE|INSERT|DELETE)\b/.test(statement)).length,0,'no data is written');
});

test('applying it runs after a bounded lock wait in one transaction, requires a bypassing owner, and records one ledger row',async()=>{
 const log=[];
 const session={async query(text){
  const sql=text.trim();log.push(sql);
  if(sql.includes('FROM pg_roles'))return {rows:[{name:'owner',rolsuper:false,rolbypassrls:true}]};
  if(sql.startsWith('SELECT version'))return {rows:recorded(MIGRATIONS.slice(0,22))};
  return {rows:[],rowCount:0};
 }};
 const result=await applyMigrations(session,{list:MIGRATIONS.slice(0,VERSION)});
 assert.deepEqual(result.applied.map(entry=>entry.version),[VERSION]);
 const begin=log.indexOf('BEGIN');
 assert.equal(log[begin+1],"SET LOCAL lock_timeout = '3s'");
 assert.deepEqual(log.slice(begin+2,begin+2+migration().statements.length),migration().statements);
 assert.ok(log.some(sql=>sql.includes('FROM pg_roles')),'the owner is checked before forced-RLS and definer schema is installed');
 assert.equal(log.filter(sql=>sql.startsWith(`INSERT INTO ${MIGRATION_LEDGER_TABLE}`)).length,1);
 assert.equal(log.at(-1),'COMMIT');
});

test('a failure part-way rolls the whole migration back and records nothing',async()=>{
 const log=[];
 const session={async query(text){
  const sql=text.trim();log.push(sql);
  if(sql.includes('FROM pg_roles'))return {rows:[{name:'owner',rolsuper:false,rolbypassrls:true}]};
  if(sql.startsWith('SELECT version'))return {rows:recorded(MIGRATIONS.slice(0,22))};
  if(sql.startsWith('CREATE TABLE grant_milestones('))throw Object.assign(new Error('canceling statement due to lock timeout'),{code:'55P03'});
  return {rows:[],rowCount:0};
 }};
 await assert.rejects(()=>applyMigrations(session,{list:MIGRATIONS.slice(0,VERSION)}),/Migration 23 \(grants-pack-v1\) failed and was rolled back/);
 assert.ok(log.includes('ROLLBACK'));
 assert.equal(log.some(sql=>sql.startsWith(`INSERT INTO ${MIGRATION_LEDGER_TABLE}`)),false);
});

test('the real-Postgres tests exist, cover the schema risks, and fail (never silently skip) without a database',()=>{
 const text=read('./integration/production-grants-schema-postgres.test.js');
 assert.match(text,/WIMBLO_FOUNDATION_VERIFY_PG_URL\|\|'postgres:\/\/wimblo_admin:[^']*@127\.0\.0\.1:57733\//);
 assert.doesNotMatch(text,/\bskip\b/i);
 assert.doesNotMatch(text,/if\s*\([^)]*process\.env[^)]*\)\s*\{?\s*return/,'an absent database must fail, not pass');
 for(const name of NAMES)assert.ok(text.includes(name),`${name} is exercised`);
 for(const needle of ['relforcerowsecurity','23514','23503','23505','55000','membership_role','MIGRATIONS.slice(0,22)','grant_applications_transition_check','grant_milestones_admin_only_sticky_check'])assert.ok(text.includes(needle),`schema test covers ${needle}`);
 const api=read('./integration/production-grants-api-postgres.test.js');
 assert.match(api,/WIMBLO_FOUNDATION_VERIFY_PG_URL\|\|'postgres:\/\/wimblo_admin:[^']*@127\.0\.0\.1:57733\//);
 assert.doesNotMatch(api,/\bskip\b/i);
 for(const needle of ['createGrantsRepository','grants.milestone_reminder','fundraising_gifts'])assert.ok(api.includes(needle),`api test covers ${needle}`);
 const pkg=JSON.parse(read('../package.json')).scripts['verify:postgres-boundaries'];
 assert.ok(pkg.split(/\s+/).includes('tests/integration/*.test.js'),'all shipped integration files run in verify:postgres-boundaries');
});

test('no explicitly named CHECK collides with the automatic name of an inline column CHECK (PostgreSQL would refuse the whole migration)',()=>{
 for(const sql of statements().filter(statement=>/^CREATE TABLE grant_/.test(statement))){
  const table=sql.match(/^CREATE TABLE (\w+)/)[1],body=sql.slice(sql.indexOf('(')+1,sql.lastIndexOf(')'));
  const items=splitTopLevel(body),automatic=new Set(),named=[];
  for(const item of items){
   if(/^CONSTRAINT /i.test(item)){named.push(item.split(/\s+/)[1]);continue;}
   const column=item.match(/^(\w+) /)?.[1];
   if(column&&!/^(PRIMARY|FOREIGN|UNIQUE|CHECK)$/i.test(column)&&/ CHECK \(/.test(item))automatic.add(`${table}_${column}_check`);
  }
  for(const name of named)assert.ok(!automatic.has(name),`${table}: explicit constraint ${name} collides with an inline column CHECK name`);
 }
});
