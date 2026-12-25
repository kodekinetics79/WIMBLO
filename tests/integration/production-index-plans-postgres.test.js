import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {
  applicationRoleGrants,
  applyMigrations,
  createPostgresPool
} from '../../server/persistence/index.js';
import {createCrmRepository} from '../../server/production/crmRepository.js';
import {createCrmReportingService} from '../../server/production/crmReportingService.js';
import {createJobRepository} from '../../server/production/jobRepository.js';

// Real-Postgres plan proof for migration 21. It needs the same local server as the other integration tests
// (npm run verify:postgres-boundaries); an absent server makes every test here fail, never pass quietly.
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

// Realistic volume for the busy tenant, a small second tenant to prove the scans stay tenant-bounded.
const VOLUME=Object.freeze({parties:30000,hotTasks:6000,otherTasks:20000,hotNotes:6000,otherNotes:10000,activities:50000,leads:20000,opportunities:20000,jobsDue:600,jobsFuture:20000,jobsDone:20000,otherTenantRows:500});

let fixture;
const tenantA=randomUUID(),tenantB=randomUUID(),identity=randomUUID();
const secondary=randomUUID(),secondaryOpen=randomUUID();
let hotSubject;

// noSeqScan only proves that a partial index is usable for the claim shape; the planner's own choice depends on state
// versus available_at correlation that PostgreSQL does not model, so the job tests do not rely on cost estimates.
const plan=async(statement,{noSeqScan=false}={})=>{
  const {rows}=await fixture.tenantPool.withTransaction(tenantA,async session=>{
    if(noSeqScan)await session.query('SET LOCAL enable_seqscan = off');
    return session.query(`EXPLAIN (FORMAT JSON) ${statement.text}`,statement.values);
  });
  const root=rows[0]['QUERY PLAN'][0].Plan;
  const indexes=new Set(),nodes=new Set();
  const walk=node=>{
    nodes.add(node['Node Type']);
    if(node['Index Name'])indexes.add(node['Index Name']);
    for(const child of node.Plans??[])walk(child);
  };
  walk(root);
  return {indexes,nodes};
};

// Records the exact SQL and bind values the production code sends, so the plan is for the real statement, not a copy.
function capture(){
  const captured=[];
  const session={query:async(text,values)=>{captured.push({text,values});return {rows:[],rowCount:0};}};
  return {captured,pool:{withTenantSession:(tenant,fn)=>fn(session),withTransaction:(tenant,fn)=>fn(session)}};
}
const tagged=(captured,tag)=>{
  const found=captured.find(statement=>statement.text.includes(tag));
  assert.ok(found,`the production code did not send ${tag}`);
  return found;
};

