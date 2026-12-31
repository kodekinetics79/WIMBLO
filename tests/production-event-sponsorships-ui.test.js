import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createSponsorApi,sponsorCommand,verifySponsorSave} from '../src/production/EventSponsorApi.js';
import {declined,saysNotSent,saysStillUnconfirmed} from './declined-support.js';

function component(react=React,source='EventSponsorships'){
 const entry=fileURLToPath(new URL('../src/production/'+source+'.jsx',import.meta.url));
 const result=buildSync({entryPoints:[entry],write:false,platform:'node',bundle:true,format:'cjs',loader:{'.css':'empty'},external:['react']});
 const module={exports:{}};
 new Function('require','module','exports',result.outputFiles[0].text)(id=>{assert.equal(id,'react');return react===React?react:{...react,useContext:context=>context._currentValue};},module,module.exports);
 return module.exports;
}
const eventId=randomUUID(),partyId=randomUUID(),sponsorshipId=randomUUID(),giftId=randomUUID();
const event={eventId,status:'open',name:'Housing forum'},currency='USD',access={write:true,admin:true};
const org={partyId,displayName:'North Foundation'};
const fields={org,title:'Trail partner',amount:'2000.75',benefits:['Logo on program','Speaking slot']};
const sponsor={sponsorshipId,...org,organizationActive:true,title:fields.title,amountCents:200075,receivedCents:0,reservedCents:0,balanceCents:200075,
 version:1,benefits:fields.benefits.map(name=>({name,completed:false})),links:[]};
const gift={giftId,amountCents:50025,giftDate:'2026-01-10',version:3};
const link={giftId,amountCents:gift.amountCents,giftDate:gift.giftDate,giftVersion:3,status:'posted',linked:true};
const linked={...sponsor,links:[link],receivedCents:50025,balanceCents:150050,version:2};
const data=(...sponsorships)=>({currency,sponsorships});
const receipt=(body,patch={})=>({requestId:body.requestId,sponsorshipId,version:(body.expectedVersion||0)+1,replayed:false,...patch});
const tick=()=>new Promise(done=>setImmediate(done));
const fail=status=>{throw Object.assign(new Error('private diagnostic'),{status});};
const context={event,currency,access};
const create=(draft=fields,extra={})=>sponsorCommand({...context,action:'create',...extra},draft);
const base='/events/'+eventId+'/sponsorships';
const render=(name,props)=>renderToStaticMarkup(React.createElement(component()[name],props));
function find(node,predicate){
 if(!React.isValidElement(node))return;
 if(predicate(node))return node;
 for(const child of React.Children.toArray(node.props.children)){const hit=find(child,predicate);if(hit)return hit;}
}
function setup(name,reply,props={}){
 const state=[],calls=[],effects=[];
 let i=0;
 const Component=component({...React,
  useState(v){const k=i++;if(!(k in state))state[k]=typeof v==='function'?v():v;return [state[k],n=>state[k]=typeof n==='function'?n(state[k]):n];},
  useRef(v){return state[i++]??={current:v};},useEffect(fn){effects.push(fn);},useMemo(fn){return fn();}})[name];
 const client={request:async(path,options)=>{calls.push({path,...options});return reply(path,options,calls.length);}};
 const tree=()=>{i=0;effects.length=0;return Component({client,event,access,currency,...props});};
 const click=label=>{
  const el=find(tree(),n=>n.type==='button'&&(n.props.children===label||n.props['aria-label']===label));
  assert.ok(el,label);assert.ok(!el.props.disabled);return el.props.onClick();
 };
 const mount=async()=>{tree();const cleanup=effects[0]();await tick();return cleanup;};
 return {calls,tree,click,mount,html:()=>renderToStaticMarkup(tree()),submit:()=>find(tree(),n=>n.type==='form').props.onSubmit({preventDefault(){}})};
}



