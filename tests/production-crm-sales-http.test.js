import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {installCrmRoutes} from '../server/production/crmRoutes.js';
import {PersistenceError,PERSISTENCE_CODES} from '../server/persistence/index.js';

const tenantId=randomUUID();
const pass=(req,res,next)=>next();
const refuse=(req,res)=>res.status(403).json({error:'refused',code:'MIDDLEWARE_REFUSED'});
const session=(role='staff',identityId=randomUUID())=>(req,res,next)=>{req.productionSession={tenantId,identityId,membership:{role}};next();};

function buildApp(service,{csrf=pass,recent=pass,actor='staff',identityId=randomUUID()}={}){
  const app=express();
  app.use(express.json({limit:'32kb',strict:true,type:'application/json'}));
  installCrmRoutes(app,{crmService:service,requireTenantSession:session(actor,identityId),requireCsrf:csrf,requireRecentAuthentication:recent});
  app.use((error,req,res,next)=>{
    if(res.headersSent)return next(error);
    const status=error.status||500;
    const safe=status>=500?{error:'Internal service error.',code:'INTERNAL_ERROR'}:{error:'Request was refused.',code:'REQUEST_REFUSED'};
    res.status(status).json(safe);
  });
  return app;
}

async function request(app,path,{method='GET',body,headers={}}={}){
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  try{
    return await fetch(`http://127.0.0.1:${server.address().port}${path}`,{method,headers:{'Content-Type':'application/json',...headers},body:body===undefined?undefined:JSON.stringify(body)});
  }finally{
    await new Promise(resolve=>server.close(resolve));
  }
}

test('staff can set up the default pipeline, create a lead, convert it and change stage',async()=>{
  const calls=[];
  const actorIdentityId=randomUUID();
  const service={
    ensureDefaultPipeline:async input=>{calls.push(['ensureDefaultPipeline',input]);return {pipelineId:randomUUID(),isDefault:true,stages:[]};},
    createLead:async input=>{calls.push(['createLead',input]);return {leadId:randomUUID(),status:'new'};},
    convertLead:async input=>{calls.push(['convertLead',input]);return {lead:{status:'converted'},opportunity:{opportunityId:randomUUID(),status:'open'}};},
    changeOpportunityStage:async input=>{calls.push(['changeOpportunityStage',input]);return {opportunityId:randomUUID(),status:'won'};},
    listPipelines:async()=>[],
    listLeads:async()=>[],
    listOpportunities:async()=>[]
  };
  const app=buildApp(service,{identityId:actorIdentityId});
  const stages=[
    {stageId:randomUUID(),name:'Discovery',kind:'open',position:1,probability:10},
    {stageId:randomUUID(),name:'Won',kind:'won',position:2,probability:100},
    {stageId:randomUUID(),name:'Lost',kind:'lost',position:3,probability:0}
  ];
  const pipeline=await request(app,'/api/crm/pipelines/default',{method:'POST',body:{name:'Default Sales Pipeline',stages}});
  const lead=await request(app,'/api/crm/leads',{method:'POST',body:{partyId:randomUUID(),pipelineId:randomUUID(),stageId:randomUUID(),source:'web',expectedValueCents:12500,currency:'USD',probability:10,expectedCloseDate:'2026-12-31'}});
  const convert=await request(app,`/api/crm/leads/${randomUUID()}/convert`,{method:'POST',body:{expectedVersion:1,name:'Expansion',amountCents:12500,currency:'USD',probability:10,expectedCloseDate:'2026-12-31'}});
  const stage=await request(app,`/api/crm/opportunities/${randomUUID()}/stage`,{method:'POST',body:{stageId:randomUUID(),expectedVersion:1}});
  assert.equal(pipeline.status,201);
  assert.equal(lead.status,201);
  assert.equal(convert.status,201);
  assert.equal(stage.status,200);
  for(const [,input] of calls){
    assert.equal(input.tenantId,tenantId);
    assert.equal(input.actorRole,'staff');
    assert.equal(input.actorIdentityId,actorIdentityId);
  }
});

test('all sales reads carry tenant and viewer context and return board facts',async()=>{
  const calls=[];
  const actorIdentityId=randomUUID();
  const service={
    listPipelines:async input=>{calls.push(['pipelines',input]);return [{pipelineId:randomUUID(),stages:[{kind:'open'}]}];},
    listLeads:async input=>{calls.push(['leads',input]);return [];},
    listOpportunities:async input=>{calls.push(['opportunities',input]);return [];}
  };
  const app=buildApp(service,{actor:'viewer',identityId:actorIdentityId});
  for(const path of ['/api/crm/pipelines','/api/crm/leads?status=new','/api/crm/opportunities?status=open'])assert.equal((await request(app,path)).status,200);
  assert.deepEqual(calls.map(([name])=>name),['pipelines','leads','opportunities']);
  for(const [,input] of calls){assert.equal(input.tenantId,tenantId);assert.equal(input.actorRole,'viewer');assert.equal(input.actorIdentityId,actorIdentityId);}
});