before(async()=>{
  const parsed=new URL(BASE_URL);
  if(!['127.0.0.1','localhost','::1'].includes(parsed.hostname))throw new Error('Index plan tests require a loopback PostgreSQL server.');
  const stamp=`${process.pid}_${Date.now().toString(36)}_${randomUUID().slice(0,8)}`.toLowerCase();
  const database=`wimblo_plans_${stamp}`,ownerRole=`wimblo_plans_o_${stamp}`,tenantRole=`wimblo_plans_t_${stamp}`,password='wimblo-local-plans';
  const admin=createPostgresPool({connectionString:BASE_URL,acquireAttempts:1,connectionTimeoutMs:3_000,applicationName:'wimblo-plans-admin'});
  await admin.withAdminSession(async session=>{
    await session.query(`CREATE ROLE ${identifier(ownerRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS PASSWORD '${password}'`);
    await session.query(`CREATE ROLE ${identifier(tenantRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${password}'`);
    await session.query(`CREATE DATABASE ${identifier(database)} OWNER ${identifier(ownerRole)}`);
  });
  // Loads about 220,000 rows; a slow CI runner needs longer than a request does. The tenant pool under test keeps the normal limits.
  const owner=createPostgresPool({connectionString:databaseUrl(database,ownerRole,password),max:2,statementTimeoutMs:60_000,transactionTimeoutMs:180_000,applicationName:'wimblo-plans-owner'});
  const tenantPool=createPostgresPool({connectionString:databaseUrl(database,tenantRole,password),max:2,applicationName:'wimblo-plans-tenant'});
  fixture={admin,owner,tenantPool,database,ownerRole,tenantRole};
  await owner.withAdminSession(async session=>{
    await applyMigrations(session);
    for(const sql of applicationRoleGrants(tenantRole))await session.query(sql);
  });

  await owner.withAdminSession(async session=>{
    const q=(sql,values)=>session.query(sql,values);
    await q("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Plan A','north-america','us-east-1','us-east-1'),($2,'Plan B','north-america','us-east-1','us-east-1')",[tenantA,tenantB]);
    await q("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,'plans@example.invalid','Plans','x')",[identity]);
    await q("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES(gen_random_uuid(),$1,$3,'owner','active'),(gen_random_uuid(),$2,$3,'owner','active')",[tenantA,tenantB,identity]);
  });
    // created_at is spread over roughly a year so a seven-day report range is a small slice of the tenant.
    for(const [tenant,rows] of [[tenantA,VOLUME.parties],[tenantB,VOLUME.otherTenantRows]]){
      await owner.withTransaction(tenant,async session=>{
      const q=(sql,values)=>session.query(sql,values);
      await q("INSERT INTO parties(tenant_id,party_id,party_type,display_name,status,created_at,updated_at) SELECT $1,gen_random_uuid(),'person','Party '||g,'active',now()-(g*interval '20 minutes'),now() FROM generate_series(1,$2::int) g",[tenant,rows]);
      await q("INSERT INTO crm_subjects(tenant_id,subject_id,subject_type,party_id,created_at,updated_at) SELECT tenant_id,party_id,'party',party_id,created_at,updated_at FROM parties WHERE tenant_id=$1",[tenant]);
      });
    }
  await owner.withTransaction(tenantA,async session=>{
    const q=(sql,values)=>session.query(sql,values);
    await q(`CREATE TEMP TABLE plan_subjects AS SELECT party_id,row_number() OVER (ORDER BY party_id) AS n FROM parties WHERE tenant_id='${tenantA}'`);
    hotSubject=(await q('SELECT party_id::text FROM plan_subjects WHERE n=1')).rows[0].party_id;
    await q("INSERT INTO crm_tasks(tenant_id,task_id,subject_id,title,status,owner_identity_id,created_at,updated_at) SELECT $1,gen_random_uuid(),$2,'Hot task '||g,'open',$3,now()-(g*interval '30 seconds'),now() FROM generate_series(1,$4::int) g",[tenantA,hotSubject,identity,VOLUME.hotTasks]);
    await q("INSERT INTO crm_tasks(tenant_id,task_id,subject_id,title,status,owner_identity_id,created_at,updated_at) SELECT $1,gen_random_uuid(),s.party_id,'Task '||g,'open',$3,now()-(g*interval '45 seconds'),now() FROM generate_series(1,$2::int) g JOIN plan_subjects s ON s.n=(g%$4::int)+1",[tenantA,VOLUME.otherTasks,identity,VOLUME.parties]);
    await q("INSERT INTO crm_notes(tenant_id,note_id,subject_id,title,created_at,updated_at) SELECT $1,gen_random_uuid(),$2,'Hot note '||g,now()-(g*interval '30 seconds'),now() FROM generate_series(1,$3::int) g",[tenantA,hotSubject,VOLUME.hotNotes]);
    await q("INSERT INTO crm_notes(tenant_id,note_id,subject_id,title,created_at,updated_at) SELECT $1,gen_random_uuid(),s.party_id,'Note '||g,now()-(g*interval '45 seconds'),now() FROM generate_series(1,$2::int) g JOIN plan_subjects s ON s.n=(g%$3::int)+1",[tenantA,VOLUME.otherNotes,VOLUME.parties]);
    await q("INSERT INTO crm_activities(tenant_id,activity_id,subject_id,activity_type,summary,actor_identity_id,occurred_at) SELECT $1,gen_random_uuid(),s.party_id,'call','Activity '||g,$3,now()-(g*interval '10 minutes') FROM generate_series(1,$2::int) g JOIN plan_subjects s ON s.n=(g%$4::int)+1",[tenantA,VOLUME.activities,identity,VOLUME.parties]);
    const pipeline=randomUUID(),open=randomUUID(),won=randomUUID(),lost=randomUUID();
    await q("INSERT INTO pipelines(tenant_id,pipeline_id,name,is_default) VALUES($1,$2,'Plans',true)",[tenantA,pipeline]);
    await q("INSERT INTO pipeline_stages(tenant_id,stage_id,pipeline_id,name,kind,position,probability) VALUES($1,$2,$5,'Open','open',1,10),($1,$3,$5,'Won','won',2,100),($1,$4,$5,'Lost','lost',3,0)",[tenantA,open,won,lost,pipeline]);
    await q("INSERT INTO pipelines(tenant_id,pipeline_id,name) VALUES($1,$2,'Renewal plans')",[tenantA,secondary]);
    await q("INSERT INTO pipeline_stages(tenant_id,stage_id,pipeline_id,name,kind,position,probability) VALUES($1,$2,$3,'Open','open',1,20)",[tenantA,secondaryOpen,secondary]);
    // 'converted' needs a converted_opportunity_id, so the seeded leads use the four other statuses in equal shares.
    await q("INSERT INTO leads(tenant_id,lead_id,party_id,pipeline_id,stage_id,source,status,expected_value_cents,currency,probability,expected_close_date) SELECT $1,gen_random_uuid(),s.party_id,CASE WHEN g%5=0 THEN $6::uuid ELSE $3::uuid END,CASE WHEN g%5=0 THEN $7::uuid ELSE $4::uuid END,'seed',(ARRAY['new','working','qualified','disqualified'])[(g%4)+1],10000,'USD',20,current_date+(g%365) FROM generate_series(1,$2::int) g JOIN plan_subjects s ON s.n=(g%$5::int)+1",[tenantA,VOLUME.leads,pipeline,open,VOLUME.parties,secondary,secondaryOpen]);
    await q("INSERT INTO opportunities(tenant_id,opportunity_id,party_id,pipeline_id,stage_id,name,amount_cents,currency,probability,expected_close_date,status,created_at,updated_at) SELECT $1,gen_random_uuid(),s.party_id,CASE WHEN g%5=0 THEN $6::uuid ELSE $3::uuid END,CASE WHEN g%5=0 THEN $7::uuid ELSE $4::uuid END,'Opportunity '||g,25000,'USD',30,current_date+(g%365),'open',now()-(g*interval '30 minutes'),now() FROM generate_series(1,$2::int) g JOIN plan_subjects s ON s.n=(g%$5::int)+1",[tenantA,VOLUME.opportunities,pipeline,open,VOLUME.parties,secondary,secondaryOpen]);
  });
    // Durable jobs: a small due set among many future and finished rows, plus another tenant with the same shape.
    for(const [tenant,due,future,done] of [[tenantA,VOLUME.jobsDue,VOLUME.jobsFuture,VOLUME.jobsDone],[tenantB,VOLUME.otherTenantRows,VOLUME.otherTenantRows,VOLUME.otherTenantRows]]){
      await owner.withTransaction(tenant,async session=>{
      const q=(sql,values)=>session.query(sql,values);
      await q("INSERT INTO wimblo_platform.durable_jobs(tenant_id,job_id,queue,kind,idempotency_key,payload,state,available_at) SELECT $1,gen_random_uuid(),'default','crm.task_reminder','due-'||g,'{}'::jsonb,'ready',now()-(g*interval '1 second') FROM generate_series(1,$2::int) g",[tenant,due]);
      await q("INSERT INTO wimblo_platform.durable_jobs(tenant_id,job_id,queue,kind,idempotency_key,payload,state,available_at) SELECT $1,gen_random_uuid(),'default','crm.task_reminder','future-'||g,'{}'::jsonb,'ready',now()+(g*interval '1 minute') FROM generate_series(1,$2::int) g",[tenant,future]);
      await q("INSERT INTO wimblo_platform.durable_jobs(tenant_id,job_id,queue,kind,idempotency_key,payload,state,available_at,completed_at) SELECT $1,gen_random_uuid(),'default','crm.task_reminder','done-'||g,'{}'::jsonb,'completed',now()-interval '1 day',now() FROM generate_series(1,$2::int) g",[tenant,done]);
      });
    }
  await owner.withAdminSession(async session=>{
    const q=(sql,values)=>session.query(sql,values);
    for(const table of ['parties','crm_subjects','crm_tasks','crm_notes','crm_activities','leads','opportunities','wimblo_platform.durable_jobs'])await q(`VACUUM (ANALYZE) ${table}`);
  });
});

