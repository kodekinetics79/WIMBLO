import {wordingModules} from './wording-test-support.js';
import {SIGN_IN_AGAIN,SIGN_IN_AGAIN_MESSAGE} from '../shared/signInAgain.js';
import test from 'node:test';
import * as salesMoney from '../shared/salesMoney.js';
import {formatMoney} from '../src/production/fundraisingMoney.js';
import assert from 'node:assert/strict';
import React from 'react';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import {renderToStaticMarkup} from 'react-dom/server';
import {declined,saysNotSent} from './declined-support.js';

const flush=()=>new Promise(done=>setImmediate(done));
const pipeline={pipelineId:'p',name:'Sales',stages:[
 {stageId:'open',kind:'open',name:'Discovery',position:1,probability:20},
 {stageId:'won',kind:'won',name:'Won',position:2,probability:100}
]};
const opportunity={opportunityId:'o',pipelineId:'p',name:'Support',stageId:'open',version:2,amountCents:901,currency:'USD',status:'open',probability:40};
const change=(node,value)=>node.props.onChange({target:{value}});
function find(node,match){
 if(!React.isValidElement(node))return null;
 if(match(node))return node;
 for(const child of React.Children.toArray(node.props.children)){
  const found=find(child,match);
  if(found)return found;
 }
 return null;
}
function harness(name,props){
 const state=[],effects=[];
 let index;
 const mock={...React,useState(initial){
  const i=index++;
  if(!(i in state))state[i]=typeof initial==='function'?initial():initial;
  return [state[i],value=>state[i]=typeof value==='function'?value(state[i]):value];
 },useRef(initial){return state[index++]??={current:initial};},useEffect(fn){effects.push(fn);},useMemo(fn){return fn();}};
 const module={exports:{}};
 const code=transformSync(readFileSync(new URL('../src/production/'+name+'.jsx',import.meta.url),'utf8'),{loader:'jsx',format:'cjs'}).code;
 const require=id=>id.endsWith('salesMoney.js')?salesMoney:id==='./fundraisingMoney.js'?{formatMoney}:id==='react'?mock:wordingModules[id]??{__esModule:true,default:()=>null};
 new Function('require','module','exports',code)(require,module,module.exports);
 function tree(){index=0;effects.length=0;return module.exports.default(props);}
 return {
  tree,html:()=>renderToStaticMarkup(tree()),
  mount:async()=>{tree();effects[0]();await flush();},
  permissions:async patch=>{Object.assign(props,patch);tree();for(const callback of effects.slice(1))callback();await flush();},
  button:label=>find(tree(),node=>node.type==='button'&&node.props.children===label),
  input:label=>find(tree(),node=>node.props['aria-label']===label),
  submit:()=>find(tree(),node=>node.type==='form').props.onSubmit({preventDefault(){}}),
  stage:()=>find(tree(),node=>node.type==='select'&&!node.props.name),
  forecast:()=>find(tree(),node=>Array.isArray(node.props.opportunities))
 };
}
test('setup keeps UUIDs and payload through an uncertain request and accepts the existing pipeline from a race',async()=>{
 const writes=[],ready=[];
 const client={request:async(path,options)=>{
  writes.push([path,options]);
  if(writes.length===1)throw new Error('lost connection');
  return {pipeline};
 }};
 const h=harness('PipelineSetup',{client,onReady:(...args)=>ready.push(args)});
 change(h.input('Pipeline name'),'Spring');
 change(h.input('Stage 1 name'),'Research');
 change(h.input('Stage 1 probability'),'35');
 const first=h.submit();await h.submit();await first;
 assert.equal(writes.length,1);
 assert.equal(writes[0][0],'/crm/pipelines/default');
 assert.equal(writes[0][1].method,'POST');
 const {body}=writes[0][1];
 assert.equal(body.name,'Spring');
 assert.deepEqual(body.stages.map(s=>[s.position,s.kind,s.probability]),[[1,'open',35],[2,'open',60],[3,'won',100],[4,'lost',0]]);
 assert.equal(body.stages[0].name,'Research');
 assert.equal(new Set([body.pipelineId,...body.stages.map(s=>s.stageId)]).size,5);
 assert.match(h.html(),/Retry setup/);
 await h.submit();
 assert.deepEqual(writes[1],writes[0]);
 assert.equal(ready.length,1);
 assert.equal(ready[0][0].pipelineId,pipeline.pipelineId);
 assert.match(ready[0][1],/existing/i);
});
test('setup validates unique names and probabilities, supports adding and removing open stages only',async()=>{
 let writes=0;
 const h=harness('PipelineSetup',{client:{request:async()=>{writes++;}}});
 h.button('Add open stage').props.onClick();
 assert.ok(h.input('Stage 5 name'));
 change(h.input('Stage 3 name'),'  discovery ');
 await h.submit();
 assert.match(h.html(),/different name/);
 change(h.input('Stage 3 name'),'Review');
 change(h.input('Stage 3 probability'),'101');
 await h.submit();
 assert.equal(writes,0);
 assert.ok(h.input('Stage 4 probability').props.readOnly);
 assert.ok(!h.input('Remove stage 4'));
 h.input('Remove stage 3').props.onClick();
 assert.ok(!h.input('Stage 5 name'));
});
test('only a writable live workspace can set up the first pipeline or create leads',async()=>{
 for(const readOnly of [true,false]){
  for(const hasPipeline of [true,false]){
   const client={request:async path=>path==='/crm/pipelines'?{pipelines:hasPipeline?[pipeline]:[]}:{opportunities:[]}};
   const h=harness('PipelineBoard',{client,readOnly});
   await h.mount();
   assert.equal(Boolean(find(h.tree(),node=>node.props.onReady)),!readOnly&&!hasPipeline);
   assert.equal(Boolean(find(h.tree(),node=>node.props.onConverted)),!readOnly&&hasPipeline);
   assert.equal(Boolean(h.forecast()),hasPipeline);
  }
 }
});
const live=async post=>{
 const client={request:async(path,opts)=>path==='/crm/pipelines'?{pipelines:[pipeline]}:path.startsWith('/crm/opportunities?')?{opportunities:[opportunity]}:post(path,opts)};
 const h=harness('PipelineBoard',{client});await h.mount();change(h.stage(),'won');return h;
};
test('a stage change applies the exact server result once, including forecast inputs',async()=>{
 const calls=[],saved={...opportunity,version:3,status:'won',probability:100,stageId:'won'};
 const h=await live(async(path,options)=>{calls.push([path,options]);return {opportunity:saved};});
 const click=h.button('Move opportunity').props.onClick;
 await Promise.all([click(),click()]);
 assert.equal(calls.length,1);
 assert.deepEqual(calls[0][1].body,{stageId:'won',expectedVersion:2});
 assert.deepEqual(h.forecast().props.opportunities,[saved]);
});
for(const [name,post] of [
 ['stale',async()=>{throw Object.assign(new Error('conflict'),{status:409});}],
 ['uncertain',async()=>{throw new Error('timeout');}],
 ['wrong identity',async()=>({opportunity:{...opportunity,opportunityId:'other',stageId:'won',version:3}})]
])test(name+' move requires reload and never invents a saved stage',async()=>{
 const h=await live(post);
 await h.button('Move opportunity').props.onClick();
 assert.match(h.html(),/Reload pipeline/);
 assert.ok(h.stage().props.disabled);
 assert.equal(h.stage().props.value,'open');
 assert.equal(h.forecast(),null);
 await h.button('Reload pipeline').props.onClick();
 assert.ok(!h.stage().props.disabled);
 assert.deepEqual(h.forecast().props.opportunities,[opportunity]);
});
test('incomplete and inconsistent board responses never expose an empty forecast',async()=>{
 for(const collection of [{},{opportunities:[{...opportunity,pipelineId:'elsewhere'}]},{opportunities:[{...opportunity,stageId:'missing'}]},{opportunities:[opportunity,opportunity]}]){
  const client={request:async path=>path==='/crm/pipelines'?{pipelines:[pipeline]}:collection};
  const h=harness('PipelineBoard',{client});
  await h.mount();
  assert.equal(h.forecast(),null);
  assert.match(h.html(),/Pipeline unavailable/);
 }
});
test('retired pipelines are read only and cannot accept new leads or moves',async()=>{
 const client={request:async path=>path==='/crm/pipelines'?{pipelines:[{...pipeline,status:'retired'}]}:{opportunities:[opportunity]}};
 const h=harness('PipelineBoard',{client});await h.mount();
 assert.ok(!find(h.tree(),node=>node.props.onConverted));
 assert.equal(h.button('Move opportunity'),null);
 assert.ok(h.stage().props.disabled);
 assert.equal(h.forecast(),null);
});
test('a response with a mismatched probability cannot update forecast data',async()=>{
 const h=await live(async()=>({opportunity:{...opportunity,stageId:'won',version:3,status:'won',probability:30}}));
 await h.button('Move opportunity').props.onClick();
 assert.ok(h.button('Reload pipeline'));
 assert.equal(h.forecast(),null);
});
test('a conversion reloads live opportunities and keeps the desk key during revalidation',async()=>{
 let items=[];
 const client={request:async path=>path==='/crm/pipelines'?{pipelines:[pipeline]}:{opportunities:items}};
 const h=harness('PipelineBoard',{client});await h.mount();
 const desk=()=>find(h.tree(),node=>node.props.onConverted);
 const before=desk();
 items=[opportunity];
 const pending=before.props.onConverted(opportunity);
 assert.equal(desk().key,before.key);
 assert.equal(h.forecast(),null);
 await pending;
 assert.equal(desk().key,before.key);
 assert.deepEqual(h.forecast().props.opportunities,items);
});
test('a filtered board and a loading board both suppress forecasts',async()=>{
 const client={request:async path=>{
  if(path==='/crm/pipelines')return {pipelines:[pipeline]};
  const query=new URLSearchParams(path.split('?')[1]);
  if(query.get('status')==='open')return {opportunities:[opportunity]};
  const offset=Number(query.get('offset'));
  return {opportunities:Array.from({length:Number(query.get('limit'))},(_,i)=>({...opportunity,opportunityId:String(offset+i)}))};
 }};
 const h=harness('PipelineBoard',{client});
 await h.mount();
 assert.equal(h.forecast(),null);
 change(find(h.tree(),node=>node.props.name==='opportunityStatus'),'open');
 await h.button('Load filtered board').props.onClick();
 assert.match(h.html(),/Showing Open opportunities/);
 assert.equal(h.forecast(),null);
});
test('manual refresh after stale history preserves the lead desk while replacing stage and forecast data',async()=>{
 let items=[opportunity];
 const client={request:async path=>path==='/crm/pipelines'?{pipelines:[pipeline]}:{opportunities:items}};
 const h=harness('PipelineBoard',{client});await h.mount();
 const desk=()=>find(h.tree(),node=>node.props.onConverted);
 const original=desk().key;
 items=[{...opportunity,stageId:'won',status:'won',version:3,probability:100}];
 const pending=h.button('Refresh pipeline').props.onClick();
 assert.equal(desk().key,original);
 assert.equal(h.forecast(),null);
 await pending;
 assert.equal(desk().key,original);
 assert.equal(h.stage().props.value,'won');
 assert.deepEqual(h.forecast().props.opportunities,items);
});
test('opportunity cards retain the final cent at the largest safe integer',()=>{
 const h=harness('PipelineBoard',{
  client:{request:async()=>({})},
  initialData:{pipelines:[pipeline],opportunities:[{...opportunity,amountCents:Number.MAX_SAFE_INTEGER}]}
 });
 assert.match(h.html(),/\$90,071,992,547,409\.91/);
});
test('a conversion refresh waits until the pending move settles and includes both writes',async()=>{
 const saved={...opportunity,stageId:'won',status:'won',version:3,probability:100};
 const converted={...opportunity,opportunityId:'new',version:1};
 let reads=0,items=[opportunity],finish;
 const client={request:async path=>{
  if(path==='/crm/pipelines')return {pipelines:[pipeline]};
  if(path.startsWith('/crm/opportunities?')){reads++;return {opportunities:items};}
  return new Promise(resolve=>{finish=()=>resolve({opportunity:saved});});
 }};
 const h=harness('PipelineBoard',{client});await h.mount();change(h.stage(),'won');
 const moving=h.button('Move opportunity').props.onClick();
 items=[opportunity,converted];
 const desk=find(h.tree(),node=>node.props.onConverted);
 desk.props.onConverted(converted);
 await flush();
 assert.equal(reads,1,'a read before the move commits cannot reflect both changes');
 assert.equal(h.stage().props.disabled,true);
 items=[saved,converted];finish();await moving;
 assert.equal(reads,2);
 assert.deepEqual(h.forecast().props.opportunities,[saved,converted]);
});
test('the card displays actual probability separately from its stage default',async()=>{
 const h=await live(async()=>{});
 assert.match(h.html(),/Stage default: 20%/);
 assert.match(h.html(),/Win probability: 40%/);
});
test('an owner change invalidates a stage mutation independently of the stage version',async()=>{
 let sent;
 const client={request:async(path,options)=>{
  if(path==='/crm/pipelines')return {pipelines:[pipeline]};
  if(path.startsWith('/crm/opportunities?'))return {opportunities:[{...opportunity,ownerVersion:7}]};
  sent=options.body;throw Object.assign(new Error('Owner changed'),{status:409});
 }};
 const h=harness('PipelineBoard',{client});await h.mount();change(h.stage(),'won');
 await h.button('Move opportunity').props.onClick();
 assert.deepEqual(sent,{expectedVersion:2,stageId:'won',expectedOwnerVersion:7});
 assert.ok(h.button('Reload pipeline'));
 assert.equal(h.stage().props.disabled,true);
});
const existing={...pipeline,version:4,isDefault:true,status:'active',stages:[
 ...pipeline.stages,{stageId:'lost',kind:'lost',position:3,name:'Lost',probability:0}
]};
test('pipeline edits preserve identity and order and send only name and probability changes',async()=>{
 let sent;
 const h=harness('PipelineSetup',{pipeline:existing,client:{request:async(path,options)=>{
  sent={path,...options};
  return {pipeline:{...existing,name:'Services',version:5,stages:existing.stages.map((s,i)=>({...s,...options.body.stages[i]}))}};
 }},onReady:result=>{assert.equal(result.version,5);sent.confirmed=true;}});
 assert.ok(h.input('Edit sales pipeline'));
 assert.equal(h.button('Add open stage'),null);
 assert.equal(h.input('Remove stage 1'),null);
 assert.ok(h.input('Stage 2 probability').props.readOnly);
 assert.equal(h.input('Pipeline name').props.value,'Sales');
 assert.equal(h.button('Save pipeline').props.disabled,true);
 change(h.input('Pipeline name'),' Services ');
 change(h.input('Stage 1 name'),'Qualify');
 change(h.input('Stage 1 probability'),'55');
 await h.submit();
 assert.deepEqual(sent,{method:'PATCH',path:'/crm/pipelines/default',confirmed:true,body:{
  pipelineId:'p',name:'Services',expectedVersion:4,stages:[
   {stageId:'open',name:'Qualify',probability:55},{stageId:'won',name:'Won',probability:100},{stageId:'lost',name:'Lost',probability:0}
  ]
 }});
});
for(const [label,response] of [
 ['conflict',()=>{throw Object.assign(new Error('conflict'),{status:409});}],
 ['lost response',()=>{throw new Error('lost connection');}],
 ['stale receipt',()=>({pipeline:existing})]
])test('pipeline '+label+' requires explicit reload without a second PATCH',async()=>{
 let calls=0,confirmed=false,reloaded=false;
 const h=harness('PipelineSetup',{pipeline:existing,client:{request:async()=>{calls++;return response();}},
  onReady:()=>{confirmed=true;},onReload:()=>{reloaded=true;}});
 change(h.input('Stage 1 probability'),'30');
 await h.submit();await h.submit();
 assert.equal(calls,1);
 assert.ok(!confirmed);
 assert.ok(h.input('Pipeline name').props.disabled);
 if(label==='conflict')assert.match(h.html(),/history/);
 h.button('Reload pipeline').props.onClick();
 assert.ok(reloaded);
});
test('editing requires a configurable live board and blocks stale moves during changes',async()=>{
 for(const options of [{},{canConfigure:true,readOnly:true},{canConfigure:true,initialData:{pipelines:[existing],opportunities:[]}}]){
  const client={request:async path=>path==='/crm/pipelines'?{pipelines:[existing]}:{opportunities:[]}};
  const h=harness('PipelineBoard',{client,...options});
  if(!options.initialData)await h.mount();
  assert.equal(h.button('Edit pipeline'),null);
 }
 let current=existing,reads=0;
 const client={request:async path=>{
  if(path==='/crm/pipelines'){reads++;return {pipelines:[current]};}
  return {opportunities:[opportunity]};
 }};
 const h=harness('PipelineBoard',{client,canConfigure:true});
 await h.mount();
 const desk=()=>find(h.tree(),node=>node.props.onConverted);
 const key=desk().key;
 h.button('Edit pipeline').props.onClick();
 const editor=find(h.tree(),node=>node.props.onReload);
 assert.equal(editor.props.pipeline.version,4);
 assert.ok(h.stage().props.disabled);
 assert.equal(desk().key,key);
 desk().props.onConverted(opportunity);
 await flush();
 assert.equal(reads,1);
 current={...existing,version:5,name:'New pipeline'};
 await editor.props.onReady(current,'Pipeline updated.');
 assert.equal(reads,2);
 assert.equal(desk().key,key);
 assert.equal(h.stage().props.disabled,false);
 assert.match(h.html(),/New pipeline/);
});
test('stage saves include the displayed pipeline version and reject stale settings',async()=>{
 let sent;
 const client={request:async(path,options)=>{
  if(path==='/crm/pipelines')return {pipelines:[existing]};
  if(path.startsWith('/crm/opportunities?'))return {opportunities:[opportunity]};
  sent=options.body;throw Object.assign(new Error('defaults changed'),{status:409});
 }};
 const h=harness('PipelineBoard',{client,canConfigure:true});await h.mount();change(h.stage(),'won');
 await h.button('Move opportunity').props.onClick();
 assert.deepEqual(sent,{stageId:'won',expectedVersion:2,expectedPipelineVersion:4});
 assert.ok(h.button('Reload pipeline'));
 assert.equal(h.button('Edit pipeline'),null);
});
test('revoking configuration access discards the old editor and unlocks the permitted stage workflow',async()=>{
 const client={request:async path=>path==='/crm/pipelines'?{pipelines:[existing]}:{opportunities:[opportunity]}};
 const h=harness('PipelineBoard',{client,canConfigure:true});await h.mount();
 h.button('Edit pipeline').props.onClick();
 assert.ok(h.stage().props.disabled);
 await h.permissions({canConfigure:false});
 assert.equal(h.stage().props.disabled,false);
 assert.equal(h.button('Edit pipeline'),null);
 await h.permissions({canConfigure:true});
 assert.ok(h.button('Edit pipeline'));
 assert.equal(find(h.tree(),node=>node.props.onReload),null);
});
test('historical sales records with unsupported currencies show review guidance without a guessed amount or stage action',async()=>{
 for(const currency of ['JPY','KWD','ZZZ']){
  const client={request:async path=>path==='/crm/pipelines'?{pipelines:[pipeline]}:{opportunities:[{...opportunity,currency,amountCents:453215}]}};
  const h=harness('PipelineBoard',{client});await h.mount();
  assert.match(h.html(),/Support/);
  assert.match(h.html(),new RegExp(currency+' requires review'));
  assert.doesNotMatch(h.html(),/4,532|453215/);
  assert.ok(h.stage().props.disabled);
  assert.equal(h.button('Move opportunity'),null);
 }
});

