import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {eventAccess} from '../src/production/EventsApi.js';
import {createEventGiftsApi} from '../src/production/EventGiftsApi.js';
import {declined,saysNotSent,saysStillUnconfirmed} from './declined-support.js';

const bundles=new Map();
function load(source,react){
 if(!bundles.has(source))bundles.set(source,buildSync({entryPoints:[fileURLToPath(new URL('../src/production/'+source+'.jsx',import.meta.url))],
  write:false,platform:'node',bundle:true,format:'cjs',loader:{'.css':'empty'},external:['react']}).outputFiles[0].text);
 const module={exports:{}};
 new Function('require','module','exports',bundles.get(source))(id=>{assert.equal(id,'react');return react;},module,module.exports);
 return module.exports;
}
const tick=()=>new Promise(done=>setImmediate(done));
function find(node,predicate){
 if(!React.isValidElement(node))return;
 if(predicate(node))return node;
 for(const child of React.Children.toArray(node.props.children)){const hit=find(child,predicate);if(hit)return hit;}
}
const text=node=>typeof node==='string'||typeof node==='number'?String(node):Array.isArray(node)?node.map(text).join(''):
 React.isValidElement(node)?text(node.props.children):'';
function screen(name,props,reply){
 const state=[],effects=[],calls=[];
 let i=0,queued=[];
 const react={...React,
  useState(v){const k=i++;if(!(k in state))state[k]=typeof v==='function'?v():v;return [state[k],n=>state[k]=typeof n==='function'?n(state[k]):n];},
  useRef(v){return state[i++]??={current:v};},useContext:context=>context._currentValue,
  useEffect(fn,deps){queued.push({fn,deps});}};
 const Component=load('EventGifts',react)[name];
 const client={request:async(path,options={})=>{calls.push({path,...options});return reply(path,options,calls);}};
 const tree=()=>{i=0;queued=[];return Component({client,...props});};
 function effectsRun(){
  tree();
  queued.forEach(({fn,deps},n)=>{
   const last=effects[n];
   if(last&&deps&&last.length===deps.length&&deps.every((value,at)=>Object.is(value,last[at])))return;
   effects[n]=deps;fn();
  });
 }
 async function settle(){for(let n=0;n<4;n++){await tick();effectsRun();}}
 const element=(predicate,what)=>{const node=find(tree(),predicate);assert.ok(node,what);return node;};
 return {calls,tree,settle,
  async mount(){effectsRun();await settle();},
  html:()=>renderToStaticMarkup(tree()),
  async click(label){const node=element(n=>n.type==='button'&&text(n)===label,'button "'+label+'"');assert.ok(!node.props.disabled,label);
   node.props.onClick({preventDefault(){}});await settle();},
  async type(field,value){element(n=>n.props.name===field,'field '+field).props.onChange({target:{name:field,value}});await settle();},
  async choose(value){element(n=>n.props.type==='radio'&&n.props.value===value,'radio').props.onChange({target:{value}});await settle();},
  async submit(){await element(n=>n.type==='form','a form').props.onSubmit({preventDefault(){}});await settle();}};
}
const fail=(status,code='REQUEST_REFUSED',message='private diagnostic')=>{throw Object.assign(new Error(message),{status,code});};

const event={eventId:randomUUID(),name:'Spring dinner',status:'open'};
const owner=eventAccess({membership:{role:'owner'}},false),staff=eventAccess({membership:{role:'staff'}},false);
const gift=(changes={})=>({giftId:randomUUID(),giftVersion:1,linkVersion:1,personPartyId:randomUUID(),displayName:'Ada Giver',giftType:'cash',
 giftDate:'2025-07-01',amountCents:10000,currency:'USD',status:'posted',counted:true,...changes});
const cash=gift(),kind=gift({giftType:'in_kind',amountCents:2505,displayName:'Bea Giver'}),
 refunded=gift({status:'refunded',counted:false}),recast=gift({giftType:'sponsorship',counted:false});
