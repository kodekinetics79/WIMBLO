import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {
  MIGRATIONS,
  SCHEMA_VERSION,
  planMigrations,
  applicationRoleGrants,
  controlPlaneRoleGrants,
  TENANT_TABLES
} from '../server/persistence/index.js';
import {createCrmRepository,createCrmService} from '../server/production/crmService.js';
import {PersistenceError,PERSISTENCE_CODES} from '../server/persistence/index.js';

const now='2026-11-11T23:00:00.000Z';
const clock=()=>new Date(now);
const tenantId=randomUUID();
const partyId=randomUUID();
const pipelineId=randomUUID();
const openStageId=randomUUID();
const wonStageId=randomUUID();
const lostStageId=randomUUID();
const leadId=randomUUID();
const opportunityId=randomUUID();

function scriptedPool(responder){
  const calls=[];
  const session={async query(sql,values=[]){
   if(sql.includes('/*party:unmerged*/'))return {rows:[],rowCount:0};
   if(sql.includes('/*party:group*/'))return {rows:[{party_id:values[1],survivor_id:values[1],party_type:'person'}],rowCount:1};
    const text=String(sql).trim();
    calls.push({sql:text,values});
    if(['BEGIN','COMMIT','ROLLBACK'].includes(text))return {rows:[],rowCount:0};
    if(text.includes('/*subject:register*/')){
      const [registeredTenantId,subjectId,subjectType]=values;
      return {rows:[{tenant_id:registeredTenantId,subject_id:subjectId,subject_type:subjectType,party_id:null,lead_id:subjectType==='lead'?subjectId:null,opportunity_id:subjectType==='opportunity'?subjectId:null}],rowCount:1};
    }
    const response=responder(text,values,calls);
    if(!response)throw new Error(`Unexpected sales query: ${text}`);
    return response;
  }};
  return {calls,pool:{
    async withTenantSession(tenant,fn){assert.equal(tenant,tenantId);return fn(session);},
    async withTransaction(tenant,fn){
      assert.equal(tenant,tenantId);
      await session.query('BEGIN');
      try{const result=await fn(session);await session.query('COMMIT');return result;}
      catch(error){await session.query('ROLLBACK');throw error;}
    }
  }};
}

const stageRows=[
  {tenant_id:tenantId,stage_id:openStageId,pipeline_id:pipelineId,pipeline_version:1,name:'Discovery',kind:'open',position:1,probability:10,version:1,created_at:now,updated_at:now},
  {tenant_id:tenantId,stage_id:wonStageId,pipeline_id:pipelineId,pipeline_version:1,name:'Won',kind:'won',position:2,probability:100,version:1,created_at:now,updated_at:now},
  {tenant_id:tenantId,stage_id:lostStageId,pipeline_id:pipelineId,pipeline_version:1,name:'Lost',kind:'lost',position:3,probability:0,version:1,created_at:now,updated_at:now}
];

const pipelineRow={tenant_id:tenantId,pipeline_id:pipelineId,name:'Default Sales Pipeline',is_default:true,status:'active',version:1,created_at:now,updated_at:now};

test('sales migration 14 appends after the canonical party migration',()=>{
  assert.ok(SCHEMA_VERSION>=14);
  assert.deepEqual(MIGRATIONS.slice(0,14).map(entry=>entry.version),[
    1,2,3,4,5,6,7,8,9,10,11,12,13,14
  ]);
  const certified=MIGRATIONS.slice(0,13);
  const plan=planMigrations(certified.map(({version,name,checksum})=>({version,name,checksum})));
  assert.equal(plan.currentVersion,13);
  assert.ok(plan.targetVersion>=14);
  assert.equal(plan.pending[0]?.version,14);
});

test('migration 14 defines pipelines, stages, leads, opportunities and append-only stage history',()=>{
  const sql=MIGRATIONS.find(entry=>entry.version===14)?.statements.join('\n')??'';
  for(const table of ['pipelines','pipeline_stages','leads','opportunities','opportunity_stage_events']){
    assert.match(sql,new RegExp(`CREATE TABLE ${table}\\(`));
    assert.ok(TENANT_TABLES.includes(table),`${table} must be a tenant business table`);
    assert.match(sql,new RegExp(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`));
    assert.match(sql,new RegExp(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`));
    assert.match(sql,new RegExp(`CREATE POLICY ${table}_tenant_isolation`));
  }
  assert.match(sql,/CREATE UNIQUE INDEX pipelines_one_default ON pipelines\(tenant_id\) WHERE is_default/);
  assert.match(sql,/CHECK \(kind IN \('open','won','lost'\)\)/);
  assert.match(sql,/CHECK \(position BETWEEN 1 AND 100\)/);
  assert.match(sql,/CHECK \(probability BETWEEN 0 AND 100\)/);
  assert.match(sql,/amount_cents bigint NOT NULL CHECK \(amount_cents >= 0 AND amount_cents <= 9007199254740991\)/);
  assert.match(sql,/amount_cents <= 9007199254740991/);
  assert.match(sql,/expected_value_cents <= 9007199254740991/);
  assert.match(sql,/CHECK \(currency ~ '\^\[A-Z\]\{3\}\$'\)/);
  assert.match(sql,/UNIQUE \(tenant_id, pipeline_id, position\)/);
  assert.match(sql,/UNIQUE \(tenant_id, pipeline_id, stage_id\)/);
  assert.match(sql,/FOREIGN KEY \(tenant_id, pipeline_id\) REFERENCES pipelines\(tenant_id, pipeline_id\)/);
  assert.match(sql,/FOREIGN KEY \(tenant_id, pipeline_id, stage_id\) REFERENCES pipeline_stages\(tenant_id, pipeline_id, stage_id\)/);
  assert.match(sql,/FOREIGN KEY \(tenant_id, owner_identity_id\) REFERENCES wimblo_platform\.memberships\(tenant_id, identity_id\)/);
  assert.match(sql,/FOREIGN KEY \(tenant_id, lead_id\) REFERENCES leads\(tenant_id, lead_id\)/);
  assert.match(sql,/FOREIGN KEY \(tenant_id, converted_opportunity_id\) REFERENCES opportunities\(tenant_id, opportunity_id\)/);
  assert.match(sql,/CHECK \(\(status = 'converted'\) = \(converted_opportunity_id IS NOT NULL\)\)/);
  assert.match(sql,/UNIQUE \(tenant_id, pipeline_id, opportunity_id\)/);
  assert.match(sql,/FOREIGN KEY \(tenant_id, pipeline_id, opportunity_id\) REFERENCES opportunities\(tenant_id, pipeline_id, opportunity_id\)/);
  assert.match(sql,/pipeline_id uuid NOT NULL,[\s\S]*FOREIGN KEY \(tenant_id, pipeline_id, from_stage_id\) REFERENCES pipeline_stages/);
  assert.match(sql,/FOREIGN KEY \(tenant_id, pipeline_id, to_stage_id\) REFERENCES pipeline_stages/);
  assert.match(sql,/opportunity_stage_event_no_update/);
  assert.match(sql,/opportunity_stage_event_no_delete/);
});

