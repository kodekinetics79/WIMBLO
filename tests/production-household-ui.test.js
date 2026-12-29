import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import {renderToStaticMarkup} from 'react-dom/server';
import * as signInAgainModule from '../shared/signInAgain.js';
import * as moneyModule from '../src/production/fundraisingMoney.js';

const id=n=>'30000000-0000-4000-8000-00000000000'+n;
const [ana,omar,lina,homeId]=[id(1),id(2),id(3),id(9)];
const party={partyId:ana,partyType:'person',displayName:'Ana Haddad',status:'active',version:3};
const member=(partyId,displayName,extra={})=>({partyId,displayName,deceased:false,status:'active',joinedAt:'2026-12-20T12:00:00.000Z',...extra});
const home=(extra={})=>({householdId:homeId,name:'The Haddads',salutation:'Dear Ana and Omar',version:2,members:[member(ana,'Ana Haddad'),member(omar,'Omar Haddad')],...extra});
const totals={householdId:homeId,currency:'USD',giftCount:3,cashCents:12500,noncashCents:700,members:[{partyId:ana,giftCount:2,cashCents:12000,noncashCents:0},{partyId:omar,giftCount:1,cashCents:500,noncashCents:700}]};
const apiError=(status,message,code)=>Object.assign(new Error(message),{status,code});
const flush=async()=>{for(let i=0;i<4;i++)await new Promise(resolve=>setTimeout(resolve,0));};

function elements(node,match,found=[]){
 if(!node||typeof node!=='object')return found;
 if(typeof node.type==='function')return elements(node.type(node.props),match,found);
 if(match(node))found.push(node);
 for(const child of React.Children.toArray(node.props?.children))elements(child,match,found);
 return found;
}
const textOf=node=>typeof node==='string'||typeof node==='number'?String(node):Array.isArray(node)?node.map(textOf).join(''):textOf(node?.props?.children??'');

async function open(handler,props={}){
 const calls=[],opened=[];
 const client={async request(url,options={}){calls.push({url,...options});return handler(url,options);}};
 const all={client,party,writable:true,giving:true,onOpenParty:(value,record)=>opened.push([value,record]),...props};
 const slots=[],deps=[];let index,effects;
 const mock={...React,useState(initial){const i=index++;if(!(i in slots))slots[i]=typeof initial==='function'?initial():initial;
   return [slots[i],value=>{slots[i]=typeof value==='function'?value(slots[i]):value;}];},
  useRef(value){return slots[index++]??={current:value};},
  useEffect(fn,next){const i=index++;if(!deps[i]||!next||next.some((value,j)=>!Object.is(value,deps[i][j])))effects.push(()=>{deps[i]=next;fn();});}};
 const load=file=>{
  const code=transformSync(readFileSync(new URL('../src/production/'+file,import.meta.url),'utf8'),{loader:file.endsWith('x')?'jsx':'js',format:'cjs'}).code,module={exports:{}};
  new Function('require','exports','module',code)(dependency=>{
   if(dependency.endsWith('.css'))return {};
   if(dependency.endsWith('signInAgain.js'))return signInAgainModule;
   if(dependency.endsWith('fundraisingMoney.js'))return moneyModule;
   if(dependency.endsWith('loadFocus.js'))return load('loadFocus.js');
   assert.equal(dependency,'react');return mock;
  },module.exports,module);
  return module.exports;
 };
 const Component=load('Household.jsx').default;
 const render=()=>{index=0;effects=[];const tree=Component(all);effects.forEach(fn=>fn());return tree;};
 const html=()=>renderToStaticMarkup(render());
 const button=name=>elements(render(),node=>node.type==='button'&&(node.props['aria-label']??textOf(node))===name)[0];
 const press=async name=>{const found=button(name);assert.ok(found,name+' in '+html());found.props.onClick?.({currentTarget:{}});await flush();};
 const type=(name,value)=>{const input=elements(render(),node=>node.props?.name===name)[0];assert.ok(input,name);input.props.onChange({target:{name,value}});};
 const save=async()=>{await elements(render(),node=>node.type==='form')[0].props.onSubmit({preventDefault(){}});await flush();};
 render();await flush();
 return {calls,opened,html,button,press,type,save};
}
const reads=(household,extra={})=>url=>url.endsWith('/giving')?totals:url.endsWith('/household')?{partyId:ana,household,...extra}:{party:{partyId:url.split('/').at(-1)}};