const listed={totals:[{currency:'USD',cashCents:10000,inKindCents:2505,count:2}],gifts:[cash,kind,refunded,recast],page:1,hasMore:false};
const sponsorships={currency:'USD',sponsorships:[{sponsorshipId:randomUUID(),partyId:randomUUID(),displayName:'Sponsor',title:'Stage',organizationActive:true,
 version:1,amountCents:90000,receivedCents:70000,reservedCents:0,balanceCents:20000,benefits:[{name:'Signage',completed:false}],
 links:[{giftId:randomUUID(),giftVersion:1,status:'posted',linked:true,giftDate:'2025-07-01',amountCents:70000}]}]};
const ticketTypes=[{ticketTypeId:'t',priceMinor:2000,currency:'USD',currencyScale:2}];
const registrations=[{ticketTypeId:'t',dueMinor:2000},{ticketTypeId:'t',dueMinor:1500},{ticketTypeId:'t',dueMinor:0}];
const detail={event,ticketTypes,registrations};
const reads=(gifts=listed)=>path=>path.includes('/sponsorships')?sponsorships:gifts;
const panel=(access=owner,reply=reads())=>screen('EventGifts',{detail,access},reply);

test('ticket charges, sponsorship and gifts have their own headings and are never added together',async()=>{
 const h=panel();await h.mount();
 const shown=h.html();
 for(const heading of ['Gifts for this event','Ticket charges','Sponsorship received','Gifts'])assert.match(shown,new RegExp('>'+heading+'</h'));
 assert.match(shown,/USD 35\.00/);assert.match(shown,/USD 700\.00/);assert.match(shown,/USD 100\.00/);
 assert.match(shown,/In-kind value, not cash<\/dt><dd>USD 25\.05/);
 for(const sum of ['125.05','735.00','800.00','835.00'])assert.ok(!shown.includes(sum),sum);
 assert.match(shown,/Not counted: refunded/);assert.match(shown,/Not counted: now a sponsorship/);
 assert.equal((shown.match(/>Unlink gift</g)||[]).length,4);assert.match(shown,/>Link gift</);
});

test('staff read the gifts and get no link controls; loading, empty and failed reads say so',async()=>{
 const h=panel(staff);
 assert.match(h.html(),/role="status">Loading gifts/);
 await h.mount();
 assert.match(h.html(),/Ada Giver/);assert.doesNotMatch(h.html(),/>(Link|Unlink) gift</);
 const none=panel(owner,path=>path.includes('/sponsorships')?{currency:'USD',sponsorships:[]}:{totals:[],gifts:[],page:1,hasMore:false});
 await none.mount();assert.match(none.html(),/No gifts linked to this event\./);assert.match(none.html(),/No sponsorship received\./);
 const broken=panel(owner,()=>fail(503));await broken.mount();
 assert.match(broken.html(),/role="alert"[^>]*>Could not load the gifts for this event\./);assert.doesNotMatch(broken.html(),/private/);
});

const giftDialog=(props,reply)=>{
 const seen={saved:[],closed:[],refused:[]};
 const h=screen('GiftDialog',{event,onSaved:(...a)=>seen.saved.push(a),onClose:a=>seen.closed.push(a),onRefused:a=>seen.refused.push(a),...props},reply);
 return {h,seen};
};
const partyId=randomUUID(),offered={giftId:randomUUID(),version:3,giftType:'cash',giftDate:'2025-07-01',amountCents:500,currency:'USD'};
const answers=save=>(path,options)=>path.startsWith('/crm/parties')?{parties:[{partyId,displayName:'Ada Giver',partyType:'person',status:'active'}]}:
 options.method==='POST'?save(options.body):{gifts:[offered],nextOffset:null};

test('a gift is chosen by person and linked, and an unconfirmed save is retried with the same request',async()=>{
 let tries=0;
 const {h,seen}=giftDialog({action:'link'},answers(body=>++tries===1?fail(503):
  {requestId:body.requestId,eventId:event.eventId,giftId:body.giftId,version:1,linked:true,replayed:false}));
 await h.mount();
 await h.type('search','Ada');await h.click('Search');await h.click('Ada GiverRecord ID '+partyId);
 assert.ok(h.calls.at(-1).path.endsWith(`/events/${event.eventId}/gifts/eligible?partyId=${partyId}&offset=0`));
 await h.choose(offered.giftId);await h.submit();
 assert.match(h.html(),/Save unconfirmed/);
 await h.submit();
 const posts=h.calls.filter(c=>c.method==='POST');
 assert.equal(posts[0].path,`/events/${event.eventId}/gifts`);
 assert.deepEqual(posts[0].body,{requestId:posts[0].body.requestId,giftId:offered.giftId,giftVersion:3});
 assert.deepEqual(posts[1].body,posts[0].body);
 assert.equal(seen.saved.length,1);
});

