import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createProductionHarness} from '../e2e/production-harness.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));

async function login(t,origin,{email,password,secret},grant){
 assert.equal(new URL(origin).hostname,'127.0.0.1');
 const client=await request.newContext({baseURL:origin,ignoreHTTPSErrors:true,extraHTTPHeaders:{Origin:origin},maxRedirects:0});
 t.after(()=>client.dispose());
 const challenge=await client.post('/api/auth/login',{data:{email,password}});
 const {challengeToken}=await challenge.json();
 const verified=await client.post('/api/auth/mfa/verify',{data:{challengeToken,code:totp(secret)}});
 assert.equal(verified.status(),200);
 let {csrfToken}=await verified.json();
 if(grant){
  const {membershipId}=await grant();
  const switched=await client.post('/api/auth/tenant',{data:{membershipId},headers:{'X-CSRF-Token':csrfToken}});
  assert.equal(switched.status(),200);
  ({csrfToken}=await switched.json());
 }
 return async(path,data,expected=200,method=data?'POST':'GET')=>{
  const response=await client.fetch('/api/crm/'+path,{method,data,headers:{'X-CSRF-Token':csrfToken}});
  const body=await response.json();
  if(expected!==null)assert.equal(response.status(),expected,path+' '+JSON.stringify(body));
  if(response.status()>=400)assert.deepEqual(body,{error:'This could not be done. Refresh the page, check what you entered and try again. If it still fails, ask your workspace owner.',code:'REQUEST_REFUSED'});
  return expected===null?{status:response.status(),body}:body;
 };
}

