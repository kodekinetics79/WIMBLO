import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {applyMigrations,applicationRoleGrants,createPostgresPool,PERSISTENCE_CODES} from '../../server/persistence/index.js';
import {createJobRepository} from '../../server/production/jobRepository.js';
import {createFundraisingRepository} from '../../server/production/fundraisingRepository.js';
import {createGrantsRepository} from '../../server/production/grantsRepository.js';

// Real-PostgreSQL checks for the grants repository: lifecycle, lock ordering under concurrency, transactional reminders, visibility
// and the guarantee that grants never touch fundraising rows. Like the other integration tests this needs a loopback server
// (WIMBLO_FOUNDATION_VERIFY_PG_URL) and fails, rather than passes quietly, when none is reachable.
const BASE_URL=process.env.WIMBLO_FOUNDATION_VERIFY_PG_URL||'postgres://wimblo_admin:wimblo-foundation@127.0.0.1:57733/wimblo_foundation';
const identifier=value=>{if(!/^[a-z_][a-z0-9_]{0,62}$/.test(value))throw new Error('unsafe generated identifier');return `"${value}"`;};
const databaseUrl=(database,user,password)=>{const url=new URL(BASE_URL);url.pathname=`/${database}`;if(user)url.username=user;if(password)url.password=password;return url.toString();};
const NOW='2026-06-15T12:00:00.000Z',clock=()=>new Date(NOW);
const SHA='a'.repeat(64);

async function fixture(){
  const parsed=new URL(BASE_URL);
  if(!['127.0.0.1','localhost','::1'].includes(parsed.hostname))throw new Error('Grants integration tests require a loopback PostgreSQL server.');
  const stamp=`${process.pid}_${Date.now().toString(36)}_${randomUUID().slice(0,8)}`.toLowerCase(),database=`wimblo_gr_${stamp}`,ownerRole=`wimblo_gr_o_${stamp}`,tenantRole=`wimblo_gr_t_${stamp}`,password='wimblo-local-grants';
  const admin=createPostgresPool({connectionString:BASE_URL,acquireAttempts:1,connectionTimeoutMs:3_000,applicationName:'wimblo-grants-admin'}),pools=[];
  await admin.withAdminSession(async session=>{
    await session.query(`CREATE ROLE ${identifier(ownerRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS PASSWORD '${password}'`);
    await session.query(`CREATE ROLE ${identifier(tenantRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${password}'`);
    await session.query(`CREATE DATABASE ${identifier(database)} OWNER ${identifier(ownerRole)}`);
  });
  const owner=createPostgresPool({connectionString:databaseUrl(database,ownerRole,password),max:2,applicationName:'wimblo-grants-owner'});pools.push(owner);
  await owner.withAdminSession(async session=>{await applyMigrations(session);for(const sql of applicationRoleGrants(tenantRole))await session.query(sql);});
  const tenantPool=(max=8)=>{const pool=createPostgresPool({connectionString:databaseUrl(database,tenantRole,password),max,applicationName:'wimblo-grants-tenant'});pools.push(pool);return pool;};
  const world=async()=>{
    const w={tenantId:randomUUID(),ownerId:randomUUID(),staffId:randomUUID(),viewerId:randomUUID(),funderId:randomUUID(),otherFunderId:randomUUID(),personId:randomUUID(),designationId:randomUUID()};
    await owner.withAdminSession(async session=>{
      const q=(sql,values)=>session.query(sql,values);
      await q("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Grants tenant','north-america','us-east-1','us-east-1')",[w.tenantId]);
      for(const [identity,role] of [[w.ownerId,'owner'],[w.staffId,'staff'],[w.viewerId,'viewer']]){
        await q("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,$3,'x')",[identity,`grants-${identity}@example.invalid`,`Member ${role}`]);
        await q('INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,$4,\'active\')',[randomUUID(),w.tenantId,identity,role]);
      }
    });
    await owner.withTransaction(w.tenantId,async session=>{
      const q=(sql,values)=>session.query(sql,values);
      await q("INSERT INTO parties(tenant_id,party_id,party_type,display_name) VALUES($1,$2,'organization','Acme Foundation'),($1,$3,'organization','Beta Trust'),($1,$4,'person','Pat Person')",[w.tenantId,w.funderId,w.otherFunderId,w.personId]);
      await q("INSERT INTO organizations(tenant_id,party_id,legal_name) VALUES($1,$2,'Acme Foundation'),($1,$3,'Beta Trust')",[w.tenantId,w.funderId,w.otherFunderId]);
      await q("INSERT INTO fundraising_settings(tenant_id,base_currency) VALUES($1,'USD')",[w.tenantId]);
      await q("INSERT INTO fundraising_designations(tenant_id,designation_id,name) VALUES($1,$2,'General')",[w.tenantId,w.designationId]);
    });
    return w;
  };
  // A posted grant-type fundraising gift, seeded the way the fundraising pack stores it (gift and allocation commit together).
  const gift=async(w,over={})=>{
    const row={giftId:randomUUID(),partyId:w.funderId,amountCents:60000,currency:'USD',giftType:'grant',giftDate:'2026-06-01',...over};
    await owner.withTransaction(w.tenantId,async session=>{
      await session.query("INSERT INTO fundraising_gifts(tenant_id,gift_id,party_id,gift_date,amount_cents,currency,gift_type,payment_method,recorded_by_identity_id) VALUES($1,$2,$3,$4,$5,$6,$7,'check',$8)",[w.tenantId,row.giftId,row.partyId,row.giftDate,row.amountCents,row.currency,row.giftType,w.ownerId]);
      await session.query('INSERT INTO fundraising_gift_allocations(tenant_id,gift_id,designation_id,amount_cents,currency) VALUES($1,$2,$3,$4,$5)',[w.tenantId,row.giftId,w.designationId,row.amountCents,row.currency]);
    });
    return {giftId:row.giftId,partyId:row.partyId,amountCents:row.amountCents,currency:row.currency,giftType:row.giftType,status:'posted',giftDate:row.giftDate};
  };
  return {owner,tenantPool,world,gift,tenantRole,password,database,admin,
    async cleanup(){
      for(const pool of pools.reverse())await pool.end().catch(()=>{});
      await admin.withAdminSession(async session=>{
        await session.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()',[database]);
        await session.query(`DROP DATABASE IF EXISTS ${identifier(database)}`);await session.query(`DROP ROLE IF EXISTS ${identifier(tenantRole)}`);await session.query(`DROP ROLE IF EXISTS ${identifier(ownerRole)}`);
      });
      await admin.end();
    }};
}
const expectCode=async(label,promise,code)=>{let failure;try{await promise;}catch(error){failure=error;}assert.ok(failure,`${label} unexpectedly succeeded`);assert.equal(failure.code,code,`${label}: ${failure.message}`);};
const ctxOf=(w,role='owner')=>({tenantId:w.tenantId,actorRole:role,actorIdentityId:role==='staff'?w.staffId:role==='viewer'?w.viewerId:w.ownerId});
const make=(f,jobs)=>{const pool=f.tenantPool();return createGrantsRepository({tenantPool:pool,jobRepository:jobs??createJobRepository({tenantPool:pool,clock}),clock});};
// Walks a new grant to awarded; returns the awarded grant view.
async function awardedGrant(repo,w,{awardedCents=100000,name='Community Fund'}={}){
  const ctx=ctxOf(w,'staff');
  let grant=await repo.createGrant({...ctx,funderPartyId:w.funderId,name,currency:'USD',requestedCents:150000,applicationDeadline:'2026-09-30'});
  grant=await repo.transitionStage({...ctx,grantId:grant.grantId,expectedVersion:grant.version,toStage:'preparing',route:'stage'});
  grant=await repo.transitionStage({...ctx,grantId:grant.grantId,expectedVersion:grant.version,toStage:'submitted',submittedOn:'2026-06-01',route:'stage'});
  return repo.transitionStage({...ctx,grantId:grant.grantId,expectedVersion:grant.version,toStage:'awarded',decisionDate:'2026-06-10',awardedCents,route:'stage'});
}
const snapshotFundraising=(f,tenantId)=>f.owner.withAdminSession(session=>session.query(
  `SELECT (SELECT md5(COALESCE(string_agg(t::text,'|' ORDER BY t.gift_id),'')) FROM fundraising_gifts t WHERE t.tenant_id=$1) AS gifts,
          (SELECT md5(COALESCE(string_agg(t::text,'|' ORDER BY t.gift_id,t.designation_id),'')) FROM fundraising_gift_allocations t WHERE t.tenant_id=$1) AS allocations,
          (SELECT count(*)::int FROM fundraising_events WHERE tenant_id=$1) AS events`,[tenantId])).then(result=>result.rows[0]);