test('sales indexes cover stage views, owner worklists, forecasts and lead qualification',()=>{
  const sql=MIGRATIONS.find(entry=>entry.version===14)?.statements.join('\n')??'';
  assert.match(sql,/CREATE INDEX pipeline_stages_view ON pipeline_stages\(tenant_id, pipeline_id, position\)/);
  assert.match(sql,/CREATE INDEX opportunities_owner_status ON opportunities\(tenant_id, owner_identity_id, status, expected_close_date\)/);
  assert.match(sql,/CREATE INDEX opportunities_forecast ON opportunities\(tenant_id, expected_close_date\) INCLUDE \(amount_cents, probability, currency\)/);
  assert.match(sql,/CREATE INDEX leads_qualification ON leads\(tenant_id, status, probability, expected_value_cents\)/);
});

test('application and control roles receive distinct least-privilege sales access',()=>{
  const tenant=applicationRoleGrants('wimblo_app');
  const control=controlPlaneRoleGrants('wimblo_control');
  for(const table of ['pipelines','pipeline_stages','leads','opportunities']){
    assert.ok(tenant.includes(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO wimblo_app`),table);
    assert.ok(control.includes(`REVOKE ALL PRIVILEGES ON ${table} FROM wimblo_control`),table);
    assert.equal(control.some(sql=>sql.startsWith('GRANT SELECT, INSERT, UPDATE, DELETE')&&sql.includes(table)),false,table);
  }
  assert.ok(tenant.includes('GRANT SELECT, INSERT ON opportunity_stage_events TO wimblo_app'));
  assert.equal(tenant.some(sql=>/GRANT .*UPDATE|DELETE/.test(sql)&&sql.includes('opportunity_stage_events')),false);
  assert.ok(tenant.includes('GRANT SELECT, INSERT ON party_events TO wimblo_app'));
  assert.equal([...tenant,...control].some(sql=>/GRANT ALL|SUPERUSER|BYPASSRLS/.test(sql)),false);
});

test('pipeline setup rejects contradictory terminal ordering and probabilities before SQL',async()=>{
  const f=scriptedPool(()=>({rows:[],rowCount:0}));
  const repository=createCrmRepository({tenantPool:f.pool,clock});
  for(const stages of [
    [
      {stageId:wonStageId,name:'Won',kind:'won',position:1,probability:100},
      {stageId:openStageId,name:'Discovery',kind:'open',position:2,probability:10},
      {stageId:lostStageId,name:'Lost',kind:'lost',position:3,probability:0}
    ],
    [
      {stageId:openStageId,name:'Discovery',kind:'open',position:1,probability:10},
      {stageId:wonStageId,name:'Won',kind:'won',position:2,probability:80},
      {stageId:lostStageId,name:'Lost',kind:'lost',position:3,probability:20}
    ]
  ])await assert.rejects(()=>repository.ensureDefaultPipeline({tenantId,pipelineId,name:'Invalid',stages}),/terminal|won|lost|order/i);
  assert.equal(f.calls.length,0);
});

test('repository creates one default pipeline with ordered open, won and lost stages',async()=>{
  const f=scriptedPool((sql,values)=>{
    if(sql.includes('/*pipeline:lock*/'))return {rows:[{}],rowCount:1};
    if(sql.includes('/*pipeline:default*/'))return {rows:[],rowCount:0};
    if(sql.includes('/*pipeline:insert*/'))return {rows:[pipelineRow],rowCount:1};
    if(sql.includes('/*pipeline-stage:insert*/'))return {rows:[stageRows[values[5]-1]],rowCount:1};
    return {rows:[],rowCount:0};
  });
  const repository=createCrmRepository({tenantPool:f.pool,clock});
  const pipeline=await repository.ensureDefaultPipeline({tenantId,pipelineId,name:'Default Sales Pipeline',stages:[
    {stageId:lostStageId,name:'Lost',kind:'lost',position:3,probability:0},
    {stageId:openStageId,name:'Discovery',kind:'open',position:1,probability:10},
    {stageId:wonStageId,name:'Won',kind:'won',position:2,probability:100}
  ]});
  assert.equal(pipeline.pipelineId,pipelineId);
  assert.equal(pipeline.isDefault,true);
  assert.deepEqual(pipeline.stages.map(stage=>[stage.kind,stage.position]),[['open',1],['won',2],['lost',3]]);
  assert.ok(f.calls.some(call=>call.sql.includes('/*pipeline:insert*/ INSERT INTO pipelines')));
  assert.equal(f.calls.at(-1).sql,'COMMIT');
});

test('concurrent default setup serializes and returns the one existing pipeline',async()=>{
  const calls=[];
  let lockTail=Promise.resolve(),created=false;
  const makeSession=()=>{
    let releaseLock=()=>{};
    return {async query(sql,values=[]){
     if(sql.includes('/*party:unmerged*/'))return {rows:[],rowCount:0};
     if(sql.includes('/*party:group*/'))return {rows:[{party_id:values[1],survivor_id:values[1],party_type:'person'}],rowCount:1};
      const text=String(sql).trim();calls.push({sql:text,values});
      if(text==='BEGIN')return {rows:[],rowCount:0};
      if(['COMMIT','ROLLBACK'].includes(text)){releaseLock();return {rows:[],rowCount:0};}
      if(text.includes('/*pipeline:lock*/')){
        const prior=lockTail;
        lockTail=new Promise(resolve=>{releaseLock=resolve;});
        await prior;
        return {rows:[],rowCount:0};
      }
      if(text.includes('/*pipeline:default*/'))return created?{rows:[pipelineRow],rowCount:1}:{rows:[],rowCount:0};
      if(text.includes('/*pipeline:insert*/')){created=true;return {rows:[pipelineRow],rowCount:1};}
      if(text.includes('/*pipeline-stage:insert*/'))return {rows:[stageRows[values[5]-1]],rowCount:1};
      if(text.includes('/*pipeline-stage:list*/'))return {rows:stageRows,rowCount:stageRows.length};
      throw new Error(`Unexpected concurrent query: ${text}`);
    }};
  };
  const pool={
    async withTenantSession(){throw new Error('not used');},
    async withTransaction(tenant,fn){
      assert.equal(tenant,tenantId);
      const session=makeSession();
      await session.query('BEGIN');
      try{const result=await fn(session);await session.query('COMMIT');return result;}
      catch(error){await session.query('ROLLBACK');throw error;}
    }
  };
  const repository=createCrmRepository({tenantPool:pool,clock});
  const input={tenantId,pipelineId,name:'Default Sales Pipeline',stages:stageRows.map(stage=>({stageId:stage.stage_id,name:stage.name,kind:stage.kind,position:stage.position,probability:stage.probability}))};
  const [first,second]=await Promise.all([repository.ensureDefaultPipeline(input),repository.ensureDefaultPipeline(input)]);
  assert.equal(first.pipelineId,second.pipelineId);
  assert.equal(calls.filter(call=>call.sql.includes('/*pipeline:insert*/')).length,1);
});

test('repository creates leads with exact cents, currency and tenant-safe stage references',async()=>{
  const f=scriptedPool((sql,values)=>{
    if(sql.includes('/*pipeline-stage:get*/'))return {rows:[stageRows[0]],rowCount:1};
    if(sql.includes('/*lead:insert*/'))return {rows:[{
      tenant_id:tenantId,lead_id:leadId,party_id:partyId,pipeline_id:pipelineId,stage_id:openStageId,source:'web',status:'new',owner_identity_id:null,expected_value_cents:12500,currency:'USD',probability:10,expected_close_date:'2026-12-31',converted_opportunity_id:null,version:1,created_at:now,updated_at:now
    }],rowCount:1};
    return {rows:[],rowCount:0};
  });
  const repository=createCrmRepository({tenantPool:f.pool,clock});
  const lead=await repository.createLead({tenantId,leadId,partyId,pipelineId,stageId:openStageId,source:'web',expectedValueCents:12500,currency:'usd',probability:10,expectedCloseDate:'2026-12-31'});
  assert.equal(lead.expectedValueCents,12500);
  assert.equal(lead.currency,'USD');
  const call=f.calls.find(item=>item.sql.includes('/*lead:insert*/ INSERT INTO leads'));
  assert.equal(call.values.includes('USD'),true);
  assert.ok(f.calls.some(item=>item.sql.includes('/*subject:register*/ INSERT INTO crm_subjects')));
});

test('repository rejects terminal lead stages and unsafe cent amounts',async()=>{
  const terminal=scriptedPool(sql=>sql.includes('/*pipeline-stage:get*/')?{rows:[stageRows[1]],rowCount:1}:{rows:[],rowCount:0});
  const repository=createCrmRepository({tenantPool:terminal.pool,clock});
  await assert.rejects(()=>repository.createLead({tenantId,partyId,pipelineId,stageId:wonStageId,source:'web',expectedValueCents:1,currency:'USD',probability:1,expectedCloseDate:'2026-12-31'}),/open stage/i);
  await assert.rejects(()=>repository.createLead({tenantId,partyId,pipelineId,stageId:openStageId,source:'web',expectedValueCents:Number.MAX_SAFE_INTEGER+1,currency:'USD',probability:1,expectedCloseDate:'2026-12-31'}),/safe|cents/i);
});

test('repository converts a lead and creates its opportunity in one atomic transaction',async()=>{
  const f=scriptedPool((sql,values)=>{
    if(sql.includes('/*pipeline-stage:get*/'))return {rows:[stageRows[0]],rowCount:1};
    if(sql.includes('/*lead:lock*/'))return {rows:[{owner_version:1,tenant_id:tenantId,lead_id:leadId,party_id:partyId,pipeline_id:pipelineId,stage_id:openStageId,status:'new',expected_value_cents:12500,currency:'USD',version:1}],rowCount:1};
    if(sql.includes('/*opportunity:insert*/'))return {rows:[{
      tenant_id:tenantId,opportunity_id:opportunityId,party_id:partyId,pipeline_id:pipelineId,stage_id:openStageId,lead_id:leadId,name:'Ada expansion',amount_cents:12500,currency:'USD',probability:10,expected_close_date:'2026-12-31',status:'open',owner_identity_id:null,version:1,created_at:now,updated_at:now
    }],rowCount:1};
    if(sql.includes('/*lead:convert*/'))return {rows:[{tenant_id:tenantId,lead_id:leadId,party_id:partyId,pipeline_id:pipelineId,stage_id:openStageId,source:'web',status:'converted',owner_identity_id:null,expected_value_cents:12500,currency:'USD',probability:10,expected_close_date:'2026-12-31',converted_opportunity_id:opportunityId,version:2,created_at:now,updated_at:now}],rowCount:1};
    return {rows:[],rowCount:0};
  });
  const repository=createCrmRepository({tenantPool:f.pool,clock});
  const result=await repository.convertLead({tenantId,leadId,opportunityId,expectedVersion:1,name:'Ada expansion',amountCents:12500,currency:'USD',probability:10,expectedCloseDate:'2026-12-31'});
  assert.equal(result.lead.status,'converted');
  assert.equal(result.opportunity.leadId,leadId);
  assert.ok(f.calls.some(call=>call.sql.includes('/*opportunity:insert*/ INSERT INTO opportunities')));
  assert.ok(f.calls.some(call=>call.sql.includes('/*lead:convert*/ UPDATE leads')));
  assert.ok(f.calls.some(call=>call.sql.includes('/*stage-event:insert*/ INSERT INTO opportunity_stage_events')));
  assert.ok(f.calls.some(call=>call.sql.includes('/*subject:register*/ INSERT INTO crm_subjects')));
  assert.equal(f.calls.at(-1).sql,'COMMIT');
});

test('repository stage changes require the current version and append history atomically',async()=>{
  const f=scriptedPool(sql=>{
    if(sql.includes('/*pipeline-stage:get*/'))return {rows:[stageRows[1]],rowCount:1};
    if(sql.includes('/*opportunity:lock*/'))return {rows:[{currency:'USD',owner_version:1,tenant_id:tenantId,opportunity_id:opportunityId,pipeline_id:pipelineId,stage_id:openStageId,status:'open',version:1}],rowCount:1};
    if(sql.includes('/*opportunity:stage*/'))return {rows:[{
      tenant_id:tenantId,opportunity_id:opportunityId,party_id:partyId,pipeline_id:pipelineId,stage_id:wonStageId,lead_id:null,name:'Ada expansion',amount_cents:12500,currency:'USD',probability:100,expected_close_date:'2026-12-31',status:'won',owner_identity_id:null,version:2,created_at:now,updated_at:now
    }],rowCount:1};
    return {rows:[],rowCount:0};
  });
  const repository=createCrmRepository({tenantPool:f.pool,clock});
  const changed=await repository.changeOpportunityStage({tenantId,opportunityId,stageId:wonStageId,expectedVersion:1});
  assert.equal(changed.status,'won');
  assert.equal(changed.version,2);
  assert.ok(f.calls.some(call=>call.sql.includes('/*stage-event:insert*/ INSERT INTO opportunity_stage_events')));
  const event=f.calls.find(call=>call.sql.includes('/*stage-event:insert*/'));
  assert.match(event.sql,/pipeline_id/);
  assert.equal(event.values.includes(pipelineId),true);
});

test('repository pipeline reads include ordered stages for board reconstruction',async()=>{
  const f=scriptedPool(sql=>{
    if(sql.includes('/*pipeline:list*/')){
      assert.match(sql,/LIMIT \$2 OFFSET \$3[\s\S]*LEFT JOIN pipeline_stages/);
      const rows=stageRows.map(s=>({...pipelineRow,stage_id:s.stage_id,kind:s.kind,position:s.position,probability:s.probability,
        stage_name:s.name,stage_version:s.version,stage_created_at:s.created_at,stage_updated_at:s.updated_at}));
      rows.push({...pipelineRow,pipeline_id:randomUUID(),is_default:false,name:'Other',stage_id:null});
      return {rows,rowCount:rows.length};
    }
    return {rows:[],rowCount:0};
  });
  const repository=createCrmRepository({tenantPool:f.pool,clock});
  const [pipeline,other]=await repository.listPipelines(tenantId);
  assert.equal(f.calls.length,1);
  assert.equal(pipeline.name,pipelineRow.name);
  assert.equal(pipeline.stages[0].name,stageRows[0].name);
  assert.equal(pipeline.stages[0].version,stageRows[0].version);
  assert.deepEqual(pipeline.stages.map(stage=>stage.kind),['open','won','lost']);
  assert.deepEqual(other.stages,[]);
});

test('repository refuses a stale stage version without history or partial update',async()=>{
  const f=scriptedPool(sql=>sql.includes('/*opportunity:lock*/')?{rows:[{currency:'USD',owner_version:1,tenant_id:tenantId,opportunity_id:opportunityId,pipeline_id:pipelineId,stage_id:openStageId,status:'open',version:2}],rowCount:1}:{rows:[],rowCount:0});
  const repository=createCrmRepository({tenantPool:f.pool,clock});
  await assert.rejects(()=>repository.changeOpportunityStage({tenantId,opportunityId,stageId:wonStageId,expectedVersion:1}),error=>{
    assert.equal(error.code,PERSISTENCE_CODES.CONFLICT);
    assert.match(error.message,/version conflict/i);
    return true;
  });
  assert.equal(f.calls.some(call=>call.sql.includes('/*stage-event:insert*/ INSERT INTO opportunity_stage_events')),false);
  assert.equal(f.calls.at(-1).sql,'ROLLBACK');
});

test('service gates sales writes by module and role',async()=>{
  const repository=createCrmRepository({tenantPool:scriptedPool(()=>({rows:[],rowCount:0})).pool,clock});
  const moduleService={authorize:async({action})=>({allowed:action==='read'})};
  const service=createCrmService({repository,moduleService});
  await assert.rejects(()=>service.ensureDefaultPipeline({tenantId,pipelineId,name:'Default',stages:[],actorRole:'staff'}),error=>{
    assert.equal(error.code,PERSISTENCE_CODES.ISOLATION);
    assert.match(error.message,/capability/i);
    return true;
  });
  const enabled={authorize:async()=>({allowed:true,state:'enabled'})};
  const allowedService=createCrmService({repository,moduleService:enabled});
  await assert.rejects(()=>allowedService.ensureDefaultPipeline({tenantId,pipelineId,name:'Default',stages:[],actorRole:'viewer'}),error=>{
    assert.equal(error.code,PERSISTENCE_CODES.ISOLATION);
    assert.match(error.message,/role/i);
    return true;
  });
});

const actorIdentityId=randomUUID();
const newLead={tenantId,actorIdentityId,leadId,partyId,pipelineId,stageId:openStageId,source:'web',expectedValueCents:100,currency:'USD',probability:10,expectedCloseDate:'2028-02-29'};
const conversion={tenantId,actorIdentityId,leadId,opportunityId,expectedVersion:1,name:'Renewal',probability:20,expectedCloseDate:'2028-03-01'};

test('Sales rechecks writer, active party and eligible owner before either insertion',async()=>{
 for(const operation of ['createLead','convertLead']){
  for(const denied of ['writer','party','owner']){
   const ownerIdentityId=randomUUID();
   const f=scriptedPool((sql,values)=>{
    if(sql.includes('/*sales:writer*/'))return {rows:[{role:denied==='writer'?'viewer':'staff'}]};
    if(sql.includes('/*sales:owner*/'))return {rows:[{role:denied==='owner'?'viewer':'staff'}]};
    if(sql.includes('/*lead:lock*/'))return {rows:[{owner_version:1,party_id:partyId,pipeline_id:pipelineId,stage_id:openStageId,owner_identity_id:ownerIdentityId,status:'new',version:1,expected_value_cents:'100',currency:'USD'}]};
    if(sql.includes('/*pipeline-stage:get*/')){
     assert.match(sql,/JOIN parties.*tenant_id=.*party_id=\$3.*status='active'/s);
     assert.match(sql,/JOIN pipelines.*status='active'/s);
     assert.match(sql,/FOR SHARE/);
     assert.deepEqual(values,[tenantId,openStageId,partyId]);
     return {rows:denied==='party'?[]:[stageRows[0]]};
    }
    throw new Error('No mutation expected');
   });
   const repo=createCrmRepository({tenantPool:f.pool,clock});
   await assert.rejects(repo[operation](operation==='createLead'?{...newLead,ownerIdentityId}:conversion),
    {code:denied==='party'?PERSISTENCE_CODES.NOT_FOUND:PERSISTENCE_CODES.ISOLATION});
   assert.equal(f.calls.at(-1).sql,'ROLLBACK');
   assert.equal(f.calls.some(call=>/INSERT INTO|UPDATE leads/.test(call.sql)),false);
  }
 }
});

test('new lead replay requires the same actor and exact creation request, without another subject or event',async()=>{
 const stored={tenant_id:tenantId,lead_id:leadId,party_id:partyId,pipeline_id:pipelineId,stage_id:openStageId,source:'web',status:'new',owner_identity_id:null,expected_value_cents:'100',currency:'USD',probability:10,expected_close_date:'2028-02-29',version:1};
 let receipt;
 const f=scriptedPool((sql,values)=>{
  if(sql.includes('/*sales:writer*/'))return {rows:[{role:'staff'}]};
  if(sql.includes('/*pipeline-stage:get*/'))return {rows:[stageRows[0]]};
  if(sql.includes('/*lead:insert*/')){assert.match(sql,/ON CONFLICT/);return {rows:receipt?[]:[stored]};}
  if(sql.includes('/*party-event:insert*/')){
   assert.equal(values[4],'lead.created');
   receipt={actor_identity_id:values[5],details:JSON.parse(values[6])};
   assert.doesNotMatch(values[6],/web|2028-02-29/);
   return {rowCount:1};
  }
  if(sql.includes('/*lead:replay*/'))return {rows:[{...stored,close_day:stored.expected_close_date,...receipt}]};
 });
 const repo=createCrmRepository({tenantPool:f.pool,clock});
 const saved=await repo.createLead(newLead),replay=await repo.createLead(newLead);
 assert.deepEqual(saved,replay);
 assert.equal(replay.created,false);
 for(const change of [{actorIdentityId:randomUUID()},{source:'different'},{probability:25},{expectedValueCents:0},{expectedCloseDate:'2028-03-01'}]){
  await assert.rejects(repo.createLead({...newLead,...change}),{code:PERSISTENCE_CODES.CONFLICT});
 }
 assert.equal(f.calls.filter(call=>call.sql.includes('/*subject:register*/')).length,1);
 assert.equal(f.calls.filter(call=>call.sql.includes('/*party-event:insert*/')).length,1);
});

test('Sales service denies suspended and viewer writes before hitting the repository',async()=>{
 for(const [actorRole,allowed] of [['staff',false],['viewer',true]]){
  const f=scriptedPool(()=>assert.fail('no SQL expected'));
  const service=createCrmService({repository:createCrmRepository({tenantPool:f.pool,clock}),moduleService:{authorize:async request=>{
   assert.deepEqual(request,{tenantId,code:'sales',action:'write'});return {allowed};
  }}});
  for(const operation of ['createLead','convertLead','changeOpportunityStage']){
   await assert.rejects(service[operation]({...newLead,...conversion,actorRole}),{code:PERSISTENCE_CODES.ISOLATION});
  }
  assert.equal(f.calls.length,0);
 }
});

test('a server-generated lead ID cannot be reused as an explicit retry key',async()=>{
 let lead,receipt;
 const f=scriptedPool((sql,values)=>{
  if(sql.includes('/*sales:writer*/'))return {rows:[{role:'staff'}]};
  if(sql.includes('/*pipeline-stage:get*/'))return {rows:[stageRows[0]]};
  if(sql.includes('/*lead:insert*/')){
   if(lead)return {rows:[]};
   lead={tenant_id:tenantId,lead_id:values[1],party_id:partyId,pipeline_id:pipelineId,stage_id:openStageId,source:'web',status:'new',
    owner_identity_id:null,expected_value_cents:100,currency:'USD',probability:10,expected_close_date:'2028-02-29',version:1};
   return {rows:[lead]};
  }
  if(sql.includes('/*party-event:insert*/')){receipt=JSON.parse(values[6]);return {rowCount:1};}
  if(sql.includes('/*lead:replay*/'))return {rows:[{...lead,close_day:lead.expected_close_date,actor_identity_id:actorIdentityId,details:receipt}]};
 });
 const repo=createCrmRepository({tenantPool:f.pool,clock});
 const saved=await repo.createLead({...newLead,leadId:undefined});
 await assert.rejects(repo.createLead({...newLead,leadId:saved.leadId}),{code:PERSISTENCE_CODES.CONFLICT});
});

test('owner changes invalidate reviewed conversion and stage moves separately from commercial versions',async()=>{
 for(const [method,args,marker] of [
  ['convertLead',conversion,'lead:lock'],
  ['changeOpportunityStage',{tenantId,actorIdentityId,opportunityId,stageId:wonStageId,expectedVersion:1},'opportunity:lock']
 ]){
  for(const expectedOwnerVersion of [undefined,1]){
   const f=scriptedPool(sql=>{
    if(sql.includes('/*sales:writer*/'))return {rows:[{role:'admin'}]};
    if(sql.includes('/*'+marker+'*/'))return {rows:[{currency:'USD',version:1,owner_version:2,status:'open',stage_id:openStageId}]};
    return {rows:[]};
   });
   const repo=createCrmRepository({tenantPool:f.pool,clock});
   await assert.rejects(repo[method]({...args,expectedOwnerVersion}),{code:PERSISTENCE_CODES.CONFLICT});
   assert.match(f.calls.find(call=>call.sql.includes('/*'+marker+'*/')).sql,/JOIN crm_subjects .*FOR UPDATE/s);
   assert.equal(f.calls.at(-1).sql,'ROLLBACK');
  }
 }
});

test('Sales owner changes validate writer and new owner before mutation and take the gate before subject locks',async()=>{
 for(const subject_type of ['lead','opportunity']){
  for(const rejected of ['writer','owner']){
   const f=scriptedPool(sql=>{
    if(sql.includes('/*subject:get*/')||sql.includes('/*subject:lock*/'))return {rows:[{subject_type,version:1}]};
    if(sql.includes('/*sales:writer*/'))return {rows:[{role:rejected==='writer'?'viewer':'owner'}]};
    if(sql.includes('/*sales:owner*/'))return {rows:[{role:rejected==='owner'?'viewer':'staff'}]};
    if(sql.includes('/*membership:active*/'))return {rows:[{active:true}]};
    throw new Error('owner mutation should be denied');
   });
   const repo=createCrmRepository({tenantPool:f.pool,clock});
   await assert.rejects(repo.changeSubjectOwner({tenantId,actorIdentityId,subjectId:randomUUID(),newOwnerIdentityId:randomUUID(),expectedVersion:1}),{code:PERSISTENCE_CODES.ISOLATION});
   const writer=f.calls.findIndex(call=>call.sql.includes('/*sales:writer*/'));
   const lock=f.calls.findIndex(call=>call.sql.includes('/*subject:lock*/'));
   assert.ok(writer>=0&&(lock<0||writer<lock));
   assert.equal(f.calls.at(-1).sql,'ROLLBACK');
  }
 }
});

test('stage moves require the reviewed pipeline revision and reject legacy requests after an edit',async()=>{
 for(const expectedPipelineVersion of [undefined,1,2]){
  const f=scriptedPool(sql=>{
   if(sql.includes('/*sales:writer*/'))return {rows:[{role:'staff'}]};
   if(sql.includes('/*opportunity:lock*/'))return {rows:[{currency:'USD',version:3,owner_version:2,stage_id:openStageId,pipeline_id:pipelineId}]};
   if(sql.includes('/*pipeline-stage:get*/'))return {rows:[{...stageRows[1],pipeline_version:2}]};
   if(sql.includes('/*opportunity:stage*/'))return {rows:[{stage_id:wonStageId,version:4}]};
   if(sql.includes('/*stage-event:insert*/'))return {rowCount:1};
  });
  const repo=createCrmRepository({tenantPool:f.pool,clock});
  const request=repo.changeOpportunityStage({tenantId,actorIdentityId,opportunityId,stageId:wonStageId,expectedVersion:3,expectedOwnerVersion:2,expectedPipelineVersion});
  if(expectedPipelineVersion===2){
   const result=await request;
   assert.equal(result.ownerVersion,2);
   assert.equal(result.version,4);
  }else{
   await assert.rejects(request,{code:PERSISTENCE_CODES.CONFLICT});
   assert.equal(f.calls.some(call=>call.sql.includes('/*opportunity:stage*/')||call.sql.includes('/*stage-event:insert*/')),false);
  }
  assert.match(f.calls.find(call=>call.sql.includes('/*pipeline-stage:get*/')).sql,/p.version AS pipeline_version[\s\S]+FOR SHARE/);
 }
});

const namedPipeline={tenantId,actorIdentityId,actorRole:'admin',pipelineId,name:'Renewals',
  stages:stageRows.map(({stage_id:stageId,name,kind,position,probability})=>({stageId,name,kind,position,probability}))};
function pipelineFixture({role='owner',primary=true,existing=null,stages=stageRows,collision=false,failAudit=false}={}){
  const audits=[];
  const f=scriptedPool((sql,values)=>{
    if(sql.includes('/*sales:writer*/')){
      assert.match(sql,/state='enabled' FOR SHARE/);
      return {rows:role?[{role}]:[]};
    }
    if(sql.includes('/*pipeline:lock*/'))return {rows:[]};
    if(sql.includes('/*pipeline:default*/'))return {rows:primary?[{...pipelineRow,pipeline_id:randomUUID()}]:[]};
    if(sql.includes('/*pipeline:named*/')){
      assert.match(sql,/lower\(btrim\(name\)\)/i);
      return {rows:existing?[existing]:[]};
    }
    if(sql.includes('/*pipeline-stage:list*/'))return {rows:stages};
    if(sql.includes('/*pipeline:insert*/')){
      assert.equal(values[1],pipelineId);
      return {rows:[{...pipelineRow,is_default:false,name:values[2]}]};
    }
    if(sql.includes('/*pipeline-stage:insert*/')){
      assert.match(sql,/ON CONFLICT \(tenant_id,stage_id\) DO NOTHING/);
      return {rows:collision&&values[5]===2?[]:[stageRows[values[5]-1]]};
    }
  });
  const auditService={recordInTransaction:async(session,event)=>{
    assert.equal(f.calls.at(-1).sql.includes('/*pipeline-stage:insert*/'),true);
    if(failAudit)throw Error('audit unavailable');
    audits.push(event);
  }};
  const repo=createCrmRepository({tenantPool:f.pool,auditService,clock});
  return {...f,audits,repo};
}
test('named creation serializes with settings, audits once, and rolls back collisions or audit failure',async()=>{
  const f=pipelineFixture();
  const created=await f.repo.createPipeline(namedPipeline);
  assert.equal(created.created,true);
  assert.equal(created.isDefault,false);
  assert.deepEqual(created.stages.map(stage=>stage.stageId),[openStageId,wonStageId,lostStageId]);
  assert.equal(f.audits.length,1);
  assert.equal(f.audits[0].action,'sales.pipeline.created');
  assert.equal(f.audits[0].actorIdentityId,actorIdentityId);
  assert.equal(f.audits[0].targetId,pipelineId);
  assert.doesNotMatch(JSON.stringify(f.audits[0].details),/Renewals|Discovery/);
  assert.equal(f.calls.at(-1).sql,'COMMIT');
  for(const options of [{collision:true},{failAudit:true},{primary:false}]){
    const failed=pipelineFixture(options);
    await assert.rejects(failed.repo.createPipeline(namedPipeline),error=>options.failAudit?error.message==='audit unavailable':error.code===PERSISTENCE_CODES.CONFLICT);
    assert.equal(failed.calls.at(-1).sql,'ROLLBACK');
  }
});

test('named creation replays only the original actor and unchanged initial pipeline and stages',async()=>{
  const existing={...pipelineRow,name:'Renewals',is_default:false,creator_id:actorIdentityId};
  const f=pipelineFixture({existing});
  assert.equal((await f.repo.createPipeline(namedPipeline)).created,false);
  assert.equal(f.audits.length,0);
  assert.ok(f.calls.every(c=>!c.sql.includes('INSERT')));
  for(const patch of [{creator_id:randomUUID()},{creator_id:null},{version:2},{name:'RENEWALS'},{pipeline_id:randomUUID()},{is_default:true},{status:'retired'}]){
    const failed=pipelineFixture({existing:{...existing,...patch}});
    await assert.rejects(failed.repo.createPipeline(namedPipeline),{code:PERSISTENCE_CODES.CONFLICT});
  }
  const changed=stageRows.map((s,i)=>i===0?{...s,probability:30}:s);
  await assert.rejects(pipelineFixture({existing,stages:changed}).repo.createPipeline(namedPipeline),{code:PERSISTENCE_CODES.CONFLICT});
});
test('named creation rejects stale writers, missing audit and invalid setup before insertion',async()=>{
  for(const role of ['staff',null]){
    const f=pipelineFixture({role});
    await assert.rejects(f.repo.createPipeline(namedPipeline),{code:PERSISTENCE_CODES.ISOLATION});
    assert.equal(f.calls.at(-1).sql,'ROLLBACK');
  }
  const f=pipelineFixture();
  const service=createCrmService({repository:f.repo,moduleService:{authorize:async()=>({allowed:true})}});
  await assert.rejects(service.createPipeline({...namedPipeline,actorRole:'staff'}),{code:PERSISTENCE_CODES.ISOLATION});
  await assert.rejects(createCrmRepository({tenantPool:f.pool,clock}).createPipeline(namedPipeline),{code:PERSISTENCE_CODES.ISOLATION});
  const stages=namedPipeline.stages;
  for(const patch of [{pipelineId:undefined},{name:'bad\nname'},{stages:[{...stages[0],name:' won '},...stages.slice(1)]}]){
    await assert.rejects(f.repo.createPipeline({...namedPipeline,...patch}),{code:PERSISTENCE_CODES.INVALID});
  }
  assert.equal(f.calls.length,0);
});
test('lead and opportunity filtering precedes ordering and pagination and preserves unfiltered bindings',async()=>{
  const f=scriptedPool(()=>({rows:[]}));
  const repo=createCrmRepository({tenantPool:f.pool,clock});
  for(const list of [repo.listLeads,repo.listOpportunities]){
    await list(tenantId,{limit:7,offset:14,pipelineId});
    assert.match(f.calls.at(-1).sql,/AND pipeline_id=\$5 ORDER BY expected_close_date,\w+ LIMIT \$3 OFFSET \$4/);
    assert.deepEqual(f.calls.at(-1).values,[tenantId,null,7,14,pipelineId]);
    await list(tenantId);
    assert.deepEqual(f.calls.at(-1).values,[tenantId,null,50,0]);
    await assert.rejects(list(tenantId,{pipelineId:'invalid'}),{code:PERSISTENCE_CODES.INVALID});
  }
});

test('fresh leads check the locked pipeline revision while exact retries survive a later settings edit',async()=>{
 const stored={tenant_id:tenantId,lead_id:leadId,party_id:partyId,pipeline_id:pipelineId,stage_id:openStageId,source:'web',status:'new',owner_identity_id:null,expected_value_cents:'100',currency:'USD',probability:10,expected_close_date:'2028-02-29',version:1};
 let revision=2,receipt;
 const f=scriptedPool((sql,values)=>{
  if(sql.includes('/*sales:writer*/'))return {rows:[{role:'staff'}]};
  if(sql.includes('/*pipeline-stage:get*/')){
   assert.match(sql,/p.version AS pipeline_version.*FOR SHARE/s);
   return {rows:[{...stageRows[0],pipeline_version:revision}]};
  }
  if(sql.includes('/*lead:insert*/'))return {rows:receipt?[]:[stored]};
  if(sql.includes('/*party-event:insert*/')){
   receipt={actor_identity_id:values[5],details:JSON.parse(values[6])};
   return {rowCount:1};
  }
  if(sql.includes('/*lead:replay*/'))return {rows:receipt?[{...stored,close_day:stored.expected_close_date,...receipt}]:[]};
 });
 const repo=createCrmRepository({tenantPool:f.pool,clock});
 for(const expectedPipelineVersion of [null,0,-2,1.5,'2']){
  await assert.rejects(repo.createLead({...newLead,expectedPipelineVersion}),{code:PERSISTENCE_CODES.INVALID});
 }
 assert.equal(f.calls.length,0);
 await assert.rejects(repo.createLead({...newLead,expectedPipelineVersion:1}),{code:PERSISTENCE_CODES.CONFLICT});
 assert.equal(f.calls.some(c=>c.sql.includes('INSERT INTO')),false);
 const input={...newLead,expectedPipelineVersion:revision};
 const saved=await repo.createLead(input);
 revision++;
 const replay=await repo.createLead(input);
 assert.deepEqual(replay,saved);
 assert.equal(replay.created,false);
 for(const expectedPipelineVersion of [undefined,revision]){
  await assert.rejects(repo.createLead({...newLead,expectedPipelineVersion}),{code:PERSISTENCE_CODES.CONFLICT});
 }
 assert.equal(f.calls.filter(c=>c.sql.includes('/*party-event:insert*/')).length,1);
});

const qualifyLead={tenantId,leadId,actorIdentityId,actorRole:'staff',status:'qualified',expectedVersion:1,expectedOwnerVersion:2};
function qualificationFixture({status='new',revision=1,ownerVersion=2,role='staff',prior=null,failEvent=false,active=true}={}){
 const lead={tenant_id:tenantId,lead_id:leadId,party_id:partyId,pipeline_id:pipelineId,stage_id:openStageId,source:'web',status,
   owner_identity_id:null,owner_version:ownerVersion,expected_value_cents:'100',currency:'USD',probability:10,expected_close_date:'2028-02-29',version:revision};
 const events=[],authorized=[];
 const f=scriptedPool((sql,values)=>{
  if(sql.includes('/*sales:writer*/'))return {rows:role?[{role}]:[]};
  if(sql.includes('/*lead:lock*/')){
   assert.match(sql,/JOIN crm_subjects .*FOR UPDATE OF l,c/s);
   assert.deepEqual(values,[tenantId,leadId]);
   return {rows:[lead]};
  }
  if(sql.includes('/*pipeline-stage:get*/'))return {rows:active?[stageRows[0]]:[]};
  if(sql.includes('/*lead:status-replay*/')){
   assert.match(sql,/party_events.*lead.status_changed/s);
   assert.deepEqual(values.slice(0,3),[tenantId,partyId,leadId]);
   return {rows:prior?[prior]:[]};
  }
  if(sql.includes('/*lead:status*/')){
   assert.match(sql,/WHERE tenant_id=\$1 AND lead_id=\$2 AND version=\$5/);
   assert.equal(values[4],revision);
   return {rows:[{...lead,status:values[2],version:revision+1}]};
  }
  if(sql.includes('/*party-event:insert*/')){
   assert.equal(authorized.length,1);
   if(failEvent)throw Error('audit failed');
   events.push({actor_identity_id:values[5],details:JSON.parse(values[6])});
   assert.deepEqual(values.slice(2,5),['party',partyId,'lead.status_changed']);
   return {rowCount:1};
  }
 });
 const auditService={assertActor:async(session,tenant,actor)=>{assert.equal(tenant,tenantId);assert.equal(actor,actorIdentityId);authorized.push(actor);}};
 const repo=createCrmRepository({tenantPool:f.pool,auditService,clock});
 return {...f,repo,events};
}

test('lead qualification transitions are explicit, audited and increment the lead revision only',async()=>{
 const allowed={new:['working','qualified','disqualified'],working:['qualified','disqualified'],qualified:['working','disqualified'],disqualified:['working'],converted:[]};
 for(const [from,targets] of Object.entries(allowed)){
  for(const status of ['working','qualified','disqualified']){
   const f=qualificationFixture({status:from});
   const change=f.repo.changeLeadStatus({...qualifyLead,status});
   if(!targets.includes(status)){
    await assert.rejects(change,{code:PERSISTENCE_CODES.CONFLICT});
    assert.equal(f.calls.some(c=>c.sql.includes('UPDATE leads')),false);
    continue;
   }
   const saved=await change;
   assert.equal(saved.status,status);
   assert.equal(saved.version,2);
   assert.equal(saved.ownerVersion,2);
   assert.deepEqual(f.events,[{actor_identity_id:actorIdentityId,details:{leadId,previousStatus:from,status,previousVersion:1,version:2,ownerVersion:2}}]);
   assert.equal(f.calls.at(-1).sql,'COMMIT');
  }
 }
});

test('lead qualification retries require proof of the same actor, exact change and ownership',async()=>{
 const prior={actor_identity_id:actorIdentityId,details:{leadId,previousStatus:'new',status:'qualified',previousVersion:1,version:2,ownerVersion:2}};
 const options={status:'qualified',revision:2,prior};
 const f=qualificationFixture(options);
 const replay=await f.repo.changeLeadStatus(qualifyLead);
 assert.equal(replay.status,'qualified');
 assert.equal(replay.version,2);
 assert.equal(f.calls.some(c=>c.sql.includes('UPDATE leads')||c.sql.includes('INSERT INTO')),false);
 for(const patch of [{prior:null},{prior:{...prior,actor_identity_id:randomUUID()}},{ownerVersion:3},{revision:3},{status:'working'},
  {prior:{...prior,details:{...prior.details,ownerVersion:1}}},{prior:{...prior,details:{...prior.details,status:'working'}}}]){
  const failed=qualificationFixture({...options,...patch});
  await assert.rejects(failed.repo.changeLeadStatus(qualifyLead),{code:PERSISTENCE_CODES.CONFLICT});
  assert.equal(failed.calls.at(-1).sql,'ROLLBACK');
 }
});

test('lead qualification fails closed on writer, owner, reference, or audit failure',async()=>{
 for(const [options,code] of [[{role:'viewer'},PERSISTENCE_CODES.ISOLATION],[{role:null},PERSISTENCE_CODES.ISOLATION],
  [{ownerVersion:3},PERSISTENCE_CODES.CONFLICT],[{active:false},PERSISTENCE_CODES.NOT_FOUND]]){
  const f=qualificationFixture(options);
  await assert.rejects(f.repo.changeLeadStatus(qualifyLead),{code});
  assert.equal(f.calls.some(c=>c.sql.includes('UPDATE leads')),false);
 }
 const failed=qualificationFixture({failEvent:true});
 await assert.rejects(failed.repo.changeLeadStatus(qualifyLead),/audit failed/);
 assert.equal(failed.calls.at(-1).sql,'ROLLBACK');
 const f=qualificationFixture();
 const service=createCrmService({repository:f.repo,moduleService:{authorize:async request=>{
  assert.deepEqual(request,{tenantId,code:'sales',action:'write'});return {allowed:false};
 }}});
 await assert.rejects(service.changeLeadStatus(qualifyLead),{code:PERSISTENCE_CODES.ISOLATION});
 for(const patch of [{status:'converted'},{status:'new'},{expectedOwnerVersion:undefined},{expectedVersion:0}]){
  await assert.rejects(f.repo.changeLeadStatus({...qualifyLead,...patch}),{code:PERSISTENCE_CODES.INVALID});
 }
 assert.equal(f.calls.length,0);
});
