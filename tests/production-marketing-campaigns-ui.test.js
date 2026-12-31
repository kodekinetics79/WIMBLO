import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {draftCommand,approvalCommand,createCampaignApi} from '../src/production/MarketingCampaignsApi.js';
import {declined,saysNotSent,saysStillUnconfirmed} from './declined-support.js';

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
const receipt=(body,patch={})=>({requestId:body.requestId,campaignId:draft.campaignId,version:body.expectedVersion+1,
 status:'approved',sourceDigest:preview.sourceDigest,recipientCount:1,replayed:false,...patch});
const list=(campaign=draft)=>listing([campaign],'campaigns');
const base='/marketing/campaigns';
const route=(path,answer=preview)=>path.startsWith('/marketing/templates?')?listing([template],'templates'):
 path.startsWith('/marketing/audiences?')?listing([audience]):path.includes('/preview?')?answer:path.startsWith(base+'?')?list():detail();
const workspace=(reply,props={})=>setup('default',reply,{onRecovery(){},...props},'MarketingCampaigns');
function dialog(h,reply){
 const {client,...props}=find(h.tree(),n=>n.type.name==='CampaignDialog').props;
 return setup('CampaignDialog',reply,props,'MarketingCampaigns');
}
const input=(f,name,value)=>find(f.tree(),n=>n.props.name===name).props.onChange({target:{value}});
test('draft creation binds exact source revisions, approved templates only, and allows a fresh draft after approval',()=>{
 const cmd=draftCommand(access,null,' Garden update ',audience,template);
 const {requestId,...fields}=cmd.body;
 assert.ok(requestId);assert.equal(cmd.path,base);
 assert.deepEqual(fields,{name:draft.name,audienceId:draft.audienceId,audienceVersion:1,templateId:draft.templateId,templateVersion:1,expectedVersion:0});
 assert.throws(()=>draftCommand(access,detail(),draft.name,audience,template));
 const fresh=draftCommand(access,detail(approved),draft.name,audience,template);
 assert.equal(fresh.path,base+'/'+draft.campaignId);assert.equal(fresh.body.expectedVersion,2);
 assert.throws(()=>draftCommand(access,detail(approved,{current:false}),draft.name,audience,template));
 assert.throws(()=>draftCommand(access,null,draft.name,audience,{...template,status:'draft'}));
 for(const name of [' ','<b>','x\ny','\ud800','a'.repeat(121)])assert.throws(()=>draftCommand(access,null,name,audience,template));
});
test('approval submits count and digest without recipients, template or delivery fields',()=>{
 const command=approvalCommand(access,detail(),preview);
 assert.equal(command.path,base+'/'+draft.campaignId+'/approve');
 assert.deepEqual(command.body,{requestId:command.body.requestId,expectedVersion:1,sourceDigest:preview.sourceDigest,eligibleCount:1});
 for(const change of [{eligibleCount:0},{sourceDigest:'bad'},{audience:{...audience,version:2}}])
  assert.throws(()=>approvalCommand(access,detail(),{...preview,...change}));
 for(const invalid of [detail(approved),detail(draft,{current:false})])assert.throws(()=>approvalCommand(access,invalid,preview));
 assert.throws(()=>approvalCommand({...access,role:'staff'},detail(),preview));
});
test('malformed campaign details and altered approval receipts cannot replace an exact review',async()=>{
 for(const invalid of [detail(draft,{recipients:preview.recipients}),detail({...draft,sourceDigest:preview.sourceDigest}),
  detail(draft,{current:null}),detail(approved,{recipients:[]}),detail(approved,{page:2}),detail(approved,{hasMore:true}),
  detail(approved,{template:{subject:'Title',body:'<b>x</b>'}})]){
  const api=createCampaignApi({request:async()=>invalid});
  await assert.rejects(api.detail(draft.campaignId,invalid.campaign.version,1));
 }
 const cmd=approvalCommand(access,detail(),preview);
 for(const patch of [{sourceDigest:'a'.repeat(64)},{version:1},{recipientCount:9},{requestId:randomUUID()},{campaignId:randomUUID()}])
  await assert.rejects(createCampaignApi({request:async()=>receipt(cmd.body,patch)}).save(cmd));
});
test('staff read retained recipients and historical draft versions without editing or approving',async()=>{
 const h=workspace((path,opts,n)=>[list(approved),detail(approved),detail(draft,{current:false}),detail(approved)][n-1],
  {access:{...access,role:'staff'}});
 await h.mount();assert.doesNotMatch(h.html(),/New campaign/);await h.click('Open campaign');
 assert.match(h.html(),/Recipient snapshot/);assert.match(h.html(),/a@example.test/);assert.doesNotMatch(h.html(),/Not sent/);
 assert.doesNotMatch(h.html(),/Edit campaign|Approve campaign/);await h.click('Previous version');
 assert.match(h.html(),/Historical/);assert.doesNotMatch(h.html(),/a@example.test|Preview recipients|Edit campaign/);
 await h.click('Next version');assert.match(h.calls.at(-1).path,/version=2&page=1$/);
});
test('a changed grant returns 409, removes stale recipients, and requires a fresh review',async()=>{
 let live=preview;
 const h=workspace(path=>route(path,live));await h.mount();await h.click('Open campaign');await h.click('Preview recipients');
 assert.match(h.html(),/a@example.test/);h.click('Approve campaign');
 const f=dialog(h,()=>fail(409));assert.match(f.html(),/Activity update/);assert.ok(f.html().includes(preview.sourceDigest));
 await f.submit();assert.match(h.html(),/Review required/);assert.doesNotMatch(h.html(),/a@example.test|Approve campaign/);
 live={...preview,eligibleCount:0,excludedCount:3,recipients:[],sourceDigest:'a'.repeat(64)};
 await h.click('Reload');await h.click('Preview recipients');assert.match(h.html(),/No eligible recipients/);assert.doesNotMatch(h.html(),/Approve campaign/);
});
test('approval recovery binds the original request even after withdrawal and never repeats accepted writes on GET failure',async()=>{
 const locks=[];
 let reads=0;
 const h=workspace(path=>path.includes('version=2')?(++reads===1?fail(503):detail(approved,{current:false})):route(path),{onRecovery:x=>locks.push(x)});
 await h.mount();await h.click('Open campaign');await h.click('Preview recipients');h.click('Approve campaign');
 const f=dialog(h,()=>fail(503));await f.submit();assert.match(f.html(),/Save unconfirmed/);f.click('Keep for retry');
 assert.equal(locks.at(-1),true);assert.doesNotMatch(h.html(),/Edit campaign|Back to campaigns|a@example.test/);
 h.click('Resume save');const retry=dialog(h,(path,{body})=>receipt(body,{replayed:true}));await retry.submit();await tick();
 assert.equal(f.calls[0].body,retry.calls[0].body);assert.equal(locks.at(-1),false);assert.match(h.html(),/accepted/);
 await h.click('Reload');assert.match(h.html(),/Historical/);assert.match(h.html(),/a@example.test/);
 assert.doesNotMatch(h.html(),/Approve campaign/);assert.ok(h.calls.every(call=>!call.method));
});
test('picker pages support approved templates beyond a full page of drafts and retain the selected audience',async()=>{
 const h=workspace(()=>listing([],'campaigns'));await h.mount();h.click('New campaign');
 const first={...listing(Array.from({length:25},()=>({...template,status:'draft',templateId:randomUUID()})),'templates'),hasMore:true};
 const f=dialog(h,path=>path.startsWith('/marketing/audiences')?listing([audience]):path.endsWith('=1')?first:{...listing([template],'templates'),page:2});
 await f.mount();input(f,'name',draft.name);input(f,'audienceId',audience.audienceId);
 assert.doesNotMatch(f.html(),/Hello/);await f.click('Next templates');assert.match(f.html(),/Hello/);
 input(f,'templateId',template.templateId);assert.equal(find(f.tree(),n=>n.props.name==='audienceId').props.value,audience.audienceId);
});
test('stale template prevents approval even with an unchanged audience and a prior draft',async()=>{
 const h=workspace(path=>path.startsWith('/marketing/templates?')?listing([{...template,version:2,status:'draft'}],'templates'):route(path));
 await h.mount();await h.click('Open campaign');await h.click('Preview recipients');
 assert.match(h.html(),/Review required/);assert.doesNotMatch(h.html(),/Approve campaign|a@example.test/);
});

