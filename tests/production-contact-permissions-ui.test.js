import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import {renderToStaticMarkup} from 'react-dom/server';
import * as signInAgainModule from '../shared/signInAgain.js';
import * as workspaceTime from '../src/production/workspaceTime.js';

const partyId='30000000-0000-4000-8000-000000000001',otherId='30000000-0000-4000-8000-000000000009';
const at='2026-12-20T12:00:00.000Z';
const party={partyId,partyType:'person',displayName:'Ana Local',status:'active',version:3};
const flush=()=>new Promise(resolve=>setTimeout(resolve,0));
const contact=(id,state,extra={})=>({contactId:'30000000-0000-4000-8000-0000000000'+id,partyId,type:'email',value:`${state}@example.org`,primary:true,
 contactVersion:2,partyVersion:3,version:1,state,at,canAllow:true,canRefuse:true,...extra});
const data=(contacts,extra={})=>({partyId,hold:{held:false,version:0},contacts,history:[],...extra});
const apiError=(status,message)=>Object.assign(new Error(message),{status});

function elements(node,match,found=[]){
 if(!node||typeof node!=='object')return found;
 if(typeof node.type==='function')return elements(node.type(node.props),match,found);
 if(match(node))found.push(node);
 for(const child of React.Children.toArray(node.props?.children))elements(child,match,found);
 return found;
}
const textOf=node=>typeof node==='string'?node:Array.isArray(node)?node.map(textOf).join(''):textOf(node?.props?.children??'');

function harness(handler,props={}){
 const calls=[];
 const client={async request(url,options={}){calls.push({url,...options});return handler(url,options);}};
 const all={client,party,writable:true,administrator:true,onOpenParty:()=>{},...props};
 const slots=[],deps=[];let index,effects;
 const mock={...React,useState(initial){const i=index++;if(!(i in slots))slots[i]=typeof initial==='function'?initial():initial;
   return [slots[i],value=>{slots[i]=typeof value==='function'?value(slots[i]):value;}];},
  useRef(value){return slots[index++]??={current:value};},
  useEffect(fn,next){const i=index++;if(!deps[i]||!next||next.some((value,j)=>!Object.is(value,deps[i][j])))effects.push(()=>{deps[i]=next;fn();});}};
 const load=file=>{
  const code=transformSync(readFileSync(new URL('../src/production/'+file,import.meta.url),'utf8'),{loader:file.endsWith('x')?'jsx':'js',format:'cjs'}).code,module={exports:{}};
  new Function('require','exports','module',code)(dependency=>{
   if(dependency.endsWith('.css'))return {};
   if(dependency.endsWith('signInAgain.js'))return signInAgainModule;
   if(dependency.endsWith('loadFocus.js'))return load('loadFocus.js');
   if(dependency==='./workspaceTime.js')return workspaceTime;
   assert.equal(dependency,'react');return mock;
  },module.exports,module);
  return module.exports;
 };
 const Component=load('ContactPermissions.jsx').default;
 function render(){index=0;effects=[];const tree=Component(all);effects.forEach(fn=>fn());return tree;}
 const html=()=>renderToStaticMarkup(render());
 const button=name=>elements(render(),node=>node.type==='button'&&(node.props['aria-label']??textOf(node))===name)[0];
 const press=async name=>{const found=button(name);assert.ok(found,name+' in '+html());found.props.onClick?.({currentTarget:{}});await flush();};
 const type=value=>elements(render(),node=>node.props?.name==='reason')[0].props.onChange({target:{name:'reason',value}});
 const save=async()=>{await elements(render(),node=>node.type==='form')[0].props.onSubmit({preventDefault(){}});await flush();};
 return {calls,html,button,press,type,save,render,props:all};
}
const open=async(answer,props)=>{const h=harness(answer,props);h.render();await flush();return h;};
const why='Told us at the desk';

test('loading, then the rule in words and one line per contact with its answer',async()=>{
 let release;const h=harness(()=>new Promise(resolve=>{release=resolve;}));
 h.render();assert.match(h.html(),/role="status"[^>]*>Loading contact permissions…/);
 release(data([contact('11','allowed'),contact('12','withdrawn'),contact('13','withdrawn_earlier'),contact('14','unknown',{type:'phone',value:'+1555'}),
  contact('15','changed'),contact('16','suppressed'),contact('17','inactive')]));await flush();
 const html=h.html();
 assert.equal(h.calls[0].url,'/crm/parties/'+partyId+'/contact-permissions');
 for(const words of ['Contact permissions','If there is no answer, do not contact.','Yes, they agreed on ','No, they asked us to stop on ',
  'No, they asked us to stop on an earlier record on ','No answer yet. Do not contact.','The address changed after they agreed. Ask again.','Blocked in Marketing','Do not contact. This record is inactive.'])
  assert.ok(html.includes(words),words);
 assert.ok(h.button('They said yes: unknown@example.org')===undefined&&h.button('They said yes: +1555'));
 assert.ok(h.button('They said no: allowed@example.org'));assert.ok(h.button('Do not contact at all'));
});

