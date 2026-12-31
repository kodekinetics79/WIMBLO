import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import React from 'react';
import * as dates from '../src/production/taskDateTime.js';
import {openForms} from './person-forms-test-support.js';

const source=transformSync(readFileSync(new URL('../src/production/RelationshipWorkspace.jsx',import.meta.url),'utf8'),{loader:'jsx',format:'cjs'}).code;
const party={partyId:'20000000-0000-4000-8000-000000000001',partyType:'person',displayName:'Ada Local',status:'active',version:1};
const member={identityId:'10000000-0000-4000-8000-000000000001',displayName:'Staff User',role:'staff'};
const flush=()=>new Promise(resolve=>setTimeout(resolve,0));
const find=(node,match)=>{if(Array.isArray(node)){for(const child of node){const found=find(child,match);if(found)return found;}return null;}if(!node||typeof node!=='object')return null;return match(node)?node:find(node.props?.children,match);};

// The page with effects run by their dependencies, and a document that records where focus is sent.
function page(handler=async()=>({})){
 let index=0,queued=[];const state=[],focused=[],calls=[];
 const previous=globalThis.document;
 globalThis.document={activeElement:null,querySelector:selector=>({matches:()=>false,focus:()=>focused.push(selector)})};
 const mock={...React,
  useState(initial){const i=index++;if(!(i in state))state[i]=typeof initial==='function'?initial():initial;return [state[i],value=>state[i]=typeof value==='function'?value(state[i]):value];},
  useRef(initial){const i=index++;return state[i]??=({current:initial});},
  useEffect(fn,deps){const i=index++,old=state[i];if(!old||!deps||deps.some((value,j)=>!Object.is(value,old.deps[j]))){state[i]={deps};queued.push(fn);}}};
 const module={exports:{}};
 new Function('require','module','exports',source)(id=>id==='react'?mock:id==='./taskDateTime.js'?dates:{__esModule:true,default:()=>null},module,module.exports);
 const client={request:async(path,options={})=>{calls.push({path,...options});return handler(path,options);}};
 const props={client,party,writable:true,initialRecord:party,initialContacts:[],initialSubject:{subjectId:party.partyId,subjectType:'party',ownerIdentityId:member.identityId,version:1},initialMembers:[member],signedInIdentityId:member.identityId};
 const render=()=>{index=0;queued=[];const tree=module.exports.default(props);for(const run of queued)run();return tree;};
 const form=name=>find(render(),node=>node.type==='form'&&node.props['data-form']===name);
 const cancel=name=>{const button=find(form(name),node=>node.type==='button'&&node.props.className==='record-cancel');button.props.onClick();};
 const open=name=>{openForms(render(),name);render();};
 const submit=async name=>{await form(name).props.onSubmit({preventDefault(){}});await flush();render();};
 return {calls,focused,render,form,cancel,open,submit,close(){globalThis.document=previous;}};
}
const value=(app,form,name)=>find(app.form(form),node=>node.props?.name===name).props.value;
const type=(app,form,name,text)=>find(app.form(form),node=>node.props?.name===name).props.onChange({target:{name,value:text}});
const back=key=>`#relationship-actions [data-action="${key}"]`;

test('every record form is closed until its button is pressed, and opening one moves focus into it',()=>{
 const app=page();
 try{
  for(const key of ['edit','contact','activity','task','note','owner'])assert.equal(app.form(key),null,key);
  app.open('activity');
  assert.ok(app.form('activity'));assert.equal(app.form('contact'),null,'only the form that was asked for opens');
  assert.match(app.focused.at(-1),/form\[data-form="activity"\]/);
 }finally{app.close();}
});

test('typing survives a re-render; Cancel discards it, closes the form and returns focus to its button',()=>{
 const app=page();
 try{
  app.open('activity');type(app,'activity','activitySummary','Met at the food drive');app.render();app.open('edit');
  assert.equal(value(app,'activity','activitySummary'),'Met at the food drive');
  app.cancel('activity');app.render();
  assert.equal(app.form('activity'),null);assert.equal(app.focused.at(-1),back('activity'));
  app.open('activity');assert.equal(value(app,'activity','activitySummary'),'');
  type(app,'edit','displayName','Someone else');app.cancel('edit');app.render();app.open('edit');
  assert.equal(value(app,'edit','displayName'),'Ada Local','Cancel puts the saved value back');
  assert.equal(app.calls.length,0,'nothing was saved');
 }finally{app.close();}
});

test('a successful save closes the form and returns focus; a failed save keeps the form and the typing',async()=>{
 let fail=true;const app=page(async()=>{if(fail)throw new Error('Could not save');return {};});
 try{
  app.open('activity');type(app,'activity','activitySummary','Phone call');
  await app.submit('activity');
  assert.equal(value(app,'activity','activitySummary'),'Phone call');
  fail=false;await app.submit('activity');
  assert.equal(app.form('activity'),null);assert.equal(app.focused.at(-1),back('activity'));
 }finally{app.close();}
});

test('an unconfirmed task keeps its form, draft and check button on screen',async()=>{
 const app=page(async()=>{throw new Error('Connection lost');});
 try{
  app.open('task');type(app,'task','taskTitle','Call back');app.render();
  await app.submit('task');
  assert.equal(value(app,'task','taskTitle'),'Call back');
  assert.equal(find(app.form('task'),node=>node.type==='fieldset').props.disabled,true,'Cancel is inside the locked fields, so the check cannot be discarded');
  assert.ok(find(app.form('task'),node=>node.type==='button'&&React.Children.toArray(node.props.children).includes('Check task creation')));
 }finally{app.close();}
});
