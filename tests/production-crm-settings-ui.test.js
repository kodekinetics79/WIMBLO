import {wordingModules} from './wording-test-support.js';
import * as signInAgain from '../shared/signInAgain.js';
import {SIGN_IN_AGAIN,SIGN_IN_AGAIN_MESSAGE} from '../shared/signInAgain.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import * as organizationWording from '../shared/organizationWording.js';
import {loadFocusModule} from './load-focus-module.js';
import {declined} from './declined-support.js';

const source=name=>readFileSync(new URL('../src/production/'+name,import.meta.url),'utf8');
function component(file,react=React,dependencies={}){
  const code=transformSync(source(file),{loader:'jsx',format:'cjs'}).code;
  const module={exports:{}};
  new Function('require','module','exports',code)(id=>id==='./loadFocus.js'?loadFocusModule(react):id==='react'?react:dependencies[id]||wordingModules[id]||{__esModule:true,default:()=>null},module,module.exports);
  return module.exports.default;
}
const Workspace=component('CrmWorkspace.jsx');
const core={code:'core',state:'enabled',capabilities:{read:true}};
const settings={brandingName:'Food Network',defaultCurrency:'USD',locale:'en-US',displayTimezone:'UTC',organizationType:'charity',wording:{},version:6};
const applied={brandingName:'Food Bank',defaultCurrency:'CAD',locale:'fr-CA',displayTimezone:'America/Toronto',organizationType:'charity',wording:{},version:7};
function route(role,module=core){
  const session={identity:{displayName:'Test owner'},membership:{membershipId:'one',role}};
  return renderToStaticMarkup(React.createElement(Workspace,{session,modules:[module],initialParties:[],initialRoute:'settings',client:{}}));
}
test('owner and administrator see the saved workspace name and settings route, staff and viewers cannot deep-link',()=>{
  for(const role of ['owner','admin']){
    const html=route(role,{...core,config:{...settings,brandingName:'Local <team>'}});
    assert.match(html,/<strong class="settings-brand">Local &lt;team&gt;<\/strong>/);
    assert.match(html,/aria-current="page"[^>]*><span>Workspace settings<\/span>/);
    assert.doesNotMatch(html,/<h1>Welcome/);
  }
  for(const html of [route('staff'),route('viewer'),route('owner',{...core,state:'disabled'}),route('admin',{...core,capabilities:[]})]){
    assert.doesNotMatch(html,/Workspace settings/);assert.match(html,/<h1>Welcome/);
  }
});
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function harness(handle=()=>({settings}),writable=true){
  const calls=[],confirmed=[],worded=[];
  const props={client:{async request(path,options={}){calls.push({path,...options});return handle(options);}},writable,onApplied:value=>confirmed.push(value)};
  const values=[],deps=[],cleanup=[],focused=[];let index=0,effects=[];
  // Stand in for React attaching refs to elements, so focus moves can be observed.
  function attach(node){
    if(!node||typeof node!=='object')return;
    const ref=node.props?.ref;
    if(ref)ref.current={focus:()=>focused.push(node),querySelector:()=>null};
    for(const child of React.Children.toArray(node.props?.children))attach(child);
  }
  const Viewer=component('WorkspaceSettings.jsx',{...React,
    useState(initial){
      const i=index++;if(!(i in values))values[i]=typeof initial==='function'?initial():initial;
      return [values[i],value=>{values[i]=typeof value==='function'?value(values[i]):value;}];
    },
    useRef(initial){return values[index++]??={current:initial};},
    useEffect(fn,next){
      const i=index++;
      if(!deps[i]||next.some((value,j)=>value!==deps[i][j]))effects.push(()=>{cleanup[i]?.();deps[i]=next;cleanup[i]=fn();});
    }
  },{'../../shared/signInAgain.js':signInAgain,'../../shared/organizationWording.js':organizationWording,'./wording.jsx':{useWording:()=>wording}});
  const wording={apply:value=>worded.push(value)};
  function render(){
    index=0;effects=[];const tree=Viewer(props);
    attach(tree);
    for(const effect of effects)effect();
    return tree;
  }
  function find(node,name){
    if(!node||typeof node!=='object')return null;
    if(node.props?.name===name||node.type===name||node.type==='button'&&node.props.children===name)return node;
    for(const child of React.Children.toArray(node.props?.children)){const match=find(child,name);if(match)return match;}
  }
  const field=name=>find(render(),name);
  return {calls,confirmed,worded,props,field,focused,tree:render,html:()=>renderToStaticMarkup(render()),unmount:()=>cleanup.forEach(fn=>fn?.()),
    change(name,value){field(name).props.onChange({target:{name,value}});},
    save(){return field('form').props.onSubmit({preventDefault(){}});},
    async click(name){
      let prevented=false;
      field(name).props.onClick({preventDefault(){prevented=true;}});
      if(name==='Reload saved settings')assert.ok(prevented,'reload must never submit the form');
      render();await tick();
    }
  };
}
const ready=async(...args)=>{const h=harness(...args);h.html();await tick();return h;};
const refusal=status=>Object.assign(new Error('private database detail'),{status});
test('read-only settings are current from GET and cannot be submitted, failed reads do not invent defaults',async()=>{
  let failed=true;
  const h=await ready(()=>{if(failed)throw refusal(500);return {settings};},false);
  assert.match(h.html(),/role="alert"/);assert.doesNotMatch(h.html(),/private database|Food Network|USD/);
  failed=false;await h.click('Try again');
  assert.equal(h.calls[0].path,'/crm/settings');assert.match(h.html(),/Food Network/);
  assert.match(h.html(),/read-only/i);assert.doesNotMatch(h.html(),/Save settings/);assert.deepEqual(h.confirmed,[settings]);h.unmount();
});
test('accessible settings fields submit one normalized, versioned PUT and apply only the confirmed response',async()=>{
  const pending=Promise.withResolvers(),h=await ready(({method})=>method==='PUT'?pending.promise:{settings});
  for(const label of ['Workspace name','Locale','Default currency','Display time zone'])assert.ok(h.html().includes(label));
  assert.equal(h.field('brandingName').props.value,settings.brandingName);
  for(const [key,value] of Object.entries({brandingName:' Food Bank ',defaultCurrency:'cad',locale:'fr-ca',displayTimezone:'America/Toronto'}))h.change(key,value);
  const saving=h.save();h.save();assert.deepEqual(h.confirmed,[settings]);
  assert.equal(h.calls.length,2);
  const {version,...values}=applied;
  assert.equal(h.calls[1].method,'PUT');assert.equal(h.calls[1].path,'/crm/settings');
  assert.deepEqual(h.calls[1].body,{expectedVersion:6,...values});
  pending.resolve({settings:applied});await saving;
  assert.deepEqual(h.confirmed,[settings,applied]);assert.match(h.html(),/Workspace settings saved\./);
  assert.equal(h.field('locale').props.value,'fr-CA');h.unmount();
});
test('invalid names, currency codes, locales and zones stay editable with linked inline errors and no write',async()=>{
  const h=await ready();
  for(const [key,value] of Object.entries({brandingName:'  ',defaultCurrency:'U1D',locale:'bad_locale',displayTimezone:'+01:00'})){
    h.change(key,value);await h.save();const props=h.field(key).props;
    assert.ok(props['aria-invalid']);assert.ok(props['aria-describedby']);
    assert.match(h.html(),/role="alert"/);h.change(key,settings[key]);
  }
  assert.equal(h.calls.length,1);h.unmount();
});
test('version conflict preserves the draft and blocks resubmission until the latest settings are explicitly reloaded',async()=>{
  let current=settings;
  const h=await ready(({method})=>{if(method==='PUT')throw refusal(409);return {settings:current};});
  h.change('brandingName','Draft');await h.save();
  assert.match(h.html(),/role="alert"/);assert.equal(h.field('brandingName').props.value,'Draft');
  await h.save();assert.equal(h.calls.length,2);current=applied;
  await h.click('Reload saved settings');assert.equal(h.field('brandingName').props.value,'Food Bank');
  assert.deepEqual(h.confirmed,[settings,applied]);assert.equal(h.calls.length,3);h.unmount();
});
test('denied, uncertain or mismatched saves never update the shell or claim success',async()=>{
  for(const reply of [403,500,null,{...applied,version:9},applied]){
    const h=await ready(({method})=>{if(method!=='PUT')return {settings};if(typeof reply==='number')throw refusal(reply);return {settings:reply};});
    h.change('brandingName','Draft');await h.save();
    assert.match(h.html(),/role="alert"/);assert.doesNotMatch(h.html(),/Workspace settings saved|private database/);
    assert.deepEqual(h.confirmed,[settings]);h.unmount();
  }
});
test('switching out of settings aborts pending work and a late save cannot rename another workspace',async()=>{
  const pending=Promise.withResolvers(),h=await ready(({method})=>method==='PUT'?pending.promise:{settings});
  h.change('brandingName','Food Bank');const saving=h.save();h.unmount();
  assert.ok(h.calls[1].signal.aborted);pending.resolve({settings:{...settings,brandingName:'Food Bank',version:7}});await saving;
  assert.deepEqual(h.confirmed,[settings]);
});

