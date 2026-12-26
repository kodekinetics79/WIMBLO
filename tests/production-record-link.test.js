import {wordingModules} from './wording-test-support.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import * as recordLink from '../src/production/recordLink.js';
import {resolveTerms} from '../shared/organizationWording.js';

const {readLink,linkPath}=recordLink;
const A='20000000-0000-4000-8000-00000000000a',B='20000000-0000-4000-8000-00000000000b',FAR='20000000-0000-4000-8000-00000000000f';
const party=(partyId,displayName)=>({partyId,displayName,partyType:'person',status:'active',version:1});
const MESSAGE='This record is not available to you, or it no longer exists.';
const flush=()=>new Promise(resolve=>setTimeout(resolve,0));
const find=(node,predicate)=>{if(!node||typeof node!=='object')return null;if(predicate(node))return node;for(const child of React.Children.toArray(node.props?.children)){const match=find(child,predicate);if(match)return match;}return null;};

// Hooks with dependency-aware effects, enough to follow a link through several renders.
function workspace(dependencies){
 let index=0,state=[],queued=[];
 const changed=(old,deps)=>!old||!deps||old.deps.some((item,i)=>!Object.is(item,deps[i]));
 const mock={...React,
  useState(initial){const i=index++;if(!(i in state))state[i]=typeof initial==='function'?initial():initial;return[state[i],value=>state[i]=typeof value==='function'?value(state[i]):value];},
  useRef(initial){const i=index++;return state[i]??=({current:initial});},
  useMemo(fn,deps){const i=index++;if(changed(state[i],deps))state[i]={deps,value:fn()};return state[i].value;},
  useEffect(fn,deps){const i=index++;if(changed(state[i],deps)){const old=state[i];state[i]={deps:deps||[],cleanup:null};queued.push(()=>{old?.cleanup?.();state[i].cleanup=fn()||null;});}},
  lazy(){return()=>null;}};
 const module={exports:{}},code=transformSync(readFileSync(new URL('../src/production/CrmWorkspace.jsx',import.meta.url),'utf8'),{loader:'jsx',format:'cjs'}).code;
 const require=id=>id==='react'?mock:id==='./recordLink.js'?recordLink:dependencies[id]||wordingModules[id]||{__esModule:true,default:()=>null};
 new Function('require','module','exports',code)(require,module,module.exports);
 return props=>{index=0;queued=[];const tree=module.exports.default(props);for(const run of queued)run();return tree;};
}

function browser(path){
 const entries=[path],listeners={};let at=0;
 const location=()=>new URL(entries[at],'https://crm.example.test');
 const window={
  get location(){return location();},
  history:{pushState(_,__,next){entries.splice(at+1,entries.length,next);at++;},replaceState(_,__,next){entries[at]=next;},get length(){return entries.length;}},
  addEventListener:(type,fn)=>{listeners[type]=fn;},removeEventListener:(type,fn)=>{if(listeners[type]===fn)delete listeners[type];}
 };
 return {window,current:()=>entries[at],entries,back(){at--;listeners.popstate?.();},forward(){at++;listeners.popstate?.();}};
}

const modules=[{code:'core',state:'enabled',capabilities:{read:true,write:true}}];
const session={identity:{identityId:'identity',displayName:'Staff User'},membership:{membershipId:'membership',tenantId:'tenant',role:'staff'}};
const relationship=()=>null,relationshipModule={__esModule:true,default:relationship};

async function open(path,respond,role='staff',dependencies={}){
 const page=browser(path),calls=[],priorWindow=globalThis.window,priorDocument=globalThis.document;
 globalThis.window=page.window;
 globalThis.document={activeElement:null,body:{},getElementById:()=>({focus(){}})};
 const client={request:async url=>{calls.push(url);return respond(url);}};
 const render=workspace({'./RelationshipWorkspace.jsx':relationshipModule,...dependencies});
 const props={client,session:{...session,membership:{...session.membership,role}},memberships:[],modules};
 let tree;
 const settle=async()=>{for(let pass=0;pass<4;pass++){tree=render(props);await flush();}tree=render(props);return tree;};
 await settle();
 return {page,calls,settle,get tree(){return tree;},html:()=>renderToStaticMarkup(tree),
  shown:()=>find(tree,node=>node.type===relationship)?.props.party.partyId,
  button:name=>find(tree,node=>node.type==='button'&&renderToStaticMarkup(node).replace(/<span[^>]*aria-hidden="true"[^>]*>[^<]*<\/span>/g,'').replace(/<[^>]+>/g,'').startsWith(name)),
  close(){globalThis.window=priorWindow;globalThis.document=priorDocument;}};
}
const directory=url=>{
 if(url.startsWith('/crm/parties?'))return{parties:[party(A,'Ana Diaz'),party(B,'Ben Ode')]};
 if(url===`/crm/parties/${FAR}`)return{party:party(FAR,'Far Away')};
 if(url===`/crm/parties/${B}`)return{party:party(B,'Ben Ode')};
 if(url===`/crm/parties/${A}`)return{party:party(A,'Ana Diaz')};
 throw Object.assign(new Error('Party was not found.'),{status:404});
};

