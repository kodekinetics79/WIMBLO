import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {applicationRoleGrants,applyMigrations,createPostgresPool} from '../../server/persistence/index.js';
import {createCrmReportingService} from '../../server/production/crmReportingService.js';
import {createGrantsSummary} from '../../server/production/grantsSummary.js';
import {runWithAuditSession} from '../../server/production/auditContext.js';

// Real-Postgres proof for the grants and grant_milestones report datasets and the grants dashboard summary: tenant isolation, the
// admin-only row filter, and plain-date semantics under a session time zone far from UTC. It needs the same local server as the other
// integration tests (npm run verify:postgres-boundaries); an absent server makes every test here fail, never pass quietly.
const BASE_URL=process.env.WIMBLO_FOUNDATION_VERIFY_PG_URL||'postgres://wimblo_admin:wimblo-foundation@127.0.0.1:57733/wimblo_foundation';
const ZONE='Pacific/Kiritimati';
const AS_OF='2026-06-15';

const identifier=value=>{
  if(!/^[a-z_][a-z0-9_]{0,62}$/.test(value))throw new Error(`Unsafe test identifier: ${value}`);
  return `"${value}"`;
};
const databaseUrl=(database,user,password,options)=>{
  const url=new URL(BASE_URL);
  url.pathname=`/${database}`;
  if(user)url.username=user;
  if(password)url.password=password;
  if(options)url.searchParams.set('options',options);
  return url.toString();
};

let fixture;
const tenantA=randomUUID(),tenantB=randomUUID(),identity=randomUUID();
const exportActors={owner:identity,admin:randomUUID(),staff:randomUUID(),viewer:randomUUID()};
const funderA=randomUUID(),funderB=randomUUID();
const grant={prospect:randomUUID(),submitted:randomUUID(),awarded:randomUUID(),declinedOld:randomUUID(),declinedNew:randomUUID(),eur:randomUUID(),other:randomUUID()};
const allow={authorize:async()=>({allowed:true})};
const sha='b'.repeat(64);

async function seedGrant(session,tenant,{id,funder,name,currency='USD',requested,stage,deadline,submittedOn=null,decisionDate=null,awarded=null,periodStart=null,periodEnd=null}){
  await session.query(
    `INSERT INTO grant_applications(tenant_id,grant_id,funder_party_id,name,currency,requested_cents,stage,application_deadline,submitted_on,decision_date,awarded_cents,award_period_start,award_period_end,created_by_identity_id,created_at,updated_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8::date,$9::date,$10::date,$11,$12::date,$13::date,$14,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`,
    [tenant,id,funder,name,currency,requested,stage,deadline,submittedOn,decisionDate,awarded,periodStart,periodEnd,identity]);
}
async function seedMilestone(session,tenant,grantId,{name,due,adminOnly=false,completedOn=null,documentId=null,reminderDays=null}){
  const milestoneId=randomUUID();
  await session.query(
    `INSERT INTO grant_milestones(tenant_id,milestone_id,grant_id,name,kind,due_date,owner_identity_id,admin_only,reminder_days_before,created_by_identity_id,created_at,updated_at)
     VALUES($1,$2,$3,$4,'report',$5::date,$6,$7,$8,$6,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`,[tenant,milestoneId,grantId,name,due,identity,adminOnly,reminderDays]);
  if(completedOn)await session.query(
    `UPDATE grant_milestones SET status='completed',completed_on=$3::date,completion_document_id=$4,completion_reference='filed',completion_sha256=$5,completed_by_identity_id=$6,completed_at=$7::timestamptz,version=version+1
     WHERE tenant_id=$1 AND milestone_id=$2`,[tenant,milestoneId,completedOn,documentId,sha,identity,`${completedOn}T12:00:00Z`]);
  return milestoneId;
}

