import {wordingModules} from './wording-test-support.js';
import {SIGN_IN_AGAIN,SIGN_IN_AGAIN_MESSAGE} from '../shared/signInAgain.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import {renderToStaticMarkup} from 'react-dom/server';

const id=n=>'30000000-0000-4000-8000-'+String(n).padStart(12,'0');
const member={identityId:id(2),displayName:'Avery Chen',role:'staff',status:'active',version:3};
const page=(members=[member],nextCursor=null)=>({members,nextCursor});
const flush=()=>new Promise(resolve=>setTimeout(resolve,0));
function find(node,match){
  if(!node||typeof node!=='object')return null;
  if(match(node))return node;
  for(const child of React.Children.toArray(node.props?.children)){
    const found=find(child,match);if(found)return found;
  }
  return null;
}
async function harness(handler,extra={}){
  const calls=[],client={async request(url,options={}){calls.push({url,...options});return handler?handler(url,options):page();}};
  const props={client,role:'owner',identityId:id(1),...extra};
  const source=readFileSync(new URL('../src/production/WorkspaceAccess.jsx',import.meta.url),'utf8');
  const code=transformSync(source,{loader:'jsx',format:'cjs'}).code;
  const slots=[],deps=[],cleanup=[];let index,effects;
  const mock={...React,useState(initial){const i=index++;if(!(i in slots))slots[i]=typeof initial==='function'?initial():initial;
    return [slots[i],value=>{slots[i]=typeof value==='function'?value(slots[i]):value;}];},
    useRef(value){return slots[index++]??={current:value};},
    useEffect(fn,next){const i=index++;if(!deps[i]||next.some((value,j)=>!Object.is(value,deps[i][j])))effects.push(()=>{cleanup[i]?.();deps[i]=next;cleanup[i]=fn();});}};
  const module={exports:{}};new Function('require','exports','module',code)(name=>{if(wordingModules[name])return wordingModules[name];assert.equal(name,'react');return mock;},module.exports,module);
  function render(){index=0;effects=[];const tree=module.exports.default(props);effects.forEach(fn=>fn());return tree;}
  const button=label=>find(render(),node=>node.type==='button'&&node.props.children===label);
  const click=label=>{const el=button(label);assert.ok(el,label);return el.props.onClick({currentTarget:{focus(){}}});};
  const select=value=>find(render(),node=>node.type==='select').props.onChange({target:{value}});
  render();await flush();render();
  return {calls,props,render,button,click,select,html:()=>renderToStaticMarkup(render()),unmount:()=>cleanup.forEach(fn=>fn?.())};
}

test('only an owner sees access management, excluding self, owner and revoked rows',async()=>{
  for(const role of ['admin','staff','viewer']){const h=await harness(null,{role});assert.equal(h.render(),null);assert.equal(h.calls.length,0);}
  const h=await harness(()=>page([member,{...member,displayName:'Self',identityId:id(1)},{...member,displayName:'Owner',role:'owner',identityId:id(3)},
    {...member,displayName:'Revoked',status:'revoked',identityId:id(4)}]));
  assert.equal(h.calls[0].url,'/auth/members?limit=25');assert.match(h.html(),/Workspace access/);
  assert.ok(h.html().includes(member.identityId));assert.doesNotMatch(h.html(),/>Self<|>Owner<|>Revoked</);
  assert.equal(h.button('Change role').props.disabled,true);
  h.select('owner');await h.click('Change role');assert.equal(h.button('Confirm change'),null);
});

test('role change needs explicit confirmation, sends one versioned field and only accepts a matching saved member',async()=>{
  let finish;
  const h=await harness((url,options)=>options.method==='PATCH'?new Promise(resolve=>{finish=resolve;}):page());
  h.select('admin');await h.click('Change role');assert.equal(h.calls.length,1);
  assert.match(h.html(),/Avery Chen/);assert.match(h.html(),/Admin/);
  await h.click('Cancel');assert.equal(h.button('Confirm change'),null);assert.equal(h.calls.length,1);
  h.select('admin');await h.click('Change role');
  const confirm=h.button('Confirm change').props.onClick,first=confirm();await confirm();
  assert.equal(h.calls.length,2);assert.equal(h.calls[1].url,'/auth/members/'+member.identityId);
  assert.deepEqual(h.calls[1].body,{expectedVersion:3,role:'admin'});
  finish({member:{...member,role:'admin',version:4}});await first;await confirm();
  assert.equal(h.calls.length,2);assert.equal(find(h.render(),node=>node.type==='select').props.value,'admin');
  assert.equal(h.button('Confirm change'),null);
});

test('suspend and reactivate each require confirmation and use the last saved version',async()=>{
  let current=member;
  const h=await harness((url,{body})=>{if(!body)return page();current={...current,status:body.status,version:current.version+1};return {member:current};});
  for(const [action,status,expectedVersion] of [['Suspend access','suspended',3],['Reactivate access','active',4]]){
    await h.click(action);assert.equal(h.button('Confirm change').props.disabled,false);await h.click('Confirm change');
    assert.deepEqual(h.calls.at(-1).body,{expectedVersion,status});
  }
  assert.ok(h.button('Suspend access'));
});

