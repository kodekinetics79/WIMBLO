import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {applyMigrations,applicationRoleGrants,createPostgresPool,PERSISTENCE_CODES} from '../../server/persistence/index.js';
import {createJobRepository} from '../../server/production/jobRepository.js';
import {createGrantsRepository} from '../../server/production/grantsRepository.js';

// Real-PostgreSQL checks for grant spending and outcomes: isolation, the award limit under concurrency, retries, corrections, and
// the database's own refusal of writes that skip the service. Needs a loopback server and fails when none is reachable.
const BASE_URL=process.env.WIMBLO_FOUNDATION_VERIFY_PG_URL||'postgres://wimblo_admin:wimblo-foundation@127.0.0.1:57733/wimblo_foundation';
const identifier=value=>{if(!/^[a-z_][a-z0-9_]{0,62}$/.test(value))throw new Error('unsafe generated identifier');return `"${value}"`;};
const databaseUrl=(database,user,password)=>{const url=new URL(BASE_URL);url.pathname=`/${database}`;url.username=user;url.password=password;return url.toString();};
const clock=()=>new Date('2026-06-15T12:00:00.000Z');
const {CONFLICT,ISOLATION,NOT_FOUND}=PERSISTENCE_CODES;

async function fixture(){
  if(!['127.0.0.1','localhost','::1'].includes(new URL(BASE_URL).hostname))throw new Error('Grant spending tests require a loopback PostgreSQL server.');
  const stamp=`${process.pid}_${Date.now().toString(36)}_${randomUUID().slice(0,8)}`,database=`wimblo_gs_${stamp}`,ownerRole=`wimblo_gs_o_${stamp}`,tenantRole=`wimblo_gs_t_${stamp}`,password='wimblo-local-grants';
  const admin=createPostgresPool({connectionString:BASE_URL,acquireAttempts:1,connectionTimeoutMs:3_000,applicationName:'wimblo-grant-spending-admin'});
  await admin.withAdminSession(async session=>{
    await session.query(`CREATE ROLE ${identifier(ownerRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS PASSWORD '${password}'`);
    await session.query(`CREATE ROLE ${identifier(tenantRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${password}'`);
    await session.query(`CREATE DATABASE ${identifier(database)} OWNER ${identifier(ownerRole)}`);
  });
  const owner=createPostgresPool({connectionString:databaseUrl(database,ownerRole,password),max:2,applicationName:'wimblo-grant-spending-owner'});
  await owner.withAdminSession(async session=>{await applyMigrations(session);for(const sql of applicationRoleGrants(tenantRole))await session.query(sql);});
  const pool=createPostgresPool({connectionString:databaseUrl(database,tenantRole,password),max:8,applicationName:'wimblo-grant-spending-tenant'});
  // The application's audit service names the acting member to the database; this stands in for its trusted signed-in session.
  const auditService={assertActor:(session,_tenant,actor)=>session.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor])};
  const repo=createGrantsRepository({tenantPool:pool,jobRepository:createJobRepository({tenantPool:pool,clock}),clock,auditService});
  const world=async()=>{
    const w={tenantId:randomUUID(),ownerId:randomUUID(),staffId:randomUUID(),viewerId:randomUUID(),funderId:randomUUID()};
    await owner.withAdminSession(async session=>{
      await session.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Spending tenant','north-america','us-east-1','us-east-1')",[w.tenantId]);
      for(const [identity,role] of [[w.ownerId,'owner'],[w.staffId,'staff'],[w.viewerId,'viewer']]){
        await session.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,$3,'x')",[identity,`spend-${identity}@example.invalid`,`Member ${role}`]);
        await session.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,$4,'active')",[randomUUID(),w.tenantId,identity,role]);
      }
      await session.query("INSERT INTO wimblo_platform.tenant_modules(tenant_id,module_key,state,enabled_at) VALUES($1,'core','enabled',now()),($1,'grants','enabled',now()) ON CONFLICT DO NOTHING",[w.tenantId]);
    });
    await owner.withTransaction(w.tenantId,async session=>{
      await session.query("INSERT INTO parties(tenant_id,party_id,party_type,display_name) VALUES($1,$2,'organization','Acme Foundation')",[w.tenantId,w.funderId]);
      await session.query("INSERT INTO organizations(tenant_id,party_id,legal_name) VALUES($1,$2,'Acme Foundation')",[w.tenantId,w.funderId]);
      await session.query("INSERT INTO fundraising_settings(tenant_id,base_currency) VALUES($1,'USD')",[w.tenantId]);
    });
    w.owner={tenantId:w.tenantId,actorRole:'owner',actorIdentityId:w.ownerId};
    w.staff={tenantId:w.tenantId,actorRole:'staff',actorIdentityId:w.staffId};
    return w;
  };
  const award=async(w,extra={})=>{
    let grant=await repo.createGrant({...w.staff,funderPartyId:w.funderId,name:'Community Fund',currency:'USD',requestedCents:150000,applicationDeadline:'2026-09-30'});
    for(const step of [{toStage:'preparing'},{toStage:'submitted',submittedOn:'2026-05-01'},{toStage:'awarded',decisionDate:'2026-05-10',awardedCents:100000,...extra}])
      grant=await repo.transitionStage({...w.staff,grantId:grant.grantId,expectedVersion:grant.version,route:'stage',...step});
    return grant;
  };
  // Raw SQL as the application's own database role, the way a faulty or bypassing writer would reach the tables.
  const raw=(tenant,actor,sql,values)=>pool.withTransaction(tenant,async session=>{
    await session.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);
    return session.query(sql,values);
  });
  return {owner,pool,repo,world,award,raw,async cleanup(){
    await pool.end().catch(()=>{});await owner.end().catch(()=>{});
    await admin.withAdminSession(async session=>{
      await session.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()',[database]);
      await session.query(`DROP DATABASE IF EXISTS ${identifier(database)}`);
      for(const role of [tenantRole,ownerRole])await session.query(`DROP ROLE IF EXISTS ${identifier(role)}`);
    });
    await admin.end();
  }};
}
const refused=async(label,promise,code)=>{
  const failure=await promise.then(()=>null,error=>error);
  assert.ok(failure,`${label} unexpectedly succeeded`);
  assert.equal(failure.code,code,`${label}: ${failure.message}`);
};
const spend=(over={})=>({requestId:randomUUID(),amountCents:40000,spentOn:'2026-06-01',category:'Supplies',description:'Workshop materials',...over});
const INSERT_SPENDING=`INSERT INTO grant_expenditures(tenant_id,expenditure_id,grant_id,currency,amount_cents,spent_on,category,description,reverses_id,reason,actor_identity_id)
  VALUES($1,$2,$3,'USD',$4,'2026-06-01','Supplies','Raw',$5,$6,$7)`;

