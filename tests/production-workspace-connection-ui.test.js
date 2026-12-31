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
import {declined} from './declined-support.js';

const source=name=>readFileSync(new URL('../src/production/'+name,import.meta.url),'utf8');
function component(file,react=React){
  const code=transformSync(source(file),{loader:'jsx',format:'cjs'}).code;
  const module={exports:{}};
  new Function('require','module','exports',code)(id=>id==='./loadFocus.js'?loadFocusModule(react):id==='react'?react:id==='./workspaceTime.js'?workspaceTime:wordingModules[id]??{__esModule:true,default:()=>null},module,module.exports);
  return module.exports.default;
}
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const id=n=>'40000000-0000-4000-8000-'+String(n).padStart(12,'0');
function harness(handle,role='owner',view={locale:'en-US'}){
  const calls=[];
  const props={role,...view,client:{async request(path,options={}){calls.push({path,...options});return handle(path,options);}}};
  const values=[],deps=[],cleanup=[];let index=0,effects=[];
  const Viewer=component('WorkspaceConnection.jsx',{...React,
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

const base='/crm/connection';
const active={credentialId:id(1),version:1,enabled:true,noticesEnabled:false,donationsEnabled:false,updatedAt:'2026-01-01T00:00:00.000Z',expiresAt:'2099-01-01T00:00:00.000Z'};
const enabled={...active,version:2,noticesEnabled:true};
const failed={eventId:id(3),partyId:id(4),status:'failed',attempts:3,version:4,occurredAt:'2026-02-01T00:00:00.000Z',nextAt:null};
const secret='opaque-test-credential-only-visible-once';
const metadata=(connection,receiverAvailable=true)=>({connection,receiverAvailable});
const refusal=status=>Object.assign(new Error('private backend diagnostics'),{status});
const api=(connection,{receiver=true,notices=[],write}={})=>(path,options)=>{
  if(options.method==='POST')return write(path,options.body);
  if(path===base)return metadata(connection,receiver);
  if(path===base+'/notices')return {notices,nextCursor:null};
  throw new Error('unexpected route');
};
async function confirm(h,button){h.click(button);await h.click('Confirm change');}

test('connection is owner only and unavailable reads never authorize an issuance',async()=>{
  for(const role of ['viewer','admin','staff']){
    const h=await ready(api(null),role);assert.equal(h.calls.length,0);assert.equal(h.html(),'');
  }
  for(const result of [null,{},metadata({...active,enabled:'yes'}),metadata({...active,expiresAt:'invalid'}),metadata(null,null)]){
    const h=await ready(()=>result);assert.match(h.html(),/role="alert"/);assert.equal(h.field('Issue credential'),null);
  }
  const denied=await ready(()=>{throw refusal(403);});assert.match(denied.html(),/sign in again/i);assert.doesNotMatch(denied.html(),/private backend/);
});

test('credential and notice times are shown in the workspace zone, named',async()=>{
  const h=await ready(api({...enabled,expiresAt:'2099-01-01T00:00:00.000Z'},{notices:[failed]}),'owner',{timeZone:'Asia/Riyadh',locale:'en-US'});
  await tick();
  assert.match(h.html(),/Jan 1, 2099, 3:00 AM Asia\/Riyadh/);
  assert.match(h.html(),/<time dateTime="2026-02-01T00:00:00.000Z">Feb 1, 2026, 3:00 AM Asia\/Riyadh<\/time>/);
  assert.doesNotMatch(h.html(),/ UTC</);
});

test('issuing requires an exact review, returns a one-time credential and clears it on dismiss',async()=>{
  const h=await ready(api(null,{write:()=>({connection:active,credential:secret})}));
  assert.match(h.html(),/\/api\/v1\/relationships/);assert.equal(h.calls.length,1);
  h.click('Issue credential');const cancelled=h.field('Confirm change').props.onClick;
  h.click('Cancel');await cancelled();assert.equal(h.calls.length,1);
  h.click('Issue credential');const save=h.field('Confirm change').props.onClick;
  await Promise.all([save(),save()]);assert.equal(h.calls.length,2);
  assert.equal(h.calls.at(-1).path,base);assert.deepEqual(h.calls.at(-1).body,{action:'issue',expectedVersion:0});
  const input=h.field('Connection credential');assert.equal(input.props.readOnly,true);assert.equal(input.props.value,secret);
  assert.match(h.html(),/Jan 1, 2099, 12:00 AM UTC/);await h.click('Dismiss credential');assert.doesNotMatch(h.html(),new RegExp(secret));
  assert.equal(h.field('Connection credential'),null);assert.ok(h.field('Rotate credential'));
  assert.doesNotMatch(source('WorkspaceConnection.jsx'),/localStorage|sessionStorage|console\.|fetch\(|navigator\.clipboard/);
});

test('expired credentials require both rotation and re-enabling notices',async()=>{
  const h=await ready(api({...enabled,expiresAt:'2025-01-01T00:00:00.000Z'}));
  assert.match(h.html(),/Rotate the credential and enable notices again/);
  h.click('Disable notices');
  assert.doesNotMatch(h.html(),/credential stays active/);
});

test('rotation and revocation check the saved version and turn notices off',async()=>{
  const rotated={...active,version:3,credentialId:id(2)};
  const revoked={...rotated,version:4,enabled:false};
  const h=await ready(api(enabled,{write:(_,body)=>body.action==='rotate'?{connection:rotated,credential:secret}:{connection:revoked}}));
  await confirm(h,'Rotate credential');assert.deepEqual(h.calls.at(-1).body,{action:'rotate',expectedVersion:2});
  h.click('Dismiss credential');assert.ok(h.field('Enable notices'));assert.equal(h.field('Disable notices'),null);
  await confirm(h,'Revoke credential');
  assert.deepEqual(h.calls.filter(call=>call.method).at(-1).body,{action:'revoke',expectedVersion:3});
  assert.match(h.html(),/Revoked/);assert.ok(h.field('Issue credential'));assert.equal(h.field('Rotate credential'),null);
});

test('without a receiver the notices part and its developer wording are hidden',async()=>{
  const off=await ready(api(active,{receiver:false,notices:[failed]}));
  assert.doesNotMatch(off.html(),/receiver|notice|dispatch/i);
  for(const name of ['Enable notices','Disable notices','Dispatch notices','Retry notice'])assert.equal(off.field(name),null,name);
  assert.ok(off.field('Rotate credential'));
  off.click('Revoke credential');assert.doesNotMatch(off.html(),/receiver|notice/i);

  // Notices left on can still be turned off, in plain words.
  const on=await ready(api(enabled,{receiver:false,notices:[failed],write:()=>({connection:{...active,version:3}})}));
  assert.match(on.html(),/Change notices are not available/);
  assert.doesNotMatch(on.html(),/receiver|dispatch|Retry notice|Recent notices/i);
  await confirm(on,'Disable notices');
  assert.deepEqual(on.calls.filter(call=>call.method).at(-1).body,{action:'disableNotices',expectedVersion:2});
  assert.doesNotMatch(on.html(),/receiver|dispatch/i);

  const failing=await ready(()=>{throw refusal(503);});assert.doesNotMatch(failing.html(),/receiver/i);
});

test('expiry prevents notice delivery but allows disabling and revocation',async()=>{
  const h=await ready(api({...enabled,expiresAt:'2026-01-01T00:00:00Z'},{notices:[failed]}));
  assert.ok(h.field('Disable notices'));assert.ok(h.field('Revoke credential'));assert.ok(h.field('Rotate credential'));
  for(const name of ['Dispatch notices','Retry notice']){
    const button=h.field(name);if(button){assert.ok(button.props.disabled);h.click(name);}
    assert.equal(h.field('Confirm change'),null);
  }
  assert.equal(h.calls.filter(call=>call.method).length,0);
});

test('notice changes are reviewed separately and only failed events can be retried',async()=>{
  const pending={...failed,status:'pending',attempts:0,version:5,nextAt:'2026-02-01T00:01:00Z'};
  const sent={...failed,eventId:id(5),status:'sent'};
  const h=await ready(api(active,{notices:[failed,sent],write:(path,body)=>{
    if(path===base)return {connection:enabled};
    if(path.endsWith('/retry'))return {notice:pending};
    return {processed:1};
  }}));
  await confirm(h,'Enable notices');assert.deepEqual(h.calls.filter(call=>call.method)[0].body,{action:'enableNotices',expectedVersion:1});
  assert.equal(h.html().match(/Retry notice/g)?.length,1);
  await confirm(h,'Retry notice');
  const retry=h.calls.filter(call=>call.method).at(-1);assert.equal(retry.path,base+'/notices/'+failed.eventId+'/retry');
  assert.deepEqual(retry.body,{expectedVersion:4});assert.equal(h.field('Retry notice'),null);
  await confirm(h,'Dispatch notices');
  const dispatch=h.calls.filter(call=>call.method).at(-1);
  assert.equal(dispatch.path,base+'/notices/dispatch');assert.deepEqual(dispatch.body,{});assert.match(h.html(),/Processed 1 notice\./);
  assert.doesNotMatch(h.html(),/successfully sent/i);
});

test('a denied, stale or uncertain update cannot claim success, reveal a token or retry automatically',async()=>{
  for(const reply of [refusal(403),refusal(409),refusal(503),refusal(500),{connection:enabled,credential:secret},{connection:active}]){
    const h=await ready(api(null,{write:()=>{if(reply instanceof Error)throw reply;return reply;}}));
    h.click('Issue credential');const confirm=h.field('Confirm change').props.onClick;
    await confirm();await confirm();assert.equal(h.calls.filter(call=>call.method).length,1);
    assert.equal(h.field('Connection credential'),null);assert.match(h.html(),/role="alert"/);
    assert.doesNotMatch(h.html(),/opaque-test|private backend/);assert.equal(h.field('Confirm change'),null);
    await h.click('Refresh connection');assert.ok(h.field('Issue credential'));
  }
});

test('owner changes, client changes and unmount discard pending secret responses',async()=>{
  for(const mode of ['role','client','unmount']){
    let finish;const h=await ready(api(null,{write:()=>new Promise(resolve=>{finish=resolve;})}));
    h.click('Issue credential');const save=h.field('Confirm change').props.onClick,pending=save(),request=h.calls.at(-1);
    if(mode==='unmount')h.unmount();else {if(mode==='role')h.props.role='admin';else h.props.client={request:api(null)};h.html();}
    assert.equal(request.signal.aborted,true);finish({connection:active,credential:secret});await pending;await save();
    assert.equal(h.calls.filter(call=>call.method).length,1);assert.doesNotMatch(h.html(),/opaque-test/);
  }
});

const latest=Array.from({length:50},(_,i)=>({...failed,eventId:id(100-i),status:'sent'}));
const firstPage={notices:latest,nextCursor:latest.at(-1).eventId};
const olderPath=base+'/notices?cursor='+firstPage.nextCursor;
test('owners can review and retry an older failure without losing their place',async()=>{
  let older=failed;
  const h=await ready((path,options)=>{
    if(path===base&&options.method==='POST')return {connection:{...active,credentialId:id(2),version:3},credential:secret};
    if(path===base)return metadata(enabled);
    if(path===base+'/notices')return firstPage;
    if(path===olderPath)return {notices:[older],nextCursor:null};
    if(path===base+'/notices/'+failed.eventId+'/retry'){
      older={...failed,version:5,status:'pending',attempts:0,nextAt:'2026-02-01T00:01:00Z'};
      return {notice:older};
    }
    if(path===base+'/notices/dispatch')return {processed:1};
    throw new Error('unexpected route');
  });
  assert.equal(h.field('Retry notice'),null);
  assert.ok(h.field('Older notices'));
  const next=h.field('Older notices').props.onClick;
  await Promise.all([next(),next()]);
  assert.equal(h.calls.filter(call=>call.path===olderPath).length,1);
  assert.equal(h.field('Older notices'),null);
  assert.doesNotMatch(h.html(),new RegExp(latest[0].eventId));
  h.click('Retry notice');
  assert.ok(h.field('Newer notices').props.disabled);
  await h.click('Confirm change');
  assert.equal(h.calls.at(-1).path,base+'/notices/'+failed.eventId+'/retry');
  assert.deepEqual(h.calls.at(-1).body,{expectedVersion:4});
  assert.match(h.html(),/Notice queued for retry/);
  await confirm(h,'Dispatch notices');
  assert.equal(h.calls.at(-1).path,olderPath);
  await h.click('Newer notices');
  assert.equal(h.calls.at(-1).path,base+'/notices');
  assert.equal(h.field('Newer notices'),null);
  assert.ok(h.field('Older notices'));
  await confirm(h,'Rotate credential');
  assert.ok(h.field('Connection credential'));
  assert.equal(h.field('Older notices'),null);
});

test('stale notice cursors clear actionable state until a refresh and reject malformed pages',async()=>{
  for(const bad of [refusal(400),refusal(403),{notices:[failed],nextCursor:id(20)},{notices:[latest.at(-1)],nextCursor:null}]){
    const h=await ready(path=>{
      if(path===base)return metadata(enabled);
      if(path===base+'/notices')return firstPage;
      if(bad instanceof Error)throw bad;
      return bad;
    });
    await h.click('Older notices');
    assert.match(h.html(),/role="alert"/);
    assert.equal(h.field('Retry notice'),null);
    assert.equal(h.field('Dispatch notices'),null);
    await h.click('Refresh connection');
    assert.ok(h.field('Older notices'));
  }
});

const staleSignIn=()=>Object.assign(new Error(SIGN_IN_AGAIN_MESSAGE),{status:403,code:SIGN_IN_AGAIN});
test('a stale sign-in on the connection shows the shared sentence, not an access warning',async()=>{
  const h=await ready(()=>{throw staleSignIn();});
  assert.ok(h.html().includes(SIGN_IN_AGAIN_MESSAGE));assert.doesNotMatch(h.html(),/Check your access/);
});

test('the owner is told how another system sends a signed donation, and that Wimblo does not check it',async()=>{
  const h=await ready(api(active)),html=h.html();
  for(const part of ['Wimblo-Key','Wimblo-Timestamp','Wimblo-Signature','/api/v1/donations','HMAC-SHA256','amountMinor','donatedAt','does not check the payment'])assert.ok(html.includes(part),part);
  const fresh=await ready(api(null));fresh.click('Issue credential');
  assert.match(fresh.html(),/cannot send donations until you allow it/);
});

test('sending donations is off until the owner reviews and allows it, and can be stopped',async()=>{
  const allowed={...active,version:2,donationsEnabled:true};
  const h=await ready(api(active,{receiver:false,write:(path,body)=>({connection:body.action==='enableDonations'?allowed:{...active,version:3}})}));
  assert.match(h.html(),/This credential cannot send donations/);assert.equal(h.field('Stop donations'),null);
  h.click('Allow donations');assert.match(h.html(),/can then send donations/);assert.equal(h.calls.filter(call=>call.method).length,0);
  await h.click('Confirm change');
  assert.deepEqual(h.calls.find(call=>call.method).body,{action:'enableDonations',expectedVersion:1});
  assert.match(h.html(),/role="status"[^>]*>Donations allowed/);assert.match(h.html(),/This credential can send donations/);
  await confirm(h,'Stop donations');
  assert.match(h.html(),/Donations stopped/);assert.ok(h.field('Allow donations'));
});

test('a reply that changes more than the donation permission is not believed, and an expired or missing credential is not offered it',async()=>{
  for(const reply of [{...active,version:2},{...enabled,donationsEnabled:true},{...active,version:2,donationsEnabled:true,enabled:false}]){
    const h=await ready(api(active,{write:()=>({connection:reply})}));
    await confirm(h,'Allow donations');assert.match(h.html(),/could not confirm the change/);
  }
  const missing=await ready(api({...active,donationsEnabled:undefined}));assert.match(missing.html(),/role="alert"/);
  const old=await ready(api({...active,expiresAt:'2020-01-01T00:00:00.000Z'}));assert.equal(old.field('Allow donations').props.disabled,true);
  for(const connection of [null,{...active,enabled:false}])assert.equal((await ready(api(connection))).field('Allow donations'),null);
});
test('a cancelled confirmation leaves the connection and the reviewed change on screen',async()=>{
  const h=await ready(api(active,{write:declined}));
  await confirm(h,'Rotate credential');
  assert.ok(h.html().includes(SIGN_IN_AGAIN_MESSAGE),h.html());
  assert.ok(h.field('Confirm change'));assert.ok(h.field('Rotate credential'));
});