test('a grant moves through its lifecycle with evidence, a reminder job, gift links and an append-only history',async()=>{
  const f=await fixture();
  try{
    const w=await f.world(),repo=make(f),ctx=ctxOf(w,'staff'),owner=ctxOf(w,'owner');
    const grant=await awardedGrant(repo,w);
    assert.equal(grant.stage,'awarded');assert.equal(grant.awardedCents,100000);assert.equal(grant.funderName,'Acme Foundation');assert.equal(grant.version,4);
    const page=await repo.listGrants(w.tenantId,{stage:'awarded',limit:10});
    assert.deepEqual(page.grants.map(item=>item.grantId),[grant.grantId]);
    // Evidence, then a milestone with a 14 day reminder: the job is created in the same transaction.
    const document=await repo.createDocument({...ctx,grantId:grant.grantId,title:'Interim report',category:'report',docStatus:'final',evidenceDate:'2026-06-01',source:'external',externalLocation:'https://example.org/report.pdf',sha256:SHA});
    assert.equal(document.integrityBasis,'staff_supplied');
    const milestone=await repo.createMilestone({...ctx,grantId:grant.grantId,expectedGrantVersion:grant.version,name:'Interim report due',kind:'report',dueDate:'2026-12-01',ownerIdentityId:w.staffId,reminderDaysBefore:14});
    assert.equal(milestone.status,'open');assert.equal(milestone.version,1);
    const jobs=await f.owner.withAdminSession(session=>session.query("SELECT kind,idempotency_key,payload,available_at FROM wimblo_platform.durable_jobs WHERE tenant_id=$1 AND kind='grants.milestone_reminder'",[w.tenantId]));
    assert.equal(jobs.rowCount,1);
    assert.equal(jobs.rows[0].idempotency_key,`grants.milestone-reminder:${milestone.milestoneId}:1`);
    assert.deepEqual(jobs.rows[0].payload,{milestoneId:milestone.milestoneId,grantId:grant.grantId,milestoneVersion:1});
    assert.equal(new Date(jobs.rows[0].available_at).toISOString(),'2026-11-17T00:00:00.000Z');
    const forJob=await repo.getMilestoneForJob(w.tenantId,milestone.milestoneId);
    assert.equal(forJob.ownerRole,'staff');assert.equal(forJob.grantName,'Community Fund');assert.equal(forJob.dueDate,'2026-12-01');assert.equal(forJob.version,1);
    // Editing the milestone queues the next reminder version; completing it needs matching evidence and a confirmation.
    const edited=await repo.updateMilestone({...ctx,milestoneId:milestone.milestoneId,expectedVersion:1,expectedGrantVersion:grant.version,dueDate:'2026-12-15'});
    assert.equal(edited.version,2);
    const jobKeys=(await f.owner.withAdminSession(session=>session.query("SELECT idempotency_key FROM wimblo_platform.durable_jobs WHERE tenant_id=$1 AND kind='grants.milestone_reminder' ORDER BY idempotency_key",[w.tenantId]))).rows.map(row=>row.idempotency_key);
    assert.deepEqual(jobKeys,[`grants.milestone-reminder:${milestone.milestoneId}:1`,`grants.milestone-reminder:${milestone.milestoneId}:2`]);
    await expectCode('unconfirmed completion',repo.completeMilestone({...ctx,milestoneId:milestone.milestoneId,expectedVersion:2,expectedGrantVersion:grant.version,completedOn:'2026-06-10',documentId:document.documentId,reference:'Report v1',confirmed:false}),PERSISTENCE_CODES.INVALID);
    const completed=await repo.completeMilestone({...ctx,milestoneId:milestone.milestoneId,expectedVersion:2,expectedGrantVersion:grant.version,completedOn:'2026-06-10',documentId:document.documentId,reference:'Report v1',confirmed:true});
    assert.equal(completed.status,'completed');assert.equal(completed.completion.sha256,SHA);
    await expectCode('editing a completed milestone',repo.updateMilestone({...ctx,milestoneId:milestone.milestoneId,expectedVersion:3,expectedGrantVersion:grant.version,name:'Renamed'}),PERSISTENCE_CODES.CONFLICT);
    await expectCode('archiving the evidence of a completed milestone',repo.archiveDocument({...owner,documentId:document.documentId,expectedVersion:1,reason:'Superseded'}),PERSISTENCE_CODES.CONFLICT);
    await expectCode('staff archiving',repo.archiveDocument({...ctx,documentId:document.documentId,expectedVersion:1,reason:'Superseded'}),PERSISTENCE_CODES.ISOLATION);
    const reopened=await repo.reopenMilestone({...ctx,milestoneId:milestone.milestoneId,expectedVersion:3,reason:'Funder asked for a corrected report'});
    assert.equal(reopened.status,'open');assert.equal(reopened.completion,null);
    const archived=await repo.archiveDocument({...owner,documentId:document.documentId,expectedVersion:1,reason:'Superseded by v2'});
    assert.equal(archived.archived.reason,'Superseded by v2');
    // Gift links: the amount is a snapshot, the award caps the total, and rescinding the award waits for the unlink.
    const gift=await f.gift(w,{amountCents:60000}),second=await f.gift(w,{amountCents:60000});
    const link=await repo.createGiftLink({...ctx,grantId:grant.grantId,gift});
    assert.equal(link.amountCentsAtLink,60000);
    await expectCode('over the award',repo.createGiftLink({...ctx,grantId:grant.grantId,gift:second}),PERSISTENCE_CODES.CONFLICT);
    await expectCode('the same gift twice',repo.createGiftLink({...ctx,grantId:grant.grantId,gift}),PERSISTENCE_CODES.CONFLICT);
    const otherGrant=await awardedGrant(repo,w,{funderPartyId:w.funderId,name:'Second award',awardedCents:100000});
    await expectCode('the same gift at a second award',repo.createGiftLink({...ctx,grantId:otherGrant.grantId,gift}),PERSISTENCE_CODES.CONFLICT);
    await expectCode('award below the linked total',repo.amendAward({...ctx,grantId:grant.grantId,expectedVersion:grant.version,awardedCents:59999,reason:'Funder reduced the award'}),PERSISTENCE_CODES.CONFLICT);
    assert.equal((await repo.listActiveGiftLinks(w.tenantId,grant.grantId)).length,1);
    await expectCode('closing with an open milestone',repo.transitionStage({...ctx,grantId:grant.grantId,expectedVersion:grant.version,toStage:'closed',reason:'Done',route:'stage'}),PERSISTENCE_CODES.CONFLICT);
    await expectCode('rescinding with a linked gift',repo.transitionStage({...owner,grantId:grant.grantId,expectedVersion:grant.version,toStage:'submitted',reason:'Withdrawn',route:'reopen'}),PERSISTENCE_CODES.CONFLICT);
    const unlinked=await repo.unlinkGift({...ctx,linkId:link.linkId,expectedVersion:1,reason:'Gift reversed'});
    assert.equal(unlinked.unlinked.reason,'Gift reversed');
    await expectCode('unlinking twice',repo.unlinkGift({...ctx,linkId:link.linkId,expectedVersion:2,reason:'again'}),PERSISTENCE_CODES.CONFLICT);
    const relinked=await repo.createGiftLink({...ctx,grantId:grant.grantId,gift});
    assert.notEqual(relinked.linkId,link.linkId);
    await repo.unlinkGift({...ctx,linkId:relinked.linkId,expectedVersion:1,reason:'Gift reversed again'});
    // Close out: complete the one open milestone is not needed because it was reopened; resolve it by completing with a fresh document.
    const evidence=await repo.createDocument({...ctx,grantId:grant.grantId,title:'Final report',category:'report',docStatus:'submitted',evidenceDate:'2026-06-02',source:'external',externalLocation:'https://example.org/final.pdf',sha256:'c'.repeat(64)});
    await repo.completeMilestone({...ctx,milestoneId:milestone.milestoneId,expectedVersion:4,expectedGrantVersion:grant.version,completedOn:'2026-06-12',documentId:evidence.documentId,reference:'Final report v1',confirmed:true});
    const closed=await repo.transitionStage({...ctx,grantId:grant.grantId,expectedVersion:grant.version,toStage:'closed',reason:'Grant period complete',route:'stage'});
    assert.equal(closed.stage,'closed');assert.equal(closed.awardedCents,100000,'the award survives the close-out');
    await expectCode('milestones on a closed grant',repo.createMilestone({...ctx,grantId:grant.grantId,expectedGrantVersion:closed.version,name:'Late',kind:'report',dueDate:'2026-12-01',ownerIdentityId:w.staffId}),PERSISTENCE_CODES.CONFLICT);
    const reopenedGrant=await repo.transitionStage({...owner,grantId:grant.grantId,expectedVersion:closed.version,toStage:'awarded',reason:'Closed by mistake',route:'reopen'});
    assert.equal(reopenedGrant.stage,'awarded');
    // History: every action left an event, newest first, and the page reports truncation honestly.
    const detail=await repo.getGrantDetail(w.tenantId,grant.grantId,{includeAdmin:true});
    const actions=detail.events.map(event=>event.action);
    for(const action of ['grant.created','grant.stage_changed','document.registered','document.archived','milestone.created','milestone.updated','milestone.completed','milestone.reopened','gift_link.created','gift_link.unlinked'])assert.ok(actions.includes(action),action);
    assert.equal(detail.eventsTruncated,false);
    assert.equal(detail.giftLinks.length,2);assert.equal(detail.documents.length,2);
    const direct=await f.owner.withAdminSession(session=>session.query('SELECT count(*)::int AS n FROM grant_events WHERE tenant_id=$1 AND grant_id=$2',[w.tenantId,grant.grantId]));
    assert.equal(direct.rows[0].n,actions.length);
  }finally{await f.cleanup();}
});

