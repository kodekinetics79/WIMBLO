import {SIGN_IN_AGAIN,SIGN_IN_AGAIN_MESSAGE} from '../shared/signInAgain.js';
import test from 'node:test';
import * as salesMoney from '../shared/salesMoney.js';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {transformSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import * as money from '../src/production/fundraisingMoney.js';
import {wordingModules} from './wording-test-support.js';
import {resolveTerms} from '../shared/organizationWording.js';

const open={stageId:randomUUID(),name:'Discovery',kind:'open',probability:25,position:1};
const won={stageId:randomUUID(),name:'Won',kind:'won',probability:100,position:3};
const pipeline={pipelineId:randomUUID(),stages:[won,open]};
const party={partyId:randomUUID(),displayName:'Elena Good',partyType:'person',status:'active'};
const facts={partyId:party.partyId,pipelineId:pipeline.pipelineId,stageId:open.stageId,source:'Referral',expectedValueCents:435,currency:'CAD',probability:42,expectedCloseDate:'2028-02-29'};
const lead={...facts,leadId:randomUUID(),status:'new',version:1,partyDisplayName:party.displayName,partyStatus:'active'};
const conversion=({expectedVersion,expectedOwnerVersion,...body},item=lead)=>({
 lead:{...item,status:'converted',convertedOpportunityId:body.opportunityId,version:item.version+1},
 opportunity:{...body,leadId:item.leadId,partyId:item.partyId,pipelineId:item.pipelineId,stageId:item.stageId,status:'open',version:1}
});
const find=(node,predicate)=>{
 if(!node||typeof node!=='object')return null;
 if(predicate(node))return node;
 for(const child of React.Children.toArray(node.props?.children)){
  const found=find(child,predicate);if(found)return found;
 }
 return null;
};
const requestError=status=>Object.assign(new Error('Private server details'),{status});
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function harness({rows=[],parties=[party],respond,synthetic=false,onConverted,words,settings}={}){
 const wording=(words||settings)&&{useWording:()=>({terms:resolveTerms('charity',words),apply(){},defaultCurrency:'USD',...settings})};
 const code=transformSync(readFileSync(new URL('../src/production/LeadDesk.jsx',import.meta.url),'utf8'),{loader:'jsx',format:'cjs'}).code;
 const state=[],effects=[],calls=[],converted=[],draftStates=[];
 let index=0;
 const react={...React,
  useState(initial){const i=index++;if(!(i in state))state[i]=typeof initial==='function'?initial():initial;return [state[i],value=>state[i]=typeof value==='function'?value(state[i]):value];},
  useRef(value){const i=index++;return state[i]??={current:value};},
  useEffect(run,deps){const i=index++,prior=state[i];if(!prior||deps.some((dep,j)=>dep!==prior.deps[j]))effects.push(()=>{prior?.cleanup?.();state[i]={deps,cleanup:run()};});}
 };
 const module={exports:{}};
 new Function('require','module','exports','setTimeout','clearTimeout',code)(
  name=>name==='./wording.jsx'&&wording?wording:wordingModules[name]?wordingModules[name]:name==='react'?react:name.endsWith('salesMoney.js')?salesMoney:name.endsWith('fundraisingMoney.js')?money:{},module,module.exports,setImmediate,clearImmediate);
 const client={synthetic,request:async(path,options={})=>{
  calls.push({path,...options});
  const result=await respond?.(path,options);
  if(result!==undefined)return result;
  if(path.startsWith('/crm/parties?'))return {parties};
  if(path.startsWith('/crm/leads?'))return {leads:rows};
  if(path==='/crm/leads')return {lead:{...options.body,status:'new',version:1}};
  if(path.endsWith('/convert'))return conversion(options.body,rows[0]);
  throw new Error('Unexpected path '+path);
 }};
 const props={client,pipeline,onDraftStateChange:state=>draftStates.push(state),onConverted:value=>{converted.push(value);onConverted?.(value);}};
 const render=()=>{index=0;const tree=module.exports.default(props);for(const effect of effects.splice(0))effect();return tree;};
 const flush=async()=>{render();await tick();await tick();return render();};
 const field=name=>find(render(),n=>n.props?.name===name);
 const button=label=>find(render(),n=>n.type==='button'&&renderToStaticMarkup(n).includes(label));
 const change=(name,value)=>{assert.ok(field(name),name);return field(name).props.onChange({target:{value}});};
 const click=label=>{
  const tree=render(),control=find(tree,n=>n.type==='button'&&renderToStaticMarkup(n).includes(label));
  assert.ok(control,label);
  if(control.props.type==='submit'){
   const form=find(tree,n=>n.type==='form'&&find(n,c=>c.type==='button'&&renderToStaticMarkup(c).includes(label)));
   return form.props.onSubmit({preventDefault(){}});
  }
  return control.props.onClick();
 };
 const rerender=patch=>{Object.assign(props,patch);return render();};
 const draftState=()=>{render();return draftStates.at(-1);};
 return {render,rerender,draftState,flush,field,button,change,click,calls,converted,posts:()=>calls.filter(c=>c.method==='POST'),html:()=>renderToStaticMarkup(render()),unmount:()=>state.forEach(s=>s?.cleanup?.())};
}
async function prepare(h){
 await h.flush();h.change('leadPartySearch','Elena & Co');await h.flush();h.click(party.displayName);
 h.change('leadSource',' Referral ');h.change('leadAmount','4.35');h.change('leadCurrency','cad');
 h.change('leadProbability','42');h.change('leadCloseDate','2028-02-29');
}

test('search requires an active constituent, preserves literal search terms and offers only open stages',async()=>{
 const h=harness({parties:[party,{...party,partyId:randomUUID(),displayName:'Inactive party',status:'inactive'},{...party,partyId:randomUUID(),displayName:'Retired party',importRetiredAt:'2026-01-01'}]});
 await h.flush();h.change('leadPartySearch','E');await h.flush();
 assert.equal(h.calls.some(c=>c.path.startsWith('/crm/parties')),false);
 h.change('leadPartySearch','Elena & Co');await h.flush();
 assert.ok(h.calls.some(c=>c.path.includes('search=Elena%20%26%20Co')));
 assert.ok(h.button(party.displayName));assert.doesNotMatch(h.html(),/Inactive party|Retired party/);
 assert.doesNotMatch(renderToStaticMarkup(h.field('leadStage')),/Won/);
 assert.equal(h.field('leadStage').props.value,open.stageId);
 assert.equal(h.field('leadProbability').props.value,'25');
 await h.click('Create lead');assert.equal(h.posts().length,0);
});

test('lead creation sends exact cents, distinct UUID, party and stage, and makes the saved lead available for conversion',async()=>{
 const h=harness();await prepare(h);await h.click('Create lead');await h.flush();
 const [{path,body}]=h.posts();assert.equal(path,'/crm/leads');
 assert.match(body.leadId,/^[a-f0-9-]{36}$/);assert.deepEqual(body,{...facts,leadId:body.leadId});
 assert.ok(h.field('opportunityName'));assert.match(h.html(),/Elena Good/);
 assert.equal(h.field('leadSource').props.value,'');
});

test('invalid numbers, dates, currency and closed stages never post, and the safe integer limit stays exact',async()=>{
 const h=harness();await prepare(h);
 for(const [field,values] of Object.entries({
  leadAmount:['-1','2e2','1.234','9,000','90071992547409.92',''],leadProbability:['','1e2','1.5','-1','101'],
  leadCurrency:['12a','£££','ABCX'],leadCloseDate:['2027-02-29','0000-01-01',''],leadSource:[' ','x'.repeat(121)],leadStage:[won.stageId]
 })){
  const original=h.field(field).props.value;
  for(const value of values){h.change(field,value);await h.click('Create lead');assert.equal(h.posts().length,0,field+' '+value);}
  h.change(field,original);
 }
 h.change('leadAmount','90071992547409.91');await h.click('Create lead');
 assert.equal(h.posts()[0].body.expectedValueCents,Number.MAX_SAFE_INTEGER);
});

test('pending leads reload, page by status, and inactive constituents cannot convert',async()=>{
 const h=harness({respond:async path=>{
  if(!path.startsWith('/crm/leads?'))return;
  const query=new URL(path,'https://local.test').searchParams;
  if(query.get('status')==='working')return {leads:[{...lead,status:'working',partyStatus:'inactive'}]};
  if(Number(query.get('offset'))>0)return {leads:[{...lead,source:'Later page'}]};
  return {leads:Array.from({length:Number(query.get('limit'))},()=>({...lead,leadId:randomUUID()}))};
 }});
 await h.flush();assert.ok(h.field('opportunityName'));assert.match(h.html(),/Elena Good/);
 await h.click('Next leads');await h.flush();assert.match(h.html(),/Later page/);
 await h.click('Previous leads');await h.flush();
 h.change('leadStatus','working');await h.flush();
 assert.match(h.html(),/inactive/i);assert.equal(h.button('Convert lead'),null);
 assert.equal(h.posts().length,0);
});

test('conversion carries forward lead facts and requires a name and exact version',async()=>{
 const h=harness({rows:[{...lead,version:7}]});await h.flush();
 h.change('opportunityName','    ');await h.click('Convert lead');assert.equal(h.posts().length,0);
 h.change('opportunityName','  New project ');await h.click('Convert lead');
 const [{path,body}]=h.posts();assert.equal(path,'/crm/leads/'+lead.leadId+'/convert');
 assert.match(body.opportunityId,/^[a-f0-9-]{36}$/);
 assert.deepEqual(body,{opportunityId:body.opportunityId,expectedVersion:7,expectedOwnerVersion:1,name:'New project',amountCents:435,currency:'CAD',probability:42,expectedCloseDate:'2028-02-29'});
 assert.equal(h.converted.length,1);assert.equal(h.converted[0].opportunityId,body.opportunityId);
 assert.equal(h.field('opportunityName'),null);
});

test('lost create response locks the draft and retries only the same ID and payload',async()=>{
 let attempt=0;
 const h=harness({respond:async path=>{if(path==='/crm/leads'&&++attempt===1)throw requestError(0);}});
 await prepare(h);await h.click('Create lead');
 assert.equal(h.field('leadAmount').props.disabled,true);assert.equal(h.field('leadSource').props.value,' Referral ');
 h.change('leadAmount','900');await h.click('Create lead');assert.equal(h.posts().length,1);
 assert.doesNotMatch(h.html(),/Private server details/);await h.click('Retry create lead');
 assert.deepEqual(h.posts()[0].body,h.posts()[1].body);assert.equal(h.posts().length,2);
 assert.equal(h.button('Retry create lead'),null);
});

test('lost or mismatched conversion retains the exact request until confirmed',async()=>{
 let attempt=0;
 const h=harness({rows:[lead],respond:async(path,{body})=>{
  if(!path.endsWith('/convert'))return;
  if(++attempt===1)throw requestError(503);
  if(attempt===2)return conversion({...body,opportunityId:randomUUID()});
 }});
 await h.flush();h.change('opportunityName','Annual partnership');await h.click('Convert lead');
 assert.equal(h.field('opportunityName').props.disabled,true);
 await h.click('Retry conversion');assert.equal(h.converted.length,0);
 await h.click('Retry conversion');assert.equal(h.converted.length,1);
 assert.deepEqual(h.posts().map(c=>c.body),Array(3).fill(h.posts()[0].body));
});

test('version conflict reloads fresh lead facts before another conversion',async()=>{
 let version=1;
 const h=harness({rows:[lead],respond:async(path,{body})=>{
  if(path.startsWith('/crm/leads?'))return {leads:[{...lead,version}]};
  if(path.endsWith('/convert')){if(version===1){version=2;throw requestError(409);}return conversion(body,{...lead,version});}
 }});
 await h.flush();h.change('opportunityName','Renewal');await h.click('Convert lead');
 assert.equal(h.converted.length,0);assert.match(h.html(),/changed/i);
 await h.click('Refresh leads');await h.flush();h.change('opportunityName','Renewal');await h.click('Convert lead');
 assert.equal(h.posts()[1].body.expectedVersion,2);assert.equal(h.converted.length,1);
});

test('double submission and late conversion after unmount do not duplicate or report success',async()=>{
 let finish;
 const h=harness({rows:[lead],respond:async(path,{body})=>{
  if(path.endsWith('/convert'))return new Promise(resolve=>{finish=()=>resolve(conversion(body));});
 }});
 await h.flush();h.change('opportunityName','Renewal');
 const saving=h.click('Convert lead');await h.click('Convert lead');
 assert.equal(h.posts().length,1);h.unmount();finish();await saving;assert.equal(h.converted.length,0);
});

test('synthetic mode does not load leads or allow writes',async()=>{
 const h=harness({synthetic:true});await h.flush();assert.equal(h.calls.length,0);assert.equal(h.button('Create lead'),null);
});

test('late party search results never replace the newer selection',async()=>{
 let finish;
 const h=harness({respond:async path=>{
  if(path.includes('search=Old'))return new Promise(resolve=>{finish=()=>resolve({parties:[{...party,displayName:'Old result'}]});});
 }});
 await h.flush();h.change('leadPartySearch','Old');await h.flush();
 h.change('leadPartySearch','New');await h.flush();finish();await h.flush();
 assert.equal(h.button('Old result'),null);assert.ok(h.button(party.displayName));
});

test('a rejected replay cannot submit the same draft as a fresh lead after refreshing',async()=>{
 let attempt=0;
 const h=harness({respond:async path=>{if(path==='/crm/leads')throw requestError(++attempt===1?0:409);}});
 await prepare(h);await h.click('Create lead');await h.click('Retry create lead');
 assert.equal(h.posts()[0].body.leadId,h.posts()[1].body.leadId);
 assert.match(h.html(),new RegExp(h.posts()[0].body.leadId));
 await h.click('Refresh leads');await h.flush();await h.click('Create lead');assert.equal(h.posts().length,2);
});

test('conversion rejects a mismatched returned lead even with the requested opportunity',async()=>{
 const h=harness({rows:[lead],respond:async(path,{body})=>{
  if(!path.endsWith('/convert'))return;
  const receipt=conversion(body);receipt.lead.expectedValueCents=999;return receipt;
 }});
 await h.flush();h.change('opportunityName','Renewal');await h.click('Convert lead');
 assert.equal(h.converted.length,0);assert.ok(h.button('Retry conversion'));
});

test('forbidden or malformed lead reads expose no raw records and can be retried',async()=>{
 let requests=0;
 const h=harness({rows:[lead],respond:async path=>{
  if(!path.startsWith('/crm/leads?'))return;
  if(++requests===1)throw requestError(403);
  if(requests===2)return {leads:[{...lead,source:'Private server details',version:0}]};
 }});
 await h.flush();
 for(let i=0;i<2;i++){
  assert.doesNotMatch(h.html(),/Private server details/);assert.match(h.html(),/role="alert"/);
  assert.equal(h.button('Convert lead'),null);await h.click('Refresh leads');await h.flush();
 }
 assert.ok(h.button('Convert lead'));
});

test('owner conflicts require a reviewed refresh even if the lead version stayed the same',async()=>{
 let ownerVersion=4;
 const h=harness({respond:async(path,{body})=>{
  if(path.startsWith('/crm/leads?'))return {leads:[{...lead,ownerVersion}]};
  if(path.endsWith('/convert')){
   if(ownerVersion===4){ownerVersion=5;throw requestError(409);}
   return conversion(body,{...lead,ownerVersion});
  }
 }});
 await h.flush();h.change('opportunityName','Renewal');await h.click('Convert lead');
 assert.equal(h.posts()[0].body.expectedOwnerVersion,4);
 assert.equal(h.button('Convert lead').props.disabled,true);
 await h.click('Convert lead');assert.equal(h.posts().length,1);
 await h.click('Refresh leads');await h.flush();
 await h.click('Convert lead');
 assert.equal(h.posts()[1].body.expectedOwnerVersion,5);
 assert.equal(h.posts()[1].body.expectedVersion,lead.version);
 assert.equal(h.converted.length,1);
});
test('invalid fractional precision and unknown currencies fail closed, unmarked historical records stay visible',async()=>{
 for(const currency of ['JPY','kwd','ZZZ']){
  const h=harness();await prepare(h);h.change('leadCurrency',currency);h.change('leadAmount','4.3501');await h.click('Create lead');
  assert.equal(h.posts().length,0);
  assert.match(h.html(),/role="alert"/);
  const prior=harness({rows:[{...lead,currency:currency.toUpperCase()}]});await prior.flush();
  assert.match(prior.html(),/Referral/);
  assert.match(prior.html(),new RegExp(currency.toUpperCase()+' requires review'));
  assert.doesNotMatch(prior.html(),/4\.35/);
  assert.equal(prior.button('Convert lead'),null);
 }
});

test('every lead page, filter, refresh and post-create reload requests only the selected pipeline',async()=>{
 const h=harness({respond:path=>{
  if(!path.startsWith('/crm/leads?'))return;
  const params=new URL(path,'https://local.test').searchParams;
  return {leads:Array.from({length:7},()=>({...lead,status:params.get('status'),leadId:randomUUID()}))};
 }});
 await prepare(h);await h.click('Next leads');await h.click('Refresh leads');
 await h.change('leadStatus','qualified');await h.click('Create lead');await h.flush();
 const requests=h.calls.filter(c=>c.path.startsWith('/crm/leads?')).map(c=>new URL(c.path,'https://local.test').searchParams);
 assert.deepEqual(requests.map(p=>[p.get('status'),p.get('offset')]),[['new','0'],['new','6'],['new','6'],['qualified','0'],['new','0']]);
 for(const p of requests)assert.deepEqual(p.getAll('pipelineId'),[pipeline.pipelineId]);
});

test('a foreign pipeline record, even in the one-row lookahead, invalidates the entire page',async()=>{
 const rows=Array.from({length:6},()=>({...lead,leadId:randomUUID()}));
 rows.push({...lead,pipelineId:randomUUID(),source:'Other pipeline'});
 const h=harness({rows});await h.flush();
 assert.match(h.html(),/Could not load leads/);assert.doesNotMatch(h.html(),/Other pipeline|Elena Good|Next leads|Convert lead/);
});

test('lead and conversion drafts independently guard pipeline switching, including a name on another page',async()=>{
 const h=harness({respond:path=>path.includes('status=new')?{leads:[lead]}:{leads:[]}});
 const clean={pipelineId:pipeline.pipelineId,dirty:false,locked:false};
 await h.flush();assert.deepEqual(h.draftState(),clean);
 h.change('leadPartySearch','E');assert.equal(h.draftState().dirty,true);
 h.change('leadPartySearch','');assert.deepEqual(h.draftState(),clean);
 h.change('leadSource','Referral');assert.equal(h.draftState().dirty,true);
 h.change('opportunityName','Partnership');await h.change('leadStatus','working');
 h.click('Discard lead draft');assert.equal(h.field('leadSource').props.value,'');
 assert.equal(h.draftState().dirty,true);
 h.click('Discard conversion names');assert.deepEqual(h.draftState(),clean);
 await h.change('leadStatus','new');assert.equal(h.field('opportunityName').props.value,'');
});

test('keep pipeline locked while saving and until the original request has a confirmed receipt',async()=>{
 let rejectSave;
 const h=harness({respond:path=>{
  if(path==='/crm/leads'&&!rejectSave)return new Promise((_,reject)=>{rejectSave=reject;});
 }});
 await prepare(h);const saving=h.click('Create lead');
 assert.equal(h.draftState().locked,true);
 rejectSave(requestError(503));await saving;
 assert.equal(h.draftState().locked,true);assert.equal(h.button('Discard lead draft')?.props.disabled??true,true);
 await h.click('Retry create lead');await h.flush();
 assert.deepEqual(h.draftState(),{pipelineId:pipeline.pipelineId,dirty:false,locked:false});
});

test('pipeline interaction lock disables editing and guards form handlers without erasing drafts',async()=>{
 const h=harness({rows:[lead]});await prepare(h);h.change('opportunityName','Renewal');
 h.rerender({interactionLocked:true});
 for(const field of ['leadSource','leadStatus','opportunityName'])assert.equal(h.field(field).props.disabled,true);
 for(const action of ['Create lead','Convert lead','Refresh leads'])assert.equal(h.button(action).props.disabled,true);
 h.change('leadSource','Lost');h.change('opportunityName','Lost');await h.click('Create lead');await h.click('Convert lead');
 h.rerender({interactionLocked:false});assert.equal(h.posts().length,0);
 assert.equal(h.field('leadSource').props.value,' Referral ');assert.equal(h.field('opportunityName').props.value,'Renewal');
 assert.equal(h.draftState().locked,false);
});

test('edited stages replace untouched defaults but require a new choice for a removed draft stage',async()=>{
 const next={...open,stageId:randomUUID(),name:'First meeting',probability:15};
 const revised={...pipeline,stages:[next,won]};
 const pristine=harness();await pristine.flush();pristine.rerender({pipeline:revised});
 assert.equal(pristine.field('leadStage').props.value,next.stageId);assert.equal(pristine.field('leadProbability').props.value,'15');
 assert.equal(pristine.draftState().dirty,false);
 const h=harness();await prepare(h);h.rerender({pipeline:revised});
 assert.equal(h.field('leadStage').props.value,'');assert.equal(h.button('Create lead').props.disabled,true);
 assert.equal(h.field('leadProbability').props.value,'42');await h.click('Create lead');assert.equal(h.posts().length,0);
 h.change('leadStage',next.stageId);await h.click('Create lead');assert.equal(h.posts()[0].body.stageId,next.stageId);
});

test('a late page from an earlier filter cannot overwrite the selected status',async()=>{
 let finish;
 const h=harness({respond:path=>path.includes('status=new')?new Promise(resolve=>{finish=()=>resolve({leads:[lead]});}):{leads:[]}});
 await h.flush();await h.change('leadStatus','working');assert.equal(h.calls[0].signal.aborted,true);
 finish();await h.flush();assert.match(h.html(),/No working leads/);assert.doesNotMatch(h.html(),/Elena Good/);
});

test('retired pipelines and invalid pipeline IDs never start a lead request',async()=>{
 for(const value of [{...pipeline,status:'retired'},{...pipeline,pipelineId:'bad&id=1'}]){
  const h=harness();assert.equal(h.rerender({pipeline:value}),null);await h.flush();assert.equal(h.calls.length,0);
 }
});

test('a delayed read is aborted when the selected pipeline unmounts',async()=>{
 let finish;
 const h=harness({respond:()=>new Promise(resolve=>{finish=()=>resolve({leads:[lead]});})});
 await h.flush();assert.match(h.html(),/Loading leads/);h.unmount();
 assert.equal(h.calls[0].signal.aborted,true);finish();await tick();assert.equal(h.field('opportunityName'),null);
});

test('unconfirmed conversion cannot clear a pending name or release the board, even on a forced click',async()=>{
 let attempt=0;
 const h=harness({rows:[lead],respond:path=>{if(path.endsWith('/convert')&&++attempt===1)throw requestError(503);}});
 await h.flush();h.change('opportunityName','Annual campaign');await h.click('Convert lead');
 assert.deepEqual(h.draftState(),{pipelineId:pipeline.pipelineId,dirty:true,locked:true});
 assert.equal(h.button('Discard conversion names').props.disabled,true);h.click('Discard conversion names');
 assert.equal(h.field('opportunityName').props.value,'Annual campaign');
 await h.click('Retry conversion');
 assert.deepEqual(h.draftState(),{pipelineId:pipeline.pipelineId,dirty:false,locked:false});
});

test('pipeline setup blocks filter and refresh handlers without blocking the initial scoped read',async()=>{
 const h=harness({rows:[lead]});h.rerender({interactionLocked:true});await h.flush();
 assert.equal(h.calls.length,1);assert.equal(h.draftState().locked,false);
 await h.change('leadStatus','qualified');await h.click('Refresh leads');
 assert.equal(h.calls.length,1);
 h.rerender({interactionLocked:false});assert.equal(h.field('leadStatus').props.value,'new');
 assert.ok(!h.button('Refresh leads').props.disabled);
});

test('an unconfirmed create followed by denied or missing access can be closed safely without a successful read',async()=>{
 for(const status of [401,403,404,409,422]){
  let attempt=0;
  const h=harness({respond:path=>{
   if(path==='/crm/leads')throw requestError(++attempt===1?503:status);
   if(path.startsWith('/crm/leads?')&&attempt>=2)throw requestError(403);
  }});
  await prepare(h);await h.click('Create lead');assert.equal(h.button('Clear reviewed request'),null);
  const staleRetry=h.button('Retry create lead').props.onClick;
  await staleRetry();assert.deepEqual(h.posts()[0].body,h.posts()[1].body);
  assert.match(h.html(),new RegExp(h.posts()[0].body.leadId));assert.doesNotMatch(h.html(),/Private server details/);
  assert.equal(h.button('Clear reviewed request').props.disabled,true);
  await h.click('Clear reviewed request');await h.click('Create lead');assert.equal(h.posts().length,2);
  assert.equal(h.draftState().locked,true);
  h.field('leadRequestReviewed').props.onChange({target:{checked:true}});
  await h.click('Clear reviewed request');await h.flush();
  assert.deepEqual(h.draftState(),{pipelineId:pipeline.pipelineId,dirty:false,locked:false});
  assert.equal(h.field('leadSource').props.value,'');assert.match(h.html(),/Could not load leads/);
  await staleRetry();await h.click('Create lead');assert.equal(h.posts().length,2);
 }
});

test('reviewing a declined conversion retains unrelated drafts and never reports an unconfirmed opportunity',async()=>{
 let attempt=0;
 const h=harness({rows:[lead],respond:path=>{if(path.endsWith('/convert'))throw requestError(++attempt===1?0:404);}});
 await h.flush();h.change('leadSource','Separate draft');h.change('opportunityName','Renewal');
 await h.click('Convert lead');await h.click('Retry conversion');
 assert.match(h.html(),new RegExp(h.posts()[0].body.opportunityId));assert.match(h.html(),new RegExp(lead.leadId));
 h.field('leadRequestReviewed').props.onChange({target:{checked:true}});
 await h.click('Clear reviewed request');await h.flush();
 assert.equal(h.field('opportunityName').props.value,'');assert.equal(h.field('leadSource').props.value,'Separate draft');
 assert.deepEqual(h.draftState(),{pipelineId:pipeline.pipelineId,dirty:true,locked:false});
 h.click('Discard lead draft');assert.equal(h.draftState().dirty,false);assert.equal(h.converted.length,0);assert.equal(h.posts().length,2);
});

test('an exact create replay preserves the original pipeline version and accepts a receipt without the precondition',async()=>{
 let attempt=0;
 const h=harness({respond:(path,{body})=>{
  if(path!=='/crm/leads')return;
  if(++attempt===1)throw requestError(0);
  const {expectedPipelineVersion,...saved}=body;return {lead:{...saved,status:'new',version:1}};
 }});
 h.rerender({pipeline:{...pipeline,version:3}});await prepare(h);await h.click('Create lead');
 h.rerender({pipeline:{...pipeline,version:4}});await h.click('Retry create lead');
 assert.equal(h.posts()[0].body.expectedPipelineVersion,3);assert.deepEqual(h.posts()[0].body,h.posts()[1].body);
 assert.equal(h.draftState().dirty,false);assert.match(h.html(),/Lead created/);
});

test('fresh create conflict requires a pipeline refresh, preserving inputs for review before a new save',async()=>{
 let attempt=0;
 const h=harness({respond:path=>{if(path==='/crm/leads'&&++attempt===1)throw requestError(409);}});
 h.rerender({pipeline:{...pipeline,version:3}});await prepare(h);await h.click('Create lead');
 assert.match(h.html(),/Refresh pipeline/);await h.click('Refresh leads');await h.flush();
 assert.equal(h.button('Create lead').props.disabled,true);await h.click('Create lead');assert.equal(h.posts().length,1);
 h.rerender({pipeline:{...pipeline,version:4,stages:[{...open,name:'New stage'},won]}});
 assert.match(h.html(),/Review the stage/);assert.equal(h.field('leadSource').props.value,' Referral ');
 assert.equal(h.posts().length,1);await h.click('Create lead');assert.equal(h.posts()[1].body.expectedPipelineVersion,4);
});

test('a delayed manual review read cannot restore a lead after the conversion retry succeeds',async()=>{
 let attempt=0,finish;
 const h=harness({rows:[lead],respond:path=>{
  if(path.endsWith('/convert')&&++attempt<3)throw requestError(attempt===1?0:403);
  if(path.startsWith('/crm/leads?')&&attempt===2)return new Promise(resolve=>{finish=()=>resolve({leads:[lead]});});
 }});
 await h.flush();h.change('opportunityName','Renewal');await h.click('Convert lead');await h.click('Retry conversion');
 const checking=h.click('Refresh leads');
 assert.equal(h.button('Retry conversion').props.disabled,true);
 await h.click('Retry conversion');assert.equal(h.posts().length,2);
 finish();await checking;await h.click('Retry conversion');
 assert.deepEqual(h.posts().map(c=>c.body),Array(3).fill(h.posts()[0].body));
 assert.equal(h.field('opportunityName'),null);assert.equal(h.converted.length,1);
});

function statusHarness(initial=lead,respond){
 let current={...initial};
 return harness({respond:async(path,options)=>{
  const result=await respond?.(path,options,current);
  if(result!==undefined)return result;
  if(path.startsWith('/crm/leads?')){
   const status=new URL(path,'https://local.test').searchParams.get('status');
   return {leads:current.status===status?[{...current}]:[]};
  }
  if(path.endsWith('/status')){
   current={...current,status:options.body.status,version:current.version+1};
   return {lead:{...current}};
  }
  if(path.endsWith('/convert'))return conversion(options.body,current);
 }});
}

test('each lead state offers its allowed transitions and requires a separate apply action',async()=>{
 const choices={new:['working','qualified','disqualified'],working:['qualified','disqualified'],qualified:['working','disqualified'],disqualified:['working']};
 for(const [from,allowed] of Object.entries(choices)){
  for(const to of allowed){
   const h=statusHarness({...lead,status:from,version:4,ownerVersion:7});await h.flush();
   if(from!=='new')await h.change('leadStatus',from);
   const select=h.field('nextLeadStatus');assert.ok(select,from);
   assert.deepEqual(React.Children.toArray(select.props.children).map(option=>option.props.value),['',...allowed]);
   assert.equal(h.button('Apply status').props.disabled,true);
   for(const illegal of [from,'converted','new','unknown']){
    h.change('nextLeadStatus',illegal);await h.click('Apply status');assert.equal(h.posts().length,0);
   }
   h.change('nextLeadStatus',to);assert.equal(h.posts().length,0);assert.equal(h.draftState().dirty,true);
   await h.click('Apply status');assert.equal(h.posts().length,1);
   assert.equal(h.posts()[0].path,'/crm/leads/'+lead.leadId+'/status');
   assert.deepEqual(h.posts()[0].body,{status:to,expectedVersion:4,expectedOwnerVersion:7});
   assert.equal(h.converted.length,0);assert.equal(h.draftState().dirty,false);
   assert.equal(h.field('nextLeadStatus'),null);assert.equal(h.field('leadStatus').props.value,from);
   await h.change('leadStatus',to);assert.ok(h.field('nextLeadStatus'));
   if(to==='disqualified'){
    assert.equal(h.field('opportunityName'),null);assert.equal(h.button('Convert lead'),null);assert.match(h.html(),/Reopen as working/);
   }
  }
 }
});

test('a disqualified lead must reopen to working before conversion, and all live statuses still convert directly',async()=>{
 for(const status of ['new','working','qualified','disqualified']){
  const h=statusHarness({...lead,status});await h.flush();
  if(status!=='new')await h.change('leadStatus',status);
  if(status==='disqualified'){
   assert.equal(h.button('Convert lead'),null);
   h.change('nextLeadStatus','working');await h.click('Apply status');await h.change('leadStatus','working');
  }
  h.change('opportunityName','Annual gift');await h.click('Convert lead');
  assert.equal(h.converted.length,1,status);assert.equal(h.posts().at(-1).body.expectedVersion,status==='disqualified'?2:1);
 }
});

test('status changes preserve the lead draft and never discard an entered conversion name',async()=>{
 const h=statusHarness();await prepare(h);h.change('opportunityName','Name in progress');
 assert.equal(h.field('nextLeadStatus').props.disabled,true);
 h.change('nextLeadStatus','disqualified');await h.click('Apply status');assert.equal(h.posts().length,0);
 assert.equal(h.field('opportunityName').props.value,'Name in progress');h.change('opportunityName','');
 h.change('nextLeadStatus','disqualified');assert.equal(h.field('leadStatus').props.disabled,true);
 await h.change('leadStatus','working');await h.click('Create lead');assert.equal(h.posts().length,0);
 assert.equal(h.field('opportunityName').props.disabled,true);h.click('Cancel status change');
 assert.equal(h.field('nextLeadStatus').props.value,'');assert.ok(!h.field('leadStatus').props.disabled);
 h.change('nextLeadStatus','qualified');await h.click('Apply status');
 assert.equal(h.posts().length,1);assert.equal(h.field('leadSource').props.value,' Referral ');assert.equal(h.draftState().dirty,true);
 h.click('Discard lead draft');assert.equal(h.draftState().dirty,false);
});

test('lost or inconsistent status receipts lock every mutation until the exact status replay succeeds',async()=>{
 let attempt=0;
 const h=statusHarness(lead,(path,{body},row)=>{
  if(!path.endsWith('/status'))return;
  const saved={...row,status:body.status,version:row.version+1};
  if(++attempt===1)throw requestError(0);
  if(attempt===2)return {lead:{...saved,status:'working'}};
  if(attempt===3)return {lead:{...saved,ownerVersion:3}};
  if(attempt===4)return {lead:{...saved,source:'Unexpected'}};
  if(attempt===5)return {lead:{...saved,convertedOpportunityId:randomUUID()}};
 });
 await h.flush();h.change('nextLeadStatus','qualified');await h.click('Apply status');
 assert.equal(h.draftState().locked,true);assert.equal(h.button('Cancel status change').props.disabled,true);
 h.click('Cancel status change');await h.click('Apply status');await h.click('Convert lead');
 assert.equal(h.posts().length,1);assert.equal(h.field('nextLeadStatus').props.value,'qualified');
 for(let i=0;i<5;i++){assert.equal(h.draftState().locked,true);await h.click('Retry status change');}
 assert.deepEqual(h.posts().map(c=>c.body),Array(6).fill(h.posts()[0].body));
 assert.equal(h.draftState().locked,false);assert.equal(h.converted.length,0);
});

test('a lead or owner conflict forces refresh and a fresh status selection',async()=>{
 let attempt=0;
 const h=statusHarness(lead,(path,options,row)=>{
  if(path.endsWith('/status')&&++attempt===1){row.version=2;row.ownerVersion=5;throw requestError(409);}
 });
 await h.flush();h.change('nextLeadStatus','working');await h.click('Apply status');
 assert.match(h.html(),/Refresh leads/);assert.equal(h.field('nextLeadStatus').props.disabled,true);
 h.change('nextLeadStatus','qualified');await h.click('Apply status');assert.equal(h.posts().length,1);
 await h.click('Refresh leads');await h.flush();assert.equal(h.field('nextLeadStatus').props.value,'');
 h.change('nextLeadStatus','qualified');await h.click('Apply status');
 assert.deepEqual(h.posts()[1].body,{status:'qualified',expectedVersion:2,expectedOwnerVersion:5});
});

test('manual review of a declined status replay references the lead only and releases the selector',async()=>{
 let attempt=0;
 const h=statusHarness(lead,path=>{if(path.endsWith('/status'))throw requestError(++attempt===1?0:403);});
 await h.flush();h.change('nextLeadStatus','qualified');await h.click('Apply status');await h.click('Retry status change');
 assert.match(h.html(),new RegExp(lead.leadId));assert.doesNotMatch(h.html(),/opportunity ID/);
 h.field('leadRequestReviewed').props.onChange({target:{checked:true}});await h.click('Clear reviewed request');await h.flush();
 assert.deepEqual(h.draftState(),{pipelineId:pipeline.pipelineId,dirty:false,locked:false});
 assert.equal(h.posts().length,2);assert.equal(h.field('nextLeadStatus').props.value,'');
});

test('inactive or unavailable leads cannot change status, and historical amounts are never sent',async()=>{
 for(const row of [{...lead,partyStatus:'inactive'},{...lead,stageId:won.stageId}]){
  const h=statusHarness(row);await h.flush();assert.equal(h.field('nextLeadStatus'),null);
 }
 const h=statusHarness({...lead,currency:'JPY'});await h.flush();
 assert.equal(h.field('nextLeadStatus'),null);
 assert.equal(h.posts().length,0);
});

test('only one status request can be in flight and board editing blocks even a forced submission',async()=>{
 let finish;
 const h=statusHarness(lead,(path,{body},row)=>{
  if(path.endsWith('/status'))return new Promise(resolve=>{finish=()=>resolve({lead:{...row,status:body.status,version:row.version+1}});});
 });
 await h.flush();h.change('nextLeadStatus','working');
 h.rerender({interactionLocked:true});await h.click('Apply status');assert.equal(h.posts().length,0);
 h.rerender({interactionLocked:false});const applying=h.click('Apply status');await h.click('Apply status');
 assert.equal(h.draftState().locked,true);assert.equal(h.posts().length,1);
 finish();await applying;assert.equal(h.draftState().locked,false);assert.equal(h.field('nextLeadStatus'),null);
});

test('qualifying one lead preserves a different lead’s conversion name and the board draft guard',async()=>{
 const second={...lead,leadId:randomUUID(),partyDisplayName:'Second lead'};
 const h=harness({rows:[lead,second],respond:(path,{body})=>path.endsWith('/status')?{lead:{...lead,status:body.status,version:2}}:undefined});
 await h.flush();const other=find(h.render(),node=>node.props?.['data-lead-id']===second.leadId);
 find(other,node=>node.props?.name==='opportunityName').props.onChange({target:{value:'Second opportunity'}});
 h.change('nextLeadStatus','qualified');await h.click('Apply status');
 assert.equal(h.posts().length,1);assert.equal(h.field('opportunityName').props.value,'Second opportunity');
 assert.equal(h.draftState().dirty,true);
 h.change('opportunityName','');assert.equal(h.draftState().dirty,false);
});

test('scaled leads keep whole units or thousandths through creation, qualification and conversion',async()=>{
 for(const [currency,currencyScale,amount,minor] of [['JPY',0,'415',415],['KWD',3,'4.015',4015]]){
  const h=harness();await prepare(h);h.change('leadCurrency',currency);h.change('leadAmount',amount);
  await h.click('Create lead');
  assert.equal(h.posts()[0].body.expectedValueCents,minor);
  assert.equal(h.posts()[0].body.currencyScale,currencyScale);
  const signed=statusHarness({...lead,currency,currencyScale,expectedValueCents:minor});await signed.flush();
  assert.ok(signed.html().includes(currency+' '+amount));
  signed.change('nextLeadStatus','qualified');await signed.click('Apply status');await signed.change('leadStatus','qualified');
  assert.equal(signed.posts()[0].body.currencyScale,currencyScale);
  signed.change('opportunityName','Signed');await signed.click('Convert lead');
  assert.equal(signed.posts()[1].body.currencyScale,currencyScale);
  assert.equal(signed.converted[0].amountCents,minor);
 }
});
test('a conversion that loses its explicit currency scale is never acknowledged',async()=>{
 const row={...lead,currency:'JPY',currencyScale:0};
 const h=harness({rows:[row],respond:(path,{body})=>{
  if(!path.endsWith('/convert'))return;
  const receipt=conversion(body,row);delete receipt.opportunity.currencyScale;return receipt;
 }});
 await h.flush();h.change('opportunityName','Pending');await h.click('Convert lead');
 assert.equal(h.converted.length,0);assert.ok(h.button('Retry conversion'));
});

test('search results and the missing-name message use the workspace words, without an article',async()=>{
 const h=harness({rows:[lead],words:{person:{singular:'Contact',plural:'Contacts'},opportunity:{singular:'Order',plural:'Orders'}}});
 await h.flush();h.change('leadPartySearch','Elena');await h.flush();
 assert.match(renderToStaticMarkup(h.render()),/<strong>Elena Good<\/strong> · contact · /);
 await h.click('Convert lead');
 assert.match(renderToStaticMarkup(h.render()),/Enter a name of up to 200 characters for the Order\./);
});

const staleSignIn=()=>Object.assign(new Error(SIGN_IN_AGAIN_MESSAGE),{status:403,code:SIGN_IN_AGAIN});
test('a stale sign-in when creating a lead shows the shared sentence and keeps what was typed',async()=>{
 const h=harness({respond:async(path,options)=>{if(options.method==='POST')throw staleSignIn();}});
 await prepare(h);await h.click('Create lead');await h.flush();
 assert.ok(h.html().includes(SIGN_IN_AGAIN_MESSAGE));assert.equal(h.field('leadSource').props.value,' Referral ');
});

test('a new lead starts in the workspace default currency, keeps a typed one, and never assumes a currency',async()=>{
 const settings={defaultCurrency:'GBP'},h=harness({settings});await h.flush();
 assert.equal(h.field('leadCurrency').props.value,'GBP');
 await prepare(h);assert.equal(h.field('leadCurrency').props.value,'cad');

 const unread={defaultCurrency:undefined},late=harness({settings:unread});await late.flush();
 assert.equal(late.field('leadCurrency').props.value,'');
 late.change('leadSource','Referral');unread.defaultCurrency='EUR';
 assert.equal(late.field('leadCurrency').props.value,'EUR','the default still arrives after typing elsewhere');
});

test('an unconfirmed lead met by an old sign-in says to check before trying again',async()=>{
 let posts=0;
 const h=harness({respond:async(path,options)=>{if(options.method!=='POST')return;if(++posts===1)throw Object.assign(new Error('Offline'),{status:503});throw staleSignIn();}});
 await prepare(h);await h.click('Create lead');await h.flush();await h.click('Retry create lead');await h.flush();
 assert.match(h.html(),/The save is still unconfirmed\./);assert.ok(h.html().includes(SIGN_IN_AGAIN_MESSAGE));
 assert.match(h.html(),/After signing in, check whether it was saved before trying again\./);
});