test('unlinking needs a reason, and a refusal is shown in the server\'s words',async()=>{
 const refusal='This gift changed. Refresh and check it before trying again.';
 const {h,seen}=giftDialog({action:'unlink',gift:cash},()=>fail(409,'CONFLICT_REFUSED',refusal));
 await h.mount();
 await h.submit();assert.match(h.html(),/Enter 3 to 500 characters/);assert.equal(h.calls.length,0);
 await h.type('reason','Wrong event');await h.submit();
 assert.equal(h.calls[0].path,`/events/${event.eventId}/gifts/${cash.giftId}/unlink`);
 assert.deepEqual(h.calls[0].body,{requestId:h.calls[0].body.requestId,expectedVersion:1,reason:'Wrong event'});
 assert.ok(h.html().includes(refusal));assert.equal(seen.saved.length,0);
 await h.click('Cancel');assert.deepEqual(seen.closed,[null]);
});

test('a lost sign-in or access clears the dialog, and replies that do not match are refused',async()=>{
 const {h,seen}=giftDialog({action:'unlink',gift:cash},()=>fail(403));
 await h.mount();await h.type('reason','Wrong event');await h.submit();assert.deepEqual(seen.refused,[403]);
 const api=reply=>createEventGiftsApi({request:async()=>reply});
 await assert.rejects(api({...listed,totals:[{currency:'USD',cashCents:1.5,inKindCents:0,count:1}]}).list(event));
 await assert.rejects(api({...listed,gifts:[gift({amountCents:-1})]}).list(event));
 await assert.rejects(api({gifts:[offered],nextOffset:1}).eligible(event,partyId,0));
 await assert.rejects(api({requestId:'other',linked:true}).save({path:'/x',body:{requestId:'mine'},giftId:offered.giftId,linked:true}));
});

test('the event screen shows the section only when Fundraising is on and the person can work in Events',()=>{
 const shown=(access,fundraisingEnabled)=>renderToStaticMarkup(React.createElement(load('EventsWorkspace',React).EventDetail,
  {detail:{...detail,event:{...event,location:'Hall',startsAt:'2026-10-10T12:00:00.000Z',endsAt:'2026-10-10T13:00:00.000Z',checkedInCount:0},
   history:[],registrations:[]},access,fundraisingEnabled,payments:{codes:{}}}));
 assert.match(shown(owner,true),/Gifts for this event/);assert.match(shown(staff,true),/Gifts for this event/);
 assert.doesNotMatch(shown(owner,false),/Gifts for this event/);
 assert.doesNotMatch(shown(eventAccess({membership:{role:'viewer'}},false),true),/Gifts for this event/);
});

test('a saved sponsorship change reloads the section without remounting it',async()=>{
 const state=[];let i=0;
 const react={...React,useState(v){const k=i++;if(!(k in state))state[k]=v;return [state[k],n=>state[k]=typeof n==='function'?n(state[k]):n];}};
 const {EventDetail}=load('EventsWorkspace',react);
 const tree=()=>{i=0;return EventDetail({detail:{...detail,event:{...event,history:[]},history:[],registrations:[]},access:owner,fundraisingEnabled:true,payments:{codes:{}}});};
 const part=name=>{const node=find(tree(),n=>n.type?.name===name);assert.ok(node,name);return node;};
 const before=part('EventGifts');
 part('EventSponsorships').props.onChanged();
 const after=part('EventGifts');
 assert.notEqual(after.props.changes,before.props.changes);assert.equal(after.key,before.key);
 const props={detail,access:owner,changes:0};let sponsored=sponsorships;
 const h=screen('EventGifts',props,path=>path.includes('/sponsorships')?sponsored:listed);
 await h.mount();assert.match(h.html(),/USD 700\.00/);
 await h.click('Link gift');
 sponsored={currency:'USD',sponsorships:[]};props.changes=1;await h.settle();
 assert.match(h.html(),/No sponsorship received\./);
 assert.ok(find(h.tree(),n=>n.type?.name==='GiftDialog'),'an open save stays mounted');
});