test('concurrent award amendments and gift links can never leave more linked than awarded',async()=>{
  const f=await fixture();
  try{
    const w=await f.world(),repo=make(f),ctx=ctxOf(w,'staff');
    // An award of 100000 and two links of 60000 racing: exactly one fits.
    const grant=await awardedGrant(repo,w,{awardedCents:100000});
    const [giftA,giftB]=[await f.gift(w,{amountCents:60000}),await f.gift(w,{amountCents:60000})];
    const links=await Promise.allSettled([repo.createGiftLink({...ctx,grantId:grant.grantId,gift:giftA}),repo.createGiftLink({...ctx,grantId:grant.grantId,gift:giftB})]);
    assert.equal(links.filter(item=>item.status==='fulfilled').length,1,'exactly one of two 60000 links fits in 100000');
    for(const item of links.filter(entry=>entry.status==='rejected'))assert.equal(item.reason.code,PERSISTENCE_CODES.CONFLICT);
    // An amendment racing a new link: the award can drop to 50000 or the link can land, never both.
    const race=await awardedGrant(repo,w,{awardedCents:100000,name:'Second fund'}),third=await f.gift(w,{amountCents:60000});
    const outcome=await Promise.allSettled([
      repo.amendAward({...ctx,grantId:race.grantId,expectedVersion:race.version,awardedCents:50000,reason:'Funder reduced the award'}),
      repo.createGiftLink({...ctx,grantId:race.grantId,gift:third})
    ]);
    assert.equal(outcome.filter(item=>item.status==='fulfilled').length,1,'the amendment and the link exclude each other');
    for(const item of outcome.filter(entry=>entry.status==='rejected'))assert.equal(item.reason.code,PERSISTENCE_CODES.CONFLICT);
    const totals=await f.owner.withAdminSession(session=>session.query(
      `SELECT a.grant_id,a.awarded_cents::text AS awarded,COALESCE(SUM(l.amount_cents_at_link) FILTER (WHERE l.unlinked_at IS NULL),0)::text AS linked
       FROM grant_applications a LEFT JOIN grant_gift_links l ON l.tenant_id=a.tenant_id AND l.grant_id=a.grant_id WHERE a.tenant_id=$1 GROUP BY a.grant_id,a.awarded_cents`,[w.tenantId]));
    assert.equal(totals.rowCount,2);
    for(const row of totals.rows)assert.ok(Number(row.linked)<=Number(row.awarded),`linked ${row.linked} exceeds awarded ${row.awarded}`);
  }finally{await f.cleanup();}
});