const secondary={...existing,pipelineId:'other',name:'Renewals',isDefault:false,stages:[
 existing.stages[0],{stageId:'review',name:'Review',kind:'open',position:2,probability:65},
 {...existing.stages[1],position:3},{...existing.stages[2],position:4}
]};
const picker=h=>find(h.tree(),node=>node.props.name==='pipelineId');
test('all users switch pipelines across pages without mixing cards, totals or lead desks',async()=>{
 for(const options of [{readOnly:true},{},{canConfigure:true}]){
  const calls=[],page=[existing,...Array.from({length:49},(_,i)=>({...secondary,pipelineId:String(i),name:'Board '+i}))];
  const client={request:async path=>{
   calls.push(path);
   if(path==='/crm/pipelines')return {pipelines:page};
   if(path==='/crm/pipelines?limit=50&offset=50')return {pipelines:[secondary]};
   const id=new URLSearchParams(path.split('?')[1]).get('pipelineId');
   return {opportunities:[{...opportunity,pipelineId:id,name:id==='p'?'Default deal':'Renewal deal'}]};
  }};
  const h=harness('PipelineBoard',{client,...options});
  await h.mount();
  assert.match(h.html(),/Default deal/);
  assert.match(h.html(),/Renewals/);
  assert.equal(picker(h).props.value,'p');
  assert.equal(picker(h).props.disabled,false);
  const pending=change(picker(h),'other');
  assert.equal(h.forecast(),null);
  assert.doesNotMatch(h.html(),/Default deal/);
  await pending;
  assert.match(h.html(),/Renewal deal/);
  assert.doesNotMatch(h.html(),/Default deal/);
  assert.deepEqual(h.forecast().props.opportunities.map(o=>o.pipelineId),['other']);
  assert.equal(find(h.tree(),node=>node.props.onConverted)?.props.pipeline.pipelineId,options.readOnly?undefined:'other');
  assert.equal(Boolean(h.button('Edit pipeline')),Boolean(options.canConfigure));
  assert.equal(Boolean(h.button('Add pipeline')),Boolean(options.canConfigure));
  await h.button('Refresh pipeline').props.onClick();
  assert.equal(picker(h).props.value,'other');
  assert.deepEqual(calls.filter(path=>path.startsWith('/crm/opportunities?')).map(path=>new URLSearchParams(path.split('?')[1]).get('pipelineId')),['p','other','other']);
 }
});
test('lead drafts and uncertain writes block switching, adding and editing until resolved',async()=>{
 const client={request:async path=>path==='/crm/pipelines'?{pipelines:[existing,secondary]}:{opportunities:[]}};
 const h=harness('PipelineBoard',{client,canConfigure:true});await h.mount();
 const desk=()=>find(h.tree(),node=>node.props.onConverted);
 for(const state of [{dirty:true},{locked:true}]){
  desk().props.onDraftStateChange({pipelineId:'p',...state});
  assert.ok(picker(h).props.disabled);
  assert.ok(h.button('Add pipeline').props.disabled);
  assert.ok(h.button('Edit pipeline').props.disabled);
 }
 desk().props.onDraftStateChange({pipelineId:'p',dirty:false,locked:false});
 h.button('Add pipeline').props.onClick();
 assert.ok(desk().props.interactionLocked);
 assert.ok(picker(h).props.disabled);
 const editor=find(h.tree(),node=>node.props.onReady);
 assert.equal(editor.props.additional,true);
 await editor.props.onReady(secondary,'Pipeline created.');
 assert.equal(picker(h).props.value,'other');
 h.button('Edit pipeline').props.onClick();
 assert.equal(find(h.tree(),node=>node.props.onReady).props.pipeline.pipelineId,'other');
});
test('additional setup retries the original UUID and ordered stages without replacing the default',async()=>{
 const writes=[],receipts=[];
 const h=harness('PipelineSetup',{additional:true,client:{request:async(path,options)=>{
  writes.push([path,options]);
  return {pipeline:writes.length===1?existing:{...options.body,isDefault:false,version:1}};
 }},onReady:saved=>receipts.push(saved)});
 assert.ok(h.input('Add sales pipeline'));
 assert.ok(h.button('Cancel editing'));
 change(h.input('Pipeline name'),'Renewals');
 h.input('Move stage 2 up').props.onClick();
 assert.equal(h.input('Stage 1 name').props.value,'Proposal');
 assert.equal(h.input('Move stage 2 down').props.disabled,true);
 assert.equal(h.input('Move stage 3 up'),null);
 await h.submit();
 assert.equal(receipts.length,0);
 assert.ok(h.button('Retry setup'));
 assert.ok(h.button('Cancel editing').props.disabled);
 await h.submit();
 assert.deepEqual(writes[0],writes[1]);
 const [path,{method,body}]=writes[0];
 assert.equal(path,'/crm/pipelines');
 assert.equal(method,'POST');
 assert.equal(body.pipelineId,receipts[0].pipelineId);
 assert.deepEqual(body.stages.map(s=>[s.name,s.position]),[['Proposal',1],['Discovery',2],['Won',3],['Lost',4]]);
});
test('editing reorders open stages by ID only and leaves terminal stages and probabilities intact',async()=>{
 for(const isDefault of [true,false]){
  const saved=[],requests=[];
  const current={...secondary,isDefault};
  const h=harness('PipelineSetup',{pipeline:current,onReady:item=>saved.push(item),client:{request:async(path,options)=>{
   requests.push([path,options]);
   return {pipeline:{...current,version:5,stages:options.body.stages.map((s,i)=>({...current.stages.find(row=>row.stageId===s.stageId),position:i+1}))}};
  }}});
  assert.equal(h.input('Move stage 1 up').props.disabled,true);
  h.input('Move stage 1 down').props.onClick();
  assert.equal(h.input('Stage 1 name').props.value,'Review');
  assert.equal(h.input('Stage 1 probability').props.value,'65');
  assert.equal(h.input('Move stage 2 down').props.disabled,true);
  assert.equal(h.input('Move stage 3 up'),null);
  assert.equal(h.button('Save pipeline').props.disabled,false);
  await h.submit();
  assert.equal(saved.length,1);
  const [path,{method,body}]=requests[0];
  assert.equal(path,'/crm/pipelines/'+(isDefault?'default':'other'));
  assert.equal(method,'PATCH');
  assert.equal(body.expectedVersion,4);
  assert.deepEqual(body.stages.map(s=>s.stageId),['review','open','won','lost']);
  assert.ok(body.stages.every(s=>!('position' in s)&&!('kind' in s)));
 }
});
test('a failed switch cannot expose a previous pipeline desk under a retry for a new pipeline',async()=>{
 let fail=false;
 const client={request:async path=>{
  if(fail)throw new Error('Offline');
  if(path==='/crm/pipelines')return {pipelines:[existing,secondary]};
  return {opportunities:[{...opportunity,pipelineId:new URLSearchParams(path.split('?')[1]).get('pipelineId')}]};
 }};
 const h=harness('PipelineBoard',{client,canConfigure:true});
 await h.mount();
 fail=true;
 await change(picker(h),'other');
 assert.equal(h.forecast(),null);
 assert.equal(picker(h).props.value,'other');
 assert.equal(find(h.tree(),node=>node.props.onConverted),null);
 fail=false;
 await h.button('Try again').props.onClick();
 assert.equal(h.forecast().props.opportunities[0].pipelineId,'other');
 assert.equal(find(h.tree(),node=>node.props.onConverted).props.pipeline.pipelineId,'other');
});
test('editing accepts sparse stage positions and rejects changed terminal kinds',async()=>{
 for(const changeTerminal of [false,true]){
  const current={...secondary,stages:secondary.stages.map(s=>({...s,position:s.position*10}))};
  const saved=[];
  const h=harness('PipelineSetup',{pipeline:current,onReady:item=>saved.push(item),client:{request:async(path,options)=>({
   pipeline:{...current,version:5,stages:options.body.stages.map((s,i)=>({
    ...current.stages.find(row=>row.stageId===s.stageId),position:(i+1)*10,...(changeTerminal&&i===2?{kind:'open'}:{})
   }))}
  })}});
  h.input('Move stage 1 down').props.onClick();
  await h.submit();
  assert.equal(saved.length,changeTerminal?0:1);
  assert.equal(Boolean(h.button('Reload pipeline')),changeTerminal);
 }
});
test('a duplicate pipeline name can be corrected before resubmission',async()=>{
 const h=harness('PipelineSetup',{additional:true,client:{request:async()=>{throw Object.assign(new Error('Duplicate'),{status:409});}}});
 change(h.input('Pipeline name'),'Renewals');
 await h.submit();
 assert.match(h.html(),/unique pipeline name/);
 assert.equal(h.input('Pipeline name').props.disabled,false);
 assert.equal(h.button('Cancel editing').props.disabled,false);
});
test('a live opportunity without a pipeline identity cannot enter a forecast',async()=>{
 const client={request:async path=>path==='/crm/pipelines'?{pipelines:[existing]}:{opportunities:[{...opportunity,pipelineId:undefined}]}};
 const h=harness('PipelineBoard',{client});
 await h.mount();
 assert.equal(h.forecast(),null);
 assert.ok(h.button('Try again'));
});
for(const status of [401,403,409])test('a '+status+' retry after an uncertain named create verifies the original ID without another POST',async()=>{
 const writes=[],checked=[];
 const h=harness('PipelineSetup',{additional:true,client:{request:async(path,options)=>{
  writes.push(options.body);
  if(writes.length===1)throw new Error('Offline');
  throw Object.assign(new Error('Retry rejected'),{status});
 }},onVerify:async id=>checked.push(id)});
 change(h.input('Pipeline name'),'Renewals');
 await h.submit();
 assert.ok(h.button('Retry setup'));
 assert.ok(h.button('Check saved pipeline'));
 await h.submit();
 assert.equal(h.button('Retry setup'),null);
 assert.ok(h.input('Pipeline name').props.disabled);
 await h.submit();
 assert.equal(writes.length,2);
 assert.deepEqual(writes[0],writes[1]);
 await h.button('Check saved pipeline').props.onClick();
 assert.deepEqual(checked,[writes[0].pipelineId]);
});
test('verification opens the same pipeline after a concurrent rename and reports missing IDs',async()=>{
 for(const exists of [true,false]){
  let rows=[existing];
  const client={request:async path=>path==='/crm/pipelines'?{pipelines:rows}:{opportunities:[]}};
  const h=harness('PipelineBoard',{client,canConfigure:true});
  await h.mount();
  h.button('Add pipeline').props.onClick();
  if(exists)rows=[existing,{...secondary,name:'Renamed',version:2}];
  const editor=find(h.tree(),node=>node.props.onReady);
  await editor.props.onVerify('other');
  assert.equal(picker(h).props.value,exists?'other':'p');
  assert.match(h.html(),exists?/Renamed/:/No pipeline matched/);
  assert.equal(find(h.tree(),node=>node.props.onReady),null);
 }
});

