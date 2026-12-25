import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createMarketingProvider} from '../server/production/providers/marketingProvider.js';
import {createMarketingService} from '../server/production/marketingService.js';
import {PERSISTENCE_CODES,persistenceFail} from '../server/persistence/contract.js';

const tenantId=randomUUID(),identityId=randomUUID();
const modules={
  async authorize({code,action}){
    if(!['core','marketing'].includes(code))return {allowed:false,state:'disabled',code,action};
    return {allowed:true,state:'enabled',code,action};
  }
};
function repositoryFixture(){
  const calls=[],base={audienceId:randomUUID(),templateId:randomUUID(),campaignId:randomUUID(),recipientId:randomUUID(),executionId:randomUUID()};
  const repository={
    calls,base,
    async overview(){calls.push(['overview']);return {audiences:[],templates:[],campaigns:[],suppressions:[]};},
    async previewAudience(input){calls.push(['previewAudience',input]);return {audience:{audienceId:base.audienceId,version:1,name:'Current donors'},matchedCount:2,eligibleCount:1,excludedCount:1,reasonCounts:{'No current consent':1},recipients:[{recipientId:base.recipientId,partyId:randomUUID(),partyVersion:1,address:'donor@example.test',addressVersion:1}]};},
    async prepareCampaign(input){calls.push(['prepareCampaign',input]);return {campaign:{campaignId:base.campaignId,status:'prepared',version:2},recipientCount:1};},
    async getCampaign(){calls.push(['getCampaign']);return {campaign:{campaignId:base.campaignId,status:'prepared',version:2},recipients:[],executions:[]};},
    async recordProviderDisabledExecution(input){calls.push(['recordProviderDisabledExecution',input]);return {execution:{executionId:base.executionId,status:'provider_disabled',deliveryClaimed:false,externalEffect:'NONE'},campaign:{campaignId:base.campaignId,status:'prepared',version:2}};},
    async reserveExecution(input){calls.push(['reserveExecution',input]);return {execution:{executionId:base.executionId,status:'executing',version:1},campaign:{campaignId:base.campaignId,status:'prepared',version:2},recipients:[{recipientId:base.recipientId,address:'donor@example.test'}]};},
    async finalizeExecution(input){calls.push(['finalizeExecution',input]);return {execution:{executionId:base.executionId,status:'test_handoff_recorded',deliveryClaimed:false,externalEffect:'NONE'},deliveries:[{recipientId:base.recipientId,status:'not_delivered'}]};},
    async failExecution(input){calls.push(['failExecution',input]);return {execution:{executionId:base.executionId,status:'failed',deliveryClaimed:false}};},
    async linkAttribution(input){calls.push(['linkAttribution',input]);return {attribution:{attributionId:randomUUID(),status:'linked',version:1}};}
  };
  return {repository,calls,base};
}
const giftReader={getGift:async()=>({giftId:randomUUID(),status:'posted',giftType:'cash',amountCents:2500,currency:'USD'})};
const serviceWith=(repository,provider,reader=giftReader)=>createMarketingService({repository,moduleService:modules,provider,giftReader:reader});

test('provider-disabled execution is truthful and makes zero calls',async()=>{
  let calls=0;
  const provider=createMarketingProvider({mode:'Disabled',transport:async()=>{calls++;}});
  assert.deepEqual(provider.status(),{configured:false,mode:'Disabled',provider:'none',canExecute:false,externalEffect:'NONE',deliveryClaimed:false,reason:'Marketing provider is not configured; no message can be sent.'});
  const {repository,calls:repoCalls,base}=repositoryFixture(),service=serviceWith(repository,provider);
  const result=await service.executeCampaign({tenantId,actorIdentityId:identityId,actorRole:'admin',campaignId:base.campaignId,expectedVersion:2,idempotencyKey:'exec-1',reason:'Board-approved send',confirmed:true});
  assert.equal(calls,0);
  assert.equal(result.execution.status,'provider_disabled');
  assert.equal(result.execution.deliveryClaimed,false);
  assert.equal(repoCalls.at(-1)[0],'recordProviderDisabledExecution');
});

test('TEST_ONLY performs only a recorded handoff and never claims delivery',async()=>{
  const handoffs=[];let executions=0;
  const provider=createMarketingProvider({mode:'TEST_ONLY',transport:async input=>{handoffs.push(input);return {handoffId:`test-${input.executionId}`};}});
  assert.equal(provider.status().configured,true);
  assert.equal(provider.status().deliveryClaimed,false);
  const {repository,base}=repositoryFixture(),service=serviceWith(repository,provider);
  const result=await service.executeCampaign({tenantId,actorIdentityId:identityId,actorRole:'admin',campaignId:base.campaignId,expectedVersion:2,idempotencyKey:'exec-test',reason:'Explicit TEST_ONLY review',confirmed:true});
  assert.equal(handoffs.length,1);
  assert.equal(result.execution.status,'test_handoff_recorded');
  assert.equal(result.execution.deliveryClaimed,false);
  assert.equal(result.execution.externalEffect,'NONE');
  assert.equal(result.deliveries[0].status,'not_delivered');
  assert.ok(++executions===1);
});

test('service enforces core and marketing gates, roles and reviewed execution input',async()=>{
  const {repository,base}=repositoryFixture(),denied={async authorize(){return {allowed:false,state:'disabled'};}},blocked=createMarketingService({repository,moduleService:denied,provider:createMarketingProvider(),giftReader});
  await assert.rejects(()=>blocked.overview({tenantId,actorRole:'viewer',actorIdentityId:identityId}),/capability/i);
  const service=serviceWith(repository,createMarketingProvider());
  for(const role of ['viewer','helper']){
    await assert.rejects(()=>service.createAudience({tenantId,actorRole:role,actorIdentityId:identityId,name:'No',criteria:{}}),/role|author/i);
  }
  await assert.rejects(()=>service.executeCampaign({tenantId,actorRole:'staff',actorIdentityId:identityId,campaignId:base.campaignId,expectedVersion:2,idempotencyKey:'x',reason:'send',confirmed:true}),/role|administrator|author/i);
  await assert.rejects(()=>service.executeCampaign({tenantId,actorRole:'admin',actorIdentityId:identityId,campaignId:base.campaignId,expectedVersion:2,idempotencyKey:'x',reason:'send',confirmed:false}),/confirm/i);
});

test('attribution reads an existing posted gift and never creates revenue',async()=>{
  const {repository,calls,base}=repositoryFixture(),reader={getGift:async input=>{assert.equal(input.giftId,'gift-1');return {giftId:'gift-1',status:'posted',giftType:'cash',amountCents:2500,currency:'USD'};}},service=serviceWith(repository,createMarketingProvider(),reader);
  const result=await service.linkAttribution({tenantId,actorRole:'staff',actorIdentityId:identityId,campaignId:base.campaignId,recipientId:base.recipientId,giftId:'gift-1',reason:'Reviewed response attribution'});
  assert.equal(result.attribution.status,'linked');
  assert.equal(calls.at(-1)[0],'linkAttribution');
  assert.equal(calls.at(-1)[1].gift.amountCents,2500);
});