test('viewer cannot write sales records and missing CSRF or recent authentication is refused',async()=>{
  let writes=0;
  const service={listPipelines:async()=>[],listLeads:async()=>[],listOpportunities:async()=>[],ensureDefaultPipeline:async()=>{writes++;return {};},createLead:async()=>{writes++;return {};},convertLead:async()=>{writes++;return {};},changeOpportunityStage:async()=>{writes++;return {}}};
  const stages=[
    {stageId:randomUUID(),name:'Discovery',kind:'open',position:1,probability:10},
    {stageId:randomUUID(),name:'Won',kind:'won',position:2,probability:100},
    {stageId:randomUUID(),name:'Lost',kind:'lost',position:3,probability:0}
  ];
  const writesToTry=[
    ['/api/crm/pipelines/default',{name:'Default',stages}],
    ['/api/crm/leads',{partyId:randomUUID(),pipelineId:randomUUID(),stageId:randomUUID(),source:'web',expectedValueCents:1,currency:'USD',probability:1,expectedCloseDate:'2026-12-31'}],
    [`/api/crm/leads/${randomUUID()}/convert`,{expectedVersion:1,name:'Expansion',amountCents:1,currency:'USD',probability:1,expectedCloseDate:'2026-12-31'}],
    [`/api/crm/opportunities/${randomUUID()}/stage`,{stageId:randomUUID(),expectedVersion:1}]
  ];
  for(const options of [{actor:'viewer'},{csrf:refuse},{recent:refuse}]){
    const app=buildApp(service,options);
    for(const [path,body] of writesToTry)assert.equal((await request(app,path,{method:'POST',body})).status,403,path);
  }
  assert.equal(writes,0);
});

test('disabled module and stale version return safe errors without leaking internals',async()=>{
  const disabled={ensureDefaultPipeline:async()=>{throw new PersistenceError(PERSISTENCE_CODES.ISOLATION,'Capability is unavailable for this action.');}};
  const stale={changeOpportunityStage:async()=>{throw new PersistenceError(PERSISTENCE_CODES.CONFLICT,'Opportunity version conflict. Reload before retrying.');}};
  const disabledResponse=await request(buildApp(disabled),'/api/crm/pipelines/default',{method:'POST',body:{name:'Default',stages:[
    {stageId:randomUUID(),name:'Discovery',kind:'open',position:1,probability:10},
    {stageId:randomUUID(),name:'Won',kind:'won',position:2,probability:100},
    {stageId:randomUUID(),name:'Lost',kind:'lost',position:3,probability:0}
  ]}});
  const staleResponse=await request(buildApp(stale),`/api/crm/opportunities/${randomUUID()}/stage`,{method:'POST',body:{stageId:randomUUID(),expectedVersion:1}});
  assert.equal(disabledResponse.status,403);
  assert.equal(staleResponse.status,409);
  assert.doesNotMatch(JSON.stringify(await staleResponse.json()),/SQL|SELECT|INSERT|internal/i);
});

test('Sales write schemas reject unrecognized keys, invalid dates, bad path IDs and imprecise money',async()=>{
 let writes=0;
 const run=async()=>{writes++;return {};};
 const app=buildApp({ensureDefaultPipeline:run,createLead:run,convertLead:run,changeOpportunityStage:run});
 const lead={partyId:randomUUID(),pipelineId:randomUUID(),stageId:randomUUID(),source:'web',expectedValueCents:0,currency:'USD',probability:1,expectedCloseDate:'2028-02-29'};
 const convert={expectedVersion:1,name:'Order',probability:5,expectedCloseDate:'2028-02-29'};
 const stage={stageId:randomUUID(),expectedVersion:1};
 for(const [path,body] of [
  ['/leads',{...lead,tenantId:randomUUID()}],['/leads',{...lead,expectedCloseDate:'2027-02-29'}],
  ['/leads',{...lead,expectedCloseDate:'0000-01-01'}],['/leads',{...lead,expectedValueCents:0.5}],
  ['/leads',{...lead,source:'bad\0text'}],['/leads',{...lead,expectedValueCents:Number.MAX_SAFE_INTEGER+1}],
  ['/leads/'+randomUUID()+'/convert',{...convert,partyId:randomUUID()}],['/leads/invalid/convert',convert],
  ['/leads/'+randomUUID()+'/convert',{...convert,amountCents:-1}],
  ['/opportunities/'+randomUUID()+'/stage',{...stage,ownerIdentityId:randomUUID()}],['/opportunities/invalid/stage',stage]
 ]){
  assert.equal((await request(app,'/api/crm'+path,{method:'POST',body})).status,400,path);
 }
 assert.equal(writes,0);
});