test('closing a grant and creating a milestone race safely: a closed grant never holds an open milestone',async()=>{
  const f=await fixture();
  try{
    const w=await f.world(),repo=make(f),ctx=ctxOf(w,'staff');
    for(let round=0;round<6;round++){
      const grant=await awardedGrant(repo,w,{name:`Race ${round}`});
      const results=await Promise.allSettled([
        repo.transitionStage({...ctx,grantId:grant.grantId,expectedVersion:grant.version,toStage:'closed',reason:'Wrapping up',route:'stage'}),
        repo.createMilestone({...ctx,grantId:grant.grantId,expectedGrantVersion:grant.version,name:`Late milestone ${round}`,kind:'report',dueDate:'2026-12-01',ownerIdentityId:w.staffId})
      ]);
      assert.equal(results.filter(item=>item.status==='fulfilled').length,1,`round ${round}: exactly one side wins`);
      for(const item of results.filter(entry=>entry.status==='rejected'))assert.equal(item.reason.code,PERSISTENCE_CODES.CONFLICT,`round ${round}: ${item.reason.message}`);
    }
    const bad=await f.owner.withAdminSession(session=>session.query(
      `SELECT count(*)::int AS n FROM grant_applications a WHERE a.tenant_id=$1 AND a.stage='closed' AND EXISTS (SELECT 1 FROM grant_milestones m WHERE m.tenant_id=a.tenant_id AND m.grant_id=a.grant_id AND m.status='open')`,[w.tenantId]));
    assert.equal(bad.rows[0].n,0,'no closed grant has an open milestone');
  }finally{await f.cleanup();}
});

