import * as taskDates from '../src/production/taskDateTime.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import React from 'react';
import {openForms} from './person-forms-test-support.js';
import {renderToStaticMarkup} from 'react-dom/server';
import * as money from '../src/production/fundraisingMoney.js';
import * as workspaceTime from '../src/production/workspaceTime.js';

const PERSON='20000000-0000-4000-8000-00000000000a',OTHER='20000000-0000-4000-8000-00000000000b';
const flush=()=>new Promise(resolve=>setTimeout(resolve,0));
const find=(node,predicate)=>{if(!node||typeof node!=='object')return null;if(predicate(node))return node;for(const child of React.Children.toArray(node.props?.children)){const match=find(child,predicate);if(match)return match;}return null;};
const all=(node,predicate,out=[])=>{if(node&&typeof node==='object'){if(predicate(node))out.push(node);for(const child of React.Children.toArray(node.props?.children))all(child,predicate,out);}return out;};
const text=node=>renderToStaticMarkup(node).replace(/<[^>]+>/g,' ').replace(/&#x27;/g,"'").replace(/\s+/g,' ').trim();
const button=(tree,name)=>find(tree,node=>node.type==='button'&&text(node).startsWith(name));

function mount(name){
 let index=0,state=[],queued=[];
 const changed=(old,deps)=>!old||!deps||old.deps.some((item,i)=>!Object.is(item,deps[i]));
 const mock={...React,
  useState(initial){const i=index++;if(!(i in state))state[i]=typeof initial==='function'?initial():initial;return[state[i],value=>state[i]=typeof value==='function'?value(state[i]):value];},
  useRef(initial){const i=index++;return state[i]??=({current:initial});},
  useEffect(fn,deps){const i=index++;if(changed(state[i],deps)){const old=state[i];state[i]={deps:deps||[],cleanup:null};queued.push(()=>{old?.cleanup?.();state[i].cleanup=fn()||null;});}}};
 const module={exports:{}},code=transformSync(readFileSync(new URL('../src/production/PersonSection.jsx',import.meta.url),'utf8'),{loader:'jsx',format:'cjs'}).code;
 new Function('require','module','exports',code)(id=>id==='react'?mock:id==='./fundraisingMoney.js'?money:id==='./workspaceTime.js'?workspaceTime:{},module,module.exports);
 const component=module.exports[name];
 return props=>{index=0;queued=[];const tree=component(props);for(const run of queued)run();return tree;};
}
const settle=async(render,props)=>{for(let pass=0;pass<3;pass++){render(props);await flush();}return render(props);};

const rows=(limit)=>({items:Array.from({length:limit},(_,i)=>({id:`m${i}`,label:`Membership ${i+1}`}))});
function section(respond,changes={}){
 const calls=[],notices=[],lost=[];
 const load=async(limit,options)=>{calls.push({limit,signal:options.signal,partyId:options.partyId});return respond(limit,options);};
 const block={id:'memberships',title:'Memberships',noun:'memberships',info:'Membership',load:(client,partyId,limit,signal)=>load(limit,{signal,partyId}),
  rows:data=>data.items,more:(data,limit)=>data.items.length===limit,key:item=>item.id,row:item=>item.label};
 const props={block,state:'available',client:{},partyId:PERSON,announce:value=>notices.push(value),onLostAccess:()=>lost.push(true),...changes};
 return{render:mount('PersonSection'),props,calls,notices,lost};
}

test('a section shows loading, then five rows; Show more asks for 25, announces the difference and focuses the first new row',async()=>{
 const s=section(limit=>rows(limit===5?5:8));
 const first=s.render(s.props);
 assert.equal(first.type,'section');
 assert.equal(first.props['aria-busy'],true);
 assert.match(text(first),/Loading memberships/);
 let tree=await settle(s.render,s.props);
 assert.equal(s.calls[0].limit,5);
 assert.equal(all(tree,node=>node.type==='li').length,5);
 assert.equal(find(tree,node=>node.type==='h3').props.children,'Memberships');
 const focused=[];find(tree,node=>node.type==='ul').props.ref.current={children:Array.from({length:8},(_,i)=>({focus:()=>focused.push(i)}))};
 button(tree,'Show more').props.onClick();
 tree=await settle(s.render,s.props);
 assert.equal(s.calls[1].limit,25);
 assert.equal(all(tree,node=>node.type==='li').length,8);
 assert.deepEqual(focused,[5]);
 assert.deepEqual(s.notices,['3 more memberships shown']);
 assert.equal(button(tree,'Show more'),null);
});

test('empty, unavailable and failed states are stated in words; an unavailable section asks for nothing',async()=>{
 const empty=section(()=>({items:[]}));
 assert.match(text(await settle(empty.render,empty.props)),/No memberships recorded\./);
 const paused=section(()=>rows(5),{state:'unavailable'});
 const pausedText=text(await settle(paused.render,paused.props));
 assert.match(pausedText,/Membership information is unavailable while the module is paused\./);
 assert.doesNotMatch(pausedText,/No memberships|\d/);
 assert.equal(paused.calls.length,0);
 let fail=true;
 const failed=section(()=>{if(fail)throw Object.assign(new Error('boom'),{status:500});return rows(1);});
 let tree=await settle(failed.render,failed.props);
 assert.match(text(tree),/Could not load memberships\./);
 fail=false;button(tree,'Try again').props.onClick();
 tree=await settle(failed.render,failed.props);
 assert.equal(all(tree,node=>node.type==='li').length,1);
});

test('access lost clears the rows and reloads the section list; a module paused mid-visit says so',async()=>{
 let refusal=null;
 const s=section(()=>{if(refusal)throw Object.assign(new Error('Refused'),refusal);return rows(5);});
 let tree=await settle(s.render,s.props);
 refusal={status:403,code:'REQUEST_REFUSED'};button(tree,'Show more').props.onClick();
 tree=await settle(s.render,s.props);
 assert.equal(tree,null);
 assert.equal(s.lost.length,1);
 const paused=section(()=>{throw Object.assign(new Error('Capability is unavailable'),{status:403,code:'MODULE_UNAVAILABLE'});});
 assert.match(text(await settle(paused.render,paused.props)),/unavailable while the module is paused/);
 assert.equal(paused.lost.length,0);
});

test('a late answer for the previous person is aborted and ignored',async()=>{
 let release;
 const s=section((limit,{partyId})=>partyId===PERSON?new Promise(resolve=>{release=resolve;}):{items:[{id:'b',label:'Belongs to the second person'}]});
 s.render(s.props);
 const next={...s.props,partyId:OTHER};
 let tree=await settle(s.render,next);
 assert.equal(s.calls[0].signal.aborted,true);
 release({items:[{id:'a',label:'Belongs to the first person'}]});
 tree=await settle(s.render,next);
 assert.match(text(tree),/second person/);
 assert.doesNotMatch(text(tree),/first person/);
});

async function page(sections,extra={}){
 const calls=[],listed=[];
 const client={request:async url=>{calls.push(url);return{party:{partyId:PERSON,requestedPartyId:PERSON,merged:false},sections};}};
 const render=mount('default'),props={client,partyId:PERSON,onSections:value=>listed.push(value),...extra};
 const tree=await settle(render,props);
 const blocks=all(tree,node=>typeof node.type==='function'&&node.props.block);
 return{tree,calls,listed,blocks,ids:blocks.map(node=>node.props.block.id),states:blocks.map(node=>node.props.state)};
}
const list=items=>items.map(([key,state='available'])=>({key,state}));

test('the page asks once which sections exist and builds only those, with a labelled jump list',async()=>{
 const viewer=await page(list([['overview'],['timeline'],['sales'],['giving'],['grants'],['events']]));
 assert.deepEqual(viewer.calls,[`/crm/parties/${PERSON}/sections`]);
 assert.deepEqual(viewer.ids,['timeline','gifts','pledges','receipts','grants']);
 const nav=find(viewer.tree,node=>node.type==='nav');
 assert.equal(nav.props['aria-label'],'Jump to');
 assert.deepEqual(all(nav,node=>node.type==='button').map(node=>node.props.children),['Timeline','Gifts','Pledges','Receipts','Grants']);
 assert.equal(all(viewer.tree,node=>node.props?.role==='status').length,1);
 assert.equal(viewer.listed[0].length,6);
});

test('a paused module is one unavailable section with no figures; sections without a list yet appear only when paused',async()=>{
 const staff=await page(list([['overview'],['timeline'],['giving','unavailable'],['memberships','unavailable'],['marketing'],['events','unavailable']]));
 assert.deepEqual(staff.ids,['timeline','giving','events','memberships']);
 assert.deepEqual(staff.states,['available','unavailable','unavailable','unavailable']);
});

test('each list asks the existing endpoint for this person only, and money shows its currency',async()=>{
 const built=await page(list([['timeline'],['giving'],['grants']]));
 const urls=[],client={request:async url=>{urls.push(url);return{};}};
 for(const node of built.blocks)await node.props.block.load(client,PERSON,5,new AbortController().signal);
 assert.deepEqual(urls,[`/crm/subjects/${PERSON}/timeline?limit=5`,`/fundraising/gifts?partyId=${PERSON}&limit=5`,`/fundraising/pledges?partyId=${PERSON}&limit=5`,`/fundraising/receipts?partyId=${PERSON}&limit=5`,`/grants?funderPartyId=${PERSON}&limit=5`]);
 const line=(id,item)=>built.blocks.find(node=>node.props.block.id===id).props.block.row(item,'en-US');
 assert.match(line('gifts',{giftDate:'2026-03-03',amountCents:12000,currency:'USD',status:'posted'}),/Gift, \$120\.00, 2026-03-03, posted/);
 assert.match(line('grants',{name:'Arts fund',requestedCents:500000,currency:'EUR',stage:'submitted'}),/Arts fund, €5,000\.00 requested, submitted/);
});

// A row exactly as the timeline endpoint returns it (crmRepository listTimeline).
const entry=(kind,n)=>({kind,id:`${kind}-${n}`,version:1,occurredAt:`2026-12-0${n}T10:00:00.000Z`,summary:`${kind} ${n}`});

test('timeline rows of one kind have their own keys, which stay when another row is added above them',async()=>{
 const {blocks}=await page(list([['timeline']]));
 let items=[entry('activity',3),entry('note',1),entry('activity',2),entry('activity',1)];
 const render=mount('PersonSection'),props={block:blocks[0].props.block,state:'available',client:{request:async()=>({items})},partyId:PERSON,revision:0,announce(){},onLostAccess(){}};
 const keys=tree=>all(tree,node=>node.type==='li').map(node=>node.key);
 const before=keys(await settle(render,props));
 assert.equal(new Set(before).size,4);
 items=[entry('activity',4),...items];
 const after=keys(await settle(render,{...props,revision:1}));
 assert.equal(new Set(after).size,5);
 assert.deepEqual(after.slice(1),before);
});

test('a failed Show more keeps its button, so focus has somewhere to stay, and a retry can use it',async()=>{
 let fail=true;
 const s=section(limit=>{if(limit===25&&fail)throw Object.assign(new Error('boom'),{status:503});return rows(limit===5?5:8);});
 let tree=await settle(s.render,s.props);
 button(tree,'Show more').props.onClick();
 assert.ok(button(s.render(s.props),'Show more'),'the button stays while the longer list loads');
 tree=await settle(s.render,s.props);
 assert.match(text(tree),/Could not load memberships/);
 assert.ok(button(tree,'Show more'),'the button stays after the failure');
 fail=false;button(tree,'Show more').props.onClick();
 tree=await settle(s.render,s.props);
 assert.equal(all(tree,node=>node.type==='li').length,8);
 assert.equal(button(tree,'Show more'),null);
});

test('a save after a failed Show more reloads the rows without moving focus',async()=>{
 let fail=true;
 const s=section(limit=>{if(limit===25&&fail)throw Object.assign(new Error('boom'),{status:503});return rows(limit===5?5:8);});
 let tree=await settle(s.render,s.props);
 const focused=[];find(tree,node=>node.type==='ul').props.ref.current={children:Array.from({length:8},(_,i)=>({focus:()=>focused.push(i)}))};
 button(tree,'Show more').props.onClick();await settle(s.render,s.props);
 fail=false;tree=await settle(s.render,{...s.props,revision:1});
 assert.equal(all(tree,node=>node.type==='li').length,8);
 assert.deepEqual(focused,[]);
});

test('rows that arrive after the user has moved elsewhere are announced without taking focus back',async()=>{
 const prior=globalThis.document,body={},elsewhere={};
 globalThis.document={body,activeElement:body};
 try{
  const s=section(limit=>rows(limit===5?5:8));
  let tree=await settle(s.render,s.props);
  const focused=[];
  find(tree,node=>node.type==='ul').props.ref.current={children:Array.from({length:8},(_,i)=>({focus:()=>focused.push(i)}))};
  find(tree,node=>node.type==='section').props.ref.current={contains:node=>node!==elsewhere};
  button(tree,'Show more').props.onClick();
  globalThis.document.activeElement=elsewhere;
  await settle(s.render,s.props);
  assert.deepEqual(focused,[]);
  assert.deepEqual(s.notices,['3 more memberships shown']);
 }finally{globalThis.document=prior;}
});

test('a section list that cannot be read is reported as naming nothing paused',async()=>{
 const listed=[],render=mount('default'),props={client:{request:async()=>{throw Object.assign(new Error('boom'),{status:503});}},partyId:PERSON,onSections:value=>listed.push(value)};
 await settle(render,props);
 assert.deepEqual(listed,[[]]);
});

const ME='30000000-0000-4000-8000-000000000001';
const Sections=()=>null,Panel=()=>null;
function relationshipPage(changes={}){
 let index=0,state=[],queued=[];
 const changed=(old,deps)=>!old||!deps||old.deps.some((item,i)=>!Object.is(item,deps[i]));
 const mock={...React,
  useState(initial){const i=index++;if(!(i in state))state[i]=typeof initial==='function'?initial():initial;return[state[i],value=>state[i]=typeof value==='function'?value(state[i]):value];},
  useRef(initial){const i=index++;return state[i]??=({current:initial});},
  useEffect(fn,deps){const i=index++;if(changed(state[i],deps)){const old=state[i];state[i]={deps:deps||[],cleanup:null};queued.push(()=>{old?.cleanup?.();state[i].cleanup=fn()||null;});}}};
 const module={exports:{}},code=transformSync(readFileSync(new URL('../src/production/RelationshipWorkspace.jsx',import.meta.url),'utf8'),{loader:'jsx',format:'cjs'}).code;
 const require=id=>id==='react'?mock:id==='./taskDateTime.js'?taskDates:{__esModule:true,default:id==='./PersonSection.jsx'?Sections:id==='./DonorGivingPanel.jsx'?Panel:()=>null};
 new Function('require','module','exports',code)(require,module,module.exports);
 const party={partyId:PERSON,partyType:'person',displayName:'Ana Diaz',status:'active',version:1};
 const props={client:{request:async()=>({})},party,writable:true,initialRecord:party,initialContacts:[],initialSubject:{subjectId:PERSON,subjectType:'party',ownerIdentityId:ME,version:1},
  initialMembers:[{identityId:ME,displayName:'Staff User',role:'staff'}],signedInIdentityId:ME,fundraising:{readable:true},...changes};
 let tree;
 const render=extra=>{Object.assign(props,extra);index=0;queued=[];tree=module.exports.default(props);for(const run of queued)run();return tree;};
 render();
 return{render,props,get tree(){return tree;},sections:()=>find(tree,node=>node.type===Sections),panel:()=>find(tree,node=>node.type===Panel)};
}

test('giving figures wait for the section list: hidden when paused, shown when available or the list fails',()=>{
 for(const [listed,shown] of [[[{key:'giving',state:'unavailable'}],false],[[{key:'giving',state:'available'}],true],[[],true]]){
  const app=relationshipPage();
  assert.equal(app.panel(),null,'nothing is requested before the list arrives');
  app.sections().props.onSections(listed);app.render();
  assert.equal(Boolean(app.panel()),shown,JSON.stringify(listed));
 }
 assert.ok(relationshipPage({client:{synthetic:true,request:async()=>({})}}).panel(),'the synthetic preview has no section list');
});

test('one save reloads each list once, and the sections get the workspace locale',async()=>{
 const app=relationshipPage({locale:'de-DE'});
 assert.equal(app.sections().props.locale,'de-DE');
 const seen=[app.sections().props.revision];
 const note=()=>{const value=app.sections().props.revision;if(value!==seen.at(-1))seen.push(value);};
 for(let save=0;save<2;save++){
  openForms(app.tree,'activity');app.render();
  const pending=find(app.tree,node=>node.type==='form'&&node.props['aria-label']==='Record activity').props.onSubmit({preventDefault(){}});
  app.render();note();
  await pending;app.render();note();
 }
 assert.equal(seen.length,3,`one change per save, got ${JSON.stringify(seen)}`);
});

test('the name takes focus when asked, unless the user has already moved somewhere else',()=>{
 const prior=globalThis.document,body={},main={id:'production-main'},input={};
 try{
  for(const [active,focuses] of [[body,1],[null,1],[main,1],[input,0]]){
   globalThis.document={body,activeElement:active};
   const app=relationshipPage(),taken=[],consumed=[];
   const heading=find(app.tree,node=>node.type==='h2');
   heading.ref.current={focus:()=>taken.push(true)};
   app.render({focusAfterCreate:true,onCreationFocused:()=>consumed.push(true)});
   assert.equal(taken.length,focuses);
   assert.ok(consumed.length,'the request is used up either way');
  }
 }finally{globalThis.document=prior;}
});
