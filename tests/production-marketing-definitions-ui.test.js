import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {definitionCommand,createDefinitionsApi} from '../src/production/MarketingDefinitionsApi.js';
import {declined,saysNotSent,saysStillUnconfirmed} from './declined-support.js';

function component(react=React,source='MarketingWorkspace'){
 const entry=fileURLToPath(new URL('../src/production/'+source+'.jsx',import.meta.url));
 const result=buildSync({entryPoints:[entry],write:false,platform:'node',bundle:true,format:'cjs',loader:{'.css':'empty'},external:['react']});
 const module={exports:{}};
 new Function('require','module','exports',result.outputFiles[0].text)(id=>{assert.equal(id,'react');return react===React?react:{...react,useContext:context=>context._currentValue};},module,module.exports);
 return module.exports;
}
const access={role:'owner',admin:true,writable:true};
const audience={audienceId:randomUUID(),version:1,name:'Supporters',tag:'Blue',list:null,partyType:'person'};
const template={templateId:randomUUID(),version:1,name:'Hello',subject:'Activity update',body:'Two < three\nThanks for your help.',status:'draft'};
const recipient=()=>({partyId:randomUUID(),partyName:'A & B',partyVersion:2,contactId:randomUUID(),contactVersion:1,consentVersion:1,email:'a@example.test'});
const preview={audience,recipients:[recipient()],page:1,hasMore:false,matchedCount:3,eligibleCount:1,excludedCount:2,sourceDigest:'f'.repeat(64)};
const listing=(rows,kind='audiences')=>({[kind]:rows,page:1,hasMore:false});
const receipt=(body,patch={})=>({requestId:body.requestId,templateId:template.templateId,version:body.expectedVersion+1,status:'draft',replayed:false,...patch});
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
const definitions=(reply,props={})=>setup('default',reply,{kind:'audiences',onRecovery(){},...props},'MarketingDefinitions');
function dialog(h,reply){
 const {client,...props}=find(h.tree(),n=>n.type.name==='DefinitionDialog').props;
 return setup('DefinitionDialog',reply,props,'MarketingDefinitions');
}
const input=(form,name,value)=>find(form.tree(),n=>n.props.name===name).props.onChange({target:{value}});
test('permissions open first and refetch when returning, with blocked navigation during uncertain writes',async()=>{
 const h=setup('MarketingSession',()=>listing([],'contacts'));
 await h.mount();assert.match(h.html(),/Find a contact/);h.click('Audiences');assert.doesNotMatch(h.html(),/Find a contact/);
 const child=find(h.tree(),n=>n.props.kind==='audiences');child.props.onRecovery(true);
 assert.ok(find(h.tree(),n=>n.props.children==='Templates').props.disabled);child.props.onRecovery(false);
 await h.click('Email permissions');assert.equal(h.calls.length,2);assert.match(h.html(),/Find a contact/);
});
test('audience create normalizes optional filters, requires an actual edit and rejects disallowed characters',()=>{
 const row={name:' One ',tag:' ',list:' Circle ',partyType:'organization'};
 const cmd=definitionCommand('audiences',access,null,row);
 assert.equal(cmd.path,'/marketing/audiences');
 assert.deepEqual(cmd.body,{requestId:cmd.body.requestId,expectedVersion:0,name:'One',tag:null,list:'Circle',partyType:'organization'});
 assert.throws(()=>definitionCommand('audiences',access,audience,audience));
 assert.throws(()=>definitionCommand('audiences',{...access,role:'staff'},null,row));
 for(const tag of ['\ud800','t\u00ad','\u2060','<abc>','a\nb','a,b','x'.repeat(81)])assert.throws(()=>definitionCommand('audiences',access,null,{...row,tag}));
 const filters=definitionCommand('audiences',access,null,{...row,tag:'Donors > 500',list:'< 250'});
 assert.equal(filters.body.tag,'Donors > 500');assert.equal(filters.body.list,'< 250');
 assert.throws(()=>definitionCommand('audiences',access,null,{...row,name:'< 250'}));
 assert.throws(()=>definitionCommand('templates',access,null,{...template,subject:'< 250'}));
 const edit=definitionCommand('audiences',access,audience,{...audience,list:'People'});
 assert.equal(edit.path,'/marketing/audiences/'+audience.audienceId);assert.equal(edit.body.expectedVersion,1);
});
test('plain text supports math and newlines, approval binds only the reviewed draft revision',()=>{
 const draft=definitionCommand('templates',access,null,{...template,body:' 2 < 3\r\nLine 2 '});
 assert.equal(draft.body.body,'2 < 3\nLine 2');assert.ok(!('status' in draft.body));
 for(const body of ['\ud800','<b>Hi</b>','x<!--tag-->','a\u202eb','x\ty','\u200b','a'.repeat(10001)])
  assert.throws(()=>definitionCommand('templates',access,null,{...template,body}));
 const approve=definitionCommand('templates',access,template,null,true);
 assert.equal(approve.path,'/marketing/templates/'+template.templateId+'/approve');
 assert.deepEqual(approve.body,{requestId:approve.body.requestId,expectedVersion:1});
 assert.throws(()=>definitionCommand('templates',access,{...template,status:'approved'},null,true));
});
test('audience preview and paging verify counts, one result per party, digest and exact reviewed criteria',async()=>{
 const api=value=>createDefinitionsApi({request:async()=>value}).preview(audience,1);
 assert.equal((await api(preview)).eligibleCount,1);
 for(const changes of [{eligibleCount:2},{excludedCount:1},{matchedCount:-1},{page:2},{sourceDigest:'abc'},{hasMore:true},
  {audience:{...audience,tag:'Black'}},{recipients:[{...recipient(),consentVersion:0}]},
  {recipients:[preview.recipients[0],preview.recipients[0]],eligibleCount:2,excludedCount:1}])
  await assert.rejects(api({...preview,...changes}));
});
test('staff can refresh a preview after withdrawal, with no write controls or old addresses',async()=>{
 const h=definitions((path,opts,n)=>n===1?listing([audience]):n===2?preview:
  {...preview,eligibleCount:0,excludedCount:3,sourceDigest:'1'.repeat(64),recipients:[]},{access:{...access,role:'staff'}});
 await h.mount();assert.doesNotMatch(h.html(),/Edit audience|New audience/);
 await h.click('Preview audience');assert.equal(h.calls[1].path,'/marketing/audiences/'+audience.audienceId+'/preview?version=1&page=1');
 assert.match(h.html(),/a@example.test/);assert.ok(h.html().includes(preview.sourceDigest));
 await h.click('Refresh preview');assert.doesNotMatch(h.html(),/a@example.test/);assert.ok(h.html().includes('1'.repeat(64)));
 const staff=definitions(()=>listing([template],'templates'),{kind:'templates',access:{...access,role:'staff'}});
 await staff.mount();assert.doesNotMatch(staff.html(),/Approve template|Edit template|New template/);
 assert.match(staff.html(),/Two &lt; three/);
});
test('changed preview pages discard mixed data and restart from the first page',async()=>{
 const first={...preview,eligibleCount:26,matchedCount:28,recipients:Array.from({length:25},recipient),hasMore:true};
 const h=definitions((path,opts,n)=>n===1?listing([audience]):n===2?first:n===3?{...first,page:2,hasMore:false,recipients:[recipient()],sourceDigest:'b'.repeat(64)}:preview);
 await h.mount();await h.click('Preview audience');await h.click('Next recipients');
 assert.match(h.html(),/changed/);assert.doesNotMatch(h.html(),/example.test/);
 await h.click('Reload');assert.match(h.calls.at(-1).path,/page=1$/);assert.ok(h.html().includes(preview.sourceDigest));
});
test('interrupted approval survives dismissal and retry, accepted changes reload without a second write',async()=>{
 const locks=[];
 const h=definitions((path,opts,n)=>n===1?listing([template],'templates'):n===2?fail(503):
  listing([{...template,version:3,status:'draft',subject:'Rewritten'}],'templates'),{kind:'templates',onRecovery:value=>locks.push(value)});
 await h.mount();h.click('Approve template');
 const f=dialog(h,()=>fail(503));assert.match(f.html(),/Activity update/);assert.match(f.html(),/Two &lt; three/);await f.submit();
 assert.match(f.html(),/Save unconfirmed/);f.click('Keep for retry');assert.equal(locks.at(-1),true);assert.doesNotMatch(h.html(),/New template/);
 h.click('Resume save');const retry=dialog(h,(path,{body})=>receipt(body,{status:'approved',replayed:true}));
 await retry.submit();await tick();assert.equal(retry.calls[0].body,f.calls[0].body);assert.equal(locks.at(-1),false);
 assert.match(h.html(),/accepted/);await h.click('Reload');assert.match(h.html(),/newer/i);
 assert.match(h.html(),/Rewritten/);assert.ok(h.calls.every(c=>!c.method));
});
test('an edit starts a new draft, unconfirmed replies retry exactly, stale and access failures hide data',async()=>{
 for(const status of [403,404,409]){
  const h=definitions(()=>listing([{...template,status:'approved'}],'templates'),{kind:'templates'});
  await h.mount();assert.doesNotMatch(h.html(),/Approve template/);h.click('Edit template');
  const f=dialog(h,(path,{body},n)=>n===1?receipt(body,{status:'approved'}):fail(status));
  input(f,'subject','New subject');await f.submit();assert.match(f.html(),/Retry save/);await f.submit();
  assert.equal(f.calls[0].body,f.calls[1].body);assert.equal(f.calls[0].body.expectedVersion,1);
  assert.match(h.html(),status===403?/Sign out and sign in again/:/role="alert"/);
  assert.doesNotMatch(h.html(),/Activity update|private diagnostic/);
 }
});