test('spending stays inside the award when entries, retries and reversals arrive together',async()=>{
  const f=await fixture();
  try{
    const w=await f.world(),{repo}=f,grant=await f.award(w),grantId=grant.grantId;
    const together=await Promise.allSettled(Array.from({length:4},()=>repo.recordExpenditure({...w.staff,grantId,...spend()})));
    assert.equal(together.filter(item=>item.status==='fulfilled').length,2);
    assert.ok(together.filter(item=>item.status==='rejected').every(item=>item.reason.code===CONFLICT));
    const request=spend({amountCents:20000,category:'Travel'});
    const retries=await Promise.all([1,2,3].map(()=>repo.recordExpenditure({...w.staff,grantId,...request})));
    assert.deepEqual([...new Set(retries.map(item=>item.expenditureId))],[request.requestId]);
    await refused('the same request with another amount',repo.recordExpenditure({...w.staff,grantId,...request,amountCents:1}),CONFLICT);
    await refused('one cent over the award',repo.recordExpenditure({...w.staff,grantId,...spend({amountCents:1})}),CONFLICT);
    let view=await repo.getGrantDetail(w.tenantId,grantId,{includeAdmin:true});
    assert.equal(view.expenditures.length,3);
    assert.equal(view.expenditures.reduce((sum,item)=>sum+item.amountCents,0),100000);
    // Two owners reverse the same entry at once: one reversal, the original untouched, and the money can be spent again.
    const reversals=await Promise.allSettled([1,2].map(()=>repo.reverseExpenditure({...w.owner,expenditureId:request.requestId,reason:'Wrong grant'})));
    assert.deepEqual(reversals.map(item=>item.status).sort(),['fulfilled','rejected']);
    view=await repo.getGrantDetail(w.tenantId,grantId,{includeAdmin:true});
    assert.equal(view.expenditures.find(item=>item.expenditureId===request.requestId).amountCents,20000);
    assert.equal(view.expenditures.find(item=>item.reversesId===request.requestId).amountCents,-20000);
    await refused('an award below what is spent',repo.amendAward({...w.owner,grantId,expectedVersion:view.grant.version,awardedCents:79999,reason:'Cut'}),CONFLICT);
    const [amended,late]=await Promise.allSettled([
      repo.amendAward({...w.owner,grantId,expectedVersion:view.grant.version,awardedCents:80000,reason:'Cut'}),
      repo.recordExpenditure({...w.staff,grantId,...spend({amountCents:20000})})
    ]);
    assert.equal([amended,late].filter(item=>item.status==='fulfilled').length,1,'an award cut and a new entry cannot both win');
  }finally{await f.cleanup();}
});