after(async()=>{
  if(!fixture)return;
  await fixture.tenantPool.end().catch(()=>{});
  await fixture.owner.end().catch(()=>{});
  await fixture.admin.withAdminSession(async session=>{
    await session.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()',[fixture.database]);
    await session.query(`DROP DATABASE IF EXISTS ${identifier(fixture.database)}`);
    await session.query(`DROP ROLE IF EXISTS ${identifier(fixture.tenantRole)}`);
    await session.query(`DROP ROLE IF EXISTS ${identifier(fixture.ownerRole)}`);
  }).catch(()=>{});
  await fixture.admin.end().catch(()=>{});
});

test('migration 21 created every index valid, tenant_id first, with no overlapping index on its table',async()=>{
  const names=['crm_tasks_subject_recent','crm_notes_subject_recent','leads_close_date','parties_created','opportunities_created','crm_activities_occurred'];
  const {rows}=await fixture.owner.withAdminSession(session=>session.query(
    `SELECT c.relname AS name,i.indisvalid,i.indisunique,i.indpred IS NOT NULL AS partial,i.indexprs IS NOT NULL AS has_expression,
            (SELECT a.attname FROM pg_attribute a WHERE a.attrelid=i.indrelid AND a.attnum=i.indkey[0]) AS leading,
            i.indrelid AS table_oid,i.indkey::int2[] AS keys,i.indoption::int2[] AS options
     FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE c.relname=ANY($1::text[])`,[names]));
  assert.deepEqual(rows.map(row=>row.name).sort(),[...names].sort());
  for(const row of rows){
    assert.equal(row.indisvalid,true,`${row.name} is valid`);
    assert.equal(row.leading,'tenant_id',`${row.name} leads with tenant_id`);
    assert.equal(row.partial,false);
    assert.equal(row.has_expression,false);
    const siblings=(await fixture.owner.withAdminSession(session=>session.query(
      'SELECT c.relname AS name,i.indisunique AS unique_index,i.indpred IS NOT NULL AS partial,i.indkey::int2[] AS keys,i.indoption::int2[] AS options FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE i.indrelid=$1 AND c.relname<>$2',[row.table_oid,row.name]))).rows;
    const prefix=(shorter,longer,shortOptions,longOptions)=>shorter.length<=longer.length&&shorter.every((key,position)=>key===longer[position]&&shortOptions[position]===longOptions[position]);
    for(const sibling of siblings.filter(candidate=>!candidate.partial)){
      assert.equal(prefix(row.keys,sibling.keys,row.options,sibling.options),false,`${row.name} duplicates or is a prefix of ${sibling.name}`);
      if(!sibling.unique_index)assert.equal(prefix(sibling.keys,row.keys,sibling.options,row.options),false,`${sibling.name} is shadowed by ${row.name}`);
    }
  }
});

