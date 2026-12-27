import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createCrmRepository} from '../server/production/crmService.js';

const tenantId=randomUUID(),actorIdentityId=randomUUID(),leadId=randomUUID(),opportunityId=randomUUID();
const partyId=randomUUID(),pipelineId=randomUUID(),stageId=randomUUID(),nextStage=randomUUID();
const terms={tenantId,actorIdentityId,leadId,partyId,pipelineId,stageId,source:'Direct',
 expectedValueCents:1001,probability:35,expectedCloseDate:'2027-07-05'};
const review={tenantId,actorIdentityId,leadId,expectedVersion:1,expectedOwnerVersion:1};
const conversion={...review,opportunityId,name:'Renewal',probability:35,expectedCloseDate:terms.expectedCloseDate};
const move={...review,opportunityId,stageId:nextStage};

function fixture(currency,currencyScale){
 const stored={tenant_id:tenantId,lead_id:leadId,party_id:partyId,pipeline_id:pipelineId,stage_id:stageId,
  source:terms.source,status:'new',owner_identity_id:null,expected_value_cents:'1001',currency,currency_scale:currencyScale,
  probability:35,expected_close_date:terms.expectedCloseDate,close_day:terms.expectedCloseDate,owner_version:1,version:1};
 const deal={...stored,opportunity_id:opportunityId,amount_cents:'1001',name:conversion.name,status:'open'};
 const events=[];
 const query=async(sql,args)=>{
  if(sql.includes('/*party:unmerged*/'))return {rows:[],rowCount:0};
  if(sql.includes('/*party:group*/'))return {rows:[{party_id:args[1],survivor_id:args[1],party_type:'person'}],rowCount:1};
  const one=row=>({rows:[row],rowCount:1});
  if(sql.includes('/*sales:writer*/'))return one({role:'staff'});
  if(sql.includes('/*pipeline-stage:get*/'))return one({pipeline_id:pipelineId,kind:'open',pipeline_version:1,probability:35});
  if(sql.includes('/*lead:insert*/')){
   assert.match(sql,/currency_scale.*RETURNING .*currency_scale/s);
   assert.equal(args.at(-1),currencyScale);
   return events.length?{rows:[]}:one(stored);
  }
  if(sql.includes('/*lead:replay*/'))return one({...stored,actor_identity_id:actorIdentityId,details:events[0]});
  if(sql.includes('/*lead:lock*/')||sql.includes('/*lead:list*/')){
   assert.match(sql,/currency_scale/);
   return one(stored);
  }
  if(sql.includes('/*lead:status*/'))return one({...stored,status:args[2],version:2});
  if(sql.includes('/*opportunity:insert*/')){
   assert.match(sql,/currency_scale.*RETURNING .*currency_scale/s);
   assert.equal(args[7],1001);
   assert.equal(args.at(-1),currencyScale);
   return one(deal);
  }
  if(sql.includes('/*lead:convert*/')){
   assert.match(sql,/RETURNING .*currency_scale/);
   Object.assign(stored,{converted_opportunity_id:opportunityId,status:'converted',version:2});
   return one(stored);
  }
  if(sql.includes('/*opportunity:replay*/'))return one({...deal,actor_identity_id:actorIdentityId,details:events.at(-1)});
  if(sql.includes('/*opportunity:lock*/')||sql.includes('/*opportunity:list*/')){
   assert.match(sql,/currency_scale/);
   return one(deal);
  }
  if(sql.includes('/*opportunity:stage*/')){
   assert.match(sql,/RETURNING .*currency_scale/);
   return one({...deal,stage_id:nextStage,version:2});
  }
  if(sql.includes('/*party-event:insert*/'))events.push(JSON.parse(args[6]));
  else if(sql.includes('/*stage-event:insert*/'))events.push(JSON.parse(args[8]));
  else if(!sql.includes('/*subject:register*/'))assert.fail(sql);
  return one({});
 };
 const run=(id,fn)=>fn({query});
 const repo=createCrmRepository({tenantPool:{withTransaction:run,withTenantSession:run},auditService:{assertActor:async()=>{}}});
 return {repo,stored,deal,events};
}

for(const [currency,currencyScale] of [['JPY',0],['KWD',3]]){
 test(currency+' keeps exact minor units and scale through lead and opportunity receipts, replays and lists',async()=>{
  const {repo,stored,deal}=fixture(currency,currencyScale);
  const input={...terms,currency,currencyScale};
  const original=await repo.createLead(input);
  assert.equal(original.expectedValueCents,1001);
  assert.equal(original.currencyScale,currencyScale);
  assert.deepEqual(await repo.createLead(input),original);
  const qualified=await repo.changeLeadStatus({...review,status:'qualified',currencyScale});
  assert.equal(qualified.currencyScale,currencyScale);
  const body={...conversion,currency,currencyScale};
  const result=await repo.convertLead(body);
  assert.equal(result.lead.currencyScale,currencyScale);
  assert.equal(result.opportunity.currencyScale,currencyScale);
  assert.equal(result.opportunity.amountCents,1001);
  assert.deepEqual(await repo.convertLead(body),result);
  deal.owner_version=3;stored.owner_version=4;
  const moved=await repo.changeOpportunityStage({...move,expectedOwnerVersion:3,currencyScale});
  assert.deepEqual([moved.ownerVersion,moved.currencyScale],[3,currencyScale]);
  const [lead]=await repo.listLeads(tenantId),[opportunity]=await repo.listOpportunities(tenantId);
  assert.deepEqual([lead.ownerVersion,lead.currencyScale,opportunity.ownerVersion,opportunity.currencyScale],[4,currencyScale,3,currencyScale]);
 });

 test(currency+' refuses missing, mismatched and unmarked currency scales before writes',async()=>{
  for(const [saved,requested] of [[currencyScale,undefined],[currencyScale,currencyScale===0?3:0],[null,currencyScale],[null,undefined]]){
   const {repo,events}=fixture(currency,saved);
   await assert.rejects(repo.changeLeadStatus({...review,status:'working',currencyScale:requested}),{status:400});
   await assert.rejects(repo.convertLead({...conversion,currencyScale:requested}),{status:400});
   await assert.rejects(repo.changeOpportunityStage({...move,currencyScale:requested}),{status:400});
   assert.deepEqual(events,[]);
  }
 });
}