test('agreement creation needs a selected organization, exact two-decimal currency and distinct benefits',()=>{
 const request=create();
 assert.equal(request.path,base);
 assert.deepEqual(request.body,{requestId:request.body.requestId,title:fields.title,partyId,amountCents:200075,currency,benefits:fields.benefits});
 assert.equal(create({...fields,amount:'0.01'}).body.amountCents,1);
 assert.equal(create({...fields,amount:'10000000000.00'}).body.amountCents,1e12);
 for(const patch of [{org:null},{title:''},{title:'a'.repeat(161)},{benefits:[]},{benefits:['Talk',' talk ']},
  {benefits:Array.from({length:21},(_,i)=>'Slot '+i)},...['0.00','-1','1e2','0.001','10000000000.01'].map(amount=>({amount}))]){
  assert.throws(()=>create({...fields,...patch}));
 }
 for(const extra of [{access:{write:true}},{event:{...event,status:'closed'}},{currency:'JPY'},{currency:null}])assert.throws(()=>create(fields,extra));
});
test('only active organizations appear in paged search including one-character names',async()=>{
 const paths=[];
 const parties=[{...org,partyType:'organization',status:'active'},...Array.from({length:7},(_,i)=>({
  ...org,partyId:randomUUID(),partyType:i===0?'person':'organization',status:i===0?'active':'inactive'
 }))];
 const api=createSponsorApi({request:async path=>{paths.push(path);return {parties};}});
 assert.deepEqual(await api.organizations('北',8),{organizations:[org],next:true});
 assert.match(paths[0],/type=organization/);assert.match(paths[0],/offset=8/);
});
test('staff can complete or undo benefits after closure but cannot touch agreement or gift amounts',()=>{
 const staff={event:{...event,status:'closed'},currency,access:{write:true},sponsor};
 const done=sponsorCommand({...staff,action:'benefit',index:0});
 assert.equal(done.path,base+'/'+sponsorshipId+'/benefits');
 assert.deepEqual(done.body,{requestId:done.body.requestId,expectedVersion:1,index:0,completed:true});
 const revised={...sponsor,version:2,benefits:[{name:'Badge',completed:true}]};
 assert.equal(sponsorCommand({...staff,sponsor:revised,action:'benefit',index:0}).body.completed,false);
 for(const action of ['create','link','unlink'])assert.throws(()=>sponsorCommand({...staff,action,link},{...fields,gift,reason:'Wrong gift'}));
 assert.throws(()=>sponsorCommand({...staff,action:'benefit',index:3}));
});
test('only posted gifts that fit the unreserved balance are selectable, with paging and explicit IDs',async()=>{
 const page=Array.from({length:50},()=>({...gift,giftId:randomUUID()}));
 const api=createSponsorApi({request:async path=>{assert.equal(path,base+'/'+sponsorshipId+'/eligible-gifts?offset=50');return {gifts:page,nextOffset:100};}});
 assert.equal((await api.eligible(event,sponsor,50)).nextOffset,100);
 for(const item of [{gifts:[gift,gift],nextOffset:null},{gifts:[{...gift,version:null}],nextOffset:null},{gifts:[gift],nextOffset:0},
 {gifts:[{...gift,amountCents:300000}],nextOffset:null},{gifts:[{...gift,giftDate:'2025-02-29'}],nextOffset:null}]){
  await assert.rejects(createSponsorApi({request:async()=>item}).eligible(event,sponsor,0));
 }
});
test('link and unlink commands include the current gift and agreement versions and require a reason',()=>{
 const post={...context,action:'link',sponsor};
 const request=sponsorCommand(post,{gift});
 assert.deepEqual(request.body,{requestId:request.body.requestId,expectedVersion:1,giftId,giftVersion:3});
 assert.equal(request.path,base+'/'+sponsorshipId+'/links');
 assert.throws(()=>sponsorCommand({...post,sponsor:{...sponsor,reservedCents:160000}},{gift}));
 const undo={...context,sponsor:linked,action:'unlink',link};
 assert.throws(()=>sponsorCommand(undo,{reason:'x'}));
 const release=sponsorCommand(undo,{reason:'Wrong agreement'});
 assert.equal(release.path,base+'/'+sponsorshipId+'/unlink');
 assert.deepEqual(release.body,{requestId:release.body.requestId,giftId,giftVersion:3,expectedVersion:2,reason:'Wrong agreement'});
});
test('malformed currency, inconsistent money, duplicate live credits and partial receipts fail closed',async()=>{
 for(const reply of [{currency:'JPY',sponsorships:[]},{currency:null,sponsorships:[sponsor]},data(sponsor,sponsor),data({...sponsor,version:0}),
  data({...linked,balanceCents:0}),data({...linked,reservedCents:200075}),data({...linked,links:[link,link]}),data({...linked,links:[]})]){
  await assert.rejects(createSponsorApi({request:async()=>reply}).list(event));
 }
 const command=sponsorCommand({...context,action:'link',sponsor},{gift});
 for(const patch of [{requestId:randomUUID()},{version:4},{sponsorshipId:randomUUID()},{replayed:null}]){
  await assert.rejects(createSponsorApi({request:async()=>receipt(command.body,patch)}).save(command));
 }
 assert.throws(()=>verifySponsorSave(data({...sponsor,version:2}),command,receipt(command.body)));
});
test('missing settings, closed events, staff and viewers never expose restricted actions',async()=>{
 assert.equal(render('EventSponsorships',{event,access:{write:false},client:{}}),'');
 const missing=setup('EventSponsorships',()=>({currency:null,sponsorships:[]}));
 await missing.mount();assert.match(missing.html(),/base currency/);assert.doesNotMatch(missing.html(),/New sponsorship/);
 for(const admin of [true,false]){
  const h=setup('EventSponsorships',()=>data(linked),{event:{...event,status:'closed'},access:{write:true,admin}});
  await h.mount();const html=h.html();
  assert.doesNotMatch(html,/New sponsorship/);assert.match(html,/Mark complete/);
  assert.equal(html.includes('Unlink gift'),admin);assert.equal(html.includes('Link gift'),admin);
 }
});
test('reserved money is separate from received and released gifts remain in the trail',async()=>{
 const future={...link,giftId:randomUUID(),giftDate:'2099-01-01'};
 const h=setup('EventSponsorships',()=>data({...sponsor,version:5,reservedCents:50025,links:[
  {...link,linked:false},{...link,status:'refunded'},future
 ]}));
 await h.mount();const html=h.html();
 assert.match(html,/Received<\/dt><dd>USD 0.00/);assert.match(html,/Future<\/dt><dd>USD 500.25/);
 assert.match(html,/Balance<\/dt><dd>USD 2000.75/);assert.match(html,/Refunded/);assert.match(html,/Unlinked/);
 assert.ok(html.includes(future.giftId));
});
test('a lost write and an invalid receipt both retry the exact versioned benefit command',async()=>{
 const saved=[];
 const h=setup('SponsorDialog',(path,{body},n)=>n===1?fail(0):receipt(body,n===2?{sponsorshipId:randomUUID()}:{replayed:true}),
  {action:'benefit',sponsor,index:0,onSaved:(command,receipt)=>saved.push(receipt)});
 await h.submit();assert.match(h.html(),/Retry save/);
 await h.submit();assert.match(h.html(),/Retry save/);assert.equal(saved.length,0);
 await h.submit();assert.equal(saved[0].replayed,true);assert.ok(h.calls.every(c=>c.body===h.calls[0].body));
});
test('accepted saves recheck the latest version on a read failure without another write',async()=>{
 const h=setup('EventSponsorships',(path,options,n)=>n===1?data():n===2?fail(503):data(sponsor));
 await h.mount();h.click('New sponsorship');
 const dialog=find(h.tree(),n=>n.type.name==='SponsorDialog');
 const command=create();await dialog.props.onSaved(command,receipt(command.body));assert.match(h.html(),/accepted/);
 await h.click('Refresh sponsorships');assert.ok(h.html().includes(fields.title));assert.ok(h.calls.every(c=>!c.method));
});
test('access loss clears old sponsor data and stale replies cannot restore it',async()=>{
 let finish;const response=new Promise(done=>{finish=done;});
 const h=setup('EventSponsorships',(path,options,n)=>n===1?data(sponsor):n===2?response:fail(403));
 await h.mount();const loading=h.click('Refresh sponsorships');await h.click('Refresh sponsorships');finish(data(linked));await loading;
 assert.doesNotMatch(h.html(),/North Foundation|private diagnostic|New sponsorship/);assert.match(h.html(),/Sign out and sign in again/);
});

