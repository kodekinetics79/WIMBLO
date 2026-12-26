import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';

const source=readFileSync(new URL('../src/production/WorkspaceModules.jsx',import.meta.url),'utf8');
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const module_=(code,name,state,actions,extra={})=>({code,name,state,actions,version:state==='disabled'?0:2,dependencies:code==='core'?[]:['core'],implementationStatus:'available',...extra});
const list=(events=['disabled',['enable']])=>[
 module_('core','CRM Core','enabled',events[0]==='enabled'?[]:['suspend']),
 module_('events','Events',...events),
 module_('payments','Payments','disabled',['enable']),
 module_('marketing','Marketing','suspended',['enable','retire'])
];
const fail=(status,message='private diagnostics',code='REQUEST_REFUSED')=>Object.assign(new Error(message),{status,code});

function harness(handle){
 const calls=[],changes=[],values=[],deps=[],cleanup=[];let index=0,effects=[];
 const react={...React,
  useState(initial){const i=index++;if(!(i in values))values[i]=initial;return [values[i],value=>{values[i]=typeof value==='function'?value(values[i]):value;}];},
  useRef(initial){return values[index++]??={current:initial};},
  useEffect(fn,next){const i=index++;if(!deps[i]||next.some((value,j)=>value!==deps[i][j]))effects.push(()=>{cleanup[i]?.();deps[i]=next;cleanup[i]=fn();});}
 };
 const module={exports:{}};
 new Function('require','module','exports',transformSync(source,{loader:'jsx',format:'cjs'}).code)(id=>id==='react'?react:{},module,module.exports);
 const props={client:{async request(path,options={}){calls.push({path,method:options.method||'GET',body:options.body,signal:options.signal});return handle(path,options);}},onChanged:modules=>changes.push(modules)};
 const render=()=>{index=0;effects=[];const tree=module.exports.default(props);for(const effect of effects)effect();return tree;};
 function find(node,match){
  if(!node||typeof node!=='object')return null;
  if(match(node))return node;
  for(const child of React.Children.toArray(node.props?.children)){const found=find(child,match);if(found)return found;}
  return null;
 }
 const button=name=>find(render(),node=>node.type==='button'&&(node.props['aria-label']===name||node.props.children===name));
 const named=name=>find(render(),node=>node.props?.name===name);
 return {calls,changes,button,named,
  unmount(){for(const done of cleanup)done?.();},
  html:()=>renderToStaticMarkup(render()),
  click(name){const found=button(name);assert.ok(found,'no button '+name);return found.props.onClick({preventDefault(){},currentTarget:found});},
  type(name,value){named(name).props.onChange({target:{name,value,checked:value}});},
  submit:()=>find(render(),node=>node.type==='form').props.onSubmit({preventDefault(){}})
 };
}
const ready=async handle=>{const h=harness(handle??(()=>({modules:list()})));h.html();await tick();return h;};
const focused=[];
globalThis.document={getElementById:id=>({focus:()=>focused.push(id)})};
const posts=h=>h.calls.filter(call=>call.method==='POST');

test('every module is listed with its purpose, state in words, needs and testing limits',async()=>{
 const h=await ready(),html=h.html();
 for(const text of ['CRM Core','Events','Payments','Marketing','>Off<','>On<','>Paused<','Needs: CRM Core','no money moves','no email is sent'])assert.ok(html.includes(text),text);
 assert.equal(h.changes.length,1);
 for(const name of ['Turn on Events','Turn on Payments','Resume Marketing','Retire Marketing','Pause CRM Core'])assert.ok(h.button(name),name);
 for(const name of ['Retire CRM Core','Turn off CRM Core','Pause Events','Retire Events','Turn off Events'])assert.equal(h.button(name),null,name);
});

test('a missing dependency is named and nothing can be turned on until it is met',async()=>{
 const modules=list();modules[0]=module_('core','CRM Core','suspended',['enable']);modules[1]=module_('events','Events','disabled',[]);
 const h=await ready(()=>({modules}));
 assert.match(h.html(),/Turn on CRM Core first\./);
 assert.equal(h.button('Turn on Events'),null);
 assert.ok(h.button('Resume CRM Core'));
});