test('a recipient page can disappear or only excluded totals can change between reads',async()=>{
 const first={...preview,eligibleCount:26,matchedCount:28,recipients:Array.from({length:25},recipient),hasMore:true};
 for(const next of [
  {...first,page:2,eligibleCount:24,excludedCount:4,hasMore:false,recipients:[],sourceDigest:'c'.repeat(64)},
  {...first,page:2,matchedCount:29,excludedCount:3,hasMore:false,recipients:[recipient()]}
 ]){
  const h=definitions((path,opts,n)=>n===1?listing([audience]):n===2?first:n===3?next:preview);
  await h.mount();await h.click('Preview audience');await h.click('Next recipients');
  assert.match(h.html(),/changed/);assert.doesNotMatch(h.html(),/example.test/);
  await h.click('Reload');assert.match(h.calls.at(-1).path,/page=1$/);assert.ok(h.html().includes(preview.sourceDigest));
 }
});
test('list and preview paging bind version, page and return location',async()=>{
 const page1={...listing(Array.from({length:25},()=>({...audience,audienceId:randomUUID()}))),hasMore:true};
 const page2={...listing([audience]),page:2};
 const first={...preview,eligibleCount:26,matchedCount:28,recipients:Array.from({length:25},recipient),hasMore:true};
 const next={...first,page:2,hasMore:false,recipients:[{...recipient(),email:'final@example.test'}]};
 const h=definitions((path,opts,n)=>[page1,page2,first,next,first,page2,page1][n-1]);
 await h.mount();await h.click('Next audiences');await h.click('Preview audience');await h.click('Next recipients');
 assert.match(h.html(),/final@example.test/);assert.match(h.calls[3].path,/version=1&page=2$/);
 await h.click('Previous recipients');await h.click('Back to audiences');assert.equal(h.calls[5].path,'/marketing/audiences?page=2');
 await h.click('Previous audiences');assert.equal(h.calls[6].path,'/marketing/audiences?page=1');
});
test('switching away while a preview is loading prevents stale names or actions',async()=>{
 let finish;
 const h=definitions((path,opts,n)=>n===1?listing([audience]):new Promise(done=>{finish=done;}));
 const cleanup=await h.mount();const flight=h.click('Preview audience');cleanup();
 finish(preview);await flight;assert.ok(h.calls[1].signal.aborted);assert.doesNotMatch(h.html(),/example.test/);
});
test('a successful save must match the current record, including its exact reviewed text',async()=>{
 const h=definitions((path,opts,n)=>n===1?listing([]):listing([{...audience,name:'Different'}]));
 await h.mount();h.click('New audience');
 const f=dialog(h,(path,{body})=>({requestId:body.requestId,audienceId:audience.audienceId,version:1,replayed:false}));
 input(f,'name',audience.name);input(f,'tag',audience.tag);input(f,'partyType',audience.partyType);
 await f.submit();await tick();assert.match(h.html(),/Save accepted/);assert.doesNotMatch(h.html(),/Audience saved|Different/);
 assert.equal(f.calls[0].body.list,null);assert.equal(f.calls[0].body.expectedVersion,0);
});
test('a 409 on a stale preview clears it and reloads the audience list before another preview',async()=>{
 const h=definitions((path,opts,n)=>n===1?listing([audience]):n===2?preview:n===3?fail(409):listing([{...audience,version:2}]));
 await h.mount();await h.click('Preview audience');await h.click('Refresh preview');
 assert.match(h.html(),/changed/);assert.doesNotMatch(h.html(),/example.test|Refresh preview/);
 await h.click('Reload');assert.equal(h.calls.at(-1).path,'/marketing/audiences?page=1');
 assert.match(h.html(),/Version 2/);
});

