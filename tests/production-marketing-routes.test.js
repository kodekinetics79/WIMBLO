import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {installMarketingRoutes} from '../server/production/marketingRoutes.js';
import {requireModule} from '../server/production/moduleService.js';

const tenantId=randomUUID(),identityId=randomUUID(),audienceId=randomUUID(),templateId=randomUUID(),campaignId=randomUUID();
const pass=(req,res,next)=>next(),refuse=(req,res)=>res.status(403).json({error:'refused',code:'MIDDLEWARE_REFUSED'});
const session=role=>(req,res,next)=>{req.productionSession={tenantId,identityId,membership:{role}};req.auditSession=req.productionSession;next();};
const modules=(state='enabled')=>({authorize:async({code,action})=>({allowed:state==='enabled'||(['suspended','retiring'].includes(state)&&action==='read'),state,code,action})});
const service=()=>{
  const calls=[],methods=['overview','previewAudience','createAudience','updateAudience','createTemplate','reviseTemplate','recordConsent','recordSuppression','createCampaign','prepareCampaign','getCampaign','executeCampaign','linkAttribution','providerStatus','recordProviderEvent'];
  return {calls,value:Object.fromEntries(methods.map(name=>[name,async input=>{calls.push([name,input]);return name==='executeCampaign'?{execution:{status:'provider_disabled',deliveryClaimed:false}}:{name};}]))};
};
function build({role='admin',csrf=pass,recent=pass,state='enabled',svc=service().value}={}){
  const app=express();app.locals.moduleService=modules(state);app.use(express.json({limit:'64kb'}));installMarketingRoutes(app,{marketingService:svc,requireTenantSession:session(role),requireCsrf:csrf,requireRecentAuthentication:recent,requireModule});app.use((error,req,res,next)=>{if(res.headersSent)return next(error);res.status(error.status||(error.code==='PERSISTENCE_INVALID'?400:500)).json({error:error.message,code:error.code});});return app;
}
async function request(app,path,{method='GET',body,headers={}}={}){
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');
  try{const response=await fetch(`http://127.0.0.1:${server.address().port}/api/marketing${path}`,{method,headers:{'Content-Type':'application/json',...headers},body:body===undefined?undefined:JSON.stringify(body)});const text=await response.text();return {status:response.status,json:text?JSON.parse(text):null};}
  finally{await new Promise(resolve=>server.close(resolve));}
}

test('Marketing routes refuse disabled packs, writes without CSRF/recent auth, and roles below the matrix',async()=>{
  const disabled=service();
  assert.equal((await request(build({svc:disabled.value,state:'disabled'}),'/')).json.code,'MODULE_UNAVAILABLE');
  assert.equal(disabled.calls.length,0);
  const svc=service();
  assert.equal((await request(build({svc:svc.value,csrf:refuse}),'/audiences',{method:'POST',body:{name:'Audience',criteria:{}}})).status,403);
  assert.equal((await request(build({svc:svc.value,recent:refuse}),'/audiences',{method:'POST',body:{name:'Audience',criteria:{}}})).status,403);
  assert.equal((await request(build({svc:svc.value,role:'viewer'}),'/audiences',{method:'POST',body:{name:'Audience',criteria:{}}})).status,403);
  assert.equal((await request(build({svc:svc.value,role:'staff'}),`/campaigns/${campaignId}/execute`,{method:'POST',body:{expectedVersion:2,idempotencyKey:'x',reason:'send',confirmed:true}})).status,403);
  assert.equal(svc.calls.length,0);
});

test('Marketing routes validate bodies and derive tenant, actor and audit context from the session',async()=>{
  const svc=service(),app=build({svc:svc.value,role:'staff'});
  for(const body of [{name:'Audience',criteria:{},tenantId:randomUUID()},{name:'',criteria:{}},{name:'Audience',criteria:{partyType:'robot'}}])assert.equal((await request(app,'/audiences',{method:'POST',body})).status,400);
  const created=await request(app,'/audiences',{method:'POST',body:{name:'Current families',criteria:{partyStatus:'active',partyType:'person'}}});
  assert.equal(created.status,201);
  const [name,input]=svc.calls.at(-1);assert.equal(name,'createAudience');assert.equal(input.tenantId,tenantId);assert.equal(input.actorIdentityId,identityId);assert.equal(input.actorRole,'staff');assert.equal(input.auditSession.identityId,identityId);
});

test('execution needs an Idempotency-Key and explicit reviewed confirmation',async()=>{
  const svc=service(),app=build({svc:svc.value,role:'admin'});
  assert.equal((await request(app,`/campaigns/${campaignId}/execute`,{method:'POST',body:{expectedVersion:2,idempotencyKey:'x',reason:'send',confirmed:true}})).status,400);
  assert.equal((await request(app,`/campaigns/${campaignId}/execute`,{method:'POST',headers:{'Idempotency-Key':'exec-1'},body:{expectedVersion:2,idempotencyKey:'body-key',reason:'send',confirmed:true}})).status,400);
  const result=await request(app,`/campaigns/${campaignId}/execute`,{method:'POST',headers:{'Idempotency-Key':'exec-1'},body:{expectedVersion:2,reason:'Board-approved send',confirmed:true}});
  assert.equal(result.status,200);assert.equal(result.json.execution.deliveryClaimed,false);
  assert.equal(svc.calls.at(-1)[1].idempotencyKey,'exec-1');
});

test('the route surface includes audiences, templates, consent, suppressions, campaigns, provider status/events and attribution',async()=>{
  const svc=service(),app=build({svc:svc.value,role:'admin'});
  const cases=[
    ['GET','/'],['GET',`/audiences/${audienceId}/preview`],['POST','/templates',{name:'Appeal',channel:'Email',purpose:'Marketing',subject:'Hello',bodyText:'Hi {{display_name}}'}],
    ['POST','/consent',{partyId:randomUUID(),channel:'Email',purpose:'Marketing',address:'donor@example.test',status:'granted',source:'Web form',basis:'Explicit opt-in'}],
    ['POST','/suppressions',{partyId:null,channel:'Email',purpose:'All',address:'stop@example.test',reason:'Unsubscribed'}],
    ['POST','/campaigns',{name:'Appeal',audienceId,audienceVersion:1,templateId,templateRevision:1,channel:'Email',purpose:'Marketing'}],
    ['POST',`/campaigns/${campaignId}/prepare`,{expectedVersion:1}],['GET',`/campaigns/${campaignId}`],['GET','/provider'],
    ['POST','/provider/events',{provider:'test-provider',providerEventId:'evt-1',eventType:'bounced',occurredAt:'2026-12-18T12:00:00.000Z',bodyDigest:'a'.repeat(64),verified:true}],
    ['POST','/attributions',{campaignId,recipientId:randomUUID(),giftId:randomUUID(),reason:'Reviewed campaign response'}]
  ];
  for(const [method,path,body] of cases){const response=await request(app,path,{method,body,headers:method==='POST'?{'Idempotency-Key':'route-key'}:{}});assert.ok([200,201].includes(response.status),`${method} ${path}: ${response.status} ${JSON.stringify(response.json)}`);}
});
