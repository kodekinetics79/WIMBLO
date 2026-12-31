import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {applyMigrations,applicationRoleGrants,createPostgresPool,PERSISTENCE_CODES} from '../../server/persistence/index.js';
import {MIGRATIONS} from '../../server/persistence/migrations.js';
import {createJobRepository} from '../../server/production/jobRepository.js';
import {createGrantsRepository} from '../../server/production/grantsRepository.js';

// Real-PostgreSQL checks for grant spending and outcomes: isolation, the award limit under concurrency, retries, corrections, and
// the database's own refusal of writes that skip the service. Needs a loopback server and fails when none is reachable.
const BASE_URL=process.env.WIMBLO_FOUNDATION_VERIFY_PG_URL||'postgres://wimblo_admin:wimblo-foundation@127.0.0.1:57733/wimblo_foundation';
const identifier=value=>{if(!/^[a-z_][a-z0-9_]{0,62}$/.test(value))throw new Error('unsafe generated identifier');return `"${value}"`;};
const databaseUrl=(database,user,password)=>{const url=new URL(BASE_URL);url.pathname=`/${database}`;url.username=user;url.password=password;return url.toString();};
const clock=()=>new Date('2026-06-15T12:00:00.000Z');
const {CONFLICT,ISOLATION,NOT_FOUND}=PERSISTENCE_CODES;