test('a link is one known view and one UUID; anything else is invalid',()=>{
 assert.deepEqual(readLink(`/?view=people&id=${A.toUpperCase()}`),{view:'people',id:A,invalid:false});
 assert.deepEqual(readLink('/?tab=x'),{view:'home',id:null,invalid:false});
 for(const bad of ['/?view=people&id=42','/?view=people&id=',`/?view=people&id=${A}&id=${B}`,`/?view=people&id=https://elsewhere.test/${A}`])
  assert.deepEqual(readLink(bad),{view:'people',id:null,invalid:true});
 assert.equal(linkPath(`https://crm.example.test/?tab=x&view=work&id=${B}`,'people',A),`/?tab=x&view=people&id=${A}`);
 assert.equal(linkPath(`https://crm.example.test/?view=people&id=${B}`,'home'),'/');
 assert.equal(linkPath('https://crm.example.test/','people','not-an-id'),'/?view=people');
});

test('opening a person link loads that record by its own endpoint and keeps it over the first list row',async()=>{
 const app=await open(`/?view=people&id=${FAR}`,directory);
 try{
  assert.ok(app.calls.includes(`/crm/parties/${FAR}`));
  assert.equal(app.shown(),FAR);
  assert.equal(app.page.current(),`/?view=people&id=${FAR}`);
  assert.equal(app.page.entries.length,1);
 }finally{app.close();}
});

test('choosing a person writes the link, and Back and Forward restore it',async()=>{
 const app=await open('/?view=people',directory);
 try{
  assert.equal(app.page.current(),`/?view=people&id=${A}`,'the automatic first selection replaces the entry');
  assert.equal(app.page.entries.length,1);
  app.button('Ben Ode').props.onClick();await app.settle();
  assert.equal(app.page.current(),`/?view=people&id=${B}`);
  assert.equal(app.page.entries.length,2);
  app.page.back();await app.settle();
  assert.equal(app.shown(),A);
  app.page.forward();await app.settle();
  assert.equal(app.shown(),B);
  assert.equal(app.page.entries.length,2,'traversal adds no entries');
 }finally{app.close();}
});

test('an invalid id is removed from the address',async()=>{
 const app=await open('/?view=people&id=nonsense',directory);
 try{
  assert.equal(app.shown(),A);
  assert.equal(app.page.current(),`/?view=people&id=${A}`);
  assert.equal(app.calls.some(url=>url.includes('nonsense')),false);
 }finally{app.close();}
});

test('missing, other-tenant, not-permitted and unknown-view records show the identical message',async()=>{
 const screens=[];
 for(const [path,status] of [[`/?view=people&id=${A}`,404],[`/?view=people&id=${A}`,403],[`/?view=service&id=${A}`,null],[`/?view=nowhere&id=${A}`,null]]){
  const app=await open(path,url=>{if(url===`/crm/parties/${A}`)throw Object.assign(new Error('Party was not found.'),{status});return{parties:[party(B,'Ben Ode')]};});
  try{
   const html=app.html(),main=html.slice(html.indexOf('<main'));
   assert.ok(main.includes(MESSAGE),path);
   assert.doesNotMatch(main,/Party was not found|Ben Ode|Service/);
   assert.equal(app.page.current(),path);
   if(status===null)assert.equal(app.calls.some(url=>url.includes(A)),false,'no record lookup without access to the view');
   const refused=find(app.tree,node=>node.type?.name==='RecordUnavailable');
   screens.push(renderToStaticMarkup(refused));
   assert.match(screens.at(-1),/Go to Home/);
   refused.props.onHome();await app.settle();
   assert.equal(app.page.current(),'/');
   assert.ok(!app.html().includes(MESSAGE));
  }finally{app.close();}
 }
 assert.equal(new Set(screens).size,1);
});

test('a failed record request offers a retry instead of saying the record is gone',async()=>{
 let fail=true;
 const app=await open(`/?view=people&id=${B}`,url=>{if(url===`/crm/parties/${B}`&&fail)throw Object.assign(new Error('boom'),{status:503});return directory(url);});
 try{
  assert.ok(app.html().includes('Could not load this record.'));
  assert.ok(!app.html().includes(MESSAGE));
  fail=false;app.button('Try again').props.onClick();await app.settle();
  assert.equal(app.shown(),B);
 }finally{app.close();}
});

