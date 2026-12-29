import {wordingModules} from './wording-test-support.js';
import {SIGN_IN_AGAIN,SIGN_IN_AGAIN_MESSAGE} from '../shared/signInAgain.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {loadFocusModule} from './load-focus-module.js';
import * as workspaceTime from '../src/production/workspaceTime.js';

const source=name=>readFileSync(new URL('../src/production/'+name,import.meta.url),'utf8');
function component(file,react=React){
  const code=transformSync(source(file),{loader:'jsx',format:'cjs'}).code;
  const module={exports:{}};
  new Function('require','module','exports',code)(id=>id==='./loadFocus.js'?loadFocusModule(react):id==='react'?react:id==='./workspaceTime.js'?workspaceTime:wordingModules[id]??{__esModule:true,default:()=>null},module,module.exports);
  return module.exports.default;
}
const Workspace=component('CrmWorkspace.jsx');
const core={code:'core',state:'enabled',capabilities:{read:true}};
function route(role,modules=[core],mobile=false){
  const session={identity:{displayName:'Test owner'},membership:{membershipId:'current',role}};
  return renderToStaticMarkup(React.createElement(Workspace,{session,modules,initialParties:[],initialMobile:mobile,initialRoute:'audit',client:{}}));
}
test('only owners and admins with Core read can open the audit route on desktop and mobile',()=>{
  for(const mobile of [false,true]){
    for(const role of ['owner','admin']){
      const html=route(role,[core],mobile);
      assert.match(html,/<nav aria-label="Workspace sections"[^>]*>.*aria-current="page"[^>]*><span>Audit log<\/span>/);
      assert.equal(html.match(/<nav\b/g).length,1);
      assert.doesNotMatch(html,/<h1>Welcome/);
    }
    for(const [role,modules] of [['viewer',[core]],['staff',[core]],['support',[core]],['owner',[]],['admin',[{...core,state:'disabled'}]],['admin',[{...core,capabilities:[]}]]]){
      const html=route(role,modules,mobile);
      assert.doesNotMatch(html,/Audit log/);assert.match(html,/<h1>Welcome/);
    }
  }
});