test('event details require enabled Fundraising and a writable role for sponsorships',()=>{
 const {EventDetail}=component(React,'EventsWorkspace');
 const detail={event:{...event,startsAt:'2027-01-01T09:00:00Z',endsAt:'2027-01-01T17:00:00Z'},
  registrations:[],ticketTypes:[],history:[]};
 for(const write of [true,false])for(const fundraisingEnabled of [true,false]){
  const html=renderToStaticMarkup(React.createElement(EventDetail,{detail,fundraisingEnabled,access:{write},client:{}}));
  assert.equal(html.includes('aria-label="Sponsorships"'),fundraisingEnabled&&write);
 }
});
test('a dismissed link in flight recovers the selected gift and request even if the eligible list has since changed',async()=>{
 let held,finish;
 const h=setup('SponsorDialog',()=>new Promise(resolve=>{finish=resolve;}),{action:'link',sponsor,
  onClose:request=>{held=request;},onSaved:()=>assert.fail('late approval')});
 find(h.tree(),n=>n.type.name==='GiftPicker').props.select(gift);
 const saving=h.submit();h.click('Keep for retry');assert.ok(h.calls[0].signal.aborted);
 finish(receipt(held.command.body));await saving;
 const form=setup('SponsorDialog',(path,{body})=>receipt(body,{replayed:true}),{action:'link',sponsor,recovery:held,onSaved:()=>{}});
 assert.ok(form.html().includes(giftId));assert.match(form.html(),/Retry save/);
 assert.equal(find(form.tree(),n=>n.type.name==='GiftPicker'),undefined);
 await form.submit();assert.equal(form.calls.length,1);assert.equal(form.calls[0].body,h.calls[0].body);
});
test('a stale gift version requests a refresh instead of resubmitting a new request',async()=>{
 const statuses=[];
 const h=setup('SponsorDialog',()=>fail(409),{action:'link',sponsor,onRefused:status=>statuses.push(status)});
 find(h.tree(),n=>n.type.name==='GiftPicker').props.select(gift);
 await h.submit();assert.deepEqual(statuses,[409]);assert.equal(h.calls.length,1);assert.doesNotMatch(h.html(),/private diagnostic/);
});
test('future receipts which reserve the whole balance prevent another link without hiding the original gift',async()=>{
 const future={...link,giftDate:'2099-04-01',amountCents:sponsor.amountCents};
 const h=setup('EventSponsorships',()=>data({...sponsor,version:2,reservedCents:sponsor.amountCents,links:[future]}));
 await h.mount();assert.doesNotMatch(h.html(),/>Link gift</);assert.match(h.html(),/>Unlink gift</);
 assert.ok(h.html().includes(giftId));
});