test('scaled cards send the reviewed scale when moving and reject an unmarked receipt',async()=>{
 for(const [currency,currencyScale,amount] of [['JPY',0,'901'],['KWD',3,'0.901']]){
  const item={...opportunity,currency,currencyScale};
  const writes=[];
  const h=harness('PipelineBoard',{initialData:{pipelines:[pipeline],opportunities:[item]},client:{request:async(path,{body})=>{
   writes.push(body);
   return {opportunity:{...opportunity,currency,stageId:'won',version:3,status:'won',probability:100}};
  }}});
  assert.ok(h.html().includes(currency+' '+amount));
  change(h.stage(),'won');await h.button('Move opportunity').props.onClick();
  assert.equal(writes[0].currencyScale,currencyScale);
  assert.ok(h.button('Reload pipeline'));
 }
});

test('a malformed scaled amount cannot crash a card or authorize a stage change',async()=>{
 const row={...opportunity,currency:'KWD',currencyScale:3,amountCents:0.123};
 const client={request:async path=>path==='/crm/pipelines'?{pipelines:[pipeline]}:{opportunities:[row]}};
 const h=harness('PipelineBoard',{client});await h.mount();
 assert.match(h.html(),/Pipeline unavailable/);
 assert.equal(h.button('Move opportunity'),null);
});