test('named pipeline writes require complete IDs, trusted authority and matching path/body IDs',async()=>{
  const calls=[];
  const service={
    createPipeline:async input=>{calls.push(input);return {pipelineId:input.pipelineId,created:calls.length===1};},
    updatePipelineSettings:async input=>{calls.push(input);return {pipelineId:input.pipelineId};}
  };
  const app=buildApp(service,{actor:'admin'}),path='/api/crm/pipelines',pipelineId=randomUUID();
  const stages=['open','won','lost'].map((kind,i)=>({stageId:randomUUID(),kind,position:i+1,name:kind,probability:[20,100,0][i]}));
  const body={pipelineId,name:'Renewals',stages},post={method:'POST',body};
  for(const data of [{...body,pipelineId:undefined},{...body,actorRole:'admin'},{...body,stages:stages.map(stage=>({...stage,version:1}))}]){
    assert.equal((await request(app,path,{...post,body:data})).status,400);
  }
  for(const options of [{actor:'staff'},{actor:'owner',csrf:refuse},{actor:'owner',recent:refuse}]){
    assert.equal((await request(buildApp(service,options),path,post)).status,403);
  }
  assert.equal(calls.length,0);
  assert.equal((await request(app,path,post)).status,201);
  assert.equal((await request(app,path,post)).status,200);
  const patch={method:'PATCH',body:{...body,expectedVersion:1,stages:stages.map(({stageId,name,probability})=>({stageId,name,probability}))}};
  assert.equal((await request(app,path+'/'+randomUUID(),patch)).status,400);
  for(const suffix of ['default',pipelineId]){
    assert.equal((await request(app,path+'/'+suffix,{...patch,body:{...patch.body,namedPipeline:true}})).status,400);
  }
  assert.equal((await request(app,path+'/'+pipelineId,patch)).status,200);
  assert.equal((await request(app,path+'/default',patch)).status,200);
  assert.deepEqual(calls.map(c=>c.namedPipeline),[undefined,undefined,true,undefined]);
  for(const input of calls){
    assert.equal(input.pipelineId,pipelineId);
    assert.equal(input.tenantId,tenantId);
    assert.equal(input.actorRole,'admin');
    assert.equal(input.actorIdentityId,input.auditSession.identityId);
  }
});

test('sales reads accept one valid pipeline ID on both collections',async()=>{
  const calls=[],pipelineId=randomUUID(),list=async input=>{calls.push(input);return [];};
  const app=buildApp({listLeads:list,listOpportunities:list},{actor:'viewer'});
  for(const path of ['/api/crm/leads','/api/crm/opportunities']){
    for(const id of ['','bad',pipelineId+'&pipelineId='+pipelineId]){
      assert.equal((await request(app,path+'?pipelineId='+id)).status,400);
    }
    assert.equal((await request(app,path+'?pipelineId='+pipelineId+'&limit=7&offset=14')).status,200);
  }
  assert.deepEqual(calls.map(({pipelineId,limit,offset})=>[pipelineId,limit,offset]),[[pipelineId,7,14],[pipelineId,7,14]]);
});

test('lead creation passes a reviewed pipeline revision and rejects invalid revisions',async()=>{
 const received=[];
 const app=buildApp({createLead:async input=>{received.push(input);return {}; }});
 const lead={partyId:randomUUID(),pipelineId:randomUUID(),stageId:randomUUID(),source:'web',expectedValueCents:0,currency:'USD',probability:1,expectedCloseDate:'2028-02-29'};
 for(const expectedPipelineVersion of [0,-1,1.5,null,'2',Number.MAX_SAFE_INTEGER+1]){
  assert.equal((await request(app,'/api/crm/leads',{method:'POST',body:{...lead,expectedPipelineVersion}})).status,400);
 }
 assert.equal((await request(app,'/api/crm/leads',{method:'POST',body:{...lead,expectedPipelineVersion:2}})).status,201);
 assert.deepEqual(received.map(row=>row.expectedPipelineVersion),[2]);
});

test('lead qualification binds the reviewed revisions to the authenticated writer and path ID',async()=>{
 const calls=[],leadId=randomUUID(),identityId=randomUUID(),path='/api/crm/leads/'+leadId+'/status';
 const service={changeLeadStatus:async input=>{calls.push(input);return {leadId,status:input.status,version:2,ownerVersion:3};}};
 const app=buildApp(service,{identityId});
 const body={status:'qualified',expectedVersion:1,expectedOwnerVersion:3};
 const post={method:'POST',body};
 for(const options of [{actor:'viewer'},{csrf:refuse},{recent:refuse}]){
  assert.equal((await request(buildApp(service,options),path,post)).status,403);
 }
 assert.equal((await request(app,'/api/crm/leads/bad/status',post)).status,400);
 for(const patch of [{status:'new'},{status:'converted'},{status:'bad'},{expectedVersion:0},{expectedVersion:'1'},
  {expectedOwnerVersion:undefined},{expectedOwnerVersion:1.5},{leadId},{actorIdentityId:identityId},{reason:'private'}]){
  assert.equal((await request(app,path,{...post,body:{...body,...patch}})).status,400);
 }
 assert.equal(calls.length,0);
 const response=await request(app,path,post);
 assert.equal(response.status,200);
 assert.deepEqual(await response.json(),{lead:{leadId,status:'qualified',version:2,ownerVersion:3}});
 assert.equal(calls.length,1);
 const {auditSession,...input}=calls[0];
 assert.equal(auditSession.identityId,identityId);
 assert.deepEqual(input,{...body,leadId,tenantId,actorIdentityId:identityId,actorRole:'staff'});
});