test('a stale member refreshes without resubmitting and requires a new review',async()=>{
  let edited=false;
  const h=await harness((url,{body})=>{if(body){edited=true;throw Object.assign(new Error('Database detail'),{status:409});}
    return page([{...member,version:edited?8:3,role:edited?'viewer':'staff'}]);});
  await h.click('Suspend access');await h.click('Confirm change');await flush();
  assert.equal(h.calls.filter(call=>call.method==='PATCH').length,1);
  assert.equal(h.button('Confirm change'),null);assert.match(h.html(),/changed/i);assert.doesNotMatch(h.html(),/Database detail/);
  assert.equal(find(h.render(),node=>node.type==='select').props.value,'viewer');
});

test('member pages append and keep identical names distinct, unmount aborts work and fences captured updates',async()=>{
  let finish;
  const h=await harness((url,{body})=>body?new Promise(resolve=>{finish=resolve;}):url.includes('cursor=')?page([{...member,identityId:id(3)}]):page([member],member.identityId));
  await h.click('Load more members');
  assert.equal(h.calls.at(-1).url,'/auth/members?limit=25&cursor='+member.identityId);
  for(const identityId of [id(2),id(3)])assert.ok(h.html().includes(identityId));
  await h.click('Suspend access');const confirm=h.button('Confirm change').props.onClick,pending=confirm();
  h.unmount();assert.equal(h.calls.at(-1).signal.aborted,true);
  finish({member:{...member,status:'suspended',version:4}});await pending;await confirm();
  assert.equal(h.calls.length,3);assert.doesNotMatch(h.html(),/Reactivate access/);
});

test('unavailable reads are not empty lists, and ambiguous replies never claim an update',async()=>{
  let ready=false;
  const h=await harness((url,{body})=>{if(!ready)throw new Error('Private detail');if(body)return {member:{...member,identityId:id(3),status:'suspended',version:4}};return page();});
  assert.match(h.html(),/role="alert"/);assert.doesNotMatch(h.html(),/Private detail|No members/);
  ready=true;await h.click('Refresh members');await h.click('Suspend access');await h.click('Confirm change');
  assert.match(h.html(),/could not confirm/i);assert.doesNotMatch(h.html(),/Reactivate access/);assert.equal(h.button('Confirm change'),null);
});

test('a confirmation explains session invalidation, and losing owner access fences captured changes',async()=>{
  const h=await harness();h.select('viewer');await h.click('Change role');
  assert.match(h.html(),/ends this member’s active sessions in this workspace/i);
  const confirm=h.button('Confirm change').props.onClick;
  h.props.role='admin';assert.equal(h.render(),null);await confirm();assert.equal(h.calls.length,1);
});

test('fresh authentication failures hide member details and require an explicit refresh',async()=>{
  const h=await harness((url,{body})=>{if(body)throw Object.assign(new Error('private session error'),{status:403});return page();});
  await h.click('Suspend access');await h.click('Confirm change');
  assert.match(h.html(),/sign in again/i);assert.doesNotMatch(h.html(),/private session error|Avery Chen/);
  assert.equal(h.button('Confirm change'),null);await h.click('Refresh members');assert.ok(h.button('Suspend access'));
});

const staleSignIn=()=>Object.assign(new Error(SIGN_IN_AGAIN_MESSAGE),{status:403,code:SIGN_IN_AGAIN});
test('a stale sign-in on members is not reported as a role problem',async()=>{
  const load=await harness(()=>{throw staleSignIn();});
  assert.ok(load.html().includes(SIGN_IN_AGAIN_MESSAGE));assert.doesNotMatch(load.html(),/owner access|permission/i);
  const save=await harness((url,{body})=>{if(body)throw staleSignIn();return page();});
  await save.click('Suspend access');await save.click('Confirm change');
  assert.ok(save.html().includes(SIGN_IN_AGAIN_MESSAGE));
});

test('cancelling the sign-in confirmation keeps the members and the chosen role',async()=>{
  const h=await harness((url,{body})=>{if(body)throw Object.assign(new Error(SIGN_IN_AGAIN_MESSAGE),{status:440,code:SIGN_IN_AGAIN});return page();});
  h.select('viewer');await h.click('Change role');await h.click('Confirm change');await flush();
  assert.ok(h.html().includes(SIGN_IN_AGAIN_MESSAGE),h.html());assert.match(h.html(),/Avery Chen/);
  assert.equal(find(h.render(),node=>node.type==='select').props.value,'viewer');
  assert.equal(h.button('Confirm change'),null);assert.ok(h.button('Change role'));assert.equal(h.calls.length,2);
});