test('another organization cannot see, extend or correct a grant\'s spending and outcomes',async()=>{
  const f=await fixture();
  try{
    const [w,x]=[await f.world(),await f.world()],{repo}=f,{grantId}=await f.award(w);
    const entry=await repo.recordExpenditure({...w.staff,grantId,...spend()});
    const outcome=await repo.createOutcome({...w.staff,grantId,name:'Families served',unit:'families',targetValue:120});
    await repo.recordOutcomeUpdate({...w.staff,outcomeId:outcome.outcomeId,asOf:'2026-06-10',value:45.5});
    await refused('foreign spending',repo.recordExpenditure({...x.staff,grantId,...spend()}),NOT_FOUND);
    await refused('foreign reversal',repo.reverseExpenditure({...x.owner,expenditureId:entry.expenditureId,reason:'x'}),NOT_FOUND);
    await refused('foreign outcome',repo.createOutcome({...x.staff,grantId,name:'a',unit:'b',targetValue:1}),NOT_FOUND);
    await refused('foreign update',repo.recordOutcomeUpdate({...x.staff,outcomeId:outcome.outcomeId,asOf:'2026-06-10',value:1}),NOT_FOUND);
    await refused('foreign retirement',repo.retireOutcome({...x.owner,outcomeId:outcome.outcomeId,reason:'x'}),NOT_FOUND);
    for(const table of ['grant_expenditures','grant_outcomes','grant_outcome_updates']){
      assert.equal((await f.raw(x.tenantId,x.ownerId,`SELECT 1 FROM ${table}`)).rowCount,0,`${table} for another tenant`);
      assert.equal((await f.raw(w.tenantId,w.ownerId,`SELECT 1 FROM ${table}`)).rowCount,1,`${table} for its own tenant`);
    }
    await assert.rejects(f.raw(x.tenantId,x.ownerId,INSERT_SPENDING,[w.tenantId,randomUUID(),grantId,100,null,null,x.ownerId]),'a row for another tenant');
    await assert.rejects(f.raw(x.tenantId,x.ownerId,INSERT_SPENDING,[x.tenantId,randomUUID(),grantId,100,null,null,x.ownerId]),'a foreign grant under its own tenant');
    const view=await repo.getGrantDetail(w.tenantId,grantId,{includeAdmin:true});
    assert.deepEqual(view.outcomes.map(item=>[item.name,Number(item.targetValue),item.updates.map(update=>Number(update.value))]),[['Families served',120,[45.5]]]);
  }finally{await f.cleanup();}
});