test('turning on sends the expected version and reason, then refreshes the app menu',async()=>{
 let state=['disabled',['enable']];
 const h=await ready((path,options)=>{
  if(options.method==='POST'){state=['enabled',['suspend','retire']];return {module:{}};}
  return {modules:list(state)};
 });
 h.click('Turn on Events');
 await h.submit();
 assert.equal(posts(h).length,0,'a reason is required');
 assert.match(h.html(),/role="alert"[\s\S]*between 3 and 500/);
 h.type('reason','  Run our spring events  ');
 await h.submit();await tick();
 assert.deepEqual(posts(h).map(({path,body})=>({path,body})),[{path:'/modules/events/enable',body:{version:0,reason:'Run our spring events'}}]);
 assert.equal(h.changes.at(-1)[1].state,'enabled');
 assert.match(h.html(),/role="status"[^>]*>Events is on\./);
 assert.ok(h.button('Pause Events'));
});

test('pause, retire and turn off explain their effect and need confirmation',async()=>{
 const h=await ready(()=>({modules:list(['enabled',['suspend','retire']])}));
 h.click('Pause Events');
 assert.match(h.html(),/can view Events records but cannot add or change them until you resume it[\s\S]*Helper check-in stops/);
 h.click('Cancel');
 assert.equal(posts(h).length,0);assert.doesNotMatch(h.html(),/<form/);
 assert.equal(focused.at(-1),'module-events-suspend','focus returns to the button that opened the panel');
 h.click('Retire Events');
 assert.match(h.html(),/permanently in the change history/);
 h.type('reason','No longer running events');
 await h.submit();
 assert.equal(posts(h).length,0,'both reviews must be ticked');
 h.type('dependencyReview',true);h.type('exportReview',true);
 await h.submit();await tick();
 assert.deepEqual([posts(h)[0].path,posts(h)[0].body],['/modules/events/retire',{version:2,reason:'No longer running events',dependencyReview:true,exportReview:true}]);
 const off=await ready(()=>({modules:list(['retiring',['enable','disable']])}));
 off.click('Turn off Events');
 assert.match(off.html(),/cannot be opened until it is turned on again/);
 assert.match(off.html(),/Waiting background work for this module, such as reminders or acknowledgements, will not be sent and does not restart when the module is turned on again\./);
});

for(const [label,cause,expected] of [
 ['an expired recent sign-in or role',fail(403),/recent sign-in/],
 ['a version conflict',fail(409),/Modules changed since you opened this page\./],
 ['a dependency refusal',fail(409,'Turn on CRM Core first.','CONFLICT_REFUSED'),/Turn on CRM Core first\./],
 ['an unconfirmed save',fail(0),/couldn’t confirm/]
])test(`${label} is reported and blocks further changes until reload`,async()=>{
 const h=await ready((path,options)=>{if(options.method)throw cause;return {modules:list()};});
 h.click('Turn on Events');h.type('reason','Spring events');
 await h.submit();await tick();
 const html=h.html();
 assert.match(html,expected);assert.match(html,/role="alert"/);assert.doesNotMatch(html,/private diagnostics/);
 assert.equal(h.button('Turn on Events'),null);
 h.click('Reload modules');h.html();await tick();
 assert.ok(h.button('Turn on Events'));
});

test('load failures offer retry, denied access says why and an empty list is stated',async()=>{
 let answer=()=>{throw fail(500);};
 const h=await ready((...args)=>answer(...args));
 assert.match(h.html(),/couldn’t load modules/);
 answer=()=>({modules:[]});
 h.click('Try again');h.html();await tick();
 assert.match(h.html(),/No modules are available/);
 const denied=await ready(()=>{throw fail(403);});
 assert.match(denied.html(),/owner or administrator/);
});