test('a link to a record in an area that cannot open one says so and drops the id',async()=>{
 const events={code:'events',state:'enabled',capabilities:{read:true,write:true}};
 modules.push(events);
 const app=await open(`/?view=events&id=${A}`,directory);
 try{
  assert.equal(app.page.current(),'/?view=events');
  assert.match(app.html(),/A link cannot open a single record in this area yet/);
 }finally{app.close();modules.pop();}
});

test('an old link to an area that is off says it is unavailable instead of silently opening Home',async()=>{
 const app=await open('/?view=events',directory);
 try{
  assert.equal(app.page.current(),'/');
  assert.match(app.html(),/role="alert">This capability is unavailable for this organization\./);
 }finally{app.close();}
 const home=await open('/',directory);
 try{assert.doesNotMatch(home.html(),/capability is unavailable|not available to you/);}finally{home.close();}
});

test('an unknown address or a link your role cannot open says the area is not available to you',async()=>{
 for(const [path,role] of [['/?view=nowhere','staff'],['/?view=audit','staff'],['/?view=settings','viewer']]){
  const app=await open(path,directory,role);
  try{
   assert.equal(app.page.current(),'/',path);
   assert.match(app.html(),/role="alert">This area is not available to you\./,path);
   assert.doesNotMatch(app.html(),/capability is unavailable/,path);
  }finally{app.close();}
 }
});

test('a link to a merged person opens the surviving record, replaces the id and says so',async()=>{
 const OLD='20000000-0000-4000-8000-00000000000c';
 const view=await open(`/?view=people&id=${OLD}`,url=>{
  if(url===`/crm/parties/${OLD}`)return{party:{...party(OLD,'Ana D'),status:'merged'}};
  if(url===`/crm/parties/${OLD}/sections`)return{party:{partyId:FAR,requestedPartyId:OLD,merged:true},sections:[]};
  return directory(url);
 });
 try{
  assert.equal(view.shown(),FAR);
  assert.equal(view.page.current(),`/?view=people&id=${FAR}`);
  assert.equal(view.page.entries.length,1);
  assert.match(view.html(),/You opened Ana D \(merged\)\. Showing the current record\./);
 }finally{view.close();}
});

const unavailable=()=>{throw Object.assign(new Error('boom'),{status:503});};
const element=app=>find(app.tree,node=>node.type===relationship);

test('a failed list never hides the linked person, and retrying keeps them selected',async()=>{
 let fail=true,release;
 const app=await open(`/?view=people&id=${FAR}`,url=>{
  if(!url.startsWith('/crm/parties?'))return directory(url);
  if(fail)return unavailable();
  return new Promise(resolve=>{release=()=>resolve(directory(url));});
 });
 try{
  assert.equal(app.shown(),FAR);
  assert.match(app.html(),/Records unavailable/);
  fail=false;app.button('Try again').props.onClick();await app.settle();
  assert.equal(app.shown(),FAR,'stays on screen while the list is retried');
  release();await app.settle();
  assert.equal(app.shown(),FAR);
  assert.equal(app.page.current(),`/?view=people&id=${FAR}`);
  assert.ok(!app.html().includes('Records unavailable'));
  assert.ok(app.button('Ana Diaz'),'the retried list is shown');
 }finally{app.close();}
});

test('applying an import reloads the list without replacing the person being worked on',async()=>{
 let hold=false,release;
 const app=await open('/?view=people',url=>hold&&url.startsWith('/crm/parties?')?new Promise(resolve=>{release=()=>resolve(directory(url));}):directory(url),'owner');
 try{
  app.button('Ben Ode').props.onClick();await app.settle();
  app.button('Import').props.onClick();await app.settle();
  const panel=()=>find(app.tree,node=>node.props?.onApplied);
  hold=true;panel().props.onApplied();panel().props.onClose();await app.settle();
  assert.equal(app.shown(),B,'stays on screen while the list reloads');
  release();await app.settle();
  assert.equal(app.shown(),B,'and is not swapped for the first row');
 }finally{app.close();}
});

test('a list that fails again still leaves the linked person selected',async()=>{
 const app=await open(`/?view=people&id=${FAR}`,url=>url.startsWith('/crm/parties?')?unavailable():directory(url));
 try{
  app.button('Try again').props.onClick();await app.settle();
  assert.equal(app.shown(),FAR);
  assert.equal(app.page.current(),`/?view=people&id=${FAR}`);
  assert.match(app.html(),/Records unavailable/);
 }finally{app.close();}
});