test('members, joint greeting and totals, with the counting rule in words',async()=>{
 const h=await open(reads(home())),html=h.html();
 assert.deepEqual(h.calls.map(c=>c.url),['/crm/parties/'+ana+'/household','/fundraising/households/'+homeId+'/giving']);
 for(const words of ['The Haddads','Dear Ana and Omar','Omar Haddad','$125.00','$7.00','Each gift is counted once, for the person who gave it. Recognition credit is not counted.'])assert.ok(html.includes(words),words);
 await h.press('Open Omar Haddad');assert.deepEqual(h.opened,[[omar,{partyId:omar}]],'the workspace needs the whole record');
 assert.equal(h.button('Open Ana Haddad'),undefined,'this record is already open');
});

test('totals are not asked for without giving access, and say when setup is missing or they fail',async()=>{
 const without=await open(reads(home()),{giving:false});
 assert.equal(without.calls.length,1);assert.doesNotMatch(without.html(),/counted once/);
 const unset=await open(url=>url.endsWith('/giving')?{...totals,currency:null}:{partyId:ana,household:home()});
 assert.match(unset.html(),/Fundraising setup is not finished/);
 const failed=await open(url=>{if(url.endsWith('/giving'))throw apiError(500,'x');return {partyId:ana,household:home()};});
 assert.match(failed.html(),/role="alert"[^>]*>Household giving could not be loaded/);assert.match(failed.html(),/Omar Haddad/);
});

test('create: both texts are needed, the ID stays the same on a retry',async()=>{
 let tries=0;
 const h=await open((url,options)=>{
  if(options.method==='POST'){if(++tries===1)throw apiError(503,'x');return {household:home({version:1})};}
  return url.endsWith('/giving')?totals:{partyId:ana,household:tries>1?home({version:1}):null};
 });
 assert.match(h.html(),/not in a household/);
 await h.press('Create a household');await h.save();
 assert.match(h.html(),/aria-invalid="true"/);assert.equal(h.calls.length,1);
 h.type('name','The Haddads');h.type('salutation','Dear Ana and Omar');
 await h.save();assert.match(h.html(),/role="alert"/);assert.match(h.html(),/value="The Haddads"/,'the text stays');
 await h.save();
 const posts=h.calls.filter(c=>c.method==='POST');
 assert.equal(posts[0].url,'/crm/parties/'+ana+'/household');
 assert.deepEqual(posts[1].body,posts[0].body);assert.match(posts[0].body.householdId,/^[\da-f-]{36}$/);
 assert.match(h.html(),/role="status"[^>]*>Household created\./);
});

test('edit, add and remove send the version that was read',async()=>{
 const h=await open((url,options)=>options.method?{household:home({version:3})}:url.startsWith('/crm/parties?')?{parties:[member(lina,'Lina Haddad'),member(omar,'Omar Haddad')]}:reads(home())(url));
 await h.press('Edit name and greeting');h.type('name','Haddad family');await h.save();
 let sent=h.calls.find(c=>c.method==='PATCH');
 assert.equal(sent.url,'/crm/households/'+homeId);assert.deepEqual(sent.body,{name:'Haddad family',salutation:'Dear Ana and Omar',expectedVersion:2});
 await h.press('Add a person');h.type('search','Lin');await h.save();
 const search=h.calls.find(c=>c.url.startsWith('/crm/parties?'));
 assert.match(search.url,/search=Lin/);assert.match(search.url,/type=person/);assert.match(search.url,/excludeMerged=true/);
 assert.equal(h.button('Add Omar Haddad'),undefined,'already here');
 await h.press('Add Lina Haddad');
 sent=h.calls.filter(c=>c.method==='POST').at(-1);
 assert.equal(sent.url,'/crm/households/'+homeId+'/members');assert.deepEqual(sent.body,{partyId:lina,expectedVersion:2});
 await h.press('Remove Omar Haddad from the household');
 assert.match(h.html(),/Their gifts will no longer count/);
 await h.press('Yes, remove Omar Haddad');
 sent=h.calls.filter(c=>c.method==='POST').at(-1);
 assert.equal(sent.url,'/crm/households/'+homeId+'/members/'+omar+'/end');assert.deepEqual(sent.body,{expectedVersion:2});
});

