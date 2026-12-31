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
const core={code:'core',state:'enabled',capabilities:['read','write']};
test('signed-in invitation acceptance appears for every role even without Core read',()=>{
  for(const role of ['owner','admin','viewer','staff']){
    const session={identity:{normalizedEmail:'member@example.org'},membership:{role,membershipId:'one'}};
    for(const modules of [[core],[]]){
      const html=renderToStaticMarkup(React.createElement(Workspace,{session,modules,initialRoute:'accept-invitation',client:{}}));
      assert.match(html,/aria-current="page"[^>]*><span>Accept invitation<\/span>/);
    }
  }
});
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const id=n=>'40000000-0000-4000-8000-'+String(n).padStart(12,'0');
const base='/auth/invitations';
const row={invitationId:id(1),normalizedEmail:'alice@example.org',role:'staff',status:'pending',version:1,
  createdAt:new Date(Date.now()-3600000).toISOString(),expiresAt:new Date(Date.now()+3600000).toISOString()};
const page=(invitations=[],deliveryAvailable=true,nextCursor=null)=>({invitations,deliveryAvailable,nextCursor});
const fail=status=>Object.assign(new Error('private backend diagnostics'),{status});
function harness(handle=()=>page(),role='owner'){
  const calls=[];
  const props={role,client:{async request(path,options={}){calls.push({path,...options});return handle(path,options);}}};
  const values=[],deps=[],cleanup=[];let index=0,effects=[];
  const Viewer=component('WorkspaceInvitations.jsx',{...React,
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
    if(node.props?.name===name||node.props?.['aria-label']===name||node.type==='button'&&node.props.children===name)return node;
    for(const child of React.Children.toArray(node.props?.children)){const match=find(child,name);if(match)return match;}
    return null;
  }
  const field=name=>find(render(),name);
  return {calls,props,field,html:()=>renderToStaticMarkup(render()),unmount:()=>cleanup.forEach(fn=>fn?.()),
    change(name,value){field(name).props.onChange({target:{name,value,checked:value}});},
    submit(name){return field(name).props.onSubmit({preventDefault(){}});},
    click(name){return field(name).props.onClick({preventDefault(){}});}
  };
}
const ready=async(...args)=>{const h=harness(...args);h.html();await tick();return h;};

const review=h=>{
  h.change('email',' Alice@Example.org ');h.change('role','staff');h.submit('Invite a member');
};

test('only owners read or manage invitations, and a lost role invalidates pending confirmation',async()=>{
  for(const role of ['admin','staff','viewer']){
    const h=await ready(undefined,role);assert.equal(h.calls.length,0);assert.equal(h.html(),'');
  }
  const h=await ready();review(h);
  const send=h.field('Send invitation').props.onClick;h.props.role='viewer';assert.equal(h.html(),'');
  await send();assert.equal(h.calls.length,1);assert.ok(h.calls[0].signal.aborted);
});
test('disabled delivery hides send controls but an existing pending invitation can still be revoked',async()=>{
  const h=await ready(()=>page([row],false));
  assert.match(h.html(),/Invitation delivery is unavailable\./);assert.ok(h.field('Revoke invitation'));
  assert.equal(h.field('Invite a member'),null);assert.equal(h.field('Send invitation'),null);
});
test('owners must review one exact email and a non-owner role before a single send, without a raw code or a delivery claim',async()=>{
  const h=await ready((path,options)=>options.method?{invitation:{...row,code:'secret-invite-code'},token:'private-token'}:page());
  assert.equal(h.calls[0].path,base+'?limit=25');assert.equal(h.field('role').props.value,'viewer');
  assert.doesNotMatch(h.html(),/value="owner"/);
  h.change('email','alice@example.org,bob@example.org');h.submit('Invite a member');assert.match(h.html(),/role="alert"/);assert.equal(h.field('Send invitation'),null);
  review(h);assert.equal(h.calls.length,1);assert.ok(h.html().includes(row.normalizedEmail));assert.match(h.html(),/Staff/);
  h.click('Cancel invitation');assert.equal(h.field('Send invitation'),null);review(h);
  const send=h.field('Send invitation').props.onClick;await Promise.all([send(),send()]);
  const writes=h.calls.filter(call=>call.method==='POST');
  assert.equal(writes.length,1);assert.equal(writes[0].path,base);
  assert.deepEqual(writes[0].body,{email:row.normalizedEmail,role:row.role});
  assert.match(h.html(),/Invitation created\./);assert.doesNotMatch(h.html(),/secret-invite-code|private-token|delivered/i);
});
test('only unexpired pending invitations have a reviewed revoke action using the exact version',async()=>{
  for(const entry of [{...row,status:'consumed'},{...row,status:'revoked'},{...row,status:'expired'},{...row,expiresAt:new Date(Date.now()-1000).toISOString()}]){
    const h=await ready(()=>page([entry]));assert.equal(h.field('Revoke invitation'),null);
  }
  const h=await ready((path,options)=>options.method?{invitation:{...row,status:'revoked',version:2}}:page([row]));
  h.click('Revoke invitation');h.click('Cancel revocation');assert.equal(h.calls.length,1);
  h.click('Revoke invitation');await h.click('Confirm revocation');
  assert.equal(h.calls[1].path,base+'/'+row.invitationId+'/revoke');assert.equal(h.calls[1].method,'POST');
  assert.deepEqual(h.calls[1].body,{expectedVersion:1});assert.match(h.html(),/Invitation revoked\./);
  assert.equal(h.field('Revoke invitation'),null);
});
test('failed or mismatched send refreshes the history and warns against blind reissue, never repeating POST',async()=>{
  for(const status of [409,503,500,0]){
    let posted=false;
    const h=await ready((path,options)=>{
      if(!options.method)return page(posted?[row]:[]);
      posted=true;if(status)throw fail(status);return {invitation:{...row,role:'admin'}};
    });
    review(h);await h.click('Send invitation');await tick();
    assert.equal(h.calls.filter(call=>call.method==='POST').length,1);
    assert.match(h.html(),/role="alert"/);assert.match(h.html(),/revoke/i);assert.ok(h.field('Revoke invitation'));
    assert.doesNotMatch(h.html(),/Invitation created|private backend diagnostics/);
  }
});
test('failed reads and invalid pages are distinct from an empty invitation history',async()=>{
  for(const value of [null,{},page([{...row,role:'owner'}]),page([row,row]),page([],true,'not-a-cursor'),403]){
    const h=await ready(()=>{if(value===403)throw fail(value);return value;});
    assert.match(h.html(),/role="alert"/);assert.doesNotMatch(h.html(),/No invitations|backend diagnostics/);
    assert.equal(h.field('Invite a member'),null);
  }
});
test('pagination keeps prior invitations and aborts pending reads on workspace changes',async()=>{
  const pending=Promise.withResolvers();
  const h=await ready(path=>path.includes('cursor=')?page([{...row,invitationId:id(2),normalizedEmail:'bob@example.org'}]):page([row],true,id(1)));
  await h.click('Load more invitations');
  assert.equal(h.calls[1].path,base+'?limit=25&cursor='+id(1));assert.match(h.html(),/alice@example.org/);assert.match(h.html(),/bob@example.org/);
  const late=await ready(()=>pending.promise);late.props.client={request:async()=>page()};late.html();await tick();
  pending.resolve(page([row]));await tick();assert.ok(late.calls[0].signal.aborted);assert.doesNotMatch(late.html(),/alice@example.org/);
});

const link='https://workspace.example/#invitation=eyJraW5kIjoi.c2lnbmF0dXJl';
const linkPage=(invitations=[])=>({...page(invitations),linkDelivery:true});
async function linked(reply=()=>({invitation:row,link})){
  const h=await ready((path,options)=>options.method?reply():linkPage());
  review(h);
  return h;
}

test('link mode shows the link once with its limit and a copy button, and closing forgets it',async()=>{
  const copied=[];
  const before=Object.getOwnPropertyDescriptor(globalThis,'navigator');
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{clipboard:{writeText:async value=>copied.push(value)}}});
  try{
    const h=await linked();
    assert.equal(h.field('Send invitation'),null);
    await h.click('Create link');
    assert.equal(h.field('invitation-link').props.value,link);assert.equal(h.field('invitation-link').props.readOnly,true);
    for(const words of ['Anyone who has this link can use it','send it only to that person','works once','72 hours','not shown again'])
      assert.ok(h.html().includes(words),words);
    assert.ok(h.html().includes(row.normalizedEmail));
    // Nothing else may replace the only copy of the link.
    assert.equal(h.field('Revoke invitation').props.disabled,true);assert.equal(h.field('Refresh invitations').props.disabled,true);
    await h.click('Copy link');assert.deepEqual(copied,[link]);assert.match(h.html(),/role="status"[^>]*>Link copied\./);
    h.click('Close link');
    assert.equal(h.field('invitation-link'),null);assert.doesNotMatch(h.html(),/#invitation=|c2lnbmF0dXJl/);
    assert.equal(h.field('Refresh invitations').props.disabled,false);assert.match(h.html(),/Invitation created\./);
  }finally{before?Object.defineProperty(globalThis,'navigator',before):delete globalThis.navigator;}
  assert.doesNotMatch(source('WorkspaceInvitations.jsx'),/localStorage|sessionStorage|console\./);
});

