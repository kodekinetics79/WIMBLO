import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {zonedTime} from '../src/production/workspaceTime.js';
import {renderToStaticMarkup} from 'react-dom/server';
import {runCommand,createRunApi} from '../src/production/MarketingRunsApi.js';
import {NO_EMAIL_PROVIDER} from '../shared/providerNotices.js';

const notice=/Not available yet: no email provider is connected\./g;

function component(react=React,source='MarketingWorkspace'){
 const entry=fileURLToPath(new URL('../src/production/'+source+'.jsx',import.meta.url));
 const result=buildSync({entryPoints:[entry],write:false,platform:'node',bundle:true,format:'cjs',loader:{'.css':'empty'},external:['react']});
 const module={exports:{}};
 new Function('require','module','exports',result.outputFiles[0].text)(id=>{assert.equal(id,'react');return react;},module,module.exports);
 return module.exports;
}
const access={role:'owner',admin:true,writable:true};
const audience={audienceId:randomUUID(),version:1,name:'Supporters',tag:'Blue',list:null,partyType:'person'};
const template={templateId:randomUUID(),version:1,name:'Hello',subject:'Activity update',body:'Two < three\nThanks for your help.',status:'approved'};
const recipient=()=>({partyId:randomUUID(),partyName:'A & B',partyVersion:2,contactId:randomUUID(),contactVersion:1,consentVersion:1,email:'a@example.test'});
const preview={audience,recipients:[recipient()],page:1,hasMore:false,matchedCount:3,eligibleCount:1,excludedCount:2,sourceDigest:'f'.repeat(64)};
const listing=(rows,kind='audiences')=>({[kind]:rows,page:1,hasMore:false});

const tick=()=>new Promise(done=>setImmediate(done));
const fail=status=>{throw Object.assign(new Error('private diagnostic'),{status});};

function find(node,predicate){
 if(!React.isValidElement(node))return;
 if(predicate(node))return node;
 for(const child of React.Children.toArray(node.props.children)){const hit=find(child,predicate);if(hit)return hit;}
}
function setup(name,reply,props={},source){
 const state=[],calls=[],effects=[];
 let i=0;
 const Component=component({...React,
  useState(v){const k=i++;if(!(k in state))state[k]=typeof v==='function'?v():v;return [state[k],n=>state[k]=typeof n==='function'?n(state[k]):n];},
  useRef(v){return state[i++]??={current:v};},useEffect(fn){effects.push(fn);},useMemo(fn){return fn();}},source)[name];
 const client={request:async(path,options)=>{calls.push({path,...options});return reply(path,options,calls.length);}};
 const tree=()=>{i=0;effects.length=0;return Component({client,access,...props});};
 const click=label=>{
  const el=find(tree(),n=>n.type==='button'&&(n.props.children===label||n.props['aria-label']===label));
  assert.ok(el,label);assert.ok(!el.props.disabled);return el.props.onClick();
 };
 const mount=async()=>{tree();const cleanup=effects[0]();await tick();return cleanup;};
 return {calls,tree,click,mount,html:()=>renderToStaticMarkup(tree()),submit:()=>find(tree(),n=>n.type==='form').props.onSubmit({preventDefault(){}})};
}

const draft={campaignId:randomUUID(),name:'Garden update',audienceId:audience.audienceId,audienceName:audience.name,audienceVersion:1,
 templateId:template.templateId,templateName:template.name,templateVersion:1,status:'draft',version:1,sourceDigest:null,recipientCount:null};
const approved={...draft,version:2,status:'approved',sourceDigest:preview.sourceDigest,recipientCount:1};
const detail=(campaign=draft,patch={})=>({campaign,template:{subject:template.subject,body:template.body},current:true,
 recipients:campaign.status==='draft'?[]:preview.recipients,page:1,hasMore:false,...patch});