test('a reminder job that is enqueued and then fails takes the milestone with it, and a milestone that fails takes no job',async()=>{
  const f=await fixture();
  try{
    const w=await f.world(),pool=f.tenantPool(),realJobs=createJobRepository({tenantPool:pool,clock}),repo=make(f),ctx=ctxOf(w,'staff');
    const grant=await awardedGrant(repo,w);
    const failingJobs={enqueueInTransaction:async(session,job)=>{await realJobs.enqueueInTransaction(session,job);throw new Error('simulated failure after enqueue');}};
    const failing=createGrantsRepository({tenantPool:pool,jobRepository:failingJobs,clock});
    await assert.rejects(failing.createMilestone({...ctx,grantId:grant.grantId,expectedGrantVersion:grant.version,name:'Rolled back',kind:'report',dueDate:'2026-12-01',ownerIdentityId:w.staffId,reminderDaysBefore:7}),/simulated failure/);
    const count=sql=>f.owner.withAdminSession(session=>session.query(sql,[w.tenantId])).then(result=>result.rows[0].n);
    assert.equal(await count("SELECT count(*)::int AS n FROM grant_milestones WHERE tenant_id=$1"),0,'no milestone');
    assert.equal(await count("SELECT count(*)::int AS n FROM wimblo_platform.durable_jobs WHERE tenant_id=$1 AND kind='grants.milestone_reminder'"),0,'no job');
    assert.equal(await count("SELECT count(*)::int AS n FROM grant_events WHERE tenant_id=$1 AND action='milestone.created'"),0,'no event');
    // A viewer or suspended-style owner is refused before anything is written, and no job is queued for the refusal.
    await expectCode('milestone owned by a viewer',repo.createMilestone({...ctx,grantId:grant.grantId,expectedGrantVersion:grant.version,name:'Viewer owned',kind:'report',dueDate:'2026-12-01',ownerIdentityId:w.viewerId,reminderDaysBefore:7}),PERSISTENCE_CODES.INVALID);
    await expectCode('milestone owned by a stranger',repo.createMilestone({...ctx,grantId:grant.grantId,expectedGrantVersion:grant.version,name:'Stranger owned',kind:'report',dueDate:'2026-12-01',ownerIdentityId:randomUUID(),reminderDaysBefore:7}),PERSISTENCE_CODES.INVALID);
    assert.equal(await count("SELECT count(*)::int AS n FROM wimblo_platform.durable_jobs WHERE tenant_id=$1 AND kind='grants.milestone_reminder'"),0);
    // The same milestone through the working repository commits both together.
    await repo.createMilestone({...ctx,grantId:grant.grantId,expectedGrantVersion:grant.version,name:'Committed',kind:'report',dueDate:'2026-12-01',ownerIdentityId:w.staffId,reminderDaysBefore:7});
    assert.equal(await count("SELECT count(*)::int AS n FROM grant_milestones WHERE tenant_id=$1"),1);
    assert.equal(await count("SELECT count(*)::int AS n FROM wimblo_platform.durable_jobs WHERE tenant_id=$1 AND kind='grants.milestone_reminder'"),1);
  }finally{await f.cleanup();}
});