test('Sales pipeline writes and access controls over production HTTPS and PostgreSQL',async t=>{
 const {accounts,tenantPool,origin,grantMembership}=await createProductionHarness(root,cleanup=>t.after(cleanup),{includeStaff:true});
 const {desktop:a,mobile:b}=accounts,{tenantId}=a;
 const [staff,viewer,other,owner]=await Promise.all([a.staff,a.viewer,b.owner,a.owner].map(account=>login(t,origin,account)));
 const modules=createModuleService({tenantPool});
 const enable=account=>modules.enable({tenantId:account.tenantId,code:'sales',expectedVersion:0,actorIdentityId:account.owner.identityId,reason:'Verify local Sales pipeline'});
 const rows=async(sql,...args)=>(await tenantPool.withTenantSession(tenantId,db=>db.query(sql,[tenantId,...args]))).rows;
 const stages=['Discovery','Proposal','Won','Lost'].map((name,i)=>({
  name,stageId:randomUUID(),position:i+1,kind:['open','open','won','lost'][i],probability:[10,65,100,0][i]
 }));
 const [open,proposal,won,lost]=stages.map(stage=>stage.stageId);
 const pipelineId=randomUUID(),setup={pipelineId,name:'Field sales',stages};
 await staff('pipelines/default',setup,403);
 await staff('leads',undefined,403);
 const enabled=await enable(a);
 await enable(b);
 await viewer('pipelines/default',setup,403);
 const {pipeline}=await staff('pipelines/default',setup,201);
 assert.equal(pipeline.pipelineId,pipelineId);
 assert.deepEqual(pipeline.stages.map(s=>s.stageId),stages.map(s=>s.stageId));
 assert.deepEqual(await staff('pipelines/default',setup),{pipeline});
 assert.deepEqual((await viewer('pipelines')).pipelines,[pipeline]);
 const person=async(actor,status='active')=>(await actor('people',{firstName:'Sales',lastName:'Example',displayName:'Sales Example',status},201)).party.partyId;
 const partyId=await person(staff);
 const lead={leadId:randomUUID(),partyId,pipelineId,stageId:open,source:'Referral',ownerIdentityId:a.staff.identityId,
  expectedValueCents:12345,currency:'EUR',probability:15,expectedCloseDate:'2027-05-15'};
 const convert={opportunityId:randomUUID(),expectedVersion:1,name:'Renewal',probability:40,expectedCloseDate:'2027-06-30'};
 const path='leads/'+lead.leadId+'/convert',stagePath='opportunities/'+convert.opportunityId+'/stage';
 const history=(version,offset=0,id=convert.opportunityId)=>'opportunities/'+id+'/history?expectedVersion='+version+'&offset='+offset;

 await t.test('viewer, inactive and foreign parties, and ineligible owners cannot insert leads',async()=>{
  await viewer('leads',lead,403);
  for(const id of [await person(staff,'inactive'),await person(other)])await staff('leads',{...lead,leadId:randomUUID(),partyId:id},404);
  for(const id of [a.viewer.identityId,b.owner.identityId])await staff('leads',{...lead,leadId:randomUUID(),ownerIdentityId:id},403);
  assert.deepEqual(await rows('SELECT lead_id FROM leads WHERE tenant_id=$1'),[]);
 });

 const created=await staff('leads',lead,201);
 assert.equal(created.lead.leadId,lead.leadId);
 await t.test('only the exact original lead request replays without more subjects or events',async()=>{
  assert.deepEqual(await staff('leads',lead),created);
  await staff('leads',{...lead,source:'Changed'},409);
  await owner('leads',lead,409);
  assert.deepEqual(await rows("SELECT actor_identity_id FROM party_events WHERE tenant_id=$1 AND action='lead.created'"),[{actor_identity_id:a.staff.identityId}]);
  assert.deepEqual(await rows("SELECT subject_id FROM crm_subjects WHERE tenant_id=$1 AND subject_type='lead'"),[{subject_id:lead.leadId}]);
 });

 await viewer(path,convert,403);
 await other(path,convert,404);
 const converted=await staff(path,convert,201);
 assert.equal(converted.lead.convertedOpportunityId,convert.opportunityId);
 assert.equal(converted.opportunity.amountCents,lead.expectedValueCents);
 assert.equal(converted.opportunity.currency,lead.currency);
 assert.equal(converted.opportunity.probability,convert.probability);
 await t.test('calendar dates survive creation, conversion and board reads without timezone shifts',async()=>{
  assert.equal(created.lead.expectedCloseDate,lead.expectedCloseDate);
  assert.equal(converted.lead.expectedCloseDate,lead.expectedCloseDate);
  assert.equal(converted.opportunity.expectedCloseDate,convert.expectedCloseDate);
  assert.deepEqual((await viewer('leads?status=converted')).leads,[{...converted.lead,partyDisplayName:'Sales Example',partyStatus:'active'}]);
  assert.deepEqual((await viewer('opportunities?status=open')).opportunities,[converted.opportunity]);
 });
 await t.test('conversion retries bind the lead, version, actor and commercial terms',async()=>{
  assert.deepEqual(await staff(path,convert),converted);
  await staff('leads',lead,409);
  await staff(path,{...convert,amountCents:1},409);
  await staff(path,{...convert,expectedVersion:2},409);
  await owner(path,convert,409);
 });

 await t.test('stage transitions persist probability, actor and history once and reject stale writes',async()=>{
  const move={stageId:proposal,expectedVersion:1};
  await viewer(stagePath,move,403);
  await other(stagePath,move,404);
  await staff(stagePath,move);
  await staff(stagePath,{stageId:lost,expectedVersion:1},409);
  const saved=()=>rows('SELECT stage_id,status,probability,version FROM opportunities WHERE tenant_id=$1 AND opportunity_id=$2',convert.opportunityId);
  assert.deepEqual(await saved(),[{stage_id:proposal,status:'open',probability:65,version:2}]);
  const recorded=await rows(`SELECT event_id,from_stage_id,to_stage_id,at FROM opportunity_stage_events
   WHERE tenant_id=$1 AND opportunity_id=$2 ORDER BY at DESC,event_id DESC`,convert.opportunityId);
  assert.equal(recorded.length,2);
  const publicEvents=recorded.map(e=>({eventId:e.event_id,fromStageId:e.from_stage_id,toStageId:e.to_stage_id,at:new Date(e.at).toISOString()}));
  assert.deepEqual(await viewer(history(2)),{events:publicEvents,hasMore:false});
  assert.deepEqual(await viewer(history(2,1)),{events:publicEvents.slice(1),hasMore:false});
  await viewer(history(2)+'&actor=true',undefined,400);
  await other(history(2),undefined,404);
  await staff(stagePath,{stageId:won,expectedVersion:2});
  await viewer(history(2),undefined,409);
  await staff(path,convert,409);
  assert.deepEqual(await saved(),[{stage_id:won,status:'won',probability:100,version:3}]);
  const events=await rows(`SELECT action,from_stage_id,to_stage_id,actor_identity_id FROM opportunity_stage_events
   WHERE tenant_id=$1 AND opportunity_id=$2 ORDER BY CASE WHEN from_stage_id IS NULL THEN 0 WHEN from_stage_id=$3 THEN 1 ELSE 2 END`,convert.opportunityId,open);
  assert.deepEqual(events,[[null,open],[open,proposal],[proposal,won]].map(([from_stage_id,to_stage_id])=>({
   action:from_stage_id?'opportunity.stage_changed':'opportunity.created',from_stage_id,to_stage_id,actor_identity_id:a.staff.identityId
  })));
  assert.deepEqual((await other('opportunities')).opportunities,[]);
 });

 await t.test('stage history pages include every transition once and the initial creation last',async()=>{
  const leadId=randomUUID(),opportunityId=randomUUID();
  await staff('leads',{...lead,leadId},201);
  await staff('leads/'+leadId+'/convert',{...convert,opportunityId},201);
  for(let expectedVersion=1;expectedVersion<=10;expectedVersion++){
   await staff('opportunities/'+opportunityId+'/stage',{stageId:expectedVersion%2?proposal:open,expectedVersion});
  }
  const first=await viewer(history(11,0,opportunityId)),last=await viewer(history(11,10,opportunityId));
  assert.equal(first.events.length,10);
  assert.equal(first.hasMore,true);
  assert.equal(last.events.length,1);
  assert.equal(last.hasMore,false);
  assert.equal(last.events[0].fromStageId,null);
  const recorded=await rows('SELECT event_id FROM opportunity_stage_events WHERE tenant_id=$1 AND opportunity_id=$2 ORDER BY at DESC,event_id DESC',opportunityId);
  assert.deepEqual([...first.events,...last.events].map(e=>e.eventId),recorded.map(e=>e.event_id));
 });

 await t.test('concurrent exact UUID retries return one creation and one identical receipt',async()=>{
  const leadId=randomUUID(),opportunityId=randomUUID();
  for(const [route,body] of [['leads',{...lead,leadId}],['leads/'+leadId+'/convert',{...convert,opportunityId}]]){
   const pair=await Promise.all([staff(route,body,null),staff(route,body,null)]);
   assert.deepEqual(pair.map(r=>r.status).sort(),[200,201]);
   assert.deepEqual(pair[0].body,pair[1].body);
  }
  assert.deepEqual(await rows('SELECT action FROM opportunity_stage_events WHERE tenant_id=$1 AND opportunity_id=$2',opportunityId),[{action:'opportunity.created'}]);
 });

 await t.test('duplicate opportunity IDs roll back and concurrent conversions leave one winner',async()=>{
  const leadId=randomUUID(),route='leads/'+leadId+'/convert';
  await staff('leads',{...lead,leadId},201);
  await staff(route,convert,409);
  const ids=[randomUUID(),randomUUID()];
  const attempts=await Promise.all(ids.map(opportunityId=>staff(route,{...convert,opportunityId},null)));
  assert.deepEqual(attempts.map(r=>r.status).sort(),[201,409]);
  const winner=attempts.find(r=>r.status===201).body.opportunity.opportunityId;
  assert.ok(ids.includes(winner));
  assert.deepEqual(await rows(`SELECT l.version,l.status,l.converted_opportunity_id,o.opportunity_id,e.action
   FROM leads l JOIN opportunities o USING(tenant_id,lead_id)
   JOIN opportunity_stage_events e USING(tenant_id,opportunity_id)
   WHERE l.tenant_id=$1 AND l.lead_id=$2`,leadId),[
    {version:2,status:'converted',converted_opportunity_id:winner,opportunity_id:winner,action:'opportunity.created'}
   ]);
  assert.deepEqual(await rows("SELECT subject_id FROM crm_subjects WHERE tenant_id=$1 AND subject_id=ANY($2::uuid[])",ids),[{subject_id:winner}]);
 });

 const reassign=(id,newOwnerIdentityId,status,expectedVersion=1)=>owner('subjects/'+id+'/owner',{newOwnerIdentityId,expectedVersion},status,'PATCH');
 await t.test('viewer and foreign identities cannot own a Sales lead or opportunity',async()=>{
  const leadId=randomUUID(),opportunityId=randomUUID();
  await staff('leads',{...lead,leadId},201);
  for(const id of [leadId,opportunityId]){
   if(id===opportunityId)await staff('leads/'+leadId+'/convert',{...convert,opportunityId},201);
   await reassign(id,a.viewer.identityId,403);
   await reassign(id,b.owner.identityId,403);
   assert.deepEqual(await rows('SELECT owner_identity_id,version FROM crm_subjects WHERE tenant_id=$1 AND subject_id=$2',id),[{owner_identity_id:a.staff.identityId,version:1}]);
   assert.deepEqual(await rows('SELECT event_id FROM crm_ownership_events WHERE tenant_id=$1 AND subject_id=$2',id),[]);
  }
 });

 await t.test('competing Sales assignments have one winner and clearing keeps both records and history consistent',async()=>{
  const leadId=randomUUID(),opportunityId=randomUUID();
  await staff('leads',{...lead,leadId,ownerIdentityId:null},201);
  for(const [id,table,key] of [[leadId,'leads','lead_id'],[opportunityId,'opportunities','opportunity_id']]){
   if(id===opportunityId){
    const {opportunity}=await staff('leads/'+leadId+'/convert',{...convert,opportunityId,expectedOwnerVersion:3},201);
    assert.equal(opportunity.ownerIdentityId,null);
    assert.equal(opportunity.ownerVersion,1);
   }
   const route='subjects/'+id+'/owner';
   const claim={newOwnerIdentityId:a.staff.identityId,expectedVersion:1};
   await viewer(route,claim,403,'PATCH');
   const [first,second]=await Promise.all([staff(route,claim,null,'PATCH'),reassign(id,a.owner.identityId,null)]);
   assert.deepEqual([first.status,second.status].sort(),[200,409]);
   const winner=first.status===200?a.staff.identityId:a.owner.identityId;
   const check=async(ownerId,revision)=>{
    const records=await rows(`SELECT r.owner_identity_id,r.version,s.owner_identity_id AS subject_owner,s.version AS owner_version
     FROM ${table} r JOIN crm_subjects s USING(tenant_id,${key}) WHERE r.tenant_id=$1 AND r.${key}=$2`,id);
    assert.deepEqual(records,[{owner_identity_id:ownerId,version:1,subject_owner:ownerId,owner_version:revision}]);
   };
   await check(winner,2);
   const clear={newOwnerIdentityId:null,expectedVersion:2};
   await staff(route,clear,200,'PATCH');
   await staff(route,clear,409,'PATCH');
   await check(null,3);
   const events=await rows(`SELECT actor_identity_id,from_owner_identity_id,to_owner_identity_id FROM crm_ownership_events
    WHERE tenant_id=$1 AND subject_id=$2 ORDER BY from_owner_identity_id NULLS FIRST`,id);
   assert.deepEqual(events,[
    {actor_identity_id:winner,from_owner_identity_id:null,to_owner_identity_id:winner},
    {actor_identity_id:a.staff.identityId,from_owner_identity_id:winner,to_owner_identity_id:null}
   ]);
  }
 });

 await t.test('reassignment invalidates stale conversions and stage changes independently of the commercial version',async()=>{
  const leadId=randomUUID(),opportunityId=randomUUID(),route='leads/'+leadId+'/convert',stage='opportunities/'+opportunityId+'/stage';
  const reassigned=async(id,target)=>{
   const {subject}=await reassign(id,target,200);
   assert.equal(subject.version,2);
   assert.equal(subject.ownerIdentityId,target);
   const events=await rows('SELECT actor_identity_id,to_owner_identity_id FROM crm_ownership_events WHERE tenant_id=$1 AND subject_id=$2',id);
   assert.deepEqual(events,[{actor_identity_id:a.owner.identityId,to_owner_identity_id:target}]);
  };
  const checkOwner=(record,id,ownerVersion)=>{
   assert.equal(record.ownerIdentityId,id);
   assert.equal(record.ownerVersion,ownerVersion);
   assert.equal(record.version,1);
  };
  const {lead:initial}=await staff('leads',{...lead,leadId},201);
  checkOwner(initial,a.staff.identityId,1);
  await reassigned(leadId,a.owner.identityId);
  await reassign(leadId,a.staff.identityId,409);
  const current=(await staff('leads?status=new')).leads.find(row=>row.leadId===leadId);
  checkOwner(current,a.owner.identityId,2);
  await staff(route,{...convert,opportunityId,expectedOwnerVersion:initial.ownerVersion},409);
  await staff(route,{...convert,opportunityId},409);
  assert.deepEqual(await rows('SELECT opportunity_id FROM opportunities WHERE tenant_id=$1 AND lead_id=$2',leadId),[]);
  const {lead:qualified,opportunity}=await staff(route,{...convert,opportunityId,expectedOwnerVersion:current.ownerVersion},201);
  assert.equal(qualified.ownerVersion,current.ownerVersion);
  assert.equal(qualified.ownerIdentityId,a.owner.identityId);
  checkOwner(opportunity,a.owner.identityId,1);
  assert.deepEqual(await rows(`SELECT o.owner_identity_id,s.owner_identity_id AS subject_owner FROM opportunities o
   JOIN crm_subjects s USING(tenant_id,opportunity_id) WHERE o.tenant_id=$1 AND o.opportunity_id=$2`,opportunityId),
   [{owner_identity_id:a.owner.identityId,subject_owner:a.owner.identityId}]);
  await reassign(leadId,a.staff.identityId,409,2);

  await reassigned(opportunityId,a.staff.identityId);
  const refreshed=(await staff('opportunities?status=open')).opportunities.find(row=>row.opportunityId===opportunityId);
  checkOwner(refreshed,a.staff.identityId,2);
  const move={stageId:won,expectedVersion:opportunity.version};
  await staff(stage,{...move,expectedOwnerVersion:opportunity.ownerVersion},409);
  await staff(stage,move,409);
  assert.deepEqual(await rows('SELECT action FROM opportunity_stage_events WHERE tenant_id=$1 AND opportunity_id=$2',opportunityId),[{action:'opportunity.created'}]);
  const {opportunity:moved}=await staff(stage,{...move,expectedOwnerVersion:refreshed.ownerVersion});
  assert.equal(moved.ownerIdentityId,a.staff.identityId);
  assert.equal(moved.ownerVersion,2);
  assert.equal(moved.version,2);
  assert.equal(moved.stageId,won);
 });

 const statusPath=id=>'leads/'+id+'/status';
 const transition=(status,expectedVersion=1,expectedOwnerVersion=1)=>({status,expectedVersion,expectedOwnerVersion});
 const statusEvents=async id=>{
  const events=await rows(`SELECT event_id,actor_identity_id,target_type,target_id,details FROM party_events
   WHERE tenant_id=$1 AND action='lead.status_changed' AND details->>'leadId'=$2 ORDER BY (details->>'version')::int`,id);
  const audit=await rows(`SELECT actor_identity_id,target_type,target_id,details FROM wimblo_platform.sensitive_audit
   WHERE tenant_id=$1 AND action='access.lead.status_changed' AND details->'sourceDetails'->>'leadId'=$2
   ORDER BY (details->'sourceDetails'->>'version')::int`,id);
  assert.deepEqual(audit,events.map(({event_id,details,...event})=>({...event,
   details:{source:'domain-event',sourceTable:'party_events',eventId:event_id,sourceDetails:details}
  })));
  return events.map(({event_id,...event})=>event);
 };

 await t.test('lead status rejects invalid commands, foreign and read-only actors and stale ownership',async()=>{
  const leadId=randomUUID(),route=statusPath(leadId),command=transition('working');
  await staff('leads',{...lead,leadId},201);
  await viewer(route,command,403);
  await other(route,command,404);
  await staff(statusPath('invalid'),command,400);
  for(const status of ['new','converted','unknown'])await staff(route,transition(status),400);
  for(const field of Object.keys(command))await staff(route,{...command,[field]:undefined},400);
  await staff(route,{...command,actorIdentityId:a.owner.identityId},400);
  await staff(route,transition('working',0),400);
  await staff(route,transition('working',1,0),400);
  await reassign(leadId,a.owner.identityId,200);
  await staff(route,command,409);
  assert.deepEqual(await statusEvents(leadId),[]);
  const reviewed=transition('working',1,2);
  const [saved,retry]=await Promise.all([owner(route,reviewed),owner(route,reviewed)]);
  assert.deepEqual(retry,saved);
  assert.equal(saved.lead.ownerIdentityId,a.owner.identityId);
  assert.equal(saved.lead.ownerVersion,2);
  assert.equal(saved.lead.version,2);
  await reassign(leadId,a.staff.identityId,200,2);
  await owner(route,reviewed,409);
  assert.deepEqual(await statusEvents(leadId),[{actor_identity_id:a.owner.identityId,target_type:'party',target_id:partyId,
   details:{leadId,previousStatus:'new',status:'working',previousVersion:1,version:2,ownerVersion:2}}]);
 });

 await t.test('an inactive party cannot acquire a new lead status or a status audit entry',async()=>{
  const partyId=await person(staff),leadId=randomUUID();
  await staff('leads',{...lead,leadId,partyId},201);
  await owner('parties/'+partyId,{status:'inactive',expectedVersion:1},200,'PATCH');
  await staff(statusPath(leadId),transition('working'),404);
  assert.deepEqual(await rows('SELECT status,version FROM leads WHERE tenant_id=$1 AND lead_id=$2',leadId),[{status:'new',version:1}]);
  assert.deepEqual(await statusEvents(leadId),[]);
 });

 await t.test('lead statuses support review, disqualification and reopening with actor-bound retries and one audit per change',async()=>{
  for(const path of [['working','qualified','working','disqualified','working'],['qualified','disqualified'],['disqualified']]){
   const leadId=randomUUID(),route=statusPath(leadId),conversion='leads/'+leadId+'/convert';
   const {lead:initial}=await staff('leads',{...lead,leadId},201);
   const listed=async status=>(await viewer('leads?pipelineId='+pipelineId+'&status='+status)).leads.find(l=>l.leadId===leadId);
   const events=[];
   let current=initial;
   for(const status of path){
    const {version,ownerVersion,status:previousStatus}=current;
    const command=transition(status,version,ownerVersion);
    const saved=await staff(route,command);
    assert.deepEqual(saved.lead,{...current,status,version:version+1,updatedAt:saved.lead.updatedAt});
    assert.deepEqual(await staff(route,command),saved);
    await owner(route,command,409);
    await staff(route,transition(status==='working'?'qualified':'working',version),409);
    await staff(route,transition(status,version+1),409);
    assert.equal(await listed(previousStatus),undefined);
    assert.deepEqual(await listed(status),{...saved.lead,partyDisplayName:'Sales Example',partyStatus:'active'});
    events.push({actor_identity_id:a.staff.identityId,target_type:'party',target_id:partyId,
     details:{leadId,previousStatus,status,previousVersion:version,version:version+1,ownerVersion}});
    current=saved.lead;
    if(status==='disqualified'){
     await staff(route,transition('qualified',current.version),409);
     await staff(conversion,{...convert,opportunityId:randomUUID(),expectedVersion:current.version},400);
    }
   }
   if(current.status==='working'){
    // The first receipt also said working. It cannot replay after intervening changes.
    await staff(route,transition('working',1),409);
    const result=await staff(conversion,{...convert,opportunityId:randomUUID(),expectedVersion:current.version},201);
    assert.equal(result.lead.status,'converted');
    await staff(route,transition('working',result.lead.version),409);
    await staff(route,transition('working',current.version-1),409);
   }
   assert.deepEqual(await statusEvents(leadId),events);
  }
 });

 await t.test('simultaneous qualification and conversion commit exactly one lead revision',async()=>{
  const leadId=randomUUID(),opportunityId=randomUUID();
  await staff('leads',{...lead,leadId},201);
  const [change,conversion]=await Promise.all([
   staff(statusPath(leadId),transition('qualified'),null),
   staff('leads/'+leadId+'/convert',{...convert,opportunityId},null)
  ]);
  const converted=conversion.status===201;
  assert.deepEqual([change.status,conversion.status],converted?[409,201]:[200,409]);
  assert.deepEqual(await rows('SELECT status,version,converted_opportunity_id FROM leads WHERE tenant_id=$1 AND lead_id=$2',leadId),
   [{status:converted?'converted':'qualified',version:2,converted_opportunity_id:converted?opportunityId:null}]);
  assert.deepEqual(await rows('SELECT opportunity_id FROM opportunities WHERE tenant_id=$1 AND lead_id=$2',leadId),
   converted?[{opportunity_id:opportunityId}]:[]);
  assert.equal((await statusEvents(leadId)).length,converted?0:1);
 });

 await t.test('pipeline settings preserve historical labels and live deal values and require a fresh stage review',async()=>{
  const leadId=randomUUID(),opportunityId=randomUUID(),route='opportunities/'+opportunityId+'/stage';
  await staff('leads',{...lead,leadId},201);
  await staff('leads/'+leadId+'/convert',{...convert,opportunityId},201);
  // Proposal is in the first deal's history, with no leads or current deals there.
  const before=await viewer(history(3));
  assert.ok(before.events.some(e=>e.fromStageId===proposal));
  assert.deepEqual(await rows(`SELECT lead_id FROM leads WHERE tenant_id=$1 AND stage_id=$2
   UNION ALL SELECT opportunity_id FROM opportunities WHERE tenant_id=$1 AND stage_id=$2`,proposal),[]);
  const settings={pipelineId,expectedVersion:pipeline.version,name:'Renewals',stages:stages.map(({stageId,name},i)=>({
   stageId,name:stageId===lost?'Declined':name,probability:[20,75,100,0][i]
  }))};
  const patch=(actor,data,status)=>actor('pipelines/default',data,status,'PATCH');
  for(const actor of [staff,viewer])await patch(actor,settings,403);
  await patch(other,settings,404);
  await patch(owner,{...settings,stages:settings.stages.slice(1)},400);
  for(const used of [open,proposal]){
   await patch(owner,{...settings,stages:settings.stages.map(s=>s.stageId===used?{...s,name:'Historical rename'}:s)},409);
  }
  const audit=()=>rows(`SELECT actor_identity_id,target_type,target_id,details FROM wimblo_platform.sensitive_audit
   WHERE tenant_id=$1 AND action='sales.pipeline.updated'`);
  assert.deepEqual(await audit(),[]);
  assert.deepEqual((await viewer('pipelines')).pipelines,[pipeline]);
  const {pipeline:updated}=await patch(owner,settings,200);
  assert.equal(updated.name,settings.name);
  assert.equal(updated.version,2);
  assert.deepEqual(updated.stages.map(({stageId,name,probability})=>({stageId,name,probability})),settings.stages);
  assert.deepEqual(updated.stages.map(s=>s.version),[2,2,1,2]);
  await patch(owner,settings,409);
  assert.deepEqual(await patch(owner,{...settings,expectedVersion:2},200),{pipeline:updated});
  assert.deepEqual((await viewer('pipelines')).pipelines,[updated]);
  assert.deepEqual(await viewer(history(3)),before);
  assert.deepEqual(await audit(),[{actor_identity_id:a.owner.identityId,target_type:'pipeline',target_id:pipelineId,
   details:{previousVersion:1,version:2,renamed:true,changes:[
    {stageId:open,renamed:false,previousProbability:10,probability:20},
    {stageId:proposal,renamed:false,previousProbability:65,probability:75},
    {stageId:lost,renamed:true,previousProbability:0,probability:0}
   ]}}]);
  const move={stageId:proposal,expectedVersion:1};
  await staff(route,move,409);
  await staff(route,{...move,expectedPipelineVersion:1},409);
  assert.deepEqual(await rows('SELECT stage_id,probability,version FROM opportunities WHERE tenant_id=$1 AND opportunity_id=$2',opportunityId),
   [{stage_id:open,probability:convert.probability,version:1}]);
  const {opportunity:moved}=await staff(route,{...move,expectedPipelineVersion:updated.version});
  assert.equal(moved.probability,75);
  assert.equal(moved.stageId,proposal);
 });

 const reorder=async(current,route,actor,identityId,historyPath)=>{
  const {pipelineId,name,version,stages}=current;
  const [first,second,won,lost]=stages;
  const ordered=[second,first,won,lost];
  const draft=list=>({pipelineId,name,expectedVersion:version,stages:list.map(({stageId,name,probability})=>({stageId,name,probability}))});
  const patch=(who,data,status=200)=>who(route,data,status,'PATCH');
  const before=await viewer(historyPath);
  const settings=draft(ordered);
  for(const who of [staff,viewer])await patch(who,settings,403);
  await patch(other,settings,404);
  await patch(actor,draft([second,first,lost,won]),400);
  await patch(actor,draft([second,second,won,lost]),400);
  await patch(actor,draft([second,{...first,name:'Changed in use'},won,lost]),409);
  const {pipeline:updated}=await patch(actor,settings);
  assert.equal(updated.version,version+1);
  assert.equal(updated.isDefault,current.isDefault);
  assert.deepEqual(updated.stages,ordered.map((stage,index)=>index>=2?stage:{
   ...stage,position:stages[index].position,version:stage.version+1,updatedAt:updated.updatedAt
  }));
  await patch(actor,settings,409);
  assert.deepEqual(await patch(actor,{...settings,expectedVersion:updated.version}),{pipeline:updated});
  assert.deepEqual((await viewer('pipelines')).pipelines.find(p=>p.pipelineId===pipelineId),updated);
  assert.deepEqual(await viewer(historyPath),before);
  const audit=await rows(`SELECT actor_identity_id,target_type,details FROM wimblo_platform.sensitive_audit
   WHERE tenant_id=$1 AND action='sales.pipeline.updated' AND target_id=$2 AND details->>'version'=$3`,pipelineId,String(updated.version));
  assert.deepEqual(audit,[{actor_identity_id:identityId,target_type:'pipeline',details:{
   previousVersion:version,version:updated.version,renamed:false,changes:[second,first].map((s,i)=>({
    stageId:s.stageId,renamed:false,previousProbability:s.probability,probability:s.probability,
    previousPosition:s.position,position:stages[i].position
   }))
  }}]);
 };

 await t.test('default pipeline swaps open stages without moving terminal stages or rewriting deal history',async()=>{
  const [current]=(await viewer('pipelines')).pipelines;
  await reorder(current,'pipelines/default',owner,a.owner.identityId,history(3));
  // A full swap is valid. Two stages occupying the same slot must still fail in PostgreSQL.
  await assert.rejects(tenantPool.withTransaction(tenantId,db=>db.query(
   'UPDATE pipeline_stages SET position=1 WHERE tenant_id=$1 AND stage_id=$2',[tenantId,open]
  )),error=>error.detail?.pgCode==='23505');
 });

 const newPipeline=name=>({pipelineId:randomUUID(),name,stages:stages.map(stage=>({...stage,stageId:randomUUID(),position:stage.position*10}))});
 const named=newPipeline('Channel sales');
 await t.test('additional pipelines bind retries to their creator, preserve the default and isolate tenants',async t=>{
  const admin=await login(t,origin,b.viewer,()=>grantMembership({tenantId,identityId:b.viewer.identityId,role:'admin'}));
  const [primary]=(await viewer('pipelines')).pipelines;
  for(const actor of [staff,viewer])await actor('pipelines',named,403);
  await other('pipelines',named,409);
  await owner('pipelines',{name:named.name,stages:named.stages},400);
  const responses=await Promise.all([owner('pipelines',named,null),owner('pipelines',named,null)]);
  assert.deepEqual(responses.map(r=>r.status).sort(),[200,201]);
  const {pipeline:created}=responses[0].body;
  assert.deepEqual(responses[1].body,{pipeline:created});
  assert.equal(created.pipelineId,named.pipelineId);
  assert.equal(created.isDefault,false);
  assert.equal(created.version,1);
  assert.deepEqual((await viewer('pipelines')).pipelines,[primary,created]);
  await admin('pipelines',named,409);
  await owner('pipelines',{...named,name:'Edited'},409);
  await owner('pipelines',{...named,stages:named.stages.map((s,i)=>i?s:{...s,probability:45})},409);
  await owner('pipelines',newPipeline('  CHANNEL SALES  '),409);
  await owner('pipelines',newPipeline(primary.name),409);
  const duplicate=newPipeline('Collision');
  for(const field of ['name','stageId','position']){
   const stages=duplicate.stages.map((s,i)=>i?s:{...s,[field]:duplicate.stages[1][field]});
   await owner('pipelines',{...duplicate,stages},400);
  }
  duplicate.stages[3].stageId=lost;
  await owner('pipelines',duplicate,409);
  assert.deepEqual((await viewer('pipelines')).pipelines,[primary,created]);
  const third=newPipeline('Wholesale');
  const wholesale=await admin('pipelines',third,201);
  assert.deepEqual(await admin('pipelines',third),wholesale);
  // Page whole pipelines, with all their stages, even when the page size is one.
  for(const [offset,expected] of [primary,created,wholesale.pipeline].entries()){
   assert.deepEqual((await viewer('pipelines?limit=1&offset='+offset)).pipelines,[expected]);
  }
  const audit=await rows(`SELECT actor_identity_id,target_type,target_id,details FROM wimblo_platform.sensitive_audit
   WHERE tenant_id=$1 AND action='sales.pipeline.created' ORDER BY target_id`);
  assert.deepEqual(audit,[
   {actor_identity_id:a.owner.identityId,target_type:'pipeline',target_id:named.pipelineId,details:{version:1,stageCount:4}},
   {actor_identity_id:b.viewer.identityId,target_type:'pipeline',target_id:third.pipelineId,details:{version:1,stageCount:4}}
  ].sort((a,b)=>a.target_id.localeCompare(b.target_id)));
  assert.deepEqual((await other('pipelines')).pipelines,[]);
  const route='pipelines/'+named.pipelineId;
  const settings={pipelineId:named.pipelineId,name:named.name,expectedVersion:1,
   stages:named.stages.map(({stageId,name,probability})=>({stageId,name,probability}))};
  await owner('pipelines/default',settings,404,'PATCH');
  await owner('pipelines/'+pipelineId,settings,400,'PATCH');
  await owner(route,{...settings,name:' '+primary.name.toUpperCase()+' '},409,'PATCH');

  await t.test('a stage rename invalidates fresh lead submissions but later reordering preserves exact retries',async()=>{
   const {pipelineId,name,version,stages}=wholesale.pipeline;
   const draft={...lead,pipelineId,leadId:randomUUID(),stageId:stages[0].stageId,expectedPipelineVersion:version};
   const save=(expectedVersion,order)=>admin('pipelines/'+pipelineId,{pipelineId,name,expectedVersion,
    stages:order.map(({stageId,name,probability})=>({stageId,name,probability}))},200,'PATCH');
   const {pipeline:renamed}=await save(version,[{...stages[0],name:'Screening'},...stages.slice(1)]);
   await staff('leads',draft,409);
   await staff('leads',{...draft,expectedPipelineVersion:0},400);
   const counts=async()=>rows(`SELECT
    (SELECT count(*)::int FROM leads WHERE tenant_id=$1 AND lead_id=$2) AS leads,
    (SELECT count(*)::int FROM crm_subjects WHERE tenant_id=$1 AND lead_id=$2) AS subjects,
    (SELECT count(*)::int FROM party_events WHERE tenant_id=$1 AND action='lead.created'
      AND details->>'leadId'=$2::uuid::text) AS events`,draft.leadId);
   assert.deepEqual(await counts(),[{leads:0,subjects:0,events:0}]);
   const reviewed={...draft,expectedPipelineVersion:renamed.version};
   const saved=await staff('leads',reviewed,201);
   const [first,second,...terminal]=renamed.stages;
   const {pipeline:reordered}=await save(renamed.version,[second,first,...terminal]);
   assert.equal(reordered.stages[1].stageId,saved.lead.stageId);
   assert.deepEqual(await staff('leads',reviewed),saved);
   await owner('leads',reviewed,409);
   await staff('leads',{...reviewed,expectedPipelineVersion:reordered.version},409);
   await staff('leads',{...reviewed,leadId:randomUUID()},409);
   assert.deepEqual(await counts(),[{leads:1,subjects:1,events:1}]);
  });

  const deals=[];
  const draft={...lead,pipelineId:named.pipelineId,stageId:named.stages[0].stageId};
  await staff('leads',{...draft,leadId:randomUUID(),stageId:open},400);
  for(const expectedCloseDate of ['2030-01-01','2030-02-01']){
   const leadId=randomUUID(),opportunityId=randomUUID();
   await staff('leads',{...draft,leadId,expectedCloseDate},201);
   await staff('leads/'+leadId+'/convert',{...convert,opportunityId,expectedCloseDate},201);
   deals.push({leadId,opportunityId});
  }

  await t.test('pipeline and status filters apply before the lead and opportunity page boundaries',async()=>{
   for(const [list,status,id,absent] of [['leads','converted','leadId','new'],['opportunities','open','opportunityId','won']]){
    const path=list+'?pipelineId='+named.pipelineId;
    for(const offset of [0,1,2]){
     const page=await viewer(path+'&status='+status+'&limit=1&offset='+offset);
     assert.deepEqual(page[list].map(row=>[row.pipelineId,row[id]]),offset===2?[]:[[named.pipelineId,deals[offset][id]]]);
    }
    assert.deepEqual((await viewer(path+'&status='+absent))[list],[]);
    assert.deepEqual((await other(path))[list],[]);
    assert.deepEqual((await viewer(list+'?pipelineId='+randomUUID()))[list],[]);
    await viewer(list+'?pipelineId=invalid',undefined,400);
    await viewer(path+'&pipelineId='+pipelineId,undefined,400);
   }
  });

  await t.test('admin can reorder sparse open stages on a named pipeline without changing existing deals',async()=>{
   const path='opportunities?pipelineId='+named.pipelineId;
   const before=await viewer(path);
   assert.equal(before.opportunities.length,2);
   await reorder(created,route,admin,b.viewer.identityId,history(1,0,deals[0].opportunityId));
   assert.deepEqual(await viewer(path),before);
   assert.deepEqual((await viewer('pipelines')).pipelines[0],primary);
   await owner('pipelines',named,409);
   const stage='opportunities/'+deals[0].opportunityId+'/stage';
   const move={stageId:named.stages[1].stageId,expectedVersion:1,expectedPipelineVersion:1};
   await staff(stage,move,409);
   await staff(stage,{...move,stageId:proposal,expectedPipelineVersion:primary.version},400);
   const {opportunity}=await staff(stage,{...move,expectedPipelineVersion:2});
   assert.equal(opportunity.stageId,move.stageId);
   assert.equal(opportunity.probability,named.stages[1].probability);
  });
  await other('pipelines/default',setup,201);
  const isolated=await other('pipelines',named,201);
  assert.equal(isolated.pipeline.tenantId,b.tenantId);
  assert.equal(isolated.pipeline.version,1);
 });

 await t.test('disabling Sales denies reads and conversion of existing leads without losing their state',async()=>{
  const leadId=randomUUID(),sales={tenantId,code:'sales',reason:'Verify disabled Sales access'};
  await staff('leads',{...lead,leadId},201);
  const retiring=await modules.beginRetirement({...sales,expectedVersion:enabled.version,dependencyReview:true,exportReview:true});
  await modules.disable({...sales,expectedVersion:retiring.version});
  for(const path of ['pipelines','leads','opportunities',history(3)])await owner(path,undefined,403);
  await owner('pipelines',newPipeline('Disabled pipeline'),403);
  await staff(statusPath(leadId),transition('working'),403);
  assert.deepEqual(await statusEvents(leadId),[]);
  await reassign(leadId,a.owner.identityId,403);
  await owner('pipelines/default',{pipelineId,name:'Disabled rename',expectedVersion:2,
   stages:stages.map(({stageId,name,probability})=>({stageId,name,probability}))},403,'PATCH');
  await staff('leads/'+leadId+'/convert',{...convert,opportunityId:randomUUID()},403);
  assert.deepEqual(await rows('SELECT status,version FROM leads WHERE tenant_id=$1 AND lead_id=$2',leadId),[{status:'new',version:1}]);
 });
});
