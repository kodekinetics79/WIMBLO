import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createMarketingCampaignService} from '../server/production/marketingCampaigns.js';
import {createMarketingDefinitionService} from '../server/production/marketingDefinitions.js';

const tenantId=randomUUID(),audienceId=randomUUID(),templateId=randomUUID();
const session=role=>({identityId:randomUUID(),tenantId,membership:{role,status:'active'},tenant:{status:'active'}});
const owner=session('owner'),admin=session('admin'),staff=session('staff');
const draft=(campaignId=null,expectedVersion=0)=>({auth:owner,campaignId,body:{requestId:randomUUID(),expectedVersion,
 name:'Internal review',audienceId,audienceVersion:1,templateId,templateVersion:2}});
const review=(campaignId,{sourceDigest,eligibleCount},expectedVersion=1)=>({auth:admin,campaignId,
 body:{requestId:randomUUID(),expectedVersion,sourceDigest,eligibleCount}});
const view=(campaignId,version,page=1)=>({auth:staff,campaignId,version,page});
function contact(i){
 const party_id=randomUUID();
 return {party_id,party_name:'Member '+i,party_version:1,contact_id:randomUUID(),normalized_value:'member'+i+'@example.invalid',
  contact_version:2,profile_version:3,version:4,decision_contact_version:2,decision_party_id:party_id,
  active:true,is_primary:true,consent:'granted',suppressed:false};
}
function setup(count=1){
 const state={
  audience:{audience_id:audienceId,name:'Club',party_type:'all',version:1,tag:'Club',list_name:null},
  template:{template_id:templateId,name:'Spring',subject:'Subject',body:'Confidential text',version:2,status:'approved'},
  matches:Array.from({length:count},(_,i)=>contact(i)),campaigns:[],recipients:[],batches:[],audits:[],requests:new Map()
 };
 const one=row=>({rows:row?[row]:[]});
 const latest=id=>state.campaigns.findLast(c=>c.campaign_id===id);
 const db={async query(sql,args=[]){
  if(sql.includes('wimblo_crm_write_gate')||sql.includes('pg_advisory_xact_lock'))return one();
  if(sql.startsWith('FETCH')){
   const rows=state.matches.slice(state.index,state.index+256);state.index+=rows.length;return {rows};
  }
  if(sql.startsWith('CLOSE'))return one();
  assert.equal(args[0],tenantId);
  const op=sql.match(/\/\*marketing:([a-z-]+)\*\//)?.[1];
  switch(op){
   case 'actor':return one({role:[owner,admin,staff].find(a=>a.identityId===args[1])?.membership.role});
   case 'request':return one(state.requests.get(args[1]));
   case 'remember':{
    const [,id,actor_identity_id,request_sha256,json]=args;
    state.requests.set(id,{actor_identity_id,request_sha256,result:JSON.parse(json)});break;
   }
   case 'audience':return one(args[1]===audienceId?state.audience:null);
   case 'template':return one(args[1]===templateId?state.template:null);
   case 'preview':state.index=0;return one();
   case 'latest-campaign':return one(latest(args[1]));
   case 'campaigns':
    assert.match(sql,/DISTINCT ON/);assert.match(sql,/ORDER BY .*at DESC/);
    return {rows:state.campaigns.filter(c=>latest(c.campaign_id)===c).reverse().slice(args[1],args[1]+26)};
   case 'campaign':{
    assert.match(sql,/t.version=c.template_version/);assert.match(sql,/a.version=c.audience_version/);
    const row=state.campaigns.find(c=>c.campaign_id===args[1]&&c.version===args[2]);
    return one(row&&{...row,is_current:latest(args[1])===row});
   }
   case 'recipients':
    assert.match(sql,/ORDER BY position/);
    return {rows:state.recipients.filter(r=>r.campaign_id===args[1]&&r.campaign_version===args[2]).slice(args[3],args[3]+26)};
   case 'save-campaign':{
    const [,campaign_id,version,name,audience_id,audience_version,template_id,template_version,status,recipient_count,source_digest]=args;
    state.campaigns.push({campaign_id,version,name,audience_id,audience_version,template_id,template_version,status,recipient_count,
     source_digest,audience_name:state.audience.name,template_name:state.template.name,subject:state.template.subject,body:state.template.body});
    break;
   }
   case 'snapshot':{
    assert.match(sql,/WITH ORDINALITY/);
    const [,campaign_id,campaign_version,offset,json]=args,rows=JSON.parse(json);
    state.batches.push(rows.length);
    for(const [index,r] of rows.entries())state.recipients.push({
     campaign_id,campaign_version,position:offset+index+1,party_id:r.partyId,party_name:r.partyName,party_version:r.partyVersion,
     contact_id:r.contactId,email:r.email,contact_version:r.contactVersion,consent_version:r.consentVersion,profile_version:r.profileVersion
    });
    return {rowCount:rows.length-(state.short?1:0)};
   }
   default:assert.fail(sql);
  }
  return {rowCount:1};
 }};
 const options={clock:()=>new Date('2026-12-20T17:00:00.000Z'),
  tenantPool:{async withTransaction(id,fn){assert.equal(id,tenantId);const before=structuredClone(state);
   try{return await fn(db);}catch(error){Object.assign(state,before);throw error;}
  }},
  moduleService:{async authorize({code,action}){return {allowed:state.disabled!==code&&!(state.paused===code&&action==='write')};}},
  auditService:{async assertActor(tx,id,actor,auth){assert.equal(tx,db);assert.equal(actor,auth.identityId);},
   async recordInTransaction(tx,entry){if(state.fail)throw new Error('Audit failed');state.audits.push(entry);}}
 };
 const definitions=createMarketingDefinitionService(options);
 return {state,preview:(page=1)=>definitions.preview({auth:owner,audienceId,version:1,page}),...createMarketingCampaignService(options)};
}

test('only current audiences and approved templates can create drafts; actor-bound retries preserve original receipt',async()=>{
 const {state,save,list,get}=setup(),input=draft();
 state.template.status='draft';await assert.rejects(save(input),{status:409});state.template.status='approved';
 for(const override of [{templateVersion:1},{audienceVersion:2}])await assert.rejects(save({...input,body:{...input.body,...override}}),{status:409});
 for(const override of [{templateId:randomUUID()},{audienceId:randomUUID()}])await assert.rejects(save({...input,body:{...input.body,...override}}),{status:404});
 const saved=await save(input),{campaignId}=saved;
 assert.deepEqual(saved,{requestId:input.body.requestId,campaignId,version:1,status:'draft',recipientCount:null,sourceDigest:null,replayed:false});
 assert.deepEqual(await save(input),{...saved,replayed:true});
 await assert.rejects(save({...input,auth:admin}),{status:409});
 await assert.rejects(save(draft(campaignId,1)),{status:409});
 const {campaigns:[campaign]}=await list({auth:staff});
 assert.deepEqual(campaign,{campaignId,version:1,name:input.body.name,audienceId,audienceVersion:1,audienceName:'Club',
  templateId,templateVersion:2,templateName:'Spring',status:'draft',recipientCount:null,sourceDigest:null});
 assert.deepEqual(await get(view(campaignId,1)),{campaign,template:{subject:'Subject',body:'Confidential text'},
  recipients:[],page:1,hasMore:false,current:true});
 await assert.rejects(get(view(campaignId,2)),{status:404});
});

test('approval retains every reviewed recipient, stable order and historical version after a withdrawal and new draft',async()=>{
 const {state,save,preview,approve,get,list}=setup(513),{campaignId}=await save(draft());
 const current=await preview(),last=await preview(21);
 const input=review(campaignId,current),result=await approve(input);
 assert.deepEqual(result,{requestId:input.body.requestId,campaignId,version:2,status:'approved',
  recipientCount:513,sourceDigest:current.sourceDigest,replayed:false});
 assert.deepEqual(state.batches,[256,256,1]);
 assert.equal(state.recipients[512].position,513);assert.equal(state.recipients[512].profile_version,3);
 state.matches[0].suppressed=true;
 assert.deepEqual(await approve(input),{...result,replayed:true});
 await assert.rejects(approve(review(campaignId,current,2)),{status:409});
 const next=await save(draft(campaignId,2));assert.equal(next.status,'draft');
 state.template.subject='Changed';state.template.version=3;
 assert.equal((await get(view(campaignId,2))).template.subject,'Subject');
 const page=await get(view(campaignId,2,21));
 assert.deepEqual(page.recipients,last.recipients);assert.equal(page.hasMore,false);assert.equal(page.current,false);
 const first=await get(view(campaignId,2));assert.deepEqual(first.recipients,current.recipients);assert.equal(first.hasMore,true);
 const directory=await list({auth:staff});assert.equal(directory.campaigns.length,1);assert.equal(directory.campaigns[0].version,3);
 assert.equal(state.audits[1].action,'marketing.campaign_approved');
 assert.equal(state.audits[1].targetId,campaignId);
 assert.deepEqual(state.audits[1].details,{version:2,status:'approved',recipientCount:513});
 assert.doesNotMatch(JSON.stringify([state.audits,[...state.requests.values()]]),/@example.invalid|Confidential text|Member 0/);
});

test('changed facts, stale source versions, empty sets, wrong totals or digest abort before approval commits',async()=>{
 const {state,save,approve,preview}=setup(3),{campaignId}=await save(draft()),original=await preview();
 const input=review(campaignId,original);
 state.template.version=3;await assert.rejects(approve(input),{status:409});state.template.version=2;
 state.audience.version=2;await assert.rejects(approve(input),{status:409});state.audience.version=1;
 for(const changed of [{sourceDigest:'0'.repeat(64)},{eligibleCount:2},{eligibleCount:4}]){
  await assert.rejects(approve({...input,body:{...input.body,...changed}}),{status:409});
 }
 state.matches[2].profile_version++;await assert.rejects(approve(input),{status:409});
 state.matches[2].profile_version--;state.matches[0].consent='withdrawn';await assert.rejects(approve(input),{status:409});
 state.matches=[];await assert.rejects(approve(input),{status:409});
 await assert.rejects(approve(review(campaignId,await preview())),{status:409});
 assert.equal(state.campaigns.length,1);assert.equal(state.recipients.length,0);
 assert.equal(state.audits.length,1);assert.equal(state.requests.size,1);
});

test('short recipient insert or failed audit leaves no snapshots, and access is rechecked before replay',async()=>{
 const {state,save,approve,preview,get}=setup(),{campaignId}=await save(draft());
 const input=review(campaignId,await preview());
 state.short=true;await assert.rejects(approve(input),{status:409});state.short=false;
 state.fail=true;await assert.rejects(approve(input),/Audit failed/);state.fail=false;
 assert.equal(state.recipients.length,0);assert.equal(state.campaigns.length,1);
 await approve(input);
 await assert.rejects(approve({...input,auth:staff}),{status:403});
 state.paused='marketing';await assert.rejects(approve(input),{status:403});
 await get(view(campaignId,2));state.disabled='core';await assert.rejects(get(view(campaignId,2)),{status:403});
});
