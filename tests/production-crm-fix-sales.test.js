import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createCrmRepository} from '../server/production/crmService.js';
import {PERSISTENCE_CODES} from '../server/persistence/index.js';

const now='2026-11-11T23:00:00.000Z';
const clock=()=>new Date(now);
const tenantId=randomUUID();
const [partyId,pipelineId,openStageId,laterOpenStageId,wonStageId,leadId,opportunityId,actor,ownerId]=Array.from({length:9},()=>randomUUID());

function scriptedPool(responder){
  const calls=[];
  const session={async query(sql,values=[]){
    const text=String(sql).trim();
    calls.push({sql:text,values});
    if(['BEGIN','COMMIT','ROLLBACK'].includes(text))return {rows:[],rowCount:0};
    if(text.includes('/*sales:writer*/')||text.includes('/*sales:owner*/'))return {rows:[{role:'staff'}],rowCount:1};
    if(text.includes('/*subject:register*/'))return {rows:[{}],rowCount:1};
    const response=responder(text,values,calls);
    if(!response)throw new Error(`Unexpected query: ${text}`);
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

const stage=(stageId,kind,probability)=>({tenant_id:tenantId,stage_id:stageId,pipeline_id:pipelineId,pipeline_version:1,name:kind,kind,position:1,probability,version:1,created_at:now,updated_at:now});
const stages=new Map([[openStageId,stage(openStageId,'open',10)],[laterOpenStageId,stage(laterOpenStageId,'open',30)],[wonStageId,stage(wonStageId,'won',100)]]);
const opportunityRow=(changes={})=>({tenant_id:tenantId,opportunity_id:opportunityId,party_id:partyId,pipeline_id:pipelineId,stage_id:openStageId,lead_id:null,name:'Ada expansion',amount_cents:12500,currency:'USD',probability:55,expected_close_date:'2026-12-31',status:'open',owner_identity_id:null,version:2,created_at:now,updated_at:now,...changes});

function stageFixture(currency='USD'){
  return scriptedPool((sql,values)=>{
    if(sql.includes('/*pipeline-stage:get*/'))return {rows:[stages.get(values[1])],rowCount:1};
    if(sql.includes('/*opportunity:lock*/'))return {rows:[{currency,owner_version:1,tenant_id:tenantId,opportunity_id:opportunityId,pipeline_id:pipelineId,stage_id:openStageId,status:'open',version:1}],rowCount:1};
    if(sql.includes('/*opportunity:stage*/'))return {rows:[opportunityRow({stage_id:values[2],status:values[3]})],rowCount:1};
    return {rows:[],rowCount:1};
  });
}

test('stage change to the opportunity current stage is refused without a write or false history',async()=>{
  const f=stageFixture();
  await assert.rejects(()=>createCrmRepository({tenantPool:f.pool,clock}).changeOpportunityStage({tenantId,opportunityId,stageId:openStageId,expectedVersion:1}),error=>{
    assert.equal(error.code,PERSISTENCE_CODES.INVALID);
    assert.match(error.message,/already/i);
    return true;
  });
  assert.equal(f.calls.some(call=>call.sql.includes('/*opportunity:stage*/')),false);
  assert.equal(f.calls.some(call=>call.sql.includes('/*stage-event:insert*/')),false);
  assert.equal(f.calls.at(-1).sql,'ROLLBACK');
});

test('a stage change rejects unsupported stored currencies before writing the opportunity or its history',async()=>{
  for(const code of ['JPY','KWD','ZZZ']){
    const f=stageFixture(code);
    const repository=createCrmRepository({tenantPool:f.pool,clock});
    await assert.rejects(repository.changeOpportunityStage({tenantId,opportunityId,stageId:wonStageId,expectedVersion:1,actorIdentityId:actor}),
      error=>error.code===PERSISTENCE_CODES.INVALID&&/currency/i.test(error.message));
    assert.match(f.calls.find(call=>call.sql.includes('/*opportunity:lock*/')).sql,/o\.currency[\s\S]*FOR UPDATE OF o,c/);
    assert.equal(f.calls.some(call=>/UPDATE opportunities|INSERT INTO opportunity_stage_events/.test(call.sql)),false);
    assert.equal(f.calls.at(-1).sql,'ROLLBACK');
  }
});

test('stage change copies the stage probability and history records status and probability',async()=>{
  const f=stageFixture();
  await createCrmRepository({tenantPool:f.pool,clock}).changeOpportunityStage({tenantId,opportunityId,stageId:laterOpenStageId,expectedVersion:1,actorIdentityId:actor});
  const update=f.calls.find(call=>call.sql.includes('/*opportunity:stage*/'));
  assert.match(update.sql.split('WHERE')[0],/probability=\$5/);
  assert.match(update.sql,/version=version\+1/);
  assert.deepEqual(update.values,[tenantId,opportunityId,laterOpenStageId,'open',stages.get(laterOpenStageId).probability,now]);
  const event=f.calls.find(call=>call.sql.includes('/*stage-event:insert*/'));
  assert.deepEqual(JSON.parse(event.values[8]),{status:'open',probability:stages.get(laterOpenStageId).probability});
});

function convertFixture(lead){
  return scriptedPool((sql,values)=>{
    if(sql.includes('/*pipeline-stage:get*/'))return {rows:[stages.get(openStageId)],rowCount:1};
    if(sql.includes('/*lead:lock*/'))return {rows:[{owner_version:1,tenant_id:tenantId,lead_id:leadId,party_id:partyId,pipeline_id:pipelineId,stage_id:openStageId,status:'new',owner_identity_id:ownerId,version:1,...lead}],rowCount:1};
    if(sql.includes('/*opportunity:insert*/'))return {rows:[opportunityRow({amount_cents:values[7],currency:values[8],lead_id:leadId,version:1})],rowCount:1};
    if(sql.includes('/*lead:convert*/'))return {rows:[{tenant_id:tenantId,lead_id:leadId,party_id:partyId,pipeline_id:pipelineId,stage_id:openStageId,status:'converted',version:2,...lead}],rowCount:1};
    return {rows:[],rowCount:1};
  });
}
const convertInput={tenantId,leadId,opportunityId,expectedVersion:1,name:'Ada expansion',probability:10,expectedCloseDate:'2026-12-31',actorIdentityId:actor};

test('convertLead gives the opportunity the lead currency and defaults the amount to the lead expected value',async()=>{
  const f=convertFixture({currency:'EUR',expected_value_cents:'98700'});
  const result=await createCrmRepository({tenantPool:f.pool,clock}).convertLead(convertInput);
  const insert=f.calls.find(call=>call.sql.includes('/*opportunity:insert*/'));
  assert.equal(insert.values[7],98700);
  assert.equal(insert.values[8],'EUR');
  assert.equal(result.opportunity.currency,'EUR');
  const event=f.calls.find(call=>call.sql.includes('/*stage-event:insert*/'));
  const details=JSON.parse(event.values[8]);
  assert.deepEqual(Object.keys(details),['leadId','requestSha256']);
  assert.equal(details.leadId,leadId);
  assert.match(details.requestSha256,/^[a-f0-9]{64}$/);
  assert.match(f.calls.find(call=>call.sql.includes('/*lead:lock*/')).sql,/expected_value_cents,currency/);
});

test('convertLead honors an explicit amount, accepts a matching currency and refuses a different one',async()=>{
  const ok=convertFixture({currency:'EUR',expected_value_cents:98700});
  await createCrmRepository({tenantPool:ok.pool,clock}).convertLead({...convertInput,amountCents:500,currency:'eur'});
  const insert=ok.calls.find(call=>call.sql.includes('/*opportunity:insert*/'));
  assert.deepEqual([insert.values[7],insert.values[8]],[500,'EUR']);
  const bad=convertFixture({currency:'EUR',expected_value_cents:98700});
  await assert.rejects(()=>createCrmRepository({tenantPool:bad.pool,clock}).convertLead({...convertInput,currency:'USD'}),error=>{
    assert.equal(error.code,PERSISTENCE_CODES.INVALID);
    assert.match(error.message,/currency/i);
    return true;
  });
  assert.equal(bad.calls.some(call=>call.sql.includes('/*opportunity:insert*/')),false);
  assert.equal(bad.calls.at(-1).sql,'ROLLBACK');
});

test('owner changes sync the sales row owner without bumping its optimistic version',async()=>{
  for(const subjectType of ['lead','opportunity']){
    const subjectId=randomUUID();
    const f=scriptedPool(sql=>{
      if(sql.includes('/*subject:get*/')||sql.includes('/*subject:lock*/'))return {rows:[{tenant_id:tenantId,subject_id:subjectId,subject_type:subjectType,owner_identity_id:null,version:1}],rowCount:1};
      if(sql.includes('/*membership:active*/'))return {rows:[{active:true}],rowCount:1};
      if(sql.includes('/*subject:owner-update*/'))return {rows:[{tenant_id:tenantId,subject_id:subjectId,subject_type:subjectType,owner_identity_id:ownerId,version:2}],rowCount:1};
      return {rows:[],rowCount:1};
    });
    await createCrmRepository({tenantPool:f.pool,clock}).changeSubjectOwner({tenantId,subjectId,newOwnerIdentityId:ownerId,expectedVersion:1,actorIdentityId:actor});
    const sync=f.calls.find(call=>call.sql.includes(`/*${subjectType}:owner-sync*/`));
    assert.match(sync.sql,/SET owner_identity_id=\$3/);
    assert.doesNotMatch(sync.sql,/version\s*=\s*version\s*\+\s*1/,subjectType);
    assert.match(f.calls.find(call=>call.sql.includes('/*subject:owner-update*/')).sql,/version=version\+1[\s\S]*AND version=\$5/);
  }
});

test('default pipeline setup reports created vs pre-existing without changing the returned body',async()=>{
  const pipelineRow={tenant_id:tenantId,pipeline_id:pipelineId,name:'Default',is_default:true,status:'active',version:1,created_at:now,updated_at:now};
  const input={tenantId,pipelineId,name:'Default',stages:[
    {stageId:openStageId,name:'Discovery',kind:'open',position:1,probability:10},
    {stageId:wonStageId,name:'Won',kind:'won',position:2,probability:100},
    {stageId:randomUUID(),name:'Lost',kind:'lost',position:3,probability:0}
  ]};
  const run=existing=>createCrmRepository({tenantPool:scriptedPool(sql=>{
    if(sql.includes('/*pipeline:default*/'))return existing?{rows:[pipelineRow],rowCount:1}:{rows:[],rowCount:0};
    if(sql.includes('/*pipeline:insert*/'))return {rows:[pipelineRow],rowCount:1};
    if(sql.includes('/*pipeline-stage:insert*/'))return {rows:[stages.get(openStageId)],rowCount:1};
    return {rows:[],rowCount:0};
  }).pool,clock}).ensureDefaultPipeline(input);
  const created=await run(false),existing=await run(true);
  assert.equal(created.created,true);
  assert.equal(existing.created,false);
  assert.equal('created' in JSON.parse(JSON.stringify(existing)),false);
  assert.equal(Object.keys(existing).includes('created'),false);
});