const path='/marketing/campaigns/'+approved.campaignId+'/test-run';
const at='2026-12-01T00:00:00.000Z';
const event={eventId:randomUUID(),kind:'simulation_completed',at};
const run={runId:randomUUID(),version:2,simulatedCount:1,at,events:[event]};
const status={mode:'test_only',sent:0,current:true,eligible:true,run:null};
const completed={...status,run};
const receipt=(body,patch={})=>({requestId:body.requestId,campaignId:approved.campaignId,version:2,runId:run.runId,simulatedCount:1,sent:0,replayed:false,...patch});
const panel=(reply,props={})=>setup('default',reply,{campaign:approved,current:true,onRecovery(){},onRefused(){},onHistorical(){},...props},'MarketingRuns');
test('the test command binds only the approved version and exact digest, never message fields or addresses',()=>{
 const command=runCommand(access,approved,true,status);
 assert.deepEqual(command.body,{requestId:command.body.requestId,expectedVersion:2,sourceDigest:approved.sourceDigest});
 assert.equal(command.path,path);
 for(const change of [{mode:'disabled'},{eligible:false},{current:false},{run},{sent:1}]){
  assert.throws(()=>runCommand(access,approved,true,{...status,...change}));
 }
 for(const change of [{role:'staff'},{writable:false},{admin:false}])assert.throws(()=>runCommand({...access,...change},approved,true,status));
 assert.throws(()=>runCommand(access,draft,true,status));assert.throws(()=>runCommand(access,approved,false,status));
});
test('staff and ineligible views expose zero sent without a simulation button',async()=>{
 for(const [data,role] of [[status,'staff'],[{...status,eligible:false},'admin']]){
  const h=panel(()=>data,{access:{...access,role}});await h.mount();
  assert.equal(h.calls[0].path,path+'?version=2');assert.match(h.html(),/<dt>Sent<\/dt><dd>0<\/dd>/);
  assert.doesNotMatch(h.html(),/Run simulation|Confirm simulation/);
  assert.match(h.html(),/Test only/);
 }
});
test('without an email provider a campaign with no run shows one plain sentence and no controls',async()=>{
 assert.equal(NO_EMAIL_PROVIDER,'Not available yet: no email provider is connected.');
 const reported=[];
 const h=panel(()=>({...status,mode:'disabled'}),{onUnavailable:value=>reported.push(value)});await h.mount();
 const html=h.html();
 assert.equal(html.match(notice)?.length,1);assert.match(html,/<p[^>]*role="status"[^>]*>Not available yet/);
 assert.doesNotMatch(html,/<button|<dl|Delivery disabled|Review required/);
 assert.deepEqual(reported,[true]);
 const connected=[],test=panel(()=>status,{onUnavailable:value=>connected.push(value)});await test.mount();
 assert.deepEqual(connected,[false]);assert.doesNotMatch(test.html(),notice);
});
test('an existing test run remains visible after later withdrawal or disabled test mode',async()=>{
 const h=panel(()=>({...completed,mode:'disabled',current:false,eligible:false}),{current:false,access:{...access,role:'staff'}});
 await h.mount();const html=h.html();
 assert.match(html,/Simulation completed/);assert.equal(html.match(notice)?.length,1);assert.match(html,/<dt>Simulated<\/dt><dd>1<\/dd>/);
 assert.ok(html.includes(run.runId)&&html.includes(event.eventId));assert.doesNotMatch(html,/Run simulation|delivered/i);
});
test('invalid event and status data cannot imply delivery or enable a second attempt',async()=>{
 for(const change of [{sent:1},{eligible:'yes'},{mode:'live'},{current:false},{run:{...run,events:[]}},{run:{...run,version:1}},
  {run:{...run,events:[event,event]}},{run:{...run,events:[{...event,kind:'delivered'}]}},{run:{...run,simulatedCount:7}},
  {run:{...run,events:[{...event,at:'bad'}]}}]){
  const api=createRunApi({request:async()=>({...completed,...change})});
  await assert.rejects(api.status(approved));
 }
 const command=runCommand(access,approved,true,status);
 for(const change of [{replayed:1},{campaignId:randomUUID()},{version:3},{sent:1},{simulatedCount:0},{runId:'bad'},{requestId:randomUUID()}]){
  const api=createRunApi({request:async()=>receipt(command.body,change)});
  await assert.rejects(api.simulate(approved,command));
 }
});
test('stale approval status removes simulation until new evidence is reviewed',async()=>{
 const h=panel((p,o,n)=>n===1?status:n===2?fail(409):{...status,eligible:false});
 await h.mount();h.click('Run simulation');assert.ok(h.html().includes(approved.sourceDigest));await h.submit();
 assert.match(h.html(),/Review required\./);assert.doesNotMatch(h.html(),/Run simulation|Confirm simulation|private diagnostic/);
 await h.click('Refresh test run');assert.match(h.html(),/Review required/);assert.doesNotMatch(h.html(),/Run simulation/);
});
test('lost reply, keep and resume retries one exact command and rechecks the retained event',async()=>{
 const locks=[];
 const h=panel((p,{body},n)=>n===1?status:n===2?fail(503):n===3?receipt(body,{replayed:true}):{...completed,eligible:false},
  {onRecovery:value=>locks.push(value)});
 await h.mount();h.click('Run simulation');await h.submit();assert.match(h.html(),/Save unconfirmed/);
 h.click('Keep for retry');assert.equal(locks.at(-1),true);assert.doesNotMatch(h.html(),/Refresh test run|Run simulation/);
 h.click('Resume save');await h.submit();await tick();
 assert.equal(h.calls[1].body,h.calls[2].body);assert.equal(h.calls[2].path,path);assert.equal(h.calls[3].path,path+'?version=2');
 assert.equal(locks.at(-1),false);assert.match(h.html(),/Simulation completed/);assert.doesNotMatch(h.html(),/Run simulation/);
});
test('an accepted reply followed by a missing or wrong run retries only the status read',async()=>{
 const h=panel((p,{body},n)=>n===1?status:n===2?receipt(body):n===3?status:n===4?{...completed,run:{...run,runId:randomUUID()}}:completed);
 await h.mount();h.click('Run simulation');await h.submit();await tick();
 assert.match(h.html(),/accepted/i);assert.doesNotMatch(h.html(),/Run simulation/);await h.click('Refresh test run');
 assert.doesNotMatch(h.html(),/Simulation completed|Run simulation/);await h.click('Refresh test run');
 assert.match(h.html(),/Simulation completed/);assert.equal(h.calls.filter(c=>c.method==='POST').length,1);
});
test('the campaign parent only mounts the panel when approved and prevents unmount during recovery',async()=>{
 const locks=[];
 const h=setup('default',(path,o,n)=>n===1?listing([approved],'campaigns'):n===2?detail(approved):detail(draft,{current:false}),
  {onRecovery:flag=>locks.push(flag)},'MarketingCampaigns');
 await h.mount();await h.click('Open campaign');
 const child=find(h.tree(),n=>n.type.name==='MarketingRuns');
 assert.equal(child.props.campaign.campaignId,approved.campaignId);
 child.props.onRecovery(true);
 for(const label of ['Back to campaigns','Previous version','Edit campaign'])assert.ok(find(h.tree(),n=>n.props.children===label).props.disabled);
 assert.equal(locks.at(-1),true);child.props.onRecovery(false);await h.click('Previous version');
 assert.equal(find(h.tree(),n=>n.type.name==='MarketingRuns'),undefined);
});
test('loss of authority clears the enclosing campaign data and late replies after unmount are ignored',async()=>{
 const denied=[];const h=panel((p,o,n)=>n===1?status:fail(403),{onRefused:code=>denied.push(code)});
 await h.mount();h.click('Run simulation');await h.submit();assert.deepEqual(denied,[403]);
 let finish;const late=panel(()=>new Promise(done=>{finish=done;}));
 const cleanup=await late.mount();cleanup();finish(completed);await tick();
 assert.ok(late.calls[0].signal.aborted);assert.doesNotMatch(late.html(),/Simulation completed/);
});

test('run times read in the workspace time zone and language',async()=>{
 for(const [timeZone,locale] of [['America/Los_Angeles','de-DE'],['Asia/Tokyo','en-GB']]){
  const h=panel(()=>completed,{access:{...access,timeZone,locale}});await h.mount();const html=h.html();
  assert.equal(html.split(zonedTime(at,timeZone,locale)).length-1,2,timeZone);assert.doesNotMatch(html,/ UTC/);
 }
});