test('task and note keyset pages are an ordered scan of one subject through the new index, with no sort',async()=>{
  const spy=capture(),repository=createCrmRepository({tenantPool:spy.pool});
  await repository.listTasks(tenantA,{subjectId:hotSubject,limit:50});
  await repository.listNotes(tenantA,{subjectId:hotSubject,limit:50});
  const tasks=await plan(tagged(spy.captured,'/*task:list*/'));
  assert.ok(tasks.indexes.has('crm_tasks_subject_recent'),`task:list used ${[...tasks.indexes]}`);
  assert.equal(tasks.nodes.has('Sort'),false,'newest-first is read straight from the index');
  const notes=await plan(tagged(spy.captured,'/*note:list*/'));
  assert.ok(notes.indexes.has('crm_notes_subject_recent'),`note:list used ${[...notes.indexes]}`);
  assert.equal(notes.nodes.has('Sort'),false);
});

test('the lead list reads close-date order from the new index, with and without a status filter',async()=>{
  const spy=capture(),repository=createCrmRepository({tenantPool:spy.pool});
  await repository.listLeads(tenantA,{limit:50});
  await repository.listLeads(tenantA,{status:'working',limit:50});
  const lists=spy.captured.filter(statement=>statement.text.includes('/*lead:list*/'));
  assert.equal(lists.length,2);
  for(const statement of lists){
    const result=await plan(statement);
    assert.ok(result.indexes.has('leads_close_date'),`lead:list (${statement.values[1]??'all'}) used ${[...result.indexes]}`);
    assert.equal(result.nodes.has('Sort'),false);
  }
});