const term=(h,key,form,value)=>h.field(`wording.${key}.${form}`).props.onChange({target:{name:`wording.${key}.${form}`,value}});
test('choosing a type previews its words, says only words change, and saves type and renamed terms',async()=>{
  const h=await ready(({method,body})=>method==='PUT'?{settings:{...body,expectedVersion:undefined,version:7}}:{settings});
  assert.match(h.html(),/never turns modules on or off/);assert.match(h.html(),/Gift \/ Gifts|Gifts/);
  h.change('organizationType','small_business');
  assert.match(h.html(),/Payment \/ Payments/);
  term(h,'gift','singular',' Levy ');term(h,'gift','plural','Levies');
  assert.match(h.html(),/Levy \/ Levies/);
  await h.save();
  assert.equal(h.calls[1].body.organizationType,'small_business');
  assert.deepEqual(h.calls[1].body.wording,{gift:{singular:'Levy',plural:'Levies'}});
  assert.match(h.html(),/Workspace settings saved\./);
  assert.equal(h.worded.at(-1).version,7);assert.equal(h.confirmed.at(-1).version,7);h.unmount();
});
test('reset returns every term to the preset and half-filled terms are refused with a linked summary',async()=>{
  const saved={...settings,wording:{case:{singular:'Matter',plural:'Matters'}}};
  const h=await ready(({method,body})=>method==='PUT'?{settings:{...body,expectedVersion:undefined,version:7}}:{settings:saved});
  assert.equal(h.field('wording.case.singular').props.value,'Matter');
  term(h,'gift','singular','Levy');await h.save();
  assert.equal(h.calls.length,1);assert.ok(h.field('wording.gift.plural').props['aria-invalid']);
  assert.match(h.html(),/href="#workspace-wording-gift-plural"/);
  await h.click('Use preset words');
  assert.equal(h.field('wording.case.singular').props.value,'');assert.equal(h.field('wording.gift.singular').props.value,'');
  await h.save();assert.deepEqual(h.calls[1].body.wording,{});h.unmount();
});