test('untouched optional filters are sent explicitly as null and new audiences default to every type',async()=>{
 const h=definitions((path,opts,n)=>listing(n===1?[]:[{...audience,partyType:'all',tag:null}]));
 await h.mount();h.click('New audience');
 const f=dialog(h,(path,{body})=>({requestId:body.requestId,audienceId:audience.audienceId,version:1,replayed:false}));
 input(f,'name',audience.name);await f.submit();await tick();
 assert.deepEqual(f.calls[0].body,{requestId:f.calls[0].body.requestId,name:audience.name,partyType:'all',expectedVersion:0,tag:null,list:null});
 assert.match(h.html(),/Audience saved/);
});
test('a preview can name who is left out and why, without their address, and rejects a list that does not add up',async()=>{
 const left={audienceId:audience.audienceId,version:1,page:1,excludedCount:2,hasMore:false,reasons:[{reason:'no_email',count:1},{reason:'withdrawn',count:1}],
  people:[{partyId:randomUUID(),partyName:'Cy',reason:'no_email'},{partyId:randomUUID(),partyName:'Di',reason:'withdrawn'}]};
 const open=async reply=>{const h=definitions((path,opts,n)=>n===1?listing([audience]):n===2?preview:reply);
  await h.mount();await h.click('Preview audience');await h.click('Show who is excluded');return h;};
 const h=await open(left);
 assert.equal(h.calls.at(-1).path,'/marketing/audiences/'+audience.audienceId+'/excluded?version=1&page=1');
 assert.match(h.html(),/No email address · 1, Said no · 1/);assert.match(h.html(),/Cy/);assert.match(h.html(),/Di/);
 assert.doesNotMatch((await open({...left,reasons:[left.reasons[0]]})).html(),/Cy/);
});
test('a definition change not sent because confirmation was cancelled is not called unconfirmed until it is a retry',async()=>{
 const open=async()=>{const h=definitions(()=>listing([template],'templates'),{kind:'templates'});await h.mount();h.click('Approve template');return h;};
 const f=dialog(await open(),declined);await f.submit();saysNotSent(f.html());
 let tries=0;
 const lost=dialog(await open(),()=>++tries===1?fail(503):declined());
 await lost.submit();await lost.submit();saysStillUnconfirmed(lost.html());assert.match(lost.html(),/Retry save/);
});