test('a refused clipboard says how to copy by hand, and leaving the screen drops the link',async()=>{
  const h=await linked();await h.click('Create link');
  await h.click('Copy link');assert.match(h.html(),/Copy failed\. Select the link and copy it\./);
  const close=h.field('Close link').props.onClick;
  h.unmount();close();
  assert.doesNotMatch(h.html(),/c2lnbmF0dXJl/);
});

test('link mode treats a reply without a usable link as unconfirmed and never repeats the request',async()=>{
  for(const reply of [()=>({invitation:row}),()=>({invitation:row,link:'https://workspace.example/?invitation=abc'})]){
    const h=await linked(reply);await h.click('Create link');await tick();
    assert.equal(h.calls.filter(call=>call.method==='POST').length,1);
    assert.equal(h.field('invitation-link'),null);assert.match(h.html(),/role="alert"/);assert.match(h.html(),/revoke/i);
  }
});

const staleSignIn=()=>Object.assign(new Error(SIGN_IN_AGAIN_MESSAGE),{status:403,code:SIGN_IN_AGAIN});
test('a stale sign-in on invitations, loading or sending, shows the shared sentence',async()=>{
  const load=await ready(()=>{throw staleSignIn();});assert.ok(load.html().includes(SIGN_IN_AGAIN_MESSAGE));
  const send=await ready((path,options)=>{if(options.method)throw staleSignIn();return page();});
  review(send);await send.click('Send invitation');assert.ok(send.html().includes(SIGN_IN_AGAIN_MESSAGE));
});
test('cancelling the sign-in confirmation keeps the history and the typed address',async()=>{
  const h=await ready((path,options)=>{if(options.method)throw Object.assign(new Error(SIGN_IN_AGAIN_MESSAGE),{status:440,code:SIGN_IN_AGAIN});return page();});
  review(h);await h.click('Send invitation');await tick();
  assert.ok(h.html().includes(SIGN_IN_AGAIN_MESSAGE),h.html());assert.doesNotMatch(h.html(),/could(n’t| not) confirm/i);
  assert.equal(h.field('email').props.value,' Alice@Example.org ');
  assert.equal(h.calls.filter(call=>call.method==='POST').length,1);assert.equal(h.calls.length,2,'nothing was read again');
});
test('the daily invitation limit is named, not reported as an unconfirmed send',async()=>{
  const h=await ready((path,options)=>{
    if(!options.method)return page([]);
    throw fail(429);
  });
  review(h);await h.click('Send invitation');await tick();
  assert.equal(h.calls.filter(call=>call.method==='POST').length,1);
  assert.match(h.html(),/Invitation limit reached\. Nothing was sent\./);
  assert.doesNotMatch(h.html(),/couldn’t confirm this invitation/);
});
