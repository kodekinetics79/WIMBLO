import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createMarketingDefinitionService,reviewMarketingAudience} from '../server/production/marketingDefinitions.js';

const tenantId=randomUUID();
const session=role=>({identityId:randomUUID(),tenantId,membership:{role,status:'active'},tenant:{status:'active'}});
const owner=session('owner'),admin=session('admin'),staff=session('staff');
const audience=(audienceId=null,expectedVersion=0)=>({auth:owner,audienceId,
 body:{requestId:randomUUID(),expectedVersion,name:'Supporters',partyType:'person',tag:'Active',list:'Spring'}});
const template=(templateId=null,expectedVersion=0)=>({auth:owner,templateId,
 body:{requestId:randomUUID(),expectedVersion,name:'News',subject:'Quarterly report',body:'Welcome,\n\nProject news'}});
const approve=(templateId,expectedVersion)=>({auth:admin,templateId,body:{requestId:randomUUID(),expectedVersion}});
function contact(i){
 const id='party-'+i;
 return {party_id:id,party_name:'Community '+i,contact_id:'contact-'+i,normalized_value:'member'+i+'@example.invalid',
  party_version:2,contact_version:3,profile_version:4,is_primary:true,active:true,consent:'granted',version:5,
  suppressed:false,decision_contact_version:3,decision_party_id:id};
}
function setup(){
 const state={audiences:[],templates:[],requests:new Map(),audits:[],matches:[],fetches:0,closed:0};
 const one=row=>({rows:row?[row]:[]});
 const db={async query(sql,args=[]){
  if(sql.includes('wimblo_crm_write_gate')||sql.includes('pg_advisory_xact_lock'))return one();
  if(sql.startsWith('FETCH')){
   assert.match(sql,/FETCH FORWARD 256/);state.fetches++;
   const rows=state.matches.slice(state.index,state.index+256);state.index+=rows.length;return {rows};
  }
  if(sql.startsWith('CLOSE')){state.closed++;return one();}
  assert.equal(args[0],tenantId);
  const op=sql.match(/\/\*marketing:([a-z-]+)\*\//)?.[1];
  switch(op){
   case 'actor':return one({role:[owner,admin,staff].find(a=>a.identityId===args[1])?.membership.role});
   case 'request':return one(state.requests.get(args[1]));
   case 'remember':{
    const [,requestId,actor_identity_id,request_sha256,json]=args;
    state.requests.set(requestId,{actor_identity_id,request_sha256,result:JSON.parse(json)});break;
   }
   case 'audience':return one(state.audiences.findLast(a=>a.audience_id===args[1]));
   case 'template':return one(state.templates.findLast(t=>t.template_id===args[1]));
   case 'save-audience':{
    const [,audience_id,version,name,party_type,tag,list_name]=args;
    state.audiences.push({audience_id,version,name,party_type,tag,list_name});break;
   }
   case 'save-template':{
    const [,template_id,version,name,subject,body,status]=args;
    state.templates.push({template_id,version,name,subject,body,status});break;
   }
   case 'audiences':case 'templates':{
    assert.match(sql,/DISTINCT ON/);assert.match(sql,/ORDER BY at DESC/);assert.match(sql,/LIMIT 26/);
    const id=op==='audiences'?'audience_id':'template_id';
    return {rows:Array.from(new Map(state[op].map(r=>[r[id],r])).values()).reverse().slice(args[1],args[1]+26)};
   }
   case 'preview':
    assert.match(sql,/NO SCROLL CURSOR/);assert.match(sql,/ORDER BY p.party_id/);
    assert.match(sql,/is_deceased=false/);assert.match(sql,/org.party_id IS NOT NULL/);
    assert.match(sql,/crm_party_profiles/);assert.match(sql,/marketing_contact_events/);
    assert.match(sql,/ANY\(profile.tags\)/);assert.match(sql,/ANY\(profile.lists\)/);
    assert.match(sql,/c.status='active'/);assert.match(sql,/c.is_primary/);
    assert.match(sql,/LEFT JOIN contact_points c ON c.tenant_id=p.tenant_id AND c.party_id=p.party_id/);
    assert.equal(sql.match(/FROM parties p/g).length,1);
    assert.deepEqual(args,[tenantId,'person','Active','Spring',null,null,null]);assert.match(sql,/wimblo_crm_giving_match\(p.party_id/);state.index=0;return one();
   default:assert.fail(sql);
  }
  return {rowCount:1};
 }};
 const service=createMarketingDefinitionService({
  clock:()=>new Date('2026-12-20T12:34:00.000Z'),
  tenantPool:{async withTransaction(id,fn){assert.equal(id,tenantId);const before=structuredClone(state);
   try{return await fn(db);}catch(error){Object.assign(state,before);throw error;}
  }},
  moduleService:{async authorize({code,action},tx){
   assert.equal(tx,db);return {allowed:state.disabled!==code&&!(state.paused===code&&action==='write')};
  }},
  auditService:{async assertActor(tx,id,actor,auth){
   assert.equal(tx,db);assert.equal(actor,auth.identityId);
  },async recordInTransaction(tx,entry){
   assert.equal(tx,db);if(state.failAudit)throw new Error('Audit failed');state.audits.push(entry);
  }}
 });
 return {state,db,...service};
}

test('audiences are versioned, reject no-ops and actor-bound replay never appends after an edit',async()=>{
 const {state,audiences,saveAudience,preview}=setup();
 const input=audience(),saved=await saveAudience(input),{audienceId}=saved;
 assert.deepEqual(saved,{requestId:input.body.requestId,audienceId,version:1,replayed:false});
 assert.deepEqual(await audiences({auth:staff}),{audiences:[{audienceId,name:'Supporters',version:1,partyType:'person',
  tag:'Active',list:'Spring'}],page:1,hasMore:false});
 await assert.rejects(saveAudience({...input,auth:admin}),{status:409});
 await assert.rejects(saveAudience(audience(audienceId,1)),{status:409});
 const edit=audience(audienceId,1);edit.body.tag=null;
 await saveAudience(edit);await assert.rejects(saveAudience(audience(audienceId,1)),{status:409});
 assert.deepEqual(await saveAudience(input),{...saved,replayed:true});
 assert.equal(state.audiences.length,2);assert.equal(state.audits.length,2);
 assert.equal(state.audits[0].action,'marketing.audience_saved');
 await assert.rejects(preview({auth:staff,audienceId,version:1}),{status:409});
 await assert.rejects(preview({auth:staff,audienceId:randomUUID(),version:1}),{status:404});
});

test('preview scans all matching parties once, including past 500; every page shares full counts and one digest',async()=>{
 const {state,saveAudience,preview}=setup(),{audienceId}=await saveAudience(audience());
 const input={auth:staff,audienceId,version:1};
 state.matches=Array.from({length:501},(_,i)=>contact(i));
 const first=await preview(input),last=await preview({...input,page:21});
 assert.equal(state.fetches,4);assert.equal(state.closed,2);
 assert.equal(first.matchedCount,501);assert.equal(first.eligibleCount,501);assert.equal(first.excludedCount,0);
 assert.match(first.sourceDigest,/^[a-f0-9]{64}$/);assert.equal(first.sourceDigest,last.sourceDigest);
 assert.equal(first.recipients.length,25);assert.equal(first.hasMore,true);
 assert.equal(last.page,21);assert.equal(last.hasMore,false);
 assert.deepEqual(last.recipients,[{partyId:'party-500',partyName:'Community 500',partyVersion:2,contactId:'contact-500',
  email:'member500@example.invalid',contactVersion:3,consentVersion:5}]);
 const beyond=await preview({...input,page:22});
 assert.deepEqual(beyond.recipients,[]);assert.equal(beyond.sourceDigest,first.sourceDigest);
 for(const [field,value] of Object.entries({party_name:'Different',party_version:3,normalized_value:'changed@example.invalid',
   version:7,profile_version:10,contact_id:'new-contact'})){
  state.matches[500]={...contact(500),[field]:value};
  assert.notEqual((await preview(input)).sourceDigest,first.sourceDigest,field);
 }
 state.matches[500]={...contact(500),contact_version:4,decision_contact_version:4};
 assert.notEqual((await preview(input)).sourceDigest,first.sourceDigest);
 state.matches[500].suppressed=true;
 const after=await preview(input);
 assert.notEqual(after.sourceDigest,first.sourceDigest);assert.equal(after.eligibleCount,500);
});

test('snapshot callback receives the same authorized set and digest at an exact batch boundary',async()=>{
 const {state,db,saveAudience,preview}=setup(),{audienceId}=await saveAudience(audience());
 state.matches=Array.from({length:512},(_,i)=>contact(i));
 state.matches[256].suppressed=true;
 const sizes=[],facts=[];
 const summary=await reviewMarketingAudience({db,tenantId},{audienceId,version:1,onBatch:async batch=>{
  sizes.push(batch.length);facts.push(...batch);
 }});
 assert.deepEqual(sizes,[256,255]);assert.equal(state.fetches,3);
 assert.equal(facts.length,511);assert.equal(facts.at(-1).partyId,'party-511');
 assert.equal(facts[0].profileVersion,4);assert.equal(facts.some(f=>f.partyId==='party-256'),false);
 assert.deepEqual(summary,await preview({auth:owner,audienceId,version:1}));
});

test('counts missing and ineligible sources without exposing excluded recipients, and distinguishes empty audiences',async()=>{
 const {state,saveAudience,preview,excluded}=setup(),{audienceId}=await saveAudience(audience());
 const input={auth:owner,audienceId,version:1};
 const empty=await preview(input);
 assert.equal(empty.matchedCount,0);assert.equal(empty.hasMore,false);
 const second=await saveAudience(audience());
 assert.notEqual((await preview({...input,audienceId:second.audienceId})).sourceDigest,empty.sourceDigest);
 state.matches=[{},...[
  {active:false},{is_primary:false},{decision_contact_version:1},{decision_party_id:'other'},{consent:'withdrawn'},
  {suppressed:true},{consent:null}
 ].map((overrides,i)=>({...contact(i),...overrides}))];
 const result=await preview(input);
 assert.equal(result.matchedCount,8);assert.equal(result.excludedCount,8);assert.equal(result.eligibleCount,0);
 assert.equal(result.sourceDigest,empty.sourceDigest);
 assert.deepEqual(result.recipients,[]);assert.ok(!JSON.stringify(result).includes('@example.invalid'));
 // The excluded list names each person with one reason, and never an address.
 const why=await excluded(input);
 assert.equal(why.excludedCount,8);assert.equal(why.people.length,8);
 assert.equal(why.reasons.reduce((sum,row)=>sum+row.count,0),8);
 assert.deepEqual(why.people.slice(1).map(row=>row.reason),['inactive','changed','changed','changed','withdrawn','suppressed','unknown']);
 assert.equal(why.people[0].reason,'no_email');
 assert.ok(!JSON.stringify(why).includes('@example.invalid'));
});

test('approval copies the exact draft, changes replace it with a new draft and private content stays out of receipts and audits',async()=>{
 const {state,templates,saveTemplate,approve:accept}=setup();
 const input=template(),created=await saveTemplate(input),{templateId}=created;
 assert.equal(created.status,'draft');
 const request=approve(templateId,1),approved=await accept(request);
 assert.deepEqual(approved,{requestId:request.body.requestId,templateId,status:'approved',version:2,replayed:false});
 const [record]=(await templates({auth:staff})).templates;
 assert.deepEqual(record,{templateId,name:input.body.name,subject:input.body.subject,body:input.body.body,status:'approved',version:2});
 await assert.rejects(accept(approve(templateId,2)),{status:409});
 await assert.rejects(saveTemplate(template(templateId,2)),{status:409});
 const edit=template(templateId,2);edit.body.subject='Revised subject';
 const changed=await saveTemplate(edit);
 assert.equal(changed.status,'draft');assert.equal(changed.version,3);
 assert.deepEqual(await accept(request),{...approved,replayed:true});
 await assert.rejects(accept(approve(templateId,2)),{status:409});
 assert.deepEqual(state.audits.map(a=>a.action),['marketing.template_saved','marketing.template_approved','marketing.template_saved']);
 const logged=JSON.stringify([state.audits,[...state.requests.values()]]);
 assert.ok(!logged.includes(input.body.subject));assert.ok(!logged.includes('Project news'));
});

test('latest definitions only, 25 per page, all roles and lifecycles checked on writes and retries',async()=>{
 const {state,templates,saveTemplate,saveAudience}=setup();
 const first=template();await saveTemplate(first);
 for(let i=0;i<25;i++)await saveTemplate(template());
 assert.equal((await templates({auth:staff})).hasMore,true);
 const last=await templates({auth:staff,page:2});assert.equal(last.templates.length,1);assert.equal(last.hasMore,false);
 await assert.rejects(saveAudience({...audience(),auth:staff}),{status:403});
 await assert.rejects(templates({auth:session('viewer')}),{status:403});
 state.paused='marketing';await templates({auth:staff});await assert.rejects(saveTemplate(first),{status:403});
 state.disabled='core';await assert.rejects(templates({auth:owner}),{status:403});
 state.disabled=null;state.paused=null;state.failAudit=true;
 await assert.rejects(saveAudience(audience()),/Audit failed/);assert.equal(state.audiences.length,0);
});