test('refresh keeps an inactive sponsor’s history and administrator unlink while blocking checklist changes and new links',async()=>{
 const inactive={...linked,organizationActive:false};
 for(const admin of [true,false]){
  const h=setup('EventSponsorships',(path,opts,n)=>data(n===1?linked:inactive),{access:{write:true,admin}});
  await h.mount();assert.match(h.html(),/Mark complete/);
  await h.click('Refresh sponsorships');const html=h.html();
  assert.doesNotMatch(html,/>Mark complete<|>Link gift<|>Reopen benefit</);
  assert.match(html,/organization is inactive/);assert.match(html,/Logo on program/);
  assert.match(html,/USD 500.25/);assert.ok(html.includes(giftId));assert.equal(html.includes('Unlink gift'),admin);
 }
 for(const action of ['benefit','link'])assert.throws(()=>sponsorCommand({...context,action,sponsor:inactive,index:0},{gift:{...gift,giftId:randomUUID()}}));
 assert.equal(sponsorCommand({...context,action:'unlink',sponsor:inactive,link},{reason:'Incorrect gift'}).body.giftId,giftId);
 await assert.rejects(createSponsorApi({request:async()=>data({...sponsor,organizationActive:null})}).list(event));
});
test('organization search uses the directory limit of 100 characters',async()=>{
 assert.match(render('SponsorOrganization',{client:{}}),/maxLength="100"/i);
 const h=createSponsorApi({request:async()=>{assert.fail('out-of-range query was sent');}});
 await assert.rejects(h.organizations('A'.repeat(101),0),/100/);
});

test('the sponsorship section reports a saved change to the screen around it',async()=>{
 let changed=0;
 const h=setup('EventSponsorships',()=>data(sponsor),{onChanged:()=>changed++});
 await h.mount();assert.equal(changed,0);h.click('New sponsorship');
 const command=create();await find(h.tree(),n=>n.type.name==='SponsorDialog').props.onSaved(command,receipt(command.body));
 assert.equal(changed,1);
});

test('a benefit change not sent because confirmation was cancelled is not called unconfirmed until it is a retry',async()=>{
 const props={action:'benefit',sponsor,index:0,onSaved(){}};
 const h=setup('SponsorDialog',declined,props);await h.submit();saysNotSent(h.html());
 const lost=setup('SponsorDialog',(path,options,n)=>n===1?fail(0):declined(),props);
 await lost.submit();await lost.submit();saysStillUnconfirmed(lost.html());assert.match(lost.html(),/Retry save/);
});