test('the event screen gives each section its own key, so a re-render never leaves a second copy',()=>{
 // Repeated sibling keys made React keep stale Sponsorships panels, one with its dialog still open.
 const react={...React,useState:value=>[value,()=>{}]};
 const {EventDetail}=load('EventsWorkspace',react);
 const tree=EventDetail({detail:{...detail,event:{...event,checkedInCount:1},history:[],registrations:[]},access:owner,fundraisingEnabled:true,payments:{codes:{}}});
 const keys=[tree.props.children].flat().filter(node=>node?.key!=null).map(node=>node.key);
 assert.equal(keys.length,4);
 assert.deepEqual(keys,[...new Set(keys)]);
});

test('people and gifts that look alike are told apart by ID, and a full search says there may be more',async()=>{
 const parties=Array.from({length:8},()=>({partyId:randomUUID(),displayName:'Ada Giver'}));
 const {h}=giftDialog({action:'link'},(path,options)=>path.startsWith('/crm/parties')?{parties}:
  options.method==='POST'?fail(503):{gifts:[offered],nextOffset:null});
 await h.mount();await h.type('search','Ada');await h.click('Search');
 for(const row of parties)assert.ok(h.html().includes('Record ID <code>'+row.partyId),'record ID');
 assert.match(h.html(),/Only the first 8 are shown\. Refine the name\./);
 await h.click('Ada GiverRecord ID '+parties[1].partyId);
 assert.ok(h.html().includes(parties[1].partyId));assert.ok(h.html().includes('Gift ID <code>'+offered.giftId));
 await h.choose(offered.giftId);await h.submit();
 const shown=h.html();
 assert.match(shown,/Retry save/);assert.ok(shown.includes('Record ID <code>'+parties[1].partyId));assert.ok(shown.includes('Gift ID <code>'+offered.giftId));
 const undo=giftDialog({action:'unlink',gift:cash},()=>fail(503));await undo.h.mount();
 assert.ok(undo.h.html().includes('Record ID <code>'+cash.personPartyId));assert.ok(undo.h.html().includes('Gift ID <code>'+cash.giftId));
 const few=giftDialog({action:'link'},answers(()=>fail(503)));await few.h.mount();
 await few.h.type('search','Ada');await few.h.click('Search');assert.doesNotMatch(few.h.html(),/first 8/);
});

test('a failed sponsorship read says so under its own heading and keeps the gifts',async()=>{
 const h=panel(owner,path=>path.includes('/sponsorships')?fail(503):listed);await h.mount();
 assert.match(h.html(),/Sponsorship received<\/h4><p[^>]*>Sponsorship could not be loaded\./);
 assert.match(h.html(),/Ada Giver/);assert.match(h.html(),/>Link gift</);
 assert.doesNotMatch(h.html(),/No sponsorship received|Could not load|private/);
});

test('a later page that became empty goes back a page, and the totals say they include future-dated gifts',async()=>{
 let emptied=false;
 const h=panel(owner,path=>path.includes('/sponsorships')?sponsorships:!path.endsWith('page=2')?{...listed,hasMore:!emptied}:
  emptied?{...listed,gifts:[],page:2}:{...listed,page:2});
 await h.mount();assert.match(h.html(),/Totals include future-dated gifts\./);
 await h.click('More gifts');
 emptied=true;await h.click('Refresh gifts');
 assert.match(h.calls.filter(c=>!c.path.includes('/sponsorships')).at(-1).path,/page=1$/);
 assert.match(h.html(),/Ada Giver/);assert.doesNotMatch(h.html(),/No gifts linked/);
});

test('a gift link not sent because confirmation was cancelled is not called unconfirmed until it is a retry',async()=>{
 const choose=async h=>{await h.mount();await h.type('search','Ada');await h.click('Search');await h.click('Ada GiverRecord ID '+partyId);
  await h.choose(offered.giftId);await h.submit();};
 const {h}=giftDialog({action:'link'},answers(declined));await choose(h);saysNotSent(h.html());
 let tries=0;
 const lost=giftDialog({action:'link'},answers(()=>++tries===1?fail(503):declined()));
 await choose(lost.h);await lost.h.submit();saysStillUnconfirmed(lost.h.html());assert.match(lost.h.html(),/Retry save/);
});
