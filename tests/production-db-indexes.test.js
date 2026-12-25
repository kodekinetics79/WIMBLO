import test from 'node:test';
import {createCrmRepository} from '../server/production/crmRepository.js';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {MIGRATIONS,SCHEMA_VERSION,applyMigrations,planMigrations} from '../server/persistence/index.js';

const read=path=>readFileSync(new URL(path,import.meta.url),'utf8');
const squash=sql=>sql.replace(/\s+/g,' ').trim();
const HOT_PATH_NAME='production-hot-path-indexes';
const hotPath=()=>MIGRATIONS.find(entry=>entry.name===HOT_PATH_NAME);
const hotPathStatements=()=>hotPath().statements.map(squash);
const recorded=list=>list.map(({version,name,checksum})=>({version,name,checksum}));

// Every index this migration adds, with the application query (file and tag) that needs it.
// Columns are written exactly as they appear in the CREATE INDEX statement.
const EXPECTED=Object.freeze([
 {name:'crm_tasks_subject_recent',table:'crm_tasks',columns:['tenant_id','subject_id','created_at DESC','task_id DESC'],query:'/*task:list*/',file:'crmRepository.js'},
 {name:'crm_notes_subject_recent',table:'crm_notes',columns:['tenant_id','subject_id','created_at DESC','note_id DESC'],query:'/*note:list*/',file:'crmRepository.js'},
 {name:'leads_close_date',table:'leads',columns:['tenant_id','expected_close_date','lead_id'],query:'/*lead:list*/',file:'crmRepository.js'},
 {name:'parties_created',table:'parties',columns:['tenant_id','created_at'],query:'dashboard',file:'crmReportingService.js'},
 {name:'opportunities_created',table:'opportunities',columns:['tenant_id','created_at'],query:'dashboard',file:'crmReportingService.js'},
 {name:'crm_activities_occurred',table:'crm_activities',columns:['tenant_id','occurred_at'],query:'dashboard',file:'crmReportingService.js'}
]);

// A small structural index inventory built from the migration text itself, so the duplicate check cannot drift from the schema.
function splitTopLevel(text){
 const parts=[];let depth=0,current='';
 for(const char of text){
  if(char==='(')depth++;
  if(char===')')depth--;
  if(char===','&&depth===0){parts.push(current.trim());current='';continue;}
  current+=char;
 }
 if(current.trim())parts.push(current.trim());
 return parts;
}
const normalizeColumn=column=>column.replace(/\s+/g,' ').replace(/ ASC$/i,'').trim();
function inventory(list){
 const indexes=[],dropped=new Set();
 for(const entry of list)for(const raw of entry.statements){
  const sql=squash(raw);
  let match=sql.match(/^DROP INDEX (?:IF EXISTS )?([\w.]+)$/);
  if(match){dropped.add(match[1]);continue;}
  match=sql.match(/^CREATE (UNIQUE )?INDEX ([\w]+) ON ([\w.]+) ?(?:USING (\w+) )?\((.*?)\)(?: INCLUDE \(.*?\))?(?: WHERE (.*))?$/);
  if(match){
   indexes.push({name:match[2],table:match[3],unique:Boolean(match[1]),method:match[4]??'btree',columns:splitTopLevel(match[5]).map(normalizeColumn),partial:match[6]??null,version:entry.version});
   continue;
  }
  match=sql.match(/^CREATE TABLE (?:IF NOT EXISTS )?([\w.]+)\s*\((.*)\)$/);
  if(match){
   const table=match[1];
   for(const part of splitTopLevel(match[2])){
    const key=part.match(/^PRIMARY KEY \((.*)\)$/)||part.match(/^UNIQUE \((.*)\)$/);
    if(key)indexes.push({name:`${table}#${part.slice(0,6)}#${key[1]}`,table,unique:true,method:'btree',columns:splitTopLevel(key[1]).map(normalizeColumn),partial:null,constraint:true,version:entry.version});
   }
  }
 }
 return indexes.filter(index=>!dropped.has(index.name));
}
const isPrefix=(shorter,longer)=>shorter.length<=longer.length&&shorter.every((column,position)=>column===longer[position]);