before(async()=>{
  const parsed=new URL(BASE_URL);
  if(!['127.0.0.1','localhost','::1'].includes(parsed.hostname))throw new Error('Grants reporting tests require a loopback PostgreSQL server.');
  const stamp=`${process.pid}_${Date.now().toString(36)}_${randomUUID().slice(0,8)}`.toLowerCase();
  const database=`wimblo_grantrpt_${stamp}`,ownerRole=`wimblo_grantrpt_o_${stamp}`,tenantRole=`wimblo_grantrpt_t_${stamp}`,password='wimblo-local-grantrpt';
  const admin=createPostgresPool({connectionString:BASE_URL,acquireAttempts:1,connectionTimeoutMs:3_000,applicationName:'wimblo-grantrpt-admin'});
  await admin.withAdminSession(async session=>{
    await session.query(`CREATE ROLE ${identifier(ownerRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS PASSWORD '${password}'`);
    await session.query(`CREATE ROLE ${identifier(tenantRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${password}'`);
    await session.query(`CREATE DATABASE ${identifier(database)} OWNER ${identifier(ownerRole)}`);
  });
  const owner=createPostgresPool({connectionString:databaseUrl(database,ownerRole,password),max:2,applicationName:'wimblo-grantrpt-owner'});
  // The tenant pool runs every session in a time zone 14 hours ahead of UTC, so any session-zone dependence moves a day boundary.
  const tenantPool=createPostgresPool({connectionString:databaseUrl(database,tenantRole,password,`-c TimeZone=${ZONE}`),max:2,applicationName:'wimblo-grantrpt-tenant'});
  fixture={admin,owner,tenantPool,database,ownerRole,tenantRole};
  await owner.withAdminSession(async session=>{
    await applyMigrations(session);
    for(const sql of applicationRoleGrants(tenantRole))await session.query(sql);
    const q=(sql,values)=>session.query(sql,values);
    await q("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Grant A','north-america','us-east-1','us-east-1'),($2,'Grant B','north-america','us-east-1','us-east-1')",[tenantA,tenantB]);
    await q("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,'grantrpt@example.invalid','Grant','x')",[identity]);
    await q("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES(gen_random_uuid(),$1,$3,'owner','active'),(gen_random_uuid(),$2,$3,'owner','active')",[tenantA,tenantB,identity]);
    for(const role of ['admin','staff','viewer']){
      await q("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,$3,'x')",[exportActors[role],`grantrpt-${role}@example.invalid`,role]);
      await q("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES(gen_random_uuid(),$1,$2,$3,'active')",[tenantA,exportActors[role],role]);
    }
  });
    for(const [tenant,party,name] of [[tenantA,funderA,'Community Foundation A'],[tenantB,funderB,'Community Foundation B']]){
      await owner.withTransaction(tenant,async session=>{
      const q=(sql,values)=>session.query(sql,values);
      await q("INSERT INTO parties(tenant_id,party_id,party_type,display_name,status) VALUES($1,$2,'organization',$3,'active')",[tenant,party,name]);
      await q("INSERT INTO organizations(tenant_id,party_id,legal_name) VALUES($1,$2,$3)",[tenant,party,name]);
      });
    }
  await owner.withTransaction(tenantA,async session=>{
    const q=(sql,values)=>session.query(sql,values);
    // Tenant A pipeline: USD prospect, submitted, awarded (decided 2026-02-01), two declined either side of the 365-day boundary, and one EUR prospect.
    await seedGrant(session,tenantA,{id:grant.prospect,funder:funderA,name:'Prospect fund',requested:100000,stage:'prospect',deadline:'2026-06-15'});
    await seedGrant(session,tenantA,{id:grant.submitted,funder:funderA,name:'Submitted fund',requested:200000,stage:'submitted',deadline:'2026-03-31',submittedOn:'2026-03-01'});
    await seedGrant(session,tenantA,{id:grant.awarded,funder:funderA,name:'Awarded fund',requested:500000,stage:'awarded',deadline:'2026-01-31',submittedOn:'2026-01-10',decisionDate:'2026-02-01',awarded:300000,periodStart:'2026-03-01',periodEnd:'2027-02-28'});
    // As-of minus 365 days is 2025-06-15 and the window is exclusive at that end, so the first decision is out and the second is in.
    await seedGrant(session,tenantA,{id:grant.declinedOld,funder:funderA,name:'Declined old',requested:40000,stage:'declined',deadline:'2025-03-01',submittedOn:'2025-01-10',decisionDate:'2025-06-15'});
    await seedGrant(session,tenantA,{id:grant.declinedNew,funder:funderA,name:'Declined new',requested:50000,stage:'declined',deadline:'2025-03-02',submittedOn:'2025-01-10',decisionDate:'2025-06-16'});
    await seedGrant(session,tenantA,{id:grant.eur,funder:funderA,name:'Euro fund',currency:'EUR',requested:700,stage:'prospect',deadline:'2026-07-01'});
    // Tenant B must never appear in tenant A's results, whatever the filter.

    const documentId=randomUUID();
    await q(`INSERT INTO grant_documents(tenant_id,document_id,grant_id,title,category,doc_status,evidence_date,visibility,source,external_location,sha256,integrity_basis,added_by_identity_id)
             VALUES($1,$2,$3,'Filed report','report','final','2026-05-01','staff','external','https://example.invalid/report.pdf',$4,'staff_supplied',$5)`,[tenantA,documentId,grant.awarded,sha,identity]);
    // The as-of day is 2026-06-15: today, yesterday, +30 days (in) and +31 days (out); completions 29 and 30 days back (in, out).
    await seedMilestone(session,tenantA,grant.awarded,{name:'M1 overdue',due:'2026-06-14'});
    await seedMilestone(session,tenantA,grant.awarded,{name:'M2 today',due:'2026-06-15'});
    await seedMilestone(session,tenantA,grant.awarded,{name:'M3 plus thirty',due:'2026-07-15'});
    await seedMilestone(session,tenantA,grant.awarded,{name:'M4 plus thirty-one',due:'2026-07-16'});
    await seedMilestone(session,tenantA,grant.awarded,{name:'M5 admin only',due:'2026-06-20',adminOnly:true});
    await seedMilestone(session,tenantA,grant.awarded,{name:'M6 done in window',due:'2026-05-01',completedOn:'2026-05-17',documentId});
    await seedMilestone(session,tenantA,grant.awarded,{name:'M7 done before window',due:'2026-04-01',completedOn:'2026-05-16',documentId});
  });
  await owner.withTransaction(tenantB,async session=>{
    await seedGrant(session,tenantB,{id:grant.other,funder:funderB,name:'B-ONLY fund',requested:999999,stage:'awarded',deadline:'2026-01-31',submittedOn:'2026-01-10',decisionDate:'2026-02-01',awarded:888888});
    await seedMilestone(session,tenantB,grant.other,{name:'B-ONLY milestone',due:'2026-06-15'});
    await seedMilestone(session,tenantB,grant.other,{name:'B-ONLY hidden',due:'2026-06-16',adminOnly:true});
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

const reporting=()=>createCrmReportingService({tenantPool:fixture.tenantPool,moduleService:allow});
const summary=()=>createGrantsSummary({tenantPool:fixture.tenantPool,moduleService:allow});
const names=result=>result.rows.map(row=>row.name).sort();
const milestoneReport=(tenantId,actorRole,extra={})=>reporting().executeReport({tenantId,actorRole,definition:{dataset:'grant_milestones',columns:['name','dueDate','status','completedOn'],...extra}});

test('the tenant pool really runs in a time zone far from UTC',async()=>{
  const {rows:[row]}=await fixture.tenantPool.withTenantSession(tenantA,session=>session.query('SHOW TimeZone'));
  assert.equal(row.TimeZone,ZONE);
});

test('a grants report returns only the requesting tenant rows, whatever the filter',async()=>{
  const service=reporting();
  const all=await service.executeReport({tenantId:tenantA,actorRole:'owner',definition:{dataset:'grants',columns:['name','stage','requestedCents']}});
  assert.deepEqual(names(all),['Awarded fund','Declined new','Declined old','Euro fund','Prospect fund','Submitted fund']);
  const byOtherFunder=await service.executeReport({tenantId:tenantA,actorRole:'owner',definition:{dataset:'grants',columns:['name'],filters:[{field:'funderPartyId',operator:'eq',value:funderB}]}});
  assert.equal(byOtherFunder.rows.length,0);
  const byOtherName=await service.executeReport({tenantId:tenantA,actorRole:'owner',definition:{dataset:'grants',columns:['name'],filters:[{field:'name',operator:'contains',value:'B-ONLY'}]}});
  assert.equal(byOtherName.rows.length,0);
  const other=await service.executeReport({tenantId:tenantB,actorRole:'owner',definition:{dataset:'grants',columns:['name','requestedCents','awardedCents']}});
  assert.deepEqual(other.rows,[{name:'B-ONLY fund',requestedCents:999999,awardedCents:888888}]);
  const dashboard=await service.dashboard({tenantId:tenantA,actorRole:'owner',dataset:'grants',from:'2026-01-01',to:'2026-12-31'});
  assert.equal(dashboard.total,4,'the bounded window excludes both 2025 deadlines and the other tenant');
  await assert.rejects(()=>service.dashboard({tenantId:tenantA,actorRole:'owner',dataset:'grants',from:'2020-01-01',to:'2026-12-31'}),{code:'PERSISTENCE_INVALID',message:/date range exceeds 366 days/});
});

test('grant dates are plain calendar dates, not shifted by the UTC+14 session time zone',async()=>{
  const service=reporting();
  const ranged=await service.executeReport({tenantId:tenantA,actorRole:'owner',definition:{dataset:'grants',columns:['applicationDeadline','name'],dateRange:{from:'2026-01-01',to:'2026-03-31'},sort:{field:'applicationDeadline',direction:'asc'}}});
  assert.deepEqual(ranged.rows.map(row=>[row.applicationDeadline,row.name]),[['2026-01-31','Awarded fund'],['2026-03-31','Submitted fund']]);
  const edge=await service.executeReport({tenantId:tenantA,actorRole:'owner',definition:{dataset:'grants',columns:['applicationDeadline'],filters:[{field:'applicationDeadline',operator:'eq',value:'2026-06-15'}]}});
  assert.deepEqual(edge.rows.map(row=>row.applicationDeadline),['2026-06-15']);
  const award=await service.executeReport({tenantId:tenantA,actorRole:'owner',definition:{dataset:'grants',columns:['decisionDate','awardPeriodStart','awardPeriodEnd','submittedOn'],filters:[{field:'stage',operator:'eq',value:'awarded'}]}});
  assert.deepEqual(award.rows,[{decisionDate:'2026-02-01',awardPeriodStart:'2026-03-01',awardPeriodEnd:'2027-02-28',submittedOn:'2026-01-10'}]);
  const lastDay=await service.dashboard({tenantId:tenantA,actorRole:'owner',dataset:'grants',from:'2026-06-15',to:'2026-06-15'});
  assert.equal(lastDay.total,1);
});

test('non-admin roles never see admin-only milestones in a report; owner and admin do',async()=>{
  const visible=['M1 overdue','M2 today','M3 plus thirty','M4 plus thirty-one','M6 done in window','M7 done before window'];
  for(const role of ['viewer','staff'])assert.deepEqual(names(await milestoneReport(tenantA,role)),visible,role);
  for(const role of ['admin','owner'])assert.deepEqual(names(await milestoneReport(tenantA,role)),[...visible,'M5 admin only'].sort(),role);
});

test('the admin-only filter cannot be bypassed by user filters, sorting or date ranges',async()=>{
  const byName=await milestoneReport(tenantA,'staff',{filters:[{field:'name',operator:'contains',value:'admin only'}]});
  assert.equal(byName.rows.length,0);
  const ranged=await milestoneReport(tenantA,'viewer',{dateRange:{from:'2026-06-20',to:'2026-06-20'}});
  assert.equal(ranged.rows.length,0);
  const adminRanged=await milestoneReport(tenantA,'admin',{dateRange:{from:'2026-06-20',to:'2026-06-20'}});
  assert.deepEqual(names(adminRanged),['M5 admin only']);
  const negated=await milestoneReport(tenantA,'staff',{filters:[{field:'status',operator:'neq',value:'nothing'}],sort:{field:'dueDate',direction:'desc'}});
  assert.equal(negated.rows.some(row=>row.name==='M5 admin only'),false);
});

test('milestone dates are plain dates and the admin-only dashboard count differs by role',async()=>{
  const day=await milestoneReport(tenantA,'owner',{filters:[{field:'dueDate',operator:'eq',value:'2026-06-15'}]});
  assert.deepEqual(day.rows.map(row=>[row.name,row.dueDate]),[['M2 today','2026-06-15']]);
  const done=await milestoneReport(tenantA,'owner',{filters:[{field:'status',operator:'eq',value:'completed'}],sort:{field:'completedOn',direction:'asc'}});
  assert.deepEqual(done.rows.map(row=>[row.name,row.completedOn]),[['M7 done before window','2026-05-16'],['M6 done in window','2026-05-17']]);
  const june={from:'2026-06-01',to:'2026-06-30'};
  assert.equal((await reporting().dashboard({tenantId:tenantA,actorRole:'viewer',dataset:'grant_milestones',...june})).total,2);
  assert.equal((await reporting().dashboard({tenantId:tenantA,actorRole:'staff',dataset:'grant_milestones',...june})).total,2);
  assert.equal((await reporting().dashboard({tenantId:tenantA,actorRole:'admin',dataset:'grant_milestones',...june})).total,3);
  assert.equal((await reporting().dashboard({tenantId:tenantA,actorRole:'owner',dataset:'grant_milestones',...june})).total,3);
});

test('milestone reports are tenant bound, including for the admin-only rows of the other tenant',async()=>{
  const other=await milestoneReport(tenantB,'owner');
  assert.deepEqual(names(other),['B-ONLY hidden','B-ONLY milestone']);
  const otherViewer=await milestoneReport(tenantB,'viewer');
  assert.deepEqual(names(otherViewer),['B-ONLY milestone']);
  const leak=await milestoneReport(tenantA,'owner',{filters:[{field:'name',operator:'contains',value:'B-ONLY'}]});
  assert.equal(leak.rows.length,0);
  const byGrant=await milestoneReport(tenantA,'owner',{filters:[{field:'grantId',operator:'eq',value:grant.other}]});
  assert.equal(byGrant.rows.length,0);
});

test('exports include admin-only rows for owner and admin and are refused for everyone else',async()=>{
  const service=reporting(),definition={dataset:'grant_milestones',columns:['name','dueDate']};
  const exportAs=async role=>{
    // Build the trusted context from actual persisted membership, not a claimed owner role.
    const {rows:[member]}=await fixture.owner.withAdminSession(session=>session.query(
      `SELECT m.identity_id,m.role,m.status AS membership_status,t.status AS tenant_status
       FROM wimblo_platform.memberships m JOIN tenants t USING(tenant_id)
       WHERE m.tenant_id=$1 AND m.identity_id=$2`,[tenantA,exportActors[role]]));
    assert.equal(member.role,role);
    return runWithAuditSession({tenantId:tenantA,identityId:member.identity_id,tenant:{status:member.tenant_status},membership:{role:member.role,status:member.membership_status}},
      ()=>service.exportReport({tenantId:tenantA,actorIdentityId:member.identity_id,actorRole:member.role,definition}));
  };
  for(const role of ['owner','admin']){
    const exported=await exportAs(role);
    assert.match(exported.csv,/M5 admin only/);assert.doesNotMatch(exported.csv,/B-ONLY/);
    const {rows}=await fixture.tenantPool.withTenantSession(tenantA,session=>session.query(
      `SELECT audit_id,actor_identity_id,action,target_type,target_id,transaction_key,details
       FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1 AND actor_identity_id=$2 AND action='export.report.generated' AND target_id='grant_milestones'`,[tenantA,exportActors[role]]));
    assert.equal(rows.length,1);assert.match(rows[0].transaction_key,/^[a-f0-9-]{36}$/);
    assert.deepEqual(rows,[{audit_id:rows[0].audit_id,actor_identity_id:exportActors[role],action:'export.report.generated',target_type:'report_dataset',target_id:'grant_milestones',transaction_key:rows[0].transaction_key,details:{dataset:definition.dataset,columns:definition.columns}}]);
    const hidden=await fixture.tenantPool.withTenantSession(tenantB,session=>session.query('SELECT audit_id FROM wimblo_platform.sensitive_audit WHERE audit_id=$1',[rows[0].audit_id]));
    assert.equal(hidden.rowCount,0,'export audit is isolated from the other tenant');
  }
  for(const role of ['staff','viewer'])await assert.rejects(()=>exportAs(role),/export role/i);
  const {rows:[count]}=await fixture.tenantPool.withTenantSession(tenantA,session=>session.query("SELECT count(*)::int AS n FROM wimblo_platform.sensitive_audit WHERE action='export.report.generated' AND target_id='grant_milestones'"));
  assert.equal(count.n,2,'one audit per successful export and none for refused roles');
});

test('the pipeline summary is per currency, tenant bound, and counts every stage once',async()=>{
  const result=await summary().summary({tenantId:tenantA,actorRole:'viewer',asOf:AS_OF});
  assert.equal(result.asOf,AS_OF);
  assert.deepEqual(result.pipeline.map(item=>item.currency),['EUR','USD']);
  const usd=result.pipeline.find(item=>item.currency==='USD').stages,eur=result.pipeline.find(item=>item.currency==='EUR').stages;
  assert.deepEqual(usd.prospect,{count:1,requestedCents:100000});assert.deepEqual(usd.submitted,{count:1,requestedCents:200000});
  assert.deepEqual(usd.awarded,{count:1,requestedCents:500000});assert.deepEqual(usd.declined,{count:2,requestedCents:90000});
  assert.deepEqual(usd.preparing,{count:0,requestedCents:0});assert.deepEqual(usd.closed,{count:0,requestedCents:0});
  assert.deepEqual(eur.prospect,{count:1,requestedCents:700});
  const other=await summary().summary({tenantId:tenantB,actorRole:'viewer',asOf:AS_OF});
  assert.deepEqual(other.pipeline.map(item=>[item.currency,item.stages.awarded]),[['USD',{count:1,requestedCents:999999}]]);
});

test('decisions in the last 365 days use plain dates: the boundary day is out, the next day is in',async()=>{
  const result=await summary().summary({tenantId:tenantA,actorRole:'viewer',asOf:AS_OF});
  assert.deepEqual(result.decisionsLast365,[{currency:'USD',awardedCount:1,awardedCents:300000,declinedCount:1}]);
  const later=await summary().summary({tenantId:tenantA,actorRole:'viewer',asOf:'2026-06-16'});
  assert.deepEqual(later.decisionsLast365,[{currency:'USD',awardedCount:1,awardedCents:300000,declinedCount:0}]);
});

test('milestone figures and the upcoming list hide admin-only rows from non-admins and use plain-date windows',async()=>{
  const staff=await summary().summary({tenantId:tenantA,actorRole:'staff',asOf:AS_OF});
  assert.deepEqual(staff.milestones,{open:4,overdue:1,dueNext30:2,completedLast30:1});
  assert.deepEqual(staff.upcoming.map(item=>item.name),['M1 overdue','M2 today','M3 plus thirty','M4 plus thirty-one']);
  assert.deepEqual(staff.upcoming.map(item=>[item.dueDate,item.overdue]),[['2026-06-14',true],['2026-06-15',false],['2026-07-15',false],['2026-07-16',false]]);
  assert.ok(staff.upcoming.every(item=>item.adminOnly===false&&item.grantName==='Awarded fund'&&item.funderPartyId===funderA&&item.completion===null));
  const owner=await summary().summary({tenantId:tenantA,actorRole:'owner',asOf:AS_OF});
  assert.deepEqual(owner.milestones,{open:5,overdue:1,dueNext30:3,completedLast30:1});
  assert.deepEqual(owner.upcoming.map(item=>item.name),['M1 overdue','M2 today','M5 admin only','M3 plus thirty','M4 plus thirty-one']);
  const other=await summary().summary({tenantId:tenantB,actorRole:'viewer',asOf:AS_OF});
  assert.deepEqual(other.milestones,{open:1,overdue:0,dueNext30:1,completedLast30:0});
  assert.deepEqual(other.upcoming.map(item=>item.name),['B-ONLY milestone']);
});

test('the upcoming list keeps a milestone whose reminder window is open ahead of earlier ones that need nothing yet',async()=>{
  // Ten milestones that need nothing yet fill the list on due date alone.
  await fixture.owner.withTransaction(tenantB,async session=>{
    for(let day=1;day<=10;day++)await seedMilestone(session,tenantB,grant.other,{name:`B-ONLY quiet ${String(day).padStart(2,'0')}`,due:`2026-07-${String(day).padStart(2,'0')}`});
    await seedMilestone(session,tenantB,grant.other,{name:'B-ONLY reminded',due:'2026-09-13',reminderDays:90});
    await seedMilestone(session,tenantB,grant.other,{name:'B-ONLY not yet reminded',due:'2026-09-14',reminderDays:90});
  });
  const {upcoming}=await summary().summary({tenantId:tenantB,actorRole:'viewer',asOf:AS_OF});
  assert.deepEqual(upcoming.slice(0,3).map(item=>[item.name,item.reminderDaysBefore]),
    [['B-ONLY milestone',null],['B-ONLY reminded',90],['B-ONLY quiet 01',null]]);
  assert.equal(upcoming.length,10);
});