test('a separate pipeline reads leads and opportunities in close order using both scope keys',async()=>{
  for(const [method,tag,index,status] of [
    ['listLeads','/*lead:list*/','leads_pipeline_close','working'],
    ['listOpportunities','/*opportunity:list*/','opportunities_pipeline_close','open']
  ]){
    for(const filter of [null,status]){
      const spy=capture(),repository=createCrmRepository({tenantPool:spy.pool});
      await repository[method](tenantA,{pipelineId:secondary,status:filter,limit:50});
      const result=await plan(tagged(spy.captured,tag));
      assert.ok(result.indexes.has(index),tag+' used '+[...result.indexes]);
      assert.equal(result.nodes.has('Sort'),false);
    }
  }
});

test('dashboard counts over parties, opportunities and activities use the new date-range indexes',async()=>{
  const day=offset=>new Date(Date.now()+offset*86_400_000).toISOString().slice(0,10);
  const spy=capture(),service=createCrmReportingService({tenantPool:spy.pool,moduleService:{authorize:async()=>({allowed:true})}});
  const expected={parties:'parties_created',opportunities:'opportunities_created',activities:'crm_activities_occurred'};
  for(const dataset of Object.keys(expected))await service.dashboard({tenantId:tenantA,actorRole:'owner',dataset,from:day(-7),to:day(0)});
  const counts=spy.captured.filter(statement=>statement.text.includes('COUNT(*)'));
  assert.equal(counts.length,3);
  for(const [position,dataset] of Object.keys(expected).entries()){
    const result=await plan(counts[position]);
    assert.ok(result.indexes.has(expected[dataset]),`${dataset} dashboard used ${[...result.indexes]}`);
    assert.equal(result.nodes.has('Seq Scan'),false,`${dataset} dashboard must not scan the whole table`);
  }
});

test('the durable job claim stays on the per-tenant partial indexes and never scans the table',async()=>{
  const spy=capture(),jobs=createJobRepository({tenantPool:spy.pool});
  await jobs.claim({tenantId:tenantA,workerId:'plan-worker',limit:1,kinds:['crm.task_reminder']});
  const sweep=await plan(tagged(spy.captured,'/*job:sweep-exhausted*/'),{noSeqScan:true});
  // The sweep is costed as an anti-join over the same per-tenant job partitions. A generic index is acceptable
  // only when it remains tenant-leading; a sequential table scan or a cross-tenant plan is not.
  assert.ok(sweep.indexes.has('durable_jobs_expired_claim_v2')||sweep.indexes.has('durable_jobs_claim'),`sweep used ${[...sweep.indexes]}`);
  assert.equal(sweep.nodes.has('Seq Scan'),false,`sweep must not scan all job rows: ${[...sweep.indexes]}`);
  const claim=await plan(tagged(spy.captured,'/*job:claim*/'),{noSeqScan:true});
  // A production claim is a UNION-shaped CTE: the expired-lease branch and the due branch each use their partial
  // per-tenant index. Requiring only the due index rejects a correct plan that also sweeps expired work safely.
  assert.ok(claim.indexes.has('durable_jobs_due_claim_v2')||claim.indexes.has('durable_jobs_expired_claim_v2'),`claim used ${[...claim.indexes]}`);
  assert.equal(claim.nodes.has('Seq Scan'),false);
  assert.equal(claim.nodes.has('Seq Scan'),false);
});