test('staff get no yes and no way to allow contact again; a reader gets no buttons',async()=>{
 const held={held:true,version:2,reason:'Asked us to stop',setBy:'Ola Owner',at};
 const staff=await open(()=>data([contact('11','held')],{hold:held}),{administrator:false});
 assert.match(staff.html(),/Do not contact\. Set by Ola Owner on [^:]+: Asked us to stop/);
 assert.equal(staff.button('They said yes: held@example.org'),undefined);assert.equal(staff.button('Allow contact again'),undefined);
 assert.ok(staff.button('They said no: held@example.org'));
 const owner=await open(()=>data([contact('11','held')],{hold:held}));
 assert.ok(owner.button('Allow contact again'));assert.equal(owner.button('Do not contact at all'),undefined);
 const reader=await open(()=>data([contact('11','unknown')]),{writable:false});
 assert.equal(reader.button('They said no: unknown@example.org'),undefined);assert.equal(reader.button('Do not contact at all'),undefined);
});

test('one form at a time saves the answer, says so and reloads',async()=>{
 let saved=false;
 const h=await open((url,options)=>{
  if(options.method==='POST'){saved=true;return {contactId:'x',version:2,action:'withdraw',replayed:false};}
  return data([contact('11',saved?'withdrawn':'allowed',{value:'ana@example.org',version:saved?2:1})]);
 });
 await h.press('They said no: ana@example.org');
 assert.match(h.html(),/How did they tell you\?/);
 await h.press('Do not contact at all');
 assert.equal((h.html().match(/<form/g)??[]).length,1);
 await h.press('They said no: ana@example.org');
 await h.save();assert.match(h.html(),/aria-invalid="true"/);assert.equal(h.calls.length,1,'a reason is needed');
 h.type(why);await h.save();
 const {url,body}=h.calls[1];
 assert.equal(url,'/crm/contacts/30000000-0000-4000-8000-000000000011/permission');
 assert.match(body.requestId,/^[\da-f-]{36}$/);
 assert.deepEqual({...body,requestId:undefined},{requestId:undefined,expectedVersion:1,contactVersion:2,partyVersion:3,action:'withdraw',reason:why});
 assert.match(h.html(),/role="status"[^>]*>Recorded that they said no\./);assert.match(h.html(),/No, they asked us to stop on /);assert.doesNotMatch(h.html(),/<form/);
});

test('a hold is sent with the version that was read',async()=>{
 const h=await open((url,options)=>options.method==='POST'?{held:true}:data([contact('11','allowed')],{hold:{held:false,version:4}}));
 await h.press('Do not contact at all');h.type(why);await h.save();
 assert.equal(h.calls[1].url,'/crm/parties/'+partyId+'/contact-hold');
 assert.deepEqual({...h.calls[1].body,requestId:undefined},{requestId:undefined,expectedVersion:4,held:true,reason:why});
});

test('a change made elsewhere keeps the typed reason and offers a reload',async()=>{
 const h=await open((url,options)=>{if(options.method==='POST')throw apiError(409,'Someone changed this. Reload and check the new answer.');return data([contact('11','allowed')]);});
 await h.press('They said no: allowed@example.org');h.type(why);await h.save();
 assert.match(h.html(),/role="alert"[^>]*>Someone changed this\. Reload and check the new answer\./);assert.ok(h.html().includes(why));
 await h.press('Reload');assert.ok(h.html().includes(why),'kept after the reload');
});

test('cancelling the sign-in confirmation keeps the typed reason, ready to save again',async()=>{
 const h=await open((url,options)=>{if(options.method==='POST')throw Object.assign(new Error(signInAgainModule.SIGN_IN_AGAIN_MESSAGE),{status:440,code:signInAgainModule.SIGN_IN_AGAIN});return data([contact('11','allowed')]);});
 await h.press('They said no: allowed@example.org');h.type(why);await h.save();
 assert.ok(h.html().includes(signInAgainModule.SIGN_IN_AGAIN_MESSAGE),h.html());assert.ok(h.html().includes(why));
 assert.equal(h.button('Reload'),undefined);
 await h.save();assert.equal(h.calls.filter(call=>call.method==='POST').length,2);
});