test('current approved template and audience are located beyond page one before requesting any live recipients',async()=>{
 const first=kind=>({...listing(Array.from({length:25},()=>kind==='templates'?{...template,templateId:randomUUID()}:
  {...audience,audienceId:randomUUID()}),kind),hasMore:true});
 const h=workspace(path=>{
  for(const kind of ['templates','audiences']){
   if(path.startsWith('/marketing/'+kind+'?'))return path.endsWith('=1')?first(kind):{...listing([kind==='templates'?template:audience],kind),page:2};
  }
  return route(path);
 });
 await h.mount();await h.click('Open campaign');await h.click('Preview recipients');
 assert.match(h.html(),/Approve campaign/);
 assert.deepEqual(h.calls.slice(2,-1).map(c=>c.path).sort(),[
  '/marketing/audiences?page=1','/marketing/audiences?page=2','/marketing/templates?page=1','/marketing/templates?page=2'
 ]);
 assert.match(h.calls.at(-1).path,/preview\?version=1&page=1$/);
});
test('a changed full-set digest on a later live page clears all stale recipients and blocks approval',async()=>{
 const first={...preview,eligibleCount:26,matchedCount:28,recipients:Array.from({length:25},recipient),hasMore:true};
 const next={...first,sourceDigest:'b'.repeat(64),page:2,hasMore:false,recipients:[recipient()]};
 const h=workspace(path=>route(path,path.endsWith('page=2')?next:first));await h.mount();
 await h.click('Open campaign');await h.click('Preview recipients');await h.click('Next recipients');
 assert.match(h.html(),/Review required/);assert.doesNotMatch(h.html(),/a@example.test|Approve campaign/);
});
test('snapshot paging uses the exact approved revision throughout, with no live audience reads',async()=>{
 const row={...approved,recipientCount:26};
 const first=detail(row,{current:false,hasMore:true,recipients:Array.from({length:25},recipient)});
 const next=detail(row,{page:2,current:false,recipients:[{...recipient(),email:'last@example.test'}]});
 const h=workspace((path,opts,n)=>[list({...draft,version:3}),detail({...draft,version:3}),first,next,first][n-1]);
 await h.mount();await h.click('Open campaign');await h.click('Previous version');await h.click('Next recipients');
 assert.match(h.html(),/last@example.test/);assert.match(h.calls[3].path,/version=2&page=2$/);
 await h.click('Previous recipients');assert.match(h.calls[4].path,/version=2&page=1$/);assert.ok(h.calls.every(c=>c.path.startsWith(base)));
});
test('new campaign save uses the selected IDs and returns to the verified draft; edit retains both choices',async()=>{
 const h=workspace((path,opts,n)=>n===1?listing([],'campaigns'):detail());
 await h.mount();h.click('New campaign');
 const f=dialog(h,(path,{body})=>body?receipt(body,{status:'draft',recipientCount:null,sourceDigest:null}):route(path));
 await f.mount();input(f,'name',draft.name);input(f,'audienceId',draft.audienceId);input(f,'templateId',draft.templateId);
 await f.submit();await tick();assert.match(h.html(),/Draft saved/);assert.match(h.html(),/Preview recipients/);
 const posted=f.calls.at(-1).body;assert.equal(posted.audienceId,draft.audienceId);assert.equal(posted.templateId,draft.templateId);
 h.click('Edit campaign');const g=dialog(h,path=>route(path));await g.mount();
 for(const field of ['audienceId','templateId'])assert.equal(find(g.tree(),n=>n.props.name===field).props.value,draft[field]);
 await g.submit();assert.match(g.html(),/Change the campaign/);assert.ok(g.calls.every(c=>!c.method));
});
test('closing during a draft save cancels the fetch and resumes the identical command, without loading a changed source',async()=>{
 let done;
 const h=workspace((path,opts,n)=>n===1?listing([],'campaigns'):detail());await h.mount();h.click('New campaign');
 const f=dialog(h,(path,{body})=>body?new Promise(resolve=>{done=resolve;}):route(path));
 await f.mount();input(f,'name',draft.name);input(f,'audienceId',draft.audienceId);input(f,'templateId',draft.templateId);
 const inFlight=f.submit(),first=f.calls.at(-1);f.click('Keep for retry');assert.ok(first.signal.aborted);
 done(receipt(first.body,{status:'draft',recipientCount:null,sourceDigest:null}));await inFlight;
 h.click('Resume save');const retry=dialog(h,(path,{body})=>receipt(body,{status:'draft',recipientCount:null,sourceDigest:null,replayed:true}));
 await retry.mount();assert.equal(retry.calls.length,0);await retry.submit();await tick();
 assert.equal(retry.calls[0].body,first.body);assert.match(h.html(),/Draft saved/);
});
test('access refusal hides current addresses and an unmounted read cannot present a late recipient list',async()=>{
 const h=workspace(path=>path.includes('/preview?')?fail(403):route(path));
 await h.mount();await h.click('Open campaign');await h.click('Preview recipients');
 assert.match(h.html(),/Sign out and sign in again/);assert.doesNotMatch(h.html(),/Approve campaign|a@example.test|private diagnostic/);
 let finish;
 const late=workspace(path=>path.includes('/preview?')?new Promise(done=>{finish=done;}):route(path));
 const unmount=await late.mount();await late.click('Open campaign');const request=late.click('Preview recipients');await tick();
 unmount();finish(preview);await request;
 assert.ok(late.calls.at(-1).signal.aborted);assert.doesNotMatch(late.html(),/a@example.test|Approve campaign/);
});

test('results controls are left out when the test run panel reports that no email provider is connected',async()=>{
 const h=workspace(path=>path.startsWith(base+'?')?list(approved):path.startsWith(base+'/')?detail(approved):route(path));
 await h.mount();await h.click('Open campaign');
 const part=name=>find(h.tree(),n=>n.type?.name===name);
 assert.ok(part('MarketingResults'));
 part('MarketingRuns').props.onUnavailable(true);
 assert.ok(!part('MarketingResults'));assert.ok(part('MarketingRuns'));
 part('MarketingRuns').props.onUnavailable(false);
 assert.ok(part('MarketingResults'));
});
test('a campaign change not sent because confirmation was cancelled is not called unconfirmed until it is a retry',async()=>{
 const open=async()=>{const h=workspace(path=>route(path));await h.mount();await h.click('Open campaign');await h.click('Preview recipients');h.click('Approve campaign');return h;};
 const f=dialog(await open(),declined);await f.submit();saysNotSent(f.html());
 let tries=0;
 const lost=dialog(await open(),()=>++tries===1?fail(503):declined());
 await lost.submit();await lost.submit();saysStillUnconfirmed(lost.html());assert.match(lost.html(),/Retry save/);
});