test('admin-only milestones and documents stay invisible to staff in every read, and never leak through the history',async()=>{
  const f=await fixture();
  try{
    const w=await f.world(),repo=make(f),staff=ctxOf(w,'staff'),owner=ctxOf(w,'owner');
    const grant=await awardedGrant(repo,w);
    await expectCode('staff registering an admin document',repo.createDocument({...staff,grantId:grant.grantId,title:'Board minutes',category:'agreement',docStatus:'final',evidenceDate:'2026-06-01',visibility:'admin',source:'external',externalLocation:'https://example.org/minutes.pdf',sha256:SHA}),PERSISTENCE_CODES.ISOLATION);
    const adminDoc=await repo.createDocument({...owner,grantId:grant.grantId,title:'Board minutes',category:'agreement',docStatus:'final',evidenceDate:'2026-06-01',visibility:'admin',source:'external',externalLocation:'https://example.org/minutes.pdf',sha256:SHA});
    const milestone=await repo.createMilestone({...staff,grantId:grant.grantId,expectedGrantVersion:grant.version,name:'Sign agreement',kind:'agreement',dueDate:'2026-12-01',ownerIdentityId:w.staffId});
    await expectCode('staff completing with admin evidence',repo.completeMilestone({...staff,milestoneId:milestone.milestoneId,expectedVersion:1,expectedGrantVersion:grant.version,completedOn:'2026-06-10',documentId:adminDoc.documentId,reference:'Signed',confirmed:true}),PERSISTENCE_CODES.NOT_FOUND);
    const completed=await repo.completeMilestone({...owner,milestoneId:milestone.milestoneId,expectedVersion:1,expectedGrantVersion:grant.version,completedOn:'2026-06-10',documentId:adminDoc.documentId,reference:'Signed',confirmed:true});
    assert.equal(completed.adminOnly,true,'admin evidence makes the milestone admin-only');
    // Staff: the milestone and the document are gone from the detail, the list, the calendar and the history; direct access is a 404.
    const asStaff=await repo.getGrantDetail(w.tenantId,grant.grantId,{includeAdmin:false}),asOwner=await repo.getGrantDetail(w.tenantId,grant.grantId,{includeAdmin:true});
    assert.equal(asStaff.milestones.length,0);assert.equal(asStaff.documents.length,0);
    assert.equal(asStaff.grant.openMilestoneCount,0);
    assert.equal(asOwner.milestones.length,1);assert.equal(asOwner.documents.length,1);
    assert.ok(!asStaff.events.some(event=>event.targetId===milestone.milestoneId||event.targetId===adminDoc.documentId),'no event about hidden rows reaches staff');
    assert.ok(asOwner.events.some(event=>event.targetId===milestone.milestoneId));
    assert.equal((await repo.listMilestones(w.tenantId,{includeAdmin:false})).milestones.length,0);
    assert.equal((await repo.listMilestones(w.tenantId,{includeAdmin:true})).milestones.length,1);
    assert.equal(await repo.getMilestone(w.tenantId,milestone.milestoneId,{includeAdmin:false}),null);
    assert.equal((await repo.getMilestone(w.tenantId,milestone.milestoneId,{includeAdmin:true})).milestone.milestoneId,milestone.milestoneId);
    await expectCode('staff reopening a hidden milestone',repo.reopenMilestone({...staff,milestoneId:milestone.milestoneId,expectedVersion:2,reason:'peek'}),PERSISTENCE_CODES.NOT_FOUND);
    await expectCode('staff editing a hidden milestone',repo.updateMilestone({...staff,milestoneId:milestone.milestoneId,expectedVersion:2,expectedGrantVersion:grant.version,name:'peek'}),PERSISTENCE_CODES.NOT_FOUND);
    // A hidden open milestone still blocks the close-out, so staff cannot slip past it by not seeing it.
    const reopened=await repo.reopenMilestone({...owner,milestoneId:milestone.milestoneId,expectedVersion:2,reason:'Needs a second signature'});
    assert.equal(reopened.adminOnly,true,'reopening keeps the milestone admin-only');
    await expectCode('closing past a hidden open milestone',repo.transitionStage({...staff,grantId:grant.grantId,expectedVersion:grant.version,toStage:'closed',reason:'Done',route:'stage'}),PERSISTENCE_CODES.CONFLICT);
    // Viewers cannot change anything; the repository refuses before it opens a transaction.
    await expectCode('viewer creating a grant',repo.createGrant({...ctxOf(w,'viewer'),funderPartyId:w.funderId,name:'No',currency:'USD',requestedCents:1,applicationDeadline:'2026-09-30'}),PERSISTENCE_CODES.ISOLATION);
  }finally{await f.cleanup();}
});