test('pause text and card notes promise only what each module still does',async()=>{
 const of=async(code,name)=>{
  const h=await ready(()=>({modules:[module_(code,name,'enabled',['suspend'])]}));
  h.click('Pause '+name);
  return h.html();
 };
 for(const [code,name] of [['core','CRM Core'],['sales','Sales'],['fundraising','Fundraising'],['grants','Grants']])
  assert.match(await of(code,name),new RegExp(`view ${name} records[\\s\\S]*still export them from Reports`),code);
 for(const [code,name] of [['marketing','Marketing'],['service','Service'],['events','Events'],['membership','Membership'],['volunteer','Volunteer'],['payments','Payments']]){
  const html=await of(code,name);
  assert.match(html,new RegExp(`view ${name} records`),code);assert.doesNotMatch(html,/export/i,code);
 }
 assert.match(await of('volunteer','Volunteer'),/Volunteer self-service stops/);
 const hidden=await of('intelligence','Intelligence');
 assert.match(hidden,/leaves the menu/);assert.doesNotMatch(hidden,/can view|export/i);
 const paused=await ready(()=>({modules:[module_('intelligence','Intelligence','suspended',['enable','retire']),module_('events','Events','suspended',['enable','retire'])]}));
 assert.match(paused.html(),/Hidden from the menu/);
 assert.match(paused.html(),/Records can be viewed, not added or changed\. Helper check-in is off\./);
 assert.doesNotMatch(paused.html(),/export/i);
});

test('Core states what is true of it now and why it cannot be paused',async()=>{
 const on=await ready(()=>({modules:list(['enabled',['suspend','retire']])}));
 assert.match(on.html(),/Other modules need it, so it cannot be retired or turned off\./);
 assert.match(on.html(),/To pause CRM Core, first pause or turn off: Events\./);
 const paused=await ready(()=>({modules:[module_('core','CRM Core','suspended',['enable'])]}));
 assert.doesNotMatch(paused.html(),/stays on/);
 assert.match(paused.html(),/>Paused<[\s\S]*viewed and exported[\s\S]*Paused areas that need it are hidden from the menu\./);
 const retiring=await ready(()=>({modules:[module_('core','CRM Core','retiring',['enable'])]}));
 assert.doesNotMatch(retiring.html(),/until it is turned off|stays on/);
 assert.match(retiring.html(),/Turn it back on to make changes\./);
});

test('leaving the screen during a save keeps the request going and still updates the menu',async()=>{
 let finish,state=['disabled',['enable']];
 const h=await ready((path,options)=>options.method==='POST'?new Promise(resolve=>{finish=()=>{state=['enabled',['suspend','retire']];resolve({});};}):{modules:list(state)});
 h.click('Turn on Events');h.type('reason','Spring events');
 const saving=h.submit();
 h.unmount();
 assert.equal(posts(h)[0].signal,undefined,'the save is not tied to the screen');
 finish();await saving;await tick();
 assert.equal(h.changes.length,2);
 assert.equal(h.changes.at(-1)[1].state,'enabled');
 assert.equal(h.calls.at(-1).signal,undefined,'nor is the read that updates the menu');
});

test('focus moves somewhere useful after Try again and Reload modules',async()=>{
 let broken=true;
 const h=await ready(()=>{if(broken)throw fail(500);return {modules:list()};});
 h.click('Try again');h.html();await tick();h.html();
 assert.match(h.html(),/couldn’t load modules/);
 broken=false;focused.length=0;
 h.click('Try again');h.html();await tick();h.html();
 assert.deepEqual(focused,['workspace-modules-title']);
 assert.match(h.html(),/id="workspace-modules-title" tabindex="-1"/);
 const stale=await ready((path,options)=>{if(options.method)throw fail(409);return {modules:list()};});
 stale.click('Turn on Events');stale.type('reason','Spring events');
 await stale.submit();await tick();
 focused.length=0;stale.click('Reload modules');stale.html();await tick();stale.html();
 assert.deepEqual(focused,['workspace-modules-title']);
});

test('invalid fields point at their error text',async()=>{
 const h=await ready(()=>({modules:list(['enabled',['suspend','retire']])}));
 h.click('Retire Events');
 assert.equal(h.named('reason').props['aria-describedby'],undefined);
 await h.submit();
 for(const name of ['reason','dependencyReview','exportReview']){
  assert.equal(h.named(name).props['aria-describedby'],`module-error-${name}`);
  assert.match(h.html(),new RegExp(`id="module-error-${name}"`));
 }
});