test('a failed save moves focus to the error summary, whose links focus their field',async()=>{
  const h=await ready();
  term(h,'gift','singular','Levy');await h.save();h.tree();
  const summary=h.focused.at(-1);
  assert.equal(summary.props.role,'alert');assert.equal(summary.props.tabIndex,-1);
  assert.match(renderToStaticMarkup(summary),/Fix these fields/);
  const link=(function find(node){
    if(!node||typeof node!=='object')return null;
    if(node.type==='a')return node;
    for(const child of React.Children.toArray(node.props?.children)){const match=find(child);if(match)return match;}
  })(summary);
  const asked=[];let prevented=false;const original=globalThis.document;
  globalThis.document={getElementById:id=>({focus:()=>asked.push(id)})};
  try{link.props.onClick({preventDefault(){prevented=true;}});}finally{globalThis.document=original;}
  assert.ok(prevented);assert.deepEqual(asked,['workspace-wording-gift-plural']);h.unmount();
});
test('the form refuses hidden or blank words and counts length by code point, like the server',async()=>{
  const h=await ready(({method,body})=>method==='PUT'?{settings:{...body,expectedVersion:undefined,version:7}}:{settings});
  for(const value of ['Le\u200bvy','\u3164','Le\u202evy','\u{20000}'.repeat(41)]){
    term(h,'gift','singular',value);term(h,'gift','plural','Levies');await h.save();
    assert.ok(h.field('wording.gift.singular').props['aria-invalid'],JSON.stringify(value));assert.equal(h.calls.length,1);
  }
  assert.ok(h.field('wording.gift.singular').props.maxLength>=80,'the input must not cut 40 two-unit characters');
  term(h,'gift','singular','\u{20000}'.repeat(40));await h.save();
  assert.equal(h.calls[1].body.wording.gift.singular,'\u{20000}'.repeat(40));h.unmount();
});

const staleSignIn=()=>Object.assign(new Error(SIGN_IN_AGAIN_MESSAGE),{status:403,code:SIGN_IN_AGAIN});
test('a stale sign-in on workspace settings, loading or saving, is not reported as a role problem',async()=>{
 const load=await ready(()=>{throw staleSignIn();});
 assert.ok(load.html().includes(SIGN_IN_AGAIN_MESSAGE),load.html());assert.doesNotMatch(load.html(),/administrator or owner/);load.unmount();
 const save=await ready(({method})=>{if(method!=='PUT')return {settings};throw staleSignIn();});
 save.change('brandingName','Draft');await save.save();
 assert.ok(save.html().includes(SIGN_IN_AGAIN_MESSAGE),save.html());assert.doesNotMatch(save.html(),/administrator or owner/);save.unmount();
});
test('a cancelled confirmation keeps the edited settings ready to save again',async()=>{
 let stale=true;
 const h=await ready(({method})=>{if(method!=='PUT')return {settings};if(stale)declined();return {settings:applied};});
 for(const [key,value] of Object.entries({brandingName:'Food Bank',defaultCurrency:'CAD',locale:'fr-CA',displayTimezone:'America/Toronto'}))h.change(key,value);
 await h.save();
 assert.ok(h.html().includes(SIGN_IN_AGAIN_MESSAGE),h.html());assert.doesNotMatch(h.html(),/Reload saved settings|couldn’t confirm/);
 stale=false;await h.save();assert.match(h.html(),/Workspace settings saved\./);h.unmount();
});