test('tenants never see or touch each other, and the funder must be an organization of the same tenant',async()=>{
  const f=await fixture();
  try{
    const a=await f.world(),b=await f.world(),repo=make(f);
    const grant=await awardedGrant(repo,a);
    assert.equal(await repo.getGrantDetail(b.tenantId,grant.grantId),null,'tenant B cannot read tenant A grant');
    assert.equal((await repo.listGrants(b.tenantId,{})).grants.length,0);
    await expectCode('tenant B transitioning tenant A grant',repo.transitionStage({...ctxOf(b,'staff'),grantId:grant.grantId,expectedVersion:grant.version,toStage:'closed',reason:'x',route:'stage'}),PERSISTENCE_CODES.NOT_FOUND);
    await expectCode('tenant A actor writing in tenant B',repo.createGrant({...ctxOf(b,'staff'),actorIdentityId:a.staffId,funderPartyId:b.funderId,name:'Cross',currency:'USD',requestedCents:1,applicationDeadline:'2026-09-30'}),PERSISTENCE_CODES.ISOLATION);
    await expectCode('funder is a person',repo.createGrant({...ctxOf(a,'staff'),funderPartyId:a.personId,name:'Person funder',currency:'USD',requestedCents:1,applicationDeadline:'2026-09-30'}),PERSISTENCE_CODES.INVALID);
    await expectCode('funder from another tenant',repo.createGrant({...ctxOf(a,'staff'),funderPartyId:b.funderId,name:'Foreign funder',currency:'USD',requestedCents:1,applicationDeadline:'2026-09-30'}),PERSISTENCE_CODES.INVALID);
    const link=await f.gift(a);
    await expectCode('tenant B linking tenant A gift to tenant A grant',repo.createGiftLink({...ctxOf(b,'staff'),grantId:grant.grantId,gift:link}),PERSISTENCE_CODES.NOT_FOUND);
    // Keyset paging is stable across a page boundary and tenant scoped.
    const ctx=ctxOf(a,'staff');
    for(let index=0;index<4;index++)await repo.createGrant({...ctx,funderPartyId:a.funderId,name:`Paged ${index}`,currency:'USD',requestedCents:1000,applicationDeadline:'2026-10-01'});
    const seen=[];let cursor=null;
    do{const page=await repo.listGrants(a.tenantId,{limit:2,cursor});seen.push(...page.grants.map(item=>item.grantId));cursor=page.nextCursor;}while(cursor);
    assert.equal(seen.length,5);assert.equal(new Set(seen).size,5,'no grant is listed twice or missed');
  }finally{await f.cleanup();}
});

test('linking, unlinking and amending awards never change a fundraising row',async()=>{
  const f=await fixture();
  try{
    const w=await f.world(),repo=make(f),ctx=ctxOf(w,'staff');
    const grant=await awardedGrant(repo,w,{awardedCents:200000});
    const gifts=[await f.gift(w,{amountCents:50000}),await f.gift(w,{amountCents:70000})];
    const before=await snapshotFundraising(f,w.tenantId);
    assert.ok(before.gifts&&before.allocations);
    const links=[];
    for(const gift of gifts)links.push(await repo.createGiftLink({...ctx,grantId:grant.grantId,gift}));
    await repo.amendAward({...ctx,grantId:grant.grantId,expectedVersion:grant.version,awardedCents:150000,reason:'Funder reduced the award'});
    await repo.unlinkGift({...ctx,linkId:links[0].linkId,expectedVersion:1,reason:'Gift reversed'});
    await repo.createGiftLink({...ctx,grantId:grant.grantId,gift:gifts[0]});
    await repo.unlinkGift({...ctx,linkId:links[1].linkId,expectedVersion:1,reason:'Gift reversed in the ledger'});
    const history=await f.owner.withAdminSession(session=>session.query("SELECT count(*)::int AS n FROM grant_events WHERE tenant_id=$1 AND action LIKE 'gift_link.%'",[w.tenantId]));
    assert.equal(history.rows[0].n,5,'three link events and two unlink events are in the grant history');
    const after=await snapshotFundraising(f,w.tenantId);
    assert.deepEqual(after,before,'fundraising rows are byte-identical after grants work');
    const foreign=await f.owner.withAdminSession(session=>session.query(
      "SELECT count(*)::int AS n FROM pg_constraint WHERE contype='f' AND conrelid='grant_gift_links'::regclass AND confrelid::regclass::text LIKE 'fundraising_%'"));
    assert.equal(foreign.rows[0].n,0,'no foreign key from grants to fundraising');
  }finally{await f.cleanup();}
});