const event={auditId:'9007199254740997',occurredAt:'2026-01-10T19:23:14.000Z',action:'export.report.generated',targetType:'report_dataset'};
const olderCursor='9007199254740997.'+'a'.repeat(43);
const page=(events=[],nextCursor=null)=>({events,hasMore:!!nextCursor,nextCursor});
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function harness(listAuditEvents,view={}){
  const props={client:{listAuditEvents},...view},values=[],deps=[],cleanup=[];
  let index=0,effects=[];
  const Viewer=component('AuditWorkspace.jsx',{...React,
    useState(initial){
      const i=index++;if(!(i in values))values[i]=typeof initial==='function'?initial():initial;
      return [values[i],value=>{values[i]=typeof value==='function'?value(values[i]):value;}];
    },
    useRef(initial){return values[index++]??={current:initial};},
    useEffect(fn,next){
      const i=index++;
      if(!deps[i]||next.some((value,j)=>value!==deps[i][j]))effects.push(()=>{cleanup[i]?.();deps[i]=next;cleanup[i]=fn();});
    }
  });
  function render(){
    index=0;effects=[];const tree=Viewer(props);
    for(const effect of effects)effect();
    return tree;
  }
  function find(node,name){
    if(!node||typeof node!=='object')return null;
    if(node.type==='button'&&node.props.children===name)return node;
    for(const child of React.Children.toArray(node.props?.children)){const match=find(child,name);if(match)return match;}
  }
  return {props,html:()=>renderToStaticMarkup(render()),unmount:()=>cleanup.forEach(fn=>fn?.()),
    async click(name){
      const button=find(render(),name);assert.ok(button,name);assert.equal(button.props.type,'button');
      assert.ok(!button.props.disabled);button.props.onClick();render();await tick();
    }};
}
test('loading, failure, retry and a genuinely empty audit history stay distinct',async()=>{
  let n=0;
  const h=harness(async()=>{if(!n++)throw new Error('private server detail');return page();});
  assert.match(h.html(),/Loading audit events/);await tick();
  assert.match(h.html(),/role="alert"/);assert.doesNotMatch(h.html(),/private server detail|No audit events/);
  await h.click('Try again');assert.match(h.html(),/No audit events/);assert.doesNotMatch(h.html(),/role="alert"/);
  h.unmount();
});
test('page controls requery each cursor, give keyboard focus a destination and never expose raw audit details',async()=>{
  const queries=[];
  const h=harness(async({cursor})=>{
    queries.push(cursor??null);
    return cursor?page([{...event,action:'crm_document_policy_changed',targetType:'crm_document'}]):
      page([{...event,details:{secret:'do-not-display'},actorIdentityId:'staff-id',targetId:'data-id'}],olderCursor);
  });
  h.html();await tick();const html=h.html();
  assert.match(html,/aria-label="Audit events"/);assert.match(html,/Report exported/);assert.match(html,/Report dataset/);
  assert.match(html,/<time dateTime="2026-01-10T19:23:14.000Z">.*UTC/i);
  assert.doesNotMatch(html,/private-cursor|9007199254740997|do-not-display|staff-id|data-id/);
  await h.click('Older events');
  assert.match(h.html(),/<h2[^>]*tabindex="-1"[^>]*>Page 2<\/h2>/i);
  assert.match(h.html(),/document policy changed/i);assert.doesNotMatch(h.html(),/Report exported/);
  await h.click('Newer events');assert.match(h.html(),/Page 1/);
  await h.click('Older events');await h.click('Refresh');
  assert.deepEqual(queries,[null,olderCursor,null,olderCursor,null]);h.unmount();
});
test('audit times are shown in the workspace zone, to the second and named',async()=>{
  const h=harness(async()=>page([event]),{timeZone:'Asia/Riyadh',locale:'en-GB'});
  h.html();await tick();
  assert.match(h.html(),/<time dateTime="2026-01-10T19:23:14.000Z">10 Jan 2026, 22:23:14 Asia\/Riyadh<\/time>/);
  h.unmount();
});
test('expired and denied requests clear previously visible data and never display backend messages',async()=>{
  for(const status of [401,403]){
    const h=harness(async({cursor})=>{if(cursor)throw Object.assign(new Error('backend detail'),{status});return page([event],'older');});
    h.html();await tick();assert.match(h.html(),/Report exported/);await h.click('Older events');
    assert.match(h.html(),/role="alert"/);assert.match(h.html(),/sign in/i);
    assert.doesNotMatch(h.html(),/Report exported|backend detail|No audit events|Older events/);h.unmount();
  }
});
test('malformed pages fail closed instead of showing an empty or incomplete audit history',async()=>{
  for(const bad of [null,{},page([{...event,occurredAt:'bad'}]),page([{...event,action:'user@example.test'}]),page([event,event]),page(Array(26).fill(event)),{...page([event]),hasMore:true}]){
    const h=harness(async()=>bad);h.html();await tick();
    assert.match(h.html(),/role="alert"/);assert.doesNotMatch(h.html(),/Report exported|example.test|No audit events/);h.unmount();
  }
});
test('a late response cannot replace a new client’s page and unmount aborts requests',async()=>{
  const pending=Promise.withResolvers();let previous,current;
  const h=harness(({signal})=>{previous=signal;return pending.promise;});
  h.html();h.props.client={listAuditEvents:async({signal})=>{current=signal;return page();}};
  h.html();assert.ok(previous.aborted);
  // Flush the render scheduled by changing clients, then resolve the old request last.
  assert.match(h.html(),/Loading audit events/);await tick();
  assert.match(h.html(),/No audit events/);
  pending.resolve(page([event]));await tick();
  assert.match(h.html(),/No audit events/);assert.doesNotMatch(h.html(),/Report exported/);
  h.unmount();assert.ok(current.aborted);
});

test('custom field and profile history identifies the action without disclosing configured values',async()=>{
  const h=harness(async()=>page([
    {...event,action:'crm.field.created',targetType:'crm_field',details:{label:'Private code'}},
    {...event,auditId:'10',action:'crm.profile.updated',targetType:'party',details:{fieldValues:['Hidden value']}},
    {...event,auditId:'9',action:'crm.directory.bulk_applied',targetType:'directory_bulk'},
    {...event,auditId:'8',action:'crm.directory.view_saved',targetType:'directory_view'},
    {...event,auditId:'7',action:'crm.directory.view_removed',targetType:'directory_view'}
  ]));
  h.html();await tick();
  assert.match(h.html(),/Custom field created/);
  assert.match(h.html(),/Relationship profile updated/);
  assert.match(h.html(),/Bulk changes applied/);
  assert.match(h.html(),/Private view saved/);
  assert.match(h.html(),/Private view removed/);
  assert.doesNotMatch(h.html(),/Private code|Hidden value/);
  h.unmount();
});

const staleSignIn=()=>Object.assign(new Error(SIGN_IN_AGAIN_MESSAGE),{status:403,code:SIGN_IN_AGAIN});
test('a stale sign-in on the audit log is not reported as missing permission',async()=>{
  const h=harness(async()=>{throw staleSignIn();});h.html();await tick();
  assert.ok(h.html().includes(SIGN_IN_AGAIN_MESSAGE));assert.doesNotMatch(h.html(),/Only owners/);h.unmount();
});