test('failed and refused loads say not to contact; no contacts and a merged record say so',async()=>{
 let fail=true;
 const h=await open(()=>{if(fail)throw apiError(500,'x');return data([]);});
 assert.match(h.html(),/role="alert"[^>]*>Contact permissions could not be loaded\. Do not contact this person until they load\./);
 fail=false;await h.press('Try again');assert.match(h.html(),/There is no email, phone or address yet\./);
 const denied=await open(()=>{throw apiError(403,'x');});
 assert.match(denied.html(),/You do not have access to contact permissions\. Do not contact this person\./);assert.equal(denied.button('Try again'),undefined);
 const viewer=await open(()=>{throw new Error('asked');},{allowed:false,writable:false,administrator:false});
 assert.equal(viewer.calls.length,0);assert.match(viewer.html(),/You do not have access to contact permissions\. Do not contact this person\./);
});

test('a merged record reads the current record before opening it, and says when it cannot',async()=>{
 const opened=[],survivor={partyId:otherId,displayName:'Ana Current',version:1};let status=200;
 const h=await open(url=>{
  if(url.endsWith('/contact-permissions'))return data([contact('11','unknown')],{survivorPartyId:otherId});
  if(status!==200)throw apiError(status,'x');
  return {party:survivor};
 },{onOpenParty:(...sent)=>opened.push(sent)});
 assert.equal(h.button('They said no: unknown@example.org'),undefined);
 await h.press('Open the current record');
 assert.equal(h.calls[1].url,'/crm/parties/'+otherId);assert.deepEqual(opened,[[otherId,survivor]]);
 for(const [next,words] of [[500,/role="alert"[^>]*>The current record could not be opened\. Try again\./],[403,/role="alert"[^>]*>Check your access and sign in again\./]]){
  status=next;await h.press('Open the current record');
  assert.match(h.html(),words);assert.equal(opened.length,1);assert.ok(!h.button('Open the current record').props.disabled);
 }
});

test('Marketing says do not contact for a held person and offers no new yes',async()=>{
 const {decisionsFor}=await import('../src/production/MarketingApi.js');
 const access={admin:true,writable:true,role:'owner'},row={active:true,primary:true,suppressed:false,consent:'unknown'};
 assert.deepEqual(decisionsFor(row,access),['grant','withdraw','suppress']);
 assert.deepEqual(decisionsFor({...row,held:true},access),['withdraw','suppress']);
 const screen=readFileSync(new URL('../src/production/MarketingWorkspace.jsx',import.meta.url),'utf8');
 assert.match(screen,/contact\.held\?<span className="mk-block">Do not contact<\/span>/);
 assert.match(screen,/if\(row\.held\)return 'This person is marked do not contact/);
});

test('Marketing accepts a held contact that the server reports as not eligible',async()=>{
 const {createMarketingApi}=await import('../src/production/MarketingApi.js');
 const contact={contactId:'30000000-0000-4000-8000-000000000011',partyId,partyName:'Ana Local',email:'ana@example.org',partyVersion:1,contactVersion:1,version:1,
  primary:true,active:true,suppressed:false,consent:'granted',eligible:false,held:true};
 const api=createMarketingApi({request:async()=>({contacts:[contact],page:1,hasMore:false})});
 assert.equal((await api.list('',1)).contacts[0].held,true);
});

test('a contact added or changed on the page is read again',async()=>{
 const h=await open(()=>data([]),{contacts:[]});
 h.props.contacts=[{contactId:'c1',version:1}];h.render();await flush();
 assert.equal(h.calls.length,2);h.render();await flush();assert.equal(h.calls.length,2,'only when they change');
});

test('an owner is told why a second email address has no yes',async()=>{
 const h=await open(()=>data([contact('11','unknown',{primary:false,canAllow:false})]));
 assert.match(h.html(),/A yes can be recorded only for the primary email address\./);
 const staff=await open(()=>data([contact('11','unknown',{primary:false,canAllow:false})]),{administrator:false});
 assert.doesNotMatch(staff.html(),/primary email address/);
});

test('a yes that cannot be recorded yet says what to do, and a refusal from the server is shown as written',async()=>{
 const blocked=contact('11','withdrawn_earlier',{canAllow:false,noThenYes:true,value:'ana@example.org'});
 const h=await open(()=>data([blocked]));
 assert.match(h.html(),/To record a new yes, first choose They said no and save, then choose They said yes\./);
 assert.equal(h.button('They said yes: ana@example.org'),undefined);assert.ok(h.button('They said no: ana@example.org'));
 const sentence='This person is marked do not contact. Allow contact again on their record before recording a yes.';
 const refused=await open((url,options)=>{if(options.method==='POST')throw Object.assign(apiError(409,sentence),{code:'CONFLICT_REFUSED'});return data([contact('11','unknown')]);});
 await refused.press('They said yes: unknown@example.org');refused.type(why);await refused.save();
 assert.ok(refused.html().includes(sentence));assert.ok(refused.button('Reload'));
});