// `through` stops the schema, and the matching role grants, at an earlier version.
async function fixture({through=MIGRATIONS.length}={}){
  if(!['127.0.0.1','localhost','::1'].includes(new URL(BASE_URL).hostname))throw new Error('Grant spending tests require a loopback PostgreSQL server.');
  const stamp=`${process.pid}_${Date.now().toString(36)}_${randomUUID().slice(0,8)}`,database=`wimblo_gs_${stamp}`,ownerRole=`wimblo_gs_o_${stamp}`,tenantRole=`wimblo_gs_t_${stamp}`,password='wimblo-local-grants';
  const admin=createPostgresPool({connectionString:BASE_URL,acquireAttempts:1,connectionTimeoutMs:3_000,applicationName:'wimblo-grant-spending-admin'});
  await admin.withAdminSession(async session=>{
    await session.query(`CREATE ROLE ${identifier(ownerRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS PASSWORD '${password}'`);
    await session.query(`CREATE ROLE ${identifier(tenantRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${password}'`);
    await session.query(`CREATE DATABASE ${identifier(database)} OWNER ${identifier(ownerRole)}`);
  });
  const owner=createPostgresPool({connectionString:databaseUrl(database,ownerRole,password),max:2,applicationName:'wimblo-grant-spending-owner'});
  await owner.withAdminSession(async session=>{
    await applyMigrations(session,{list:MIGRATIONS.slice(0,through)});
    for(const sql of applicationRoleGrants(tenantRole))if((through>=105||!/grant_(expenditures|outcomes|outcome_results) /.test(sql))&&(through>=107||!/opportunity_gift_links/.test(sql))&&(through>=108||!/workspace_operator_actions/.test(sql))&&(through>=109||!/volunteer_application|wimblo_crm_volunteer_page/.test(sql))&&(through>=110||!/giving_paypal_apps|wimblo_crm_giving_page_paypal/.test(sql))&&(through>=112||!/\bai_(settings|usage)\b/.test(sql))&&(through>=113||!/\bsms_|wimblo_crm_sms_/.test(sql))&&(through>=114||!/quickbooks_/.test(sql))&&(through>=115||!/crm_api_|crm_webhook/.test(sql)))await session.query(sql);
  });
  const pool=createPostgresPool({connectionString:databaseUrl(database,tenantRole,password),max:8,applicationName:'wimblo-grant-spending-tenant'});
  // The application's audit service names the acting member to the database; this stands in for its trusted signed-in session.
  const auditService={assertActor:(session,_tenant,actor)=>session.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor])};
  const repo=createGrantsRepository({tenantPool:pool,jobRepository:createJobRepository({tenantPool:pool,clock}),clock,auditService});
  const world=async()=>{
    const w={tenantId:randomUUID(),ownerId:randomUUID(),adminId:randomUUID(),staffId:randomUUID(),viewerId:randomUUID(),funderId:randomUUID()};
    await owner.withAdminSession(async session=>{
      await session.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Spending tenant','north-america','us-east-1','us-east-1')",[w.tenantId]);
      for(const [identity,role] of [[w.ownerId,'owner'],[w.adminId,'admin'],[w.staffId,'staff'],[w.viewerId,'viewer']]){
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
    w.admin={tenantId:w.tenantId,actorRole:'admin',actorIdentityId:w.adminId};
    w.staff={tenantId:w.tenantId,actorRole:'staff',actorIdentityId:w.staffId};
    return w;
  };
  const award=async(w,extra={})=>{
    let grant=await repo.createGrant({...w.staff,funderPartyId:w.funderId,name:'Community Fund',currency:'USD',requestedCents:150000,applicationDeadline:'2026-09-30'});
    for(const step of [{toStage:'preparing'},{toStage:'submitted',submittedOn:'2026-05-01'},{toStage:'awarded',decisionDate:'2026-05-10',awardedCents:100000,...extra}])
      grant=await repo.transitionStage({...w.staff,grantId:grant.grantId,expectedVersion:grant.version,route:'stage',...step});
    return grant;
  };
  // An upload that passed the scanner, as the evidence service leaves it. That service has its own tests against real storage.
  const evidence=(w,grantId,visibility='staff')=>owner.withTransaction(w.tenantId,async session=>{
    const documentId=randomUUID(),objectId=`grantfile_${randomUUID()}`,sha='b'.repeat(64);
    await session.query(`INSERT INTO object_metadata(tenant_id,object_id,revision,object_key,provider,bucket,namespace,region,residency_profile,custody,content_type,size_bytes,sha256,ciphertext_sha256,encryption_algorithm,encryption_key_id,provider_version,state)
      VALUES($1,$2,1,$2,'memory','b','n','us-east-1','north-america','application-managed-key','text/plain',10,$3,$3,'AES-256-GCM','k1','v1','active')`,[w.tenantId,objectId,sha]);
    await session.query(`INSERT INTO grant_documents(tenant_id,document_id,grant_id,title,category,doc_status,evidence_date,visibility,source,object_id,object_revision,file_name,content_type,size_bytes,sha256,integrity_basis,added_by_identity_id)
      VALUES($1,$2,$3,'Sign-in sheets','report','final','2026-06-01',$4,'object',$5,1,'sheets.txt','text/plain',10,$6,'object_catalog',$7)`,[w.tenantId,documentId,grantId,visibility,objectId,sha,w.ownerId]);
    await session.query(`INSERT INTO grant_evidence_files(tenant_id,grant_id,document_id,request_id,actor_identity_id,object_id,object_revision,request_sha256,sha256,scan_engine)
      VALUES($1,$2,$3,$4,$5,$6,1,$7,$7,'test')`,[w.tenantId,grantId,documentId,randomUUID(),w.ownerId,objectId,sha]);
    return documentId;
  });
  // Raw SQL as the application's own database role, the way a faulty or bypassing writer would reach the tables.
  const raw=(tenant,actor,sql,values)=>pool.withTransaction(tenant,async session=>{
    await session.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);
    return session.query(sql,values);
  });
  return {owner,pool,repo,tenantRole,world,award,evidence,raw,async cleanup(){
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
const define=(over={})=>({requestId:randomUUID(),name:'Families served',measure:'Families who took part',unitKind:'count',direction:'at_least',baseline:null,target:'120',targetDate:'2026-12-31',...over});
const report=(documentId,over={})=>({requestId:randomUUID(),expectedVersion:1,periodStart:'2026-05-01',periodEnd:'2026-05-31',value:'45.5',method:'Sign-in sheets',documentId,...over});
const review=(result,over={})=>({requestId:randomUUID(),resultId:result.resultId,expectedVersion:result.version,...over});
const INSERT_OUTCOME=`INSERT INTO grant_outcomes(tenant_id,outcome_id,version,grant_id,action,name,measure,unit_kind,direction,target,target_date,reason,actor_identity_id,request_id,request_sha256)
  VALUES($1,$2,$3,$4,$5,'Families served','Families who took part',$6,'at_least',$7,'2026-12-31',$8,$9,gen_random_uuid(),repeat('a',64))`;
const INSERT_RESULT=`INSERT INTO grant_outcome_results(tenant_id,result_id,version,grant_id,outcome_id,outcome_version,action,period_start,period_end,value,method,document_id,reason,actor_identity_id,request_id,request_sha256)
  VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'Sign-in sheets',$11,$12,$13,gen_random_uuid(),repeat('a',64))`;
const INSERT_SPENDING=`INSERT INTO grant_expenditures(tenant_id,expenditure_id,grant_id,currency,amount_cents,spent_on,category,description,reverses_id,reason,actor_identity_id)
  VALUES($1,$2,$3,'USD',$4,'2026-06-01','Supplies','Raw',$5,$6,$7)`;
const ARCHIVE="UPDATE grant_documents SET archived_at=now(),archived_by_identity_id=$2,archive_reason='x',version=version+1 WHERE document_id=$1";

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
    const reversals=await Promise.allSettled([1,2].map(()=>repo.reverseExpenditure({...w.owner,requestId:randomUUID(),expenditureId:request.requestId,reason:'Wrong grant'})));
    assert.deepEqual(reversals.map(item=>item.status).sort(),['fulfilled','rejected']);
    assert.equal(reversals.find(item=>item.status==='rejected').reason.code,CONFLICT);
    view=await repo.getGrantDetail(w.tenantId,grantId,{includeAdmin:true});
    assert.equal(view.expenditures.find(item=>item.expenditureId===request.requestId).amountCents,20000);
    assert.equal(view.expenditures.find(item=>item.reversesId===request.requestId).amountCents,-20000);
    // The same request again answers with the reversal it already made and adds nothing.
    const reversal=reversals.find(item=>item.status==='fulfilled').value,again={...w.owner,requestId:reversal.expenditureId,expenditureId:request.requestId,reason:'Wrong grant'};
    assert.deepEqual(await Promise.all([1,2].map(()=>repo.reverseExpenditure(again))),[reversal,reversal]);
    await refused('the same reversal request with another reason',repo.reverseExpenditure({...again,reason:'Other'}),CONFLICT);
    await refused('a colleague reusing the reversal request',repo.reverseExpenditure({...again,...w.admin}),CONFLICT);
    assert.equal((await repo.getGrantDetail(w.tenantId,grantId,{includeAdmin:true})).expenditures.length,4);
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
    const outcome=await repo.createOutcome({...w.staff,grantId,...define()}),document=await f.evidence(w,grantId);
    const {results:[result]}=await repo.submitResult({...w.staff,grantId,outcomeId:outcome.outcomeId,...report(document)});
    await refused('foreign spending',repo.recordExpenditure({...x.staff,grantId,...spend()}),NOT_FOUND);
    await refused('foreign reversal',repo.reverseExpenditure({...x.owner,requestId:randomUUID(),expenditureId:entry.expenditureId,reason:'x'}),NOT_FOUND);
    await refused('foreign outcome',repo.createOutcome({...x.staff,grantId,...define()}),NOT_FOUND);
    for(const own of [grantId,(await f.award(x)).grantId]){
      const ids={grantId:own,outcomeId:outcome.outcomeId};
      await refused('foreign revision',repo.reviseOutcome({...x.staff,...ids,...define(),expectedVersion:1,reason:'x'}),NOT_FOUND);
      await refused('foreign result',repo.submitResult({...x.staff,...ids,...report(document)}),NOT_FOUND);
      await refused('foreign retirement',repo.retireOutcome({...x.owner,...ids,requestId:randomUUID(),expectedVersion:1,reason:'x'}),NOT_FOUND);
      await refused('foreign acceptance',repo.acceptResult({...x.owner,grantId:own,...review(result)}),NOT_FOUND);
    }
    for(const table of ['grant_expenditures','grant_outcomes','grant_outcome_results']){
      assert.equal((await f.raw(x.tenantId,x.ownerId,`SELECT 1 FROM ${table}`)).rowCount,0,`${table} for another tenant`);
      assert.equal((await f.raw(w.tenantId,w.ownerId,`SELECT 1 FROM ${table}`)).rowCount,1,`${table} for its own tenant`);
    }
    await assert.rejects(f.raw(x.tenantId,x.ownerId,INSERT_SPENDING,[w.tenantId,randomUUID(),grantId,100,null,null,x.ownerId]),'a row for another tenant');
    await assert.rejects(f.raw(x.tenantId,x.ownerId,INSERT_SPENDING,[x.tenantId,randomUUID(),grantId,100,null,null,x.ownerId]),'a foreign grant under its own tenant');
    const view=await repo.getGrantDetail(w.tenantId,grantId,{includeAdmin:true,includePending:true});
    assert.equal(view.outcomes.length,1);
    assert.deepEqual(view.outcomes.map(item=>[item.name,item.target,item.results.map(entry=>[entry.value,entry.status])]),[['Families served','120',[['45.5','submitted']]]]);
  }finally{await f.cleanup();}
});

test('the database refuses writes that skip the service rules',async()=>{
  const f=await fixture();
  try{
    const w=await f.world(),{repo}=f,{grantId}=await f.award(w);
    const entry=await repo.recordExpenditure({...w.staff,grantId,...spend()}),id=entry.expenditureId;
    const insert=(actor,cents,reverses=null,reason=null)=>f.raw(w.tenantId,actor,INSERT_SPENDING,[w.tenantId,randomUUID(),grantId,cents,reverses,reason,actor]);
    await assert.rejects(insert(w.staffId,60001),'overspending');
    // The service and the database both count days in UTC.
    const dated=day=>f.raw(w.tenantId,w.staffId,INSERT_SPENDING.replace("'2026-06-01'",`((now() AT TIME ZONE 'UTC')::date+${day})`),[w.tenantId,randomUUID(),grantId,60001,null,null,w.staffId]);
    await assert.rejects(dated(1),/future/);
    await assert.rejects(dated(0),/exceed the award/,'today is a possible date');
    await assert.rejects(insert(w.viewerId,100),'a viewer');
    await assert.rejects(insert(w.staffId,-40000,id,'x'),'a staff reversal');
    await assert.rejects(insert(w.ownerId,-100,id,'x'),'a partial reversal');
    await assert.rejects(f.raw(w.tenantId,w.ownerId,INSERT_SPENDING,[w.tenantId,randomUUID(),grantId,100,null,null,w.staffId]),'an entry in another name');
    for(const sql of ['UPDATE grant_expenditures SET amount_cents=1','DELETE FROM grant_expenditures'])
      await assert.rejects(f.raw(w.tenantId,w.ownerId,sql),sql);
    // Even the schema owner cannot rewrite recorded spending.
    for(const sql of ['UPDATE grant_expenditures SET amount_cents=1','DELETE FROM grant_expenditures'])
      await assert.rejects(f.owner.withTransaction(w.tenantId,session=>session.query(sql)),sql);
    // The same statement with permitted values is accepted, so the refusals above are the rules and not a broken statement.
    await insert(w.staffId,60000);
    const view=await repo.getGrantDetail(w.tenantId,grantId,{includeAdmin:true});
    assert.deepEqual(view.expenditures.map(item=>item.amountCents).sort(),[40000,60000]);
  }finally{await f.cleanup();}
});

test('evidence, award periods and roles hold for spending',async()=>{
  const f=await fixture();
  try{
    const w=await f.world(),{repo}=f,grant=await f.award(w,{awardPeriodStart:'2026-06-01',awardPeriodEnd:'2026-12-31'}),grantId=grant.grantId;
    const document=await repo.createDocument({...w.staff,grantId,title:'Receipt',category:'report',docStatus:'final',evidenceDate:'2026-06-01',source:'external',externalLocation:'https://example.org/receipt.pdf',sha256:'a'.repeat(64)});
    await refused('spending before the period',repo.recordExpenditure({...w.staff,grantId,...spend({spentOn:'2026-05-31'})}),PERSISTENCE_CODES.INVALID);
    const entry=await repo.recordExpenditure({...w.staff,grantId,...spend({documentId:document.documentId})});
    await refused('a period that leaves spending outside',repo.amendAward({...w.owner,grantId,expectedVersion:grant.version,awardedCents:100000,reason:'Later start',awardPeriodStart:'2026-06-02',awardPeriodEnd:'2026-12-31'}),CONFLICT);
    const archive=()=>repo.archiveDocument({...w.owner,documentId:document.documentId,expectedVersion:document.version,reason:'Duplicate'});
    await refused('archiving evidence in use',archive(),CONFLICT);
    // The database refuses too, for a writer that skips the service.
    await refused('a raw archive',f.raw(w.tenantId,w.ownerId,ARCHIVE,[document.documentId,w.ownerId]),CONFLICT);
    await refused('a staff reversal',repo.reverseExpenditure({...w.staff,requestId:randomUUID(),expenditureId:entry.expenditureId,reason:'x'}),ISOLATION);
    await repo.reverseExpenditure({...w.owner,requestId:randomUUID(),expenditureId:entry.expenditureId,reason:'Wrong receipt'});
    await archive();
  }finally{await f.cleanup();}
});

test('only results another owner or admin accepted count, and each keeps the target it was reported against',async()=>{
  const f=await fixture();
  try{
    const w=await f.world(),{repo}=f,{grantId}=await f.award(w),document=await f.evidence(w,grantId);
    const request=define(),again=await Promise.all([1,2,3].map(()=>repo.createOutcome({...w.staff,grantId,...request})));
    assert.equal(new Set(again.map(item=>item.outcomeId)).size,1,'a repeated request defines one outcome');
    await refused('the same request with another target',repo.createOutcome({...w.staff,grantId,...request,target:'1'}),CONFLICT);
    await refused('a colleague reusing the request',repo.createOutcome({...w.owner,grantId,...request}),CONFLICT);
    const ids={grantId,outcomeId:again[0].outcomeId},now=result=>result.results.find(item=>item.status==='submitted');
    const submit=(who,over)=>repo.submitResult({...who,...ids,...report(document,over)});
    const first=await submit(w.staff);
    assert.equal(first.value,null,'a pending result does not count');
    await refused('a staff acceptance',repo.acceptResult({...w.staff,grantId,...review(now(first))}),ISOLATION);
    const accept=review(now(first)),accepted=await Promise.all([1,2].map(()=>repo.acceptResult({...w.admin,grantId,...accept})));
    assert.deepEqual(accepted.map(item=>[item.value,item.met,item.resultCount]),[['45.5',false,1],['45.5',false,1]],'a repeated acceptance answers the same');

    // Two revisions of the same version cannot both be saved, and an earlier result keeps its own target.
    const revisions=await Promise.allSettled(['90','95'].map(target=>repo.reviseOutcome({...w.staff,...ids,...define({target}),expectedVersion:1,reason:'Funder agreed a lower target'})));
    assert.deepEqual(revisions.map(item=>item.status).sort(),['fulfilled','rejected']);
    assert.equal(revisions.find(item=>item.status==='rejected').reason.code,CONFLICT);
    await refused('another unit',repo.reviseOutcome({...w.staff,...ids,...define({unitKind:'hours'}),expectedVersion:2,reason:'x'}),PERSISTENCE_CODES.INVALID);
    await refused('a result against an old target',submit(w.staff,{periodStart:'2026-04-01',periodEnd:'2026-04-30'}),CONFLICT);

    // The owner's own result needs the admin.
    const second=await submit(w.owner,{expectedVersion:2,periodStart:'2026-04-01',periodEnd:'2026-04-30',value:'50.0001'});
    await refused('accepting one\'s own result',repo.acceptResult({...w.owner,grantId,...review(now(second))}),ISOLATION);
    await refused('rejecting one\'s own result',repo.rejectResult({...w.owner,grantId,...review(now(second),{reason:'x'})}),ISOLATION);
    const total=await repo.acceptResult({...w.admin,grantId,...review(now(second))});
    assert.deepEqual([total.value,total.met,total.resultCount],['95.5001',true,2]);
    assert.deepEqual(total.results.map(item=>item.outcomeVersion),[1,2]);assert.equal(total.results[0].target,'120');

    // A correction withdraws the accepted result with a reason, then submits again for the same period.
    const wrong=total.results[0];
    await refused('staff withdrawing an accepted result',repo.withdrawResult({...w.staff,grantId,...review(wrong,{reason:'x'})}),ISOLATION);
    const corrected=await repo.withdrawResult({...w.admin,grantId,...review(wrong,{reason:'Counted twice'})});
    assert.deepEqual([corrected.value,corrected.met],['50.0001',false]);
    await refused('reviewing a withdrawn result',repo.withdrawResult({...w.admin,grantId,...review({...wrong,version:3},{reason:'x'})}),CONFLICT);
    // Two overlapping submissions together: one is saved.
    const race=await Promise.allSettled([submit(w.staff,{expectedVersion:2}),submit(w.owner,{expectedVersion:2,periodStart:'2026-05-31',periodEnd:'2026-06-10'})]);
    assert.deepEqual(race.map(item=>item.status).sort(),['fulfilled','rejected']);
    assert.equal(race.find(item=>item.status==='rejected').reason.code,CONFLICT);

    const read=options=>repo.getGrantDetail(w.tenantId,grantId,options);
    const viewer=await read({includeAdmin:false}),staff=await read({includeAdmin:false,includePending:true});
    assert.deepEqual(viewer.outcomes[0].results.map(item=>item.status),['accepted'],'a viewer sees accepted results only');
    assert.deepEqual(viewer.events.filter(item=>item.targetType==='result').map(item=>item.action).sort(),['result.accept','result.submit']);
    assert.deepEqual(staff.outcomes[0].results.map(item=>item.status).sort(),['accepted','submitted','withdrawn']);

    const pending=now(staff.outcomes[0]),submitter=pending.submittedByIdentityId===w.staffId?w.staff:w.owner;
    await refused('withdrawing a colleague\'s pending result',repo.withdrawResult({...w.admin,grantId,...review(pending,{reason:'x'})}),ISOLATION);
    await repo.withdrawResult({...submitter,grantId,...review(pending,{reason:'Wrong sheet'})});
    await refused('a staff retirement',repo.retireOutcome({...w.staff,...ids,requestId:randomUUID(),expectedVersion:2,reason:'x'}),ISOLATION);
    assert.equal((await repo.retireOutcome({...w.owner,...ids,requestId:randomUUID(),expectedVersion:2,reason:'Replaced'})).retired,true);
    await refused('a result for a retired outcome',submit(w.staff,{expectedVersion:3,periodStart:'2026-03-01',periodEnd:'2026-03-31'}),CONFLICT);

    // Percent and score use the latest accepted period instead of a sum.
    const share=await repo.createOutcome({...w.staff,grantId,...define({unitKind:'percent',direction:'at_most',target:'12.5'})});let latest;
    for(const [month,value] of [['05','10'],['04','40']]){
      const entered=await repo.submitResult({...w.staff,grantId,outcomeId:share.outcomeId,...report(document,{periodStart:`2026-${month}-01`,periodEnd:`2026-${month}-28`,value})});
      latest=await repo.acceptResult({...w.owner,grantId,...review(now(entered))});
    }
    assert.deepEqual([latest.value,latest.met],['10',true]);
  }finally{await f.cleanup();}
});

test('a result stands on scanned evidence stored on its own grant, and that evidence stays',async()=>{
  const f=await fixture();
  try{
    const w=await f.world(),{repo}=f,grant=await f.award(w),{grantId}=grant,other=(await f.award(w)).grantId;
    const outcome=await repo.createOutcome({...w.staff,grantId,...define()}),ids={grantId,outcomeId:outcome.outcomeId};
    const linked=await repo.createDocument({...w.staff,grantId,title:'Link',category:'report',docStatus:'final',evidenceDate:'2026-06-01',source:'external',externalLocation:'https://example.org/a.pdf',sha256:'a'.repeat(64)});
    const submit=(who,documentId)=>repo.submitResult({...who,...ids,...report(documentId)});
    const archive=documentId=>repo.archiveDocument({...w.owner,documentId,expectedVersion:1,reason:'Duplicate'});
    await refused('a link that was never scanned',submit(w.staff,linked.documentId),PERSISTENCE_CODES.INVALID);
    await refused('evidence on another grant',submit(w.staff,await f.evidence(w,other)),NOT_FOUND);
    const old=await f.evidence(w,grantId);await archive(old);
    await refused('archived evidence',submit(w.staff,old),CONFLICT);
    const hidden=await f.evidence(w,grantId,'admin');
    await refused('evidence staff cannot see',submit(w.staff,hidden),NOT_FOUND);
    const entered=await submit(w.owner,hidden),pending=entered.results[0];
    assert.equal(pending.evidence.documentId,hidden);
    await refused('archiving pending evidence',archive(hidden),CONFLICT);
    // The database refuses too, for a writer that skips the service.
    await refused('a raw archive',f.raw(w.tenantId,w.ownerId,ARCHIVE,[hidden,w.ownerId]),CONFLICT);
    await repo.acceptResult({...w.admin,grantId,...review(pending)});
    for(const options of [{includeAdmin:false},{includeAdmin:false,includePending:true}]){
      const seen=await repo.getGrantDetail(w.tenantId,grantId,options);
      assert.deepEqual(seen.outcomes[0].results[0].evidence,{restricted:true});assert.ok(!JSON.stringify(seen).includes(hidden),'the restricted document is not named');
    }
    await refused('rescinding an award with accepted results',repo.transitionStage({...w.owner,grantId,expectedVersion:grant.version,toStage:'submitted',reason:'x',route:'reopen'}),CONFLICT);
    await refused('a raw rescission',f.raw(w.tenantId,w.ownerId,
      "UPDATE grant_applications SET stage='submitted',decision_date=NULL,awarded_cents=NULL,award_period_start=NULL,award_period_end=NULL,version=version+1 WHERE grant_id=$1",[grantId]),CONFLICT);
    await repo.withdrawResult({...w.owner,grantId,...review({...pending,version:2},{reason:'Wrong file'})});
    await archive(hidden);
    // An archive and a submission of the same document cannot both win.
    const contested=await f.evidence(w,grantId),race=await Promise.allSettled([archive(contested),submit(w.staff,contested)]);
    assert.deepEqual(race.map(item=>item.status).sort(),['fulfilled','rejected']);
    const {grant:current}=await repo.getGrantDetail(w.tenantId,grantId,{includeAdmin:true});
    await repo.transitionStage({...w.staff,grantId,expectedVersion:current.version,toStage:'closed',reason:'Finished',route:'stage'});
    await refused('defining on a closed grant',repo.createOutcome({...w.staff,grantId,...define()}),CONFLICT);
    await refused('a result on a closed grant',submit(w.staff,await f.evidence(w,grantId)),CONFLICT);
  }finally{await f.cleanup();}
});

test('the database itself refuses outcome writes that skip the service',async()=>{
  const f=await fixture();
  try{
    const w=await f.world(),{repo}=f,{grantId}=await f.award(w),document=await f.evidence(w,grantId),hidden=await f.evidence(w,grantId,'admin');
    const linked=await repo.createDocument({...w.staff,grantId,title:'Link',category:'report',docStatus:'final',evidenceDate:'2026-06-01',source:'external',externalLocation:'https://example.org/a.pdf',sha256:'a'.repeat(64)});
    const {outcomeId}=await repo.createOutcome({...w.staff,grantId,...define()});
    const outcome=(actor,{id=randomUUID(),version=1,action='define',unit='count',target=10,reason=null,as=actor}={})=>f.raw(w.tenantId,as,INSERT_OUTCOME,[w.tenantId,id,version,grantId,action,unit,target,reason,actor]);
    const result=(actor,{id=randomUUID(),version=1,outcomeVersion=1,action='submit',start='2026-05-01',end='2026-05-31',value=45,file=document,reason=null,as=actor}={})=>
      f.raw(w.tenantId,as,INSERT_RESULT,[w.tenantId,id,version,grantId,outcomeId,outcomeVersion,action,start,end,value,file,reason,actor]);
    const cases=async(run,list)=>{for(const [label,actor,over,code] of list)await refused(label,run(actor,over),code);};
    await cases(outcome,[['a viewer defining',w.viewerId,{},ISOLATION],['defining in another name',w.staffId,{as:w.ownerId},ISOLATION],
      ['a skipped version',w.staffId,{id:outcomeId,version:3,action:'revise',reason:'x'},CONFLICT],['a changed unit',w.staffId,{id:outcomeId,version:2,action:'revise',unit:'hours',reason:'x'},CONFLICT],
      ['a staff retirement',w.staffId,{id:outcomeId,version:2,action:'retire',target:120,reason:'x'},ISOLATION],['a retirement that edits',w.ownerId,{id:outcomeId,version:2,action:'retire',target:1,reason:'x'},CONFLICT]]);
    await assert.rejects(outcome(w.staffId,{unit:'percent',target:101}),'a percent over 100');
    await cases(result,[['a viewer submitting',w.viewerId,{},ISOLATION],['submitting in another name',w.staffId,{as:w.ownerId},ISOLATION],['an unscanned link',w.staffId,{file:linked.documentId},CONFLICT],
      ['evidence staff cannot see',w.staffId,{file:hidden},CONFLICT],['an old outcome version',w.staffId,{outcomeVersion:2},CONFLICT],['a negative count',w.staffId,{value:-1},CONFLICT],
      ['a future period',w.staffId,{end:'2999-01-01'},CONFLICT]]);
    const id=randomUUID();
    await result(w.ownerId,{id});
    await cases(result,[['an overlapping period',w.staffId,{start:'2026-05-31',end:'2026-06-05'},CONFLICT],
      ['accepting one\'s own result',w.ownerId,{id,version:2,action:'accept'},ISOLATION],['a staff acceptance',w.staffId,{id,version:2,action:'accept'},ISOLATION],
      ['accepting a different value',w.adminId,{id,version:2,action:'accept',value:99},CONFLICT],['withdrawing for the submitter',w.adminId,{id,version:2,action:'withdraw',reason:'x'},ISOLATION]]);
    await assert.rejects(result(w.adminId,{action:'accept'}),'a result that starts accepted');
    await assert.rejects(result(w.adminId,{id,version:2,action:'reject'}),'a rejection without a reason');
    // The same statements with permitted values are accepted, so the refusals above are the rules and not broken statements.
    await result(w.adminId,{id,version:2,action:'accept'});
    await cases(result,[['rejecting an accepted result',w.adminId,{id,version:3,action:'reject',reason:'x'},CONFLICT],['a staff withdrawal of an accepted result',w.staffId,{id,version:3,action:'withdraw',reason:'x'},ISOLATION]]);
    await result(w.adminId,{id,version:3,action:'withdraw',reason:'x'});
    await refused('reviving a withdrawn result',result(w.adminId,{id,version:4,action:'withdraw',reason:'x'}),CONFLICT);
    await outcome(w.ownerId,{id:outcomeId,version:2,action:'retire',target:120,reason:'x'});
    await refused('a result for a retired outcome',result(w.staffId,{outcomeVersion:2}),CONFLICT);
    // Neither the application nor the schema owner can rewrite what is recorded.
    for(const sql of ['UPDATE grant_outcomes SET target=1','DELETE FROM grant_outcomes','UPDATE grant_outcome_results SET value=1','DELETE FROM grant_outcome_results']){
      await assert.rejects(f.raw(w.tenantId,w.ownerId,sql),sql);
      await assert.rejects(f.owner.withTransaction(w.tenantId,session=>session.query(sql)),/append|immutable|kept|cannot|change/i,sql);
    }
  }finally{await f.cleanup();}
});

test('a pending result can be withdrawn or rejected, and nothing else, once its grant is closed or rescinded',async()=>{
  const f=await fixture();
  try{
    const w=await f.world(),{repo}=f;
    for(const end of [{toStage:'closed',route:'stage'},{toStage:'submitted',route:'reopen'}]){
      const {grantId}=await f.award(w),{outcomeId}=await repo.createOutcome({...w.staff,grantId,...define()});
      const enter=async month=>{
        const file=await f.evidence(w,grantId),saved=await repo.submitResult({...w.staff,grantId,outcomeId,...report(file,{periodStart:`2026-${month}-01`,periodEnd:`2026-${month}-28`})});
        return {...saved.results.find(item=>item.periodStart===`2026-${month}-01`),file};
      };
      const [first,second]=[await enter('04'),await enter('05')],{grant}=await repo.getGrantDetail(w.tenantId,grantId,{includeAdmin:true});
      await repo.transitionStage({...w.owner,grantId,expectedVersion:grant.version,reason:'Finished',...end});
      await refused(`accepting when ${end.toStage}`,repo.acceptResult({...w.owner,grantId,...review(first)}),CONFLICT);
      const raw=(actor,id,version,action,file,reason)=>f.raw(w.tenantId,actor,INSERT_RESULT,[w.tenantId,id,version,grantId,outcomeId,1,action,'2026-04-01','2026-04-28',45.5,file,reason,actor]);
      await refused(`a raw acceptance when ${end.toStage}`,raw(w.ownerId,first.resultId,2,'accept',first.file,null),CONFLICT);
      await refused(`a raw submission when ${end.toStage}`,raw(w.staffId,randomUUID(),1,'submit',first.file,null),CONFLICT);
      await repo.withdrawResult({...w.staff,grantId,...review(first,{reason:'Not needed'})});
      const {results}=await repo.rejectResult({...w.owner,grantId,...review(second,{reason:'Too late'})});
      assert.deepEqual(results.map(item=>item.status),['rejected','withdrawn']);
      await repo.archiveDocument({...w.owner,documentId:first.file,expectedVersion:1,reason:'Duplicate'});
    }
  }finally{await f.cleanup();}
});

test('the previous build keeps working between migration 105 and the role grants',async()=>{
  const f=await fixture({through:104});
  try{
    const w=await f.world(),{repo}=f,{grantId}=await f.award(w);
    const document=await repo.createDocument({...w.staff,grantId,title:'Receipt',category:'report',docStatus:'final',evidenceDate:'2026-06-01',source:'external',externalLocation:'https://example.org/receipt.pdf',sha256:'a'.repeat(64)});
    await f.owner.withAdminSession(session=>applyMigrations(session,{list:MIGRATIONS.slice(0,105)}));
    const amended=await f.raw(w.tenantId,w.ownerId,'UPDATE grant_applications SET awarded_cents=90000,version=version+1 WHERE grant_id=$1',[grantId]);
    const archived=await f.raw(w.tenantId,w.ownerId,ARCHIVE,[document.documentId,w.ownerId]);
    assert.deepEqual([amended.rowCount,archived.rowCount],[1,1]);
    // Reading only, only what those guards read, and only for a role that already reads grants. PUBLIC gets nothing.
    const {rows}=await f.owner.withAdminSession(session=>session.query(`SELECT c.relname AS name,coalesce(r.rolname,'PUBLIC') AS role,a.privilege_type AS right FROM pg_class c
      CROSS JOIN LATERAL aclexplode(c.relacl) a LEFT JOIN pg_roles r ON r.oid=a.grantee
      WHERE c.relname IN ('grant_expenditures','grant_outcomes','grant_outcome_results') AND a.grantee<>c.relowner ORDER BY 1`));
    assert.deepEqual(rows,['grant_expenditures','grant_outcome_results'].map(name=>({name,role:f.tenantRole,right:'SELECT'})));
  }finally{await f.cleanup();}
});