test('a refusal is shown in its own words; a stale change offers Reload and keeps the text',async()=>{
 let error=apiError(409,'Lina is already in a household.','CONFLICT_REFUSED');
 const h=await open((url,options)=>{if(options.method)throw error;return reads(home())(url);});
 await h.press('Edit name and greeting');h.type('name','Mine');await h.save();
 assert.match(h.html(),/Lina is already in a household\./);
 error=apiError(409,'x','CONFLICT');await h.save();
 assert.match(h.html(),/Someone changed this household/);
 await h.press('Reload');assert.match(h.html(),/value="Mine"/);
});

test('a reader and a merged record get no buttons that change; a deceased member asks for a greeting check',async()=>{
 const changes=['Edit name and greeting','Add a person','Remove Omar Haddad from the household'];
 const reader=await open(reads(home({members:[member(ana,'Ana Haddad'),member(omar,'Omar Haddad',{deceased:true})]})),{writable:false});
 for(const name of changes)assert.equal(reader.button(name),undefined,name);
 assert.match(reader.html(),/Omar Haddad[^]*Deceased/);assert.match(reader.html(),/Check that the greeting is still right/);
 const merged=await open(reads(home(),{survivorPartyId:lina}));
 for(const name of changes)assert.equal(merged.button(name),undefined,name);
 await merged.press('Open the current record');assert.deepEqual(merged.opened,[[lina,{partyId:lina}]]);
 const empty=await open(reads(null),{writable:false});assert.equal(empty.button('Create a household'),undefined);
});

test('loading failure says so and can be tried again',async()=>{
 let broken=true;const h=await open(url=>{if(broken)throw apiError(500,'x');return reads(home())(url);});
 assert.match(h.html(),/role="alert"[^>]*>The household could not be loaded/);
 broken=false;await h.press('Try again');assert.match(h.html(),/The Haddads/);
});

test('create again after the household ended: a new ID, so the server does not refuse it',async()=>{
 let household=null;
 const h=await open((url,options)=>{
  if(options.method==='POST'){household=url.endsWith('/end')?null:home({version:1,members:[member(ana,'Ana Haddad')]});return {household};}
  return url.endsWith('/giving')?totals:{partyId:ana,household};
 });
 const create=async()=>{await h.press('Create a household');h.type('name','The Haddads');h.type('salutation','Dear Ana');await h.save();};
 await create();
 await h.press('Remove Ana Haddad from the household');await h.press('Yes, remove Ana Haddad');
 await create();
 const [first,again]=h.calls.filter(c=>c.method==='POST'&&c.url.endsWith('/household'));
 assert.notEqual(again.body.householdId,first.body.householdId);
});

test('cancelling a removal returns keyboard focus to the Remove button that had been replaced',async()=>{
 const h=await open(reads(home()));
 await h.press('Remove Omar Haddad from the household');
 await h.press('Cancel');
 assert.equal(h.button('Remove Omar Haddad from the household').props['data-remove'],omar);
 assert.match(readFileSync(new URL('../src/production/Household.jsx',import.meta.url),'utf8'),/\[data-remove="\$\{removing\.current\}"\]/);
});
