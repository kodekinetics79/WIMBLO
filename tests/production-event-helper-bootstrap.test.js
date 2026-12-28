import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import React from 'react';
import {wordingModules} from './wording-test-support.js';

test('helper sign-in bypasses CRM bootstrap and switches roles only on a fresh session',async()=>{
 const source=readFileSync(new URL('../src/production/ProductionApp.jsx',import.meta.url),'utf8');
 const code=transformSync(source,{loader:'jsx',format:'cjs'}).code;
 let index,role='helper',effect,listener;
 const state=[],calls=[],crm=()=>null,helper=()=>null,portal=()=>null,member=()=>null;
 const mock={...React,useState(initial){
  const i=index++;
  if(!(i in state))state[i]=typeof initial==='function'?initial():initial;
  return [state[i],next=>{state[i]=typeof next==='function'?next(state[i]):next;}];
 },useRef(initial){const i=index++;return state[i]??={current:initial};},
 useEffect(fn){if(!effect)effect=fn;else listener=fn;}};
 const client={restore:async()=>({identity:{identityId:'one'},membership:{role,membershipId:role}}),
  request:async(path,options)=>{
   calls.push(path);
   if(path==='/auth/tenant')role=options.body.membershipId;
   return {memberships:[{membershipId:'helper'},{membershipId:'staff'}],modules:[{code:'core'}]};
  }};
 const item={exports:{}};
 const require=id=>id==='react'?mock:id==='./giftBatchStore.js'?{__esModule:true,holdGiftBatches:()=>({risk:null,release(){},clear(){}})}:wordingModules[id]?wordingModules[id]:id==='./CrmWorkspace.jsx'?{__esModule:true,default:crm}:
  id==='./MemberSelf.jsx'?{__esModule:true,MemberSelfWorkspace:member}:
  id==='./VolunteerSelf.jsx'?{__esModule:true,VolunteerSelfWorkspace:portal}:
  id==='./EventHelpers.jsx'?{__esModule:true,HelperWorkspace:helper}:{__esModule:true,default:()=>null};
 new Function('require','module','exports',code)(require,item,item.exports);
 const render=()=>{index=0;effect=null;return item.exports.default({client});};
 // A helper screen follows the sign-in banner's place, which is empty unless a sign-in is stale.
 const screen=()=>{const tree=render();return tree.type===Symbol.for('react.fragment')?tree.props.children[1]:tree;};
 render();effect();listener();await new Promise(resolve=>setImmediate(resolve));
 assert.deepEqual(calls,['/auth/tenants']);
 let view=screen();assert.equal(view.type,helper);
 assert.equal(view.props.modules,undefined);assert.equal(view.props.memberships.length,2);
 view.props.onVolunteer();
 view=screen();assert.equal(view.type,portal);
 assert.equal(view.props.session.membership.role,'helper');
 assert.equal(view.props.modules,undefined);
 view.props.onCheckIn();
 view=screen();assert.equal(view.type,helper);
 view.props.onMembership();
 view=screen();assert.equal(view.type,member);
 assert.equal(view.props.session.membership.role,'helper');
 assert.equal(view.props.modules,undefined);
 view.props.onCheckIn();
 view=screen();assert.equal(view.type,helper);
 view.props.onVolunteer();
 view=screen();assert.equal(view.type,portal);
 await view.props.onSwitchTenant('staff');
  // The signed-in workspace is rendered inside the wording provider.
 view=render().props.children;assert.equal(view.type,crm);assert.equal(view.props.modules[0].code,'core');
 await view.props.onSwitchTenant('helper');
 view=screen();assert.equal(view.type,helper);assert.equal(view.props.modules,undefined);
 assert.deepEqual(calls,['/auth/tenants','/auth/tenant','/auth/tenants','/modules','/auth/tenant','/auth/tenants']);
 await view.props.onSignOut();
 assert.notEqual(screen().type,helper);
});