test('migration 21 is appended after 1-20, history 1-19 is checksum-pinned, and SCHEMA_VERSION follows (later migrations come after)',()=>{
 const upTo=(from)=>Array.from({length:SCHEMA_VERSION-from+1},(_,index)=>from+index);
 assert.equal(SCHEMA_VERSION,MIGRATIONS.length);
 assert.deepEqual(MIGRATIONS.map(entry=>entry.version),upTo(1));
 assert.equal(MIGRATIONS[20].name,HOT_PATH_NAME,'the hot-path index migration is migration 21');
 assert.equal(MIGRATIONS.filter(entry=>entry.name===HOT_PATH_NAME).length,1);
 // If anyone edits migrations 1-19 this digest changes, and planMigrations would also refuse a live database.
 const digest=createHash('sha256').update(MIGRATIONS.slice(0,19).map(entry=>entry.checksum).join('\n')).digest('hex');
 assert.equal(digest,'1900f5d505564b935bbb298a596d5e739e54d3746f9f56f1d3b4b4273356c919');
 const fromTwenty=planMigrations(recorded(MIGRATIONS.slice(0,20)));
 assert.deepEqual(fromTwenty.pending.map(entry=>entry.version),upTo(21),'a v20 database upgrades by applying the index migration and then every later migration');
 const fromNineteen=planMigrations(recorded(MIGRATIONS.slice(0,19)));
 assert.deepEqual(fromNineteen.pending.map(entry=>entry.version),upTo(20));
 assert.equal(fromNineteen.targetVersion,SCHEMA_VERSION);
});