test('the merged notice goes away when another person is chosen',async()=>{
 const OLD='20000000-0000-4000-8000-00000000000c';
 const app=await open(`/?view=people&id=${OLD}`,url=>{
  if(url===`/crm/parties/${OLD}`)return{party:{...party(OLD,'Ana D'),status:'merged'}};
  if(url===`/crm/parties/${OLD}/sections`)return{party:{partyId:FAR,requestedPartyId:OLD,merged:true},sections:[]};
  return directory(url);
 });
 try{
  assert.match(app.html(),/\(merged\)/);
  app.button('Ben Ode').props.onClick();await app.settle();
  assert.equal(app.shown(),B);
  assert.doesNotMatch(app.html(),/You opened/);
 }finally{app.close();}
});

test('a link asks for the name to take focus; the first row and list clicks do not',async()=>{
 for(const id of [A,FAR]){
  const linked=await open(`/?view=people&id=${id}`,directory);
  try{
   assert.equal(element(linked).props.focusAfterCreate,true,id);
   element(linked).props.onCreationFocused();await linked.settle();
   assert.equal(element(linked).props.focusAfterCreate,false);
   linked.button('Ben Ode').props.onClick();await linked.settle();
   assert.equal(element(linked).props.focusAfterCreate,false);
  }finally{linked.close();}
 }
 const plain=await open('/?view=people',directory);
 try{assert.equal(element(plain).props.focusAfterCreate,false);}finally{plain.close();}
 const moved=await open(`/?view=people&id=${FAR}`,directory);
 try{
  moved.button('Ben Ode').props.onClick();await moved.settle();
  assert.equal(element(moved).props.focusAfterCreate,false,'choosing someone else drops the request');
 }finally{moved.close();}
});

test('Back and Forward to a link wait for the unsaved-changes prompt',async()=>{
 const app=await open(`/?view=people&id=${B}`,directory);
 try{
  app.page.window.history.pushState({},'','/?view=security');
  app.page.back();await app.settle();
  app.page.forward();await app.settle();
  const guard=find(app.tree,node=>node.props?.leaveGuard).props.leaveGuard;
  const asked=[];guard.current=move=>asked.push(move);
  const before=app.calls.length;
  app.page.back();await app.settle();
  assert.equal(asked.length,1);
  assert.equal(app.page.current(),'/?view=security','staying keeps the address and the screen');
  assert.equal(element(app),null);
  assert.equal(app.calls.length,before,'nothing is requested for the link yet');
  asked[0]();guard.current=null;await app.settle();
  assert.equal(app.page.current(),`/?view=people&id=${B}`);
  assert.equal(app.shown(),B);
 }finally{app.close();}
});

// Settings arrive after the workspace has opened the link, and the sidebar then takes the workspace's words.
test('new workspace words relabel the sidebar without reopening the link',async()=>{
 let terms=resolveTerms();
 const wording={'./wording.jsx':{useWording:()=>({organizationType:'charity',terms,apply(){}})}};
 for(const path of [`/?view=people&id=${FAR}`,'/?view=nowhere']){
  terms=resolveTerms();
  const app=await open(path,directory,'staff',wording);
  try{
   element(app)?.props.onCreationFocused();await app.settle();
   const calls=[...app.calls],address=app.page.current(),notice=app.html().match(/role="alert">[^<]*/g);
   terms=resolveTerms('charity',{person:{singular:'Fellow',plural:'Fellows'},organization:{singular:'Guild',plural:'Guilds'}});
   await app.settle();
   assert.match(app.html(),/Fellows &amp; guilds|Fellows &amp; Guilds/,path);
   assert.deepEqual(app.calls,calls,`${path}: no extra request`);
   assert.equal(app.page.current(),address,path);
   assert.equal(element(app)?.props.focusAfterCreate??false,false,`${path}: no new focus request`);
   assert.deepEqual(app.html().match(/role="alert">[^<]*/g),notice,`${path}: the notice is unchanged`);
  }finally{app.close();}
 }
});

test('new workspace words do not restart a linked record that is still loading',async()=>{
 let terms=resolveTerms(),release;
 const held=new Promise(resolve=>release=resolve);
 const app=await open(`/?view=people&id=${FAR}`,url=>url===`/crm/parties/${FAR}`?held:directory(url),'staff',
  {'./wording.jsx':{useWording:()=>({organizationType:'charity',terms,apply(){}})}});
 try{
  const requests=()=>app.calls.filter(url=>url===`/crm/parties/${FAR}`).length;
  const before=requests();assert.ok(before);
  terms=resolveTerms('charity',{person:{singular:'Fellow',plural:'Fellows'}});
  await app.settle();
  assert.equal(requests(),before,'the request in flight is left to finish');
  release({party:party(FAR,'Far Away')});await app.settle();
  assert.equal(app.shown(),FAR);
 }finally{app.close();}
});