const staleSignIn=()=>Object.assign(new Error(SIGN_IN_AGAIN_MESSAGE),{status:403,code:SIGN_IN_AGAIN});
test('a stale sign-in while moving an opportunity is not reported as lost permission',async()=>{
 const h=await live(async()=>{throw staleSignIn();});
 await h.button('Move opportunity').props.onClick();await flush();
 assert.ok(h.html().includes(SIGN_IN_AGAIN_MESSAGE),h.html());assert.doesNotMatch(h.html(),/no longer have permission/);
});
test('a stale sign-in during pipeline setup or editing is not reported as lost permission',async()=>{
 for(const props of [{},{pipeline:existing}]){
  const h=harness('PipelineSetup',{...props,client:{request:async()=>{throw staleSignIn();}}});
  change(h.input('Pipeline name'),'Spring');
  await h.submit();
  assert.ok(h.html().includes(SIGN_IN_AGAIN_MESSAGE),h.html());assert.doesNotMatch(h.html(),/no longer have permission/);
 }
});

test('an unconfirmed pipeline setup met by an old sign-in says to check before trying again',async()=>{
 for(const additional of [false,true]){
  let writes=0;
  const h=harness('PipelineSetup',{additional,client:{request:async()=>{if(++writes===1)throw new Error('Offline');throw staleSignIn();}},onVerify:async()=>{}});
  change(h.input('Pipeline name'),'Renewals');await h.submit();await h.submit();
  assert.match(h.html(),/Setup is still unconfirmed\./,'additional '+additional);assert.ok(h.html().includes(SIGN_IN_AGAIN_MESSAGE),h.html());
  assert.match(h.html(),/After confirming, check whether it was saved before trying again\./);
 }
});
test('a cancelled confirmation leaves the opportunity, the new pipeline and the edited pipeline as they were',async()=>{
 const h=await live(async()=>declined());
 await h.button('Move opportunity').props.onClick();await flush();
 saysNotSent(h.html());assert.doesNotMatch(h.html(),/could not confirm/i);assert.ok(h.button('Move opportunity'));
 for(const props of [{},{pipeline:existing}]){
  const setup=harness('PipelineSetup',{...props,client:{request:async()=>declined()}});
  change(setup.input('Pipeline name'),'Spring');
  await setup.submit();
  saysNotSent(setup.html());assert.doesNotMatch(setup.html(),/could not confirm|Retry with the same settings|Reload the pipeline/i);
 }
});