test('the database refuses writes that skip the service rules',async()=>{
  const f=await fixture();
  try{
    const w=await f.world(),{repo}=f,{grantId}=await f.award(w);
    const entry=await repo.recordExpenditure({...w.staff,grantId,...spend()}),id=entry.expenditureId;
    const outcome=await repo.createOutcome({...w.staff,grantId,name:'Families served',unit:'families',targetValue:120});
    const insert=(actor,cents,reverses=null,reason=null)=>f.raw(w.tenantId,actor,INSERT_SPENDING,[w.tenantId,randomUUID(),grantId,cents,reverses,reason,actor]);
    await assert.rejects(insert(w.staffId,60001),'overspending');
    await assert.rejects(insert(w.viewerId,100),'a viewer');
    await assert.rejects(insert(w.staffId,-40000,id,'x'),'a staff reversal');
    await assert.rejects(insert(w.ownerId,-100,id,'x'),'a partial reversal');
    await assert.rejects(f.raw(w.tenantId,w.ownerId,INSERT_SPENDING,[w.tenantId,randomUUID(),grantId,100,null,null,w.staffId]),'an entry in another name');
    for(const sql of ['UPDATE grant_expenditures SET amount_cents=1','DELETE FROM grant_expenditures','DELETE FROM grant_outcomes','UPDATE grant_outcomes SET target_value=1'])
      await assert.rejects(f.raw(w.tenantId,w.ownerId,sql),sql);
    await assert.rejects(f.raw(w.tenantId,w.staffId,'UPDATE grant_outcomes SET retired_at=now()'),'a staff retirement');
    // Even the schema owner cannot rewrite recorded spending.
    for(const sql of ['UPDATE grant_expenditures SET amount_cents=1','DELETE FROM grant_expenditures'])
      await assert.rejects(f.owner.withTransaction(w.tenantId,session=>session.query(sql)),sql);
    // The same statement with permitted values is accepted, so the refusals above are the rules and not a broken statement.
    await insert(w.staffId,60000);
    const view=await repo.getGrantDetail(w.tenantId,grantId,{includeAdmin:true});
    assert.deepEqual(view.expenditures.map(item=>item.amountCents).sort(),[40000,60000]);
    assert.equal(view.outcomes[0].outcomeId,outcome.outcomeId);
    assert.equal(Number(view.outcomes[0].targetValue),120);
  }finally{await f.cleanup();}
});

test('evidence, award periods and roles hold for spending and outcomes',async()=>{
  const f=await fixture();
  try{
    const w=await f.world(),{repo}=f,grant=await f.award(w,{awardPeriodStart:'2026-06-01',awardPeriodEnd:'2026-12-31'}),grantId=grant.grantId;
    const document=await repo.createDocument({...w.staff,grantId,title:'Receipt',category:'report',docStatus:'final',evidenceDate:'2026-06-01',source:'external',externalLocation:'https://example.org/receipt.pdf',sha256:'a'.repeat(64)});
    await refused('spending before the period',repo.recordExpenditure({...w.staff,grantId,...spend({spentOn:'2026-05-31'})}),PERSISTENCE_CODES.INVALID);
    const entry=await repo.recordExpenditure({...w.staff,grantId,...spend({documentId:document.documentId})});
    await refused('a period that leaves spending outside',repo.amendAward({...w.owner,grantId,expectedVersion:grant.version,awardedCents:100000,reason:'Later start',awardPeriodStart:'2026-06-02',awardPeriodEnd:'2026-12-31'}),CONFLICT);
    const archive=()=>repo.archiveDocument({...w.owner,documentId:document.documentId,expectedVersion:document.version,reason:'Duplicate'});
    await refused('archiving evidence in use',archive(),CONFLICT);
    await refused('a staff reversal',repo.reverseExpenditure({...w.staff,expenditureId:entry.expenditureId,reason:'x'}),ISOLATION);
    await repo.reverseExpenditure({...w.owner,expenditureId:entry.expenditureId,reason:'Wrong receipt'});
    await archive();
    const outcome=await repo.createOutcome({...w.staff,grantId,name:'Workshops',unit:'workshops',targetValue:10});
    await refused('a staff retirement',repo.retireOutcome({...w.staff,outcomeId:outcome.outcomeId,reason:'x'}),ISOLATION);
    assert.ok((await repo.retireOutcome({...w.owner,outcomeId:outcome.outcomeId,reason:'Replaced'})).retiredAt);
    await refused('an update to a retired outcome',repo.recordOutcomeUpdate({...w.staff,outcomeId:outcome.outcomeId,asOf:'2026-06-10',value:1}),CONFLICT);
  }finally{await f.cleanup();}
});
