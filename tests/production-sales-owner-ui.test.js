import {SIGN_IN_AGAIN,SIGN_IN_AGAIN_MESSAGE} from '../shared/signInAgain.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {transformSync} from 'esbuild';
import React from 'react';
import {wordingModules} from './wording-test-support.js';
import {renderToStaticMarkup} from 'react-dom/server';

const code=transformSync(readFileSync(new URL('../src/production/SalesOwner.jsx',import.meta.url),'utf8'),{loader:'jsx',format:'cjs'}).code;
const module={exports:{}};
new Function('require','module','exports',code)(name=>name==='react'?React:{},module,module.exports);
const {default:Owner,salesDirectory,saveOwner}=module.exports;
const staff={identityId:randomUUID(),role:'staff',displayName:'Jess'};
const second={...staff,identityId:randomUUID()};
const directory=salesDirectory([staff,second,{...staff,role:'viewer',identityId:randomUUID()},{...second,status:'suspended',identityId:randomUUID()}]);
const record={tenantId:randomUUID(),leadId:randomUUID(),ownerIdentityId:null,ownerVersion:8,version:3};
const receipt={tenantId:record.tenantId,subjectId:record.leadId,subjectType:'lead',ownerIdentityId:staff.identityId,version:9};

test('owner choices exclude viewers and suspended members and distinguish identical names',()=>{
 assert.equal(directory.size,2);
 assert.notEqual(directory.get(staff.identityId).label,directory.get(second.identityId).label);
 assert.throws(()=>salesDirectory([staff,staff]));
});
test('read-only owner is visible without an assignment action and unavailable owners are never shown as unassigned',()=>{
 const html=(row,writable)=>renderToStaticMarkup(React.createElement(Owner,{record:row,directory,writable}));
 assert.match(html(record,true),/Assign owner/);
 assert.doesNotMatch(html({...record,ownerIdentityId:staff.identityId},false),/button|select|Unassigned/);
 assert.match(html({...record,ownerIdentityId:staff.identityId},false),/Jess/);
 assert.doesNotMatch(html({...record,ownerIdentityId:randomUUID()},true),/Unassigned/);
 assert.doesNotMatch(html({...record,ownerVersion:undefined},true),/Assign owner/);
});
test('assignment patches the subject using the owner version and clear sends null',async()=>{
 const calls=[],client={request:async(path,options)=>{calls.push([path,options]);return {subject:receipt};}};
 assert.deepEqual(await saveOwner(client,record,staff.identityId),{ownerIdentityId:staff.identityId,ownerVersion:9});
 assert.deepEqual(calls,[['/crm/subjects/'+record.leadId+'/owner',{method:'PATCH',body:{expectedVersion:8,newOwnerIdentityId:staff.identityId}}]]);
 const deal={...record,leadId:randomUUID(),opportunityId:randomUUID(),ownerIdentityId:staff.identityId};
 await saveOwner({request:async(path,options)=>{
  assert.equal(path,'/crm/subjects/'+deal.opportunityId+'/owner');
  assert.equal(options.body.newOwnerIdentityId,null);
  return {subject:{...receipt,ownerIdentityId:null,subjectType:'opportunity',subjectId:deal.opportunityId}};
 }},deal,null);
});
test('ambiguous receipts cannot advance ownership state',async()=>{
 for(const patch of [{subjectId:randomUUID()},{tenantId:randomUUID()},{subjectType:'party'},{version:8},{ownerIdentityId:second.identityId},{ownerIdentityId:undefined}]){
  await assert.rejects(saveOwner({request:async()=>({subject:{...receipt,...patch}})},record,staff.identityId));
 }
});

const staleSignIn=()=>Object.assign(new Error(SIGN_IN_AGAIN_MESSAGE),{status:403,code:SIGN_IN_AGAIN});
test('a stale sign-in when assigning an owner is not blamed on access or eligibility',async()=>{
 const state=[];let index=0;
 const hooks={...React,useState(initial){const i=index++;if(!(i in state))state[i]=initial;return [state[i],value=>state[i]=typeof value==='function'?value(state[i]):value];},
  useRef(value){const i=index++;return state[i]??={current:value};},useEffect(){index++;}};
 const loaded={exports:{}};
 new Function('require','module','exports',code)(name=>name==='react'?hooks:wordingModules[name]??{},loaded,loaded.exports);
 const props={record,directory,writable:true,onSaved(){},activeId:null,setActiveId:value=>{props.activeId=value;},client:{request:async()=>{throw staleSignIn();}}};
 const render=()=>{index=0;return loaded.exports.default(props);};
 const find=(node,predicate)=>{if(!node||typeof node!=='object')return null;if(predicate(node))return node;for(const child of React.Children.toArray(node.props?.children)){const hit=find(child,predicate);if(hit)return hit;}return null;};
 const button=label=>find(render(),n=>n.type==='button'&&React.Children.toArray(n.props.children).includes(label));
 button('Assign owner').props.onClick({currentTarget:{focus(){}}});
 find(render(),n=>n.type==='select').props.onChange({target:{value:staff.identityId}});
 await find(render(),n=>n.type==='form').props.onSubmit({preventDefault(){}});
 const html=renderToStaticMarkup(render());
 assert.ok(html.includes(SIGN_IN_AGAIN_MESSAGE),html);assert.doesNotMatch(html,/eligibility/);
});