test('a posted grant gift can settle one pledge or one award, including across concurrent writes',async t=>{
  const f=await fixture();
  try{
    const w=await f.world(),repo=make(f),ctx=ctxOf(w,'staff'),{tenantId}=w;
    const tenantPool=f.tenantPool(),giving=createFundraisingRepository({tenantPool,clock});
    const {grantId}=await awardedGrant(repo,w,{awardedCents:100000});
    const {pledgeId}=await giving.createPledge({...ctx,partyId:w.funderId,name:'Community pledge',amountCents:100000,
      startDate:'2026-01-01',installments:4,frequency:'quarterly',designationId:w.designationId});
    const pledge=()=>giving.getPledge(tenantId,pledgeId);
    const read=async giftId=>(await giving.getGift(tenantId,giftId)).gift;
    const fresh=async()=>read((await f.gift(w,{amountCents:10000})).giftId);
    const link=gift=>repo.createGiftLink({...ctx,grantId,gift});
    const amend=(gift,fields)=>giving.correctGift({...ctx,giftId:gift.giftId,expectedVersion:gift.version,reason:'Synthetic allocation correction',...fields});
    const apply=gift=>amend(gift,{pledgeId,giftKind:'pledge_payment'});
    const sql=(query,...params)=>tenantPool.withTransaction(tenantId,session=>session.query(query,[tenantId,...params]));
    const guarded=operation=>assert.rejects(operation,error=>error.detail?.pgCode==='23514');
    const rawLink=gift=>sql(`INSERT INTO grant_gift_links
      (tenant_id,link_id,grant_id,currency,gift_id,amount_cents_at_link,gift_date_at_link,linked_by_identity_id)
      VALUES($1,$2,$3,$4,$5,$6,$7::date,$8)`,randomUUID(),grantId,gift.currency,gift.giftId,gift.amountCents,gift.giftDate,w.staffId);
    const active=()=>repo.listActiveGiftLinks(tenantId,grantId);

    await t.test('pledge credit blocks an award through both the repository and tenant SQL',async()=>{
      const gift=await fresh(),{gift:allocated}=await apply(gift);
      assert.equal(allocated.pledgeId,pledgeId);
      assert.equal((await pledge()).receivedCents,10000);
      await expectCode('current pledge credit',link(allocated),PERSISTENCE_CODES.CONFLICT);
      await expectCode('gift read before pledge credit',link(gift),PERSISTENCE_CODES.CONFLICT);
      await guarded(()=>rawLink(allocated));
      assert.deepEqual(await active(),[]);
      assert.equal((await pledge()).balanceCents,90000);
    });

    await t.test('an active award blocks pledge assignment until explicitly unlinked',async()=>{
      const gift=await fresh(),record=await link(gift);
      const before=await snapshotFundraising(f,tenantId);
      await expectCode('pledge credit on linked gift',apply(gift),PERSISTENCE_CODES.CONFLICT);
      await guarded(()=>sql('UPDATE fundraising_gifts SET pledge_id=$3,version=version+1 WHERE tenant_id=$1 AND gift_id=$2',gift.giftId,pledgeId));
      assert.deepEqual(await snapshotFundraising(f,tenantId),before);
      assert.equal((await active())[0].giftId,gift.giftId);
      const removed=await repo.unlinkGift({...ctx,linkId:record.linkId,expectedVersion:record.version,reason:'Apply to pledge instead'});
      assert.equal(removed.unlinked.reason,'Apply to pledge instead');
      assert.deepEqual(await active(),[]);
      const {gift:allocated}=await apply(gift);
      await expectCode('relinking a reallocated gift',link(allocated),PERSISTENCE_CODES.CONFLICT);
      assert.equal((await pledge()).receivedCents,20000);
      assert.equal((await pledge()).balanceCents,80000);
    });

    await t.test('stale gift snapshots cannot reserve award funds after correction or void',async()=>{
      for(const change of [
        gift=>amend(gift,{amountCents:9000,allocations:[{designationId:w.designationId,amountCents:9000}]}),
        gift=>amend(gift,{giftDate:'2026-06-02'}),
        gift=>amend(gift,{giftType:'cash'}),
        gift=>amend(gift,{partyId:w.otherFunderId}),
        gift=>giving.voidGift({...ctx,giftId:gift.giftId,expectedVersion:gift.version,reason:'Synthetic duplicate'})
      ]){
        const snapshot=await fresh();
        await change(snapshot);
        assert.equal((await read(snapshot.giftId)).version,snapshot.version+1);
        await expectCode('stale gift facts',link(snapshot),PERSISTENCE_CODES.CONFLICT);
        await guarded(()=>rawLink(snapshot));
      }
      assert.deepEqual(await active(),[]);
      const history=await sql("SELECT action FROM grant_events WHERE tenant_id=$1 AND action='gift_link.created'");
      assert.equal(history.rowCount,1,'only the award link subsequently released was created');
    });

    await t.test('competing allocation and award writes settle every cent exactly once',async()=>{
      let expectedReceived=20000,expectedLinked=0;
      for(let i=0;i<4;i++){
        const gift=await fresh();
        const attempts=await Promise.allSettled(i%2?[link(gift),apply(gift)]:[apply(gift),link(gift)]);
        assert.equal(attempts.filter(result=>result.status==='fulfilled').length,1);
        assert.equal(attempts.find(result=>result.status==='rejected').reason.code,PERSISTENCE_CODES.CONFLICT);
        const current=await read(gift.giftId),links=await active();
        const credited=current.pledgeId===pledgeId?current.amountCents:0;
        const linked=links.find(item=>item.giftId===gift.giftId)?.amountCentsAtLink??0;
        assert.equal(credited+linked,gift.amountCents);
        assert.equal(current.allocations.reduce((sum,line)=>sum+line.amountCents,0),gift.amountCents);
        expectedReceived+=credited;
        expectedLinked+=linked;
        const totals=await pledge();
        assert.equal(totals.receivedCents,expectedReceived);
        assert.equal(totals.balanceCents,100000-expectedReceived);
        assert.equal(links.reduce((sum,item)=>sum+item.amountCentsAtLink,0),expectedLinked);
      }
      assert.equal(expectedReceived+expectedLinked,60000);
      const overlaps=await sql(`SELECT g.gift_id FROM fundraising_gifts g JOIN grant_gift_links l USING(tenant_id,gift_id)
        WHERE g.tenant_id=$1 AND g.pledge_id IS NOT NULL AND l.unlinked_at IS NULL`);
      assert.equal(overlaps.rowCount,0);
    });
  }finally{await f.cleanup();}
});