test('the migration is index-only and expand-safe: plain CREATE INDEX, no destructive or locking-in-place DDL',()=>{
 const sql=hotPathStatements();
 assert.equal(sql.length,EXPECTED.length,'only the justified indexes are created');
 for(const statement of sql)assert.match(statement,/^CREATE INDEX [a-z_]+ ON [a-z_]+\(/,`not a plain CREATE INDEX: ${statement}`);
 const text=sql.join('\n');
 assert.doesNotMatch(text,/CONCURRENTLY/,'migrations run inside a transaction, where CONCURRENTLY is illegal');
 assert.doesNotMatch(text,/DROP |RENAME|ALTER |TRUNCATE|DELETE |UPDATE |UNIQUE/,'expand-only: nothing is dropped, renamed, altered or made unique');
 assert.doesNotMatch(text,/USING (gin|gist|brin|hash)|gin_trgm_ops|ILIKE|LIKE /i,'no trigram or non-btree index: ILIKE is not leakproof, so it is never an index condition for the app role under RLS');
 assert.doesNotMatch(text,/INCLUDE/,'no covering columns: no query here is demonstrably index-only');
});

test('the exact index list, names, column order and direction are pinned',()=>{
 const sql=hotPathStatements();
 EXPECTED.forEach((expected,position)=>{
  assert.equal(sql[position],`CREATE INDEX ${expected.name} ON ${expected.table}(${expected.columns.join(', ')})`);
 });
});

test('every new index leads with tenant_id, because forced RLS adds tenant_id = wimblo_current_tenant() to every query',()=>{
 const created=inventory([hotPath()]);
 assert.equal(created.length,EXPECTED.length);
 for(const index of created){
  assert.equal(index.columns[0],'tenant_id',`${index.name} must lead with tenant_id`);
  assert.equal(index.partial,null,`${index.name}: no status filter makes these sets small, so none is partial`);
 }
 // They are created on tables that exist (and have forced RLS) at the point the migration runs.
 const earlier=MIGRATIONS.slice(0,20).flatMap(entry=>entry.statements).map(squash);
 for(const expected of EXPECTED){
  assert.ok(earlier.some(statement=>new RegExp(`^CREATE TABLE ${expected.table}\\(`).test(statement)),`${expected.table} is created before migration 21`);
  assert.ok(earlier.includes(`ALTER TABLE ${expected.table} FORCE ROW LEVEL SECURITY`),`${expected.table} is forced-RLS`);
 }
});

// Returns one message per problem so the same rule can be proven against a planted duplicate.
function overlaps(existing,created){
 const problems=[],existingNames=new Set(existing.map(index=>index.name));
 for(const index of created){
  if(existingNames.has(index.name))problems.push(`${index.name} reuses an existing index name`);
  for(const other of existing.filter(candidate=>candidate.table===index.table&&candidate.method==='btree'&&!candidate.partial)){
   if(isPrefix(index.columns,other.columns))problems.push(`${index.name} is a prefix of (or equal to) ${other.name}`);
   // A plain existing index that is a strict prefix of the new one would become redundant; constraint indexes must stay.
   else if(!other.unique&&isPrefix(other.columns,index.columns))problems.push(`${other.name} would be shadowed by ${index.name}`);
  }
 }
 for(const [position,first] of created.entries())for(const second of created.slice(position+1))
  if(first.table===second.table&&(isPrefix(first.columns,second.columns)||isPrefix(second.columns,first.columns)))problems.push(`${first.name} and ${second.name} overlap`);
 return problems;
}

test('no new index duplicates, prefix-shadows or is shadowed by an existing index',()=>{
 const existing=inventory(MIGRATIONS.slice(0,20)),created=inventory([hotPath()]);
 const existingNames=new Set(existing.map(index=>index.name));
 assert.ok(existing.length>40,'the inventory parser must actually see the earlier indexes');
 // Migration 19 dropped exact duplicates; the inventory has to honour that or this check would flag history.
 assert.equal(existingNames.has('contact_points_tenant_normalized'),false);
 assert.equal(existingNames.has('pipeline_stages_view'),false);
 assert.deepEqual(overlaps(existing,created),[]);
});

test('the overlap rule is not vacuous: it flags a planted duplicate, prefix, shadowed index and name reuse',()=>{
 const history=inventory([{version:1,statements:[
  'CREATE TABLE widgets(tenant_id uuid NOT NULL, widget_id uuid NOT NULL, kind text, PRIMARY KEY (tenant_id, widget_id), UNIQUE (tenant_id, kind, widget_id))',
  'CREATE INDEX widgets_by_kind ON widgets(tenant_id, kind, created_at DESC)'
 ]}]);
 const plant=statement=>inventory([{version:2,statements:[statement]}]);
 assert.deepEqual(overlaps(history,plant('CREATE INDEX widgets_other ON widgets(tenant_id, kind, created_at DESC)')),['widgets_other is a prefix of (or equal to) widgets_by_kind']);
 assert.deepEqual(overlaps(history,plant('CREATE INDEX widgets_prefix ON widgets(tenant_id, kind)')).map(problem=>problem.split(' ')[0]),['widgets_prefix','widgets_prefix'],'a prefix of the plain index and of the UNIQUE constraint index');
 assert.equal(overlaps(history,plant('CREATE INDEX widgets_by_kind ON widgets(tenant_id, other)')).length,1,'name reuse');
 assert.deepEqual(overlaps(history,plant('CREATE INDEX widgets_longer ON widgets(tenant_id, kind, created_at DESC, widget_id)')),['widgets_by_kind would be shadowed by widgets_longer']);
 assert.deepEqual(overlaps(history,plant('CREATE INDEX widgets_unrelated ON widgets(tenant_id, created_at)')),[],'a different second column is not an overlap');
 // A new index that extends a UNIQUE constraint index is fine: the constraint index must stay for the constraint.
 assert.deepEqual(overlaps(history,plant('CREATE INDEX widgets_extends_unique ON widgets(tenant_id, widget_id, kind)')),[]);
});

test('each index carries a one-line comment naming the query and file it serves, and the lock note is stated once',()=>{
 const source=read('../server/persistence/migrations.js').split('\n');
 const start=source.findIndex(line=>/migration\(21,'production-hot-path-indexes'/.test(line));
 assert.ok(start>0,'migration 21 is declared in migrations.js');
 const header=source.slice(Math.max(0,start-30),start).join('\n');
 assert.match(header,/brief (write )?lock/i,'the migration explains that plain CREATE INDEX briefly blocks writes');
 assert.match(header,/current volume/i);
 for(const expected of EXPECTED){
  const at=source.findIndex((line,position)=>position>start&&line.includes(`CREATE INDEX ${expected.name} `));
  assert.ok(at>start,`${expected.name} is declared inside migration 21`);
  const comment=source[at-1].trim();
  assert.match(comment,/^\/\/ /,`${expected.name} needs a one-line comment above it`);
  assert.ok(comment.includes(expected.file),`${expected.name} comment names ${expected.file}`);
  assert.ok(comment.length<200,`${expected.name} comment stays on one short line`);
 }
});

test('each index matches the real SQL it was derived from, so a changed query makes this fail instead of leaving a stale index',async()=>{
 const repository=squash(read('../server/production/crmRepository.js'));
 const reporting=squash(read('../server/production/crmReportingService.js'));
 // Task list and note list: keyset cursor on (created_at,id) within one subject, newest first.
 assert.match(repository,/\/\*task:list\*\/ SELECT .* FROM crm_tasks WHERE tenant_id=\$1 AND subject_id=\$2 AND created_at<=\$3::timestamptz AND .*\(created_at,task_id\)<\(.*ORDER BY created_at DESC,task_id DESC LIMIT/);
 assert.match(repository,/\/\*note:list\*\/ SELECT .* FROM crm_notes WHERE tenant_id=\$1 AND subject_id=\$2 AND created_at<=\$3::timestamptz AND .*\(created_at,note_id\)<\(.*ORDER BY created_at DESC,note_id DESC LIMIT/);
 // Check both rendered queries rather than matching the template interpolation.
 const tenant='00000000-0000-4000-8000-000000000001',pipeline='00000000-0000-4000-8000-000000000002';
 const sent=[];
 const session={query:async(text,values)=>{sent.push({text:squash(text),values});return {rows:[]};}};
 const crm=createCrmRepository({tenantPool:{withTenantSession:(id,run)=>run(session),withTransaction:(id,run)=>run(session)}});
 for(const [method,tag,table,key,status] of [
  ['listLeads','lead:list','leads','lead_id','working'],
  ['listOpportunities','opportunity:list','opportunities','opportunity_id','open']
 ]){
  for(const pipelineId of [null,pipeline]){
   await crm[method](tenant,{status,pipelineId,limit:37,offset:4});
   const {text,values}=sent.shift();
   assert.ok(text.startsWith('/*'+tag+'*/ SELECT '));
   const filter=pipelineId?' AND pipeline_id=$5':'';
   assert.ok(text.endsWith(' FROM '+table+' WHERE tenant_id=$1 AND ($2::text IS NULL OR status=$2)'+filter+
    ' ORDER BY expected_close_date,'+key+' LIMIT $3 OFFSET $4'),text);
   assert.deepEqual(values,[tenant,status,37,4,...(pipelineId?[pipelineId]:[])]);
  }
 }
 assert.equal(sent.length,0);
 // Dashboard: a tenant-bounded count over a half-open range of each dataset's date column.
 assert.match(reporting,/SELECT COUNT\(\*\)::int AS total FROM \$\{spec\.source\} WHERE tenant_id=\$1 AND \$\{rangeExpression\(spec,2,3\)\}/);
 assert.match(reporting,/const rangeExpression=\(spec,from,to\)=>spec\.datePlain\?.*:`\$\{spec\.date\}>=\$\{utcDayStart\(from\)\} AND \$\{spec\.date\}<\$\{utcDayEnd\(to\)\}`/);
 assert.match(reporting,/parties:\{table:'parties',id:'party_id',date:'created_at'/);
 assert.match(reporting,/opportunities:\{table:'opportunities',id:'opportunity_id',date:'created_at'/);
 assert.match(reporting,/activities:\{table:'crm_activities',id:'activity_id',date:'occurred_at'/);
 assert.match(reporting,/dataset=input\.dataset\?\?'opportunities'/,'opportunities is the default dashboard dataset');
});

test('rejected candidates stay served by the indexes that already exist, so none of them needs a new index',()=>{
 const existing=inventory(MIGRATIONS.slice(0,20)),has=(name,table,columns,partial=null)=>{
  const index=existing.find(candidate=>candidate.name===name);
  assert.ok(index,`${name} must exist`);
  assert.equal(index.table,table);
  assert.deepEqual(index.columns,columns,`${name} columns`);
  if(partial!==null)assert.equal(index.partial,partial,`${name} predicate`);
 };
 // Record timeline: one tenant+subject+time ordered index per source leg.
 has('crm_activities_timeline','crm_activities',['tenant_id','subject_id','occurred_at DESC','activity_id DESC']);
 has('crm_task_events_timeline','crm_task_events',['tenant_id','subject_id','occurred_at DESC','event_id DESC']);
 has('crm_note_revisions_timeline','crm_note_revisions',['tenant_id','subject_id','occurred_at DESC','note_id DESC','revision DESC']);
 has('crm_attachment_links_timeline','crm_attachment_links',['tenant_id','subject_id','occurred_at DESC','link_id DESC']);
 has('crm_ownership_events_timeline','crm_ownership_events',['tenant_id','subject_id','occurred_at DESC','event_id DESC']);
 // Relationships by either party; parties by name; contacts by party; opportunities by close date.
 has('relationships_from','relationships',['tenant_id','from_party_id','status']);
 has('relationships_to','relationships',['tenant_id','to_party_id','status']);
 has('parties_tenant_name','parties',['tenant_id','display_name','party_id']);
 has('contact_points_party','contact_points',['tenant_id','party_id','type','is_primary DESC']);
 has('opportunities_forecast','opportunities',['tenant_id','expected_close_date']);
 // Durable job claim is per tenant and queue: due rows by availability and priority, expired leases by expiry.
 has('durable_jobs_due_claim_v2','wimblo_platform.durable_jobs',['tenant_id','queue','available_at','priority DESC','created_at','job_id'],"state IN ('ready','retry_wait')");
 has('durable_jobs_expired_claim_v2','wimblo_platform.durable_jobs',['tenant_id','queue','lease_expires_at','job_id'],"state = 'leased'");
 // Task worklist by owner/status/due, saved reports newest first.
 has('crm_tasks_worklist','crm_tasks',['tenant_id','owner_identity_id','status','due_at','task_id'],"status IN ('open','in_progress')");
 has('crm_saved_reports_active','crm_saved_reports',['tenant_id','updated_at DESC','report_id'],"state='active'");
 // Attempts and dead letters are only ever read by their (tenant, job) primary key.
 const attempts=existing.find(index=>index.table==='wimblo_platform.durable_job_attempts'&&index.constraint&&index.columns.join()==='tenant_id,job_id,attempt');
 assert.ok(attempts,'attempt lookups are served by the primary key');
});

test('applying the migration list up to 21 runs the index migration last, in its own transaction, after the bounded lock wait',async()=>{
 const log=[];
 const session={async query(text){
  const sql=text.trim();log.push(sql);
  if(sql.includes('FROM pg_roles'))return {rows:[{name:'owner',rolsuper:false,rolbypassrls:true}]};
  if(sql.startsWith('SELECT version'))return {rows:recorded(MIGRATIONS.slice(0,20))};
  return {rows:[],rowCount:0};
 }};
 const result=await applyMigrations(session,{list:MIGRATIONS.slice(0,21)});
 assert.deepEqual(result.applied.map(entry=>entry.version),[21]);
 const begin=log.indexOf('BEGIN');
 assert.equal(log[begin+1],"SET LOCAL lock_timeout = '3s'");
 assert.equal(log.filter(sql=>sql.startsWith('CREATE INDEX')).length,EXPECTED.length);
 assert.equal(log.at(-1),'COMMIT');
});

test('the real-Postgres plan test exists, names every new index, and fails (never silently skips) without a database',()=>{
 const text=read('./integration/production-index-plans-postgres.test.js');
 for(const expected of EXPECTED)assert.ok(text.includes(expected.name),`${expected.name} must be asserted in an EXPLAIN plan`);
 assert.match(text,/EXPLAIN \(FORMAT JSON\)/);
 assert.match(text,/WIMBLO_FOUNDATION_VERIFY_PG_URL\|\|'postgres:\/\/wimblo_admin:[^']*@127\.0\.0\.1:57733\//,'same default local server as the other integration tests');
 assert.doesNotMatch(text,/\bskip\b/i);
 assert.doesNotMatch(text,/if\s*\([^)]*process\.env[^)]*\)\s*\{?\s*return/,'an absent database must fail, not pass');
});
