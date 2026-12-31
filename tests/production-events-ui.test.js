import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createEventsApi,eventAccess,eventCommand,saveMessage} from '../src/production/EventsApi.js';
import {declined,saysNotSent,saysStillUnconfirmed} from './declined-support.js';

function component(name,react=React){
 const entry=fileURLToPath(new URL('../src/production/'+name+'.jsx',import.meta.url));
 const result=buildSync({entryPoints:[entry],write:false,platform:'node',bundle:true,format:'cjs',loader:{'.css':'empty'},external:['react']});
 const module={exports:{}};
 new Function('require','module','exports',result.outputFiles[0].text)(id=>{assert.equal(id,'react');return react===React?react:{...react,useContext:context=>context._currentValue};},module,module.exports);
 return module.exports;
}
const eventId=randomUUID(),ticketTypeId=randomUUID(),partyId=randomUUID(),registrationId=randomUUID();
const now='2026-10-10T12:00:00.000Z';
const event={eventId,name:'Community workshop',location:'Town hall',startsAt:now,endsAt:'2026-10-10T16:00:00.000Z',capacity:1,status:'open',version:1,
 confirmedCount:1,waitlistedCount:1,checkedInCount:0};
const ticket={ticketTypeId,name:'Morning',capacity:1,confirmedCount:1,waitlistedCount:1,priceMinor:0,currency:null,currencyScale:null};
const first={registrationId,partyId,ticketTypeId,displayName:'Avery Johnson',version:2,status:'confirmed',createdAt:now,checkedInAt:null,cancelledAt:null,creditMinor:0,creditVersion:0,dueMinor:0};
const waiting={...first,partyId:randomUUID(),registrationId:randomUUID(),status:'waitlisted',displayName:'Jamie Smith'};
const history=[{activityId:randomUUID(),action:'registered',at:now,registrationId,actorIdentityId:randomUUID()}];
const detail={event,ticketTypes:[ticket],registrations:[first,waiting],history};
const person={partyId:randomUUID(),displayName:'Jamie Smith',status:'active',partyType:'person'};
const draft={name:' Community workshop ',location:'Town hall',startsAt:'2026-10-10T12:00',endsAt:'2026-10-10T16:00',capacity:'2',ticketTypes:[{name:'Morning',capacity:'1'}]};
const response=(body,patch={})=>({requestId:body.requestId,eventId,registrationId:null,promotedRegistrationId:null,alreadyCheckedIn:false,replayed:false,...patch});
const session=role=>({membership:{role,membershipId:randomUUID()}});
const owner=eventAccess(session('owner'),false);
const fail=status=>{throw Object.assign(new Error('Private diagnostic'),{status});};
const markup=(component,props)=>renderToStaticMarkup(React.createElement(component,props));
function find(node,predicate){
 if(!React.isValidElement(node))return;
 if(predicate(node))return node;
 for(const child of React.Children.toArray(node.props.children)){const result=find(child,predicate);if(result)return result;}
}
function harness(name,exportName,props){
 const state=[],effects=[];
 let i=0;
 const Component=component(name,{...React,
  useState(v){const k=i++;if(!(k in state))state[k]=typeof v==='function'?v():v;return [state[k],n=>state[k]=typeof n==='function'?n(state[k]):n];},
  useRef(v){return state[i++]??={current:v};},useEffect(fn){effects.push(fn);},useMemo(fn){return fn();}})[exportName];
 function render(){i=0;effects.length=0;return Component(props);}
 const click=label=>{
  const el=find(render(),n=>n.type==='button'&&n.props.children===label);
  assert.ok(el,label);assert.ok(!el.props.disabled);return el.props.onClick();
 };
 return {render,click,effects,html:()=>renderToStaticMarkup(render()),submit:()=>find(render(),n=>n.type==='form').props.onSubmit({preventDefault(){}})};
}

test('event writes are absent for viewers and frozen memberships, only administrators can close',()=>{
 const {EventDetail}=component('EventsWorkspace');
 for(const [role,readOnly,write,admin] of [['owner',false,true,true],['admin',false,true,true],['staff',false,true,false],['viewer',false,false,false],['owner',true,false,false]]){
  const access=eventAccess(session(role),readOnly),html=markup(EventDetail,{detail,access});
  assert.equal(html.includes('Register attendee'),write);assert.equal(html.includes('Check in</button>'),write);assert.equal(html.includes('Close event'),admin);
  assert.ok(html.includes(partyId));assert.ok(html.includes('Waitlisted'));
 }
 const closed=markup(EventDetail,{detail:{...detail,event:{...event,status:'closed'}},access:owner});
 assert.doesNotMatch(closed,/Register attendee|Check in<|Cancel registration|Close event/);
});
test('event creation uses UTC and bounded integer capacity per ticket, and free tickets without a currency',()=>{
 const {path,body}=eventCommand('create',null,null,draft);
 assert.equal(path,'/events');assert.deepEqual(body,{requestId:body.requestId,name:event.name,location:event.location,startsAt:now,endsAt:event.endsAt,
  capacity:2,ticketTypes:[{name:'Morning',capacity:1,priceMinor:0,currency:null,currencyScale:null}]});
 for(const patch of [{name:' '},{location:' '},{capacity:'1.5'},{capacity:'10001'},{endsAt:draft.startsAt},{startsAt:'2026-02-30T12:00'},
  {ticketTypes:[]},{ticketTypes:[...draft.ticketTypes,{name:'morning',capacity:1}]},{ticketTypes:[{name:'Bad',capacity:'3'}]}]){
  assert.throws(()=>eventCommand('create',null,null,{...draft,...patch}));
 }
});
test('person lookup is scoped to active CRM people and distinguishes identical names by ID without contact details',async()=>{
 let request;
 const other={...person,partyId:randomUUID(),email:'hidden@example.test'};
 const api=createEventsApi({request:async path=>{request=path;return {parties:[person,other,{...person,status:'inactive'},{...person,importRetiredAt:now},{...person,partyType:'organization'}]};}});
 const results=await api.people('Jamie & Co',0);
 assert.ok(request.startsWith('/crm/parties?'));const args=new URLSearchParams(request.split('?')[1]);
 assert.equal(args.get('type'),'person');assert.equal(args.get('search'),'Jamie & Co');
 assert.deepEqual(results.people,[person,other].map(({partyId,displayName})=>({partyId,displayName})));
});
test('registration, cancellation, check-in and closing carry the correct identity or saved version',()=>{
 const register=eventCommand('register',detail,null,{person,ticketTypeId});
 assert.equal(register.path,'/events/'+eventId+'/registrations');assert.deepEqual(register.body,{requestId:register.body.requestId,partyId:person.partyId,ticketTypeId});
 assert.throws(()=>eventCommand('register',detail,null,{person:first,ticketTypeId}),/already/);
 assert.throws(()=>eventCommand('register',detail,null,{person,ticketTypeId:randomUUID()}));
 assert.throws(()=>eventCommand('cancel',detail,first,{reason:' x '}));
 const cancel=eventCommand('cancel',detail,first,{reason:' Schedule conflict '});
 assert.equal(cancel.path,register.path+'/'+registrationId+'/cancel');assert.deepEqual(cancel.body,{requestId:cancel.body.requestId,expectedVersion:first.version,reason:'Schedule conflict'});
 const scan=eventCommand('check-in',detail,first,{});
 assert.equal(scan.path,register.path+'/'+registrationId+'/check-in');assert.equal(scan.body.expectedVersion,first.version);
 assert.throws(()=>eventCommand('check-in',detail,waiting,{}));
 const close=eventCommand('close',detail,null,{});
 assert.equal(close.path,'/events/'+eventId+'/close');assert.equal(close.body.expectedVersion,event.version);
});
test('invalid totals, missing ticket associations and foreign responses fail closed',async()=>{
 const get=reply=>createEventsApi({request:async()=>reply}).detail(eventId);
 assert.deepEqual(await get(detail),detail);
 for(const patch of [{event:{...event,eventId:randomUUID()}},{event:{...event,confirmedCount:0}},{ticketTypes:[{...ticket,waitlistedCount:0}]},
  {registrations:[first,{...waiting,partyId}]},{registrations:[first,{...waiting,ticketTypeId:randomUUID()}]},{history:[{...history[0],registrationId:randomUUID()}]}]){
  await assert.rejects(get({...detail,...patch}));
 }
});
test('checked-in guests count once, allow duplicate scans and cannot be cancelled',async()=>{
 const scanned={...first,status:'checked_in',checkedInAt:now};
 const current={...detail,event:{...event,checkedInCount:1},registrations:[scanned,waiting]};
 const command=eventCommand('check-in',current,scanned,{});
 const saved=response(command.body,{registrationId,alreadyCheckedIn:true});
 const api=createEventsApi({request:async()=>saved});assert.deepEqual(await api.save(command),saved);
 assert.match(saveMessage(command,saved,current),/Already checked in/);
 assert.throws(()=>eventCommand('cancel',current,scanned,{reason:'Schedule changed'}));
 const html=markup(component('EventsWorkspace').EventDetail,{detail:current,access:owner});
 assert.ok(html.includes('Check in again'));assert.equal((html.match(/>Cancel registration</g)||[]).length,1);
});
test('promotions are reconciled to the returned registration identity',()=>{
 const command=eventCommand('cancel',detail,first,{reason:'Schedule changed'});
 const current={...detail,registrations:[{...first,status:'cancelled',cancelledAt:now},{...waiting,status:'confirmed'}]};
 const saved=response(command.body,{registrationId,promotedRegistrationId:waiting.registrationId});
 assert.ok(saveMessage(command,saved,current).includes('Promoted Jamie Smith'));
 assert.throws(()=>saveMessage(command,saved,detail));
});
test('lost or malformed save retains the exact request, then refreshes through the success callback',async()=>{
 for(const refusal of [()=>fail(0),()=>fail(503),body=>response(body,{requestId:randomUUID()}),body=>response(body,{eventId:randomUUID()})]){
  const calls=[],done=[];
  const props={client:{request:async(path,{body,method})=>{calls.push({path,body,method});return calls.length===1?refusal(body):response(body,{registrationId,replayed:true});}},
   action:'check-in',detail,registration:first,access:owner,onSaved:(...args)=>done.push(args),onClose(){},onReload(){}};
  const h=harness('EventsDialog','default',props);
  await h.submit();assert.match(h.html(),/Retry save/);assert.equal(done.length,0);assert.doesNotMatch(h.html(),/Private diagnostic/);
  await h.submit();assert.deepEqual(calls[0],calls[1]);assert.equal(calls[0].method,'POST');assert.equal(done.length,1);
 }
});
test('stale changes request a reload and never produce a success notice',async()=>{
 const h=harness('EventsDialog','default',{client:{request:async()=>fail(409)},action:'check-in',detail,registration:first,access:owner,onClose(){},onReload(){}});
 await h.submit();assert.match(h.html(),/Reload/);assert.doesNotMatch(h.html(),/Retry save|Private diagnostic/);
});


test('search omits deceased people even when the party record itself is active',async()=>{
 const api=createEventsApi({request:async()=>({parties:[{...person,person:{isDeceased:true}}]})});
 assert.deepEqual((await api.people('Jamie',0)).people,[]);
});
test('a delayed list reply cannot replace a later refresh or an access refusal',async()=>{
 let resolve;
 const pending=new Promise(done=>{resolve=done;});
 const calls=[];
 const client={request:async(path,{signal})=>{calls.push({path,signal});return calls.length===1?pending:fail(403);}};
 const h=harness('EventsWorkspace','EventsSession',{client,access:owner});
 h.render();h.effects[0]();h.render();h.effects[0]();
 resolve({events:[event]});await new Promise(done=>setImmediate(done));
 assert.equal(calls[0].signal.aborted,true);
 assert.match(h.html(),/Check your sign-in/);assert.doesNotMatch(h.html(),/Community workshop|Private diagnostic/);
});
test('accepted write followed by an unavailable detail reload retries the read only',async()=>{
 const calls=[];
 const client={request:async(path,options)=>{calls.push({path,options});return calls.length===1?{events:[]}:calls.length===2?fail(503):detail;}};
 const h=harness('EventsWorkspace','EventsSession',{client,access:owner});
 h.render();h.effects[0]();await new Promise(done=>setImmediate(done));
 assert.match(h.html(),/No events yet/);h.click('New event');
 const command=eventCommand('create',null,null,draft);
 await find(h.render(),node=>node.props.action==='create').props.onSaved(command,response(command.body));
 assert.match(h.html(),/change was accepted/);assert.doesNotMatch(h.html(),/Retry save/);
 await h.click('Reload');
 assert.deepEqual(calls.map(c=>c.path),['/events','/events/'+eventId,'/events/'+eventId]);
 assert.ok(calls.every(c=>!c.options.method));assert.match(h.html(),/Event created/);
});
test('closing a save in flight retains the exact command and ignores the late reply',async()=>{
 let resolve,recovery;
 const done=[],calls=[],pending=new Promise(finish=>{resolve=finish;});
 const props={client:{request:async(path,options)=>{calls.push(options);return calls.length===1?pending:response(options.body,{registrationId,replayed:true});}},
  action:'check-in',detail,registration:first,access:owner,onSaved:(...args)=>done.push(args),onClose:value=>{recovery=value;}};
 const h=harness('EventsDialog','default',props);
 const saving=h.submit();h.render().props.onClose();
 assert.ok(calls[0].signal.aborted);assert.deepEqual(recovery.command.body,calls[0].body);
 resolve(response(calls[0].body,{registrationId}));await saving;assert.equal(done.length,0);
 const retry=harness('EventsDialog','default',{...props,recovery});
 await retry.submit();assert.deepEqual(calls[0].body,calls[1].body);assert.equal(done.length,1);
});
test('recovery state releases after a definitive refusal and dismissal',async()=>{
 const h=harness('EventsWorkspace','EventsSession',{client:{request:async()=>({events:[]})},access:owner});
 h.render();h.effects[0]();await new Promise(done=>setImmediate(done));h.click('New event');
 const modal=()=>find(h.render(),node=>node.props.action==='create');
 modal().props.onClose({fields:draft,command:eventCommand('create',null,null,draft)});
 h.click('Resume save');modal().props.onClose(null);
 assert.match(h.html(),/New event/);assert.doesNotMatch(h.html(),/Resume save/);
});

test('a new registration can also promote an earlier waiter with the same display name',async()=>{
 const command=eventCommand('register',detail,null,{person,ticketTypeId});
 const newcomer={...waiting,partyId:person.partyId,registrationId:randomUUID()};
 const prior={...waiting,status:'confirmed',version:2};
 const current={...detail,registrations:[prior,newcomer],history:[{...history[0],action:'promoted',registrationId:prior.registrationId}]};
 const receipt=response(command.body,{registrationId:newcomer.registrationId,promotedRegistrationId:prior.registrationId});
 const api=createEventsApi({request:async()=>receipt});
 assert.deepEqual(await api.save(command),receipt);
 const message=saveMessage(command,receipt,current);
 for(const expected of ['Waitlisted','Promoted Jamie Smith',person.partyId,waiting.partyId])assert.ok(message.includes(expected),expected);
 assert.throws(()=>saveMessage(command,receipt,{...current,registrations:[newcomer]}));
 assert.throws(()=>saveMessage(command,receipt,{...current,registrations:[newcomer,waiting]}));
 await assert.rejects(createEventsApi({request:async()=>({...receipt,promotedRegistrationId:newcomer.registrationId})}).save(command));
 const html=markup(component('EventsWorkspace').EventDetail,{detail:current,access:owner});
 for(const row of current.registrations){assert.ok(html.includes(row.partyId));assert.ok(html.includes(row.registrationId));}
 const later={...current,registrations:[{...prior,status:'cancelled',cancelledAt:now},{...newcomer,status:'confirmed'}]};
 const replay=saveMessage(command,{...receipt,replayed:true},later);
 assert.ok(replay.includes('Confirmed'));assert.ok(replay.includes('Cancelled'));assert.doesNotMatch(replay,/Waitlisted/);
});

test('one-character CRM names can be found with the same debounced, paged person picker',async()=>{
 const calls=[];
 let requestSent;
 const reached=new Promise(resolve=>{requestSent=resolve;});
 const props={client:{request:async path=>{calls.push(path);requestSent();return {parties:[{...person,displayName:'王'}]};}},person:null,choose(){}};
 const picker=harness('EventsDialog','PeopleSearch',props);
 assert.doesNotMatch(picker.html(),/two letters/);
 const type=value=>find(picker.render(),node=>node.type==='input').props.onChange({target:{value}});
 type('  ');picker.render();assert.equal(picker.effects[0](),undefined);
 type(' 王 ');picker.render();const cleanup=picker.effects[0]();
 assert.equal(typeof cleanup,'function');assert.equal(calls.length,0);
 await reached;await new Promise(resolve=>setImmediate(resolve));
 const query=new URLSearchParams(calls[0].split('?')[1]);
 assert.equal(query.get('search'),'王');assert.equal(query.get('limit'),'8');assert.equal(query.get('offset'),'0');
 assert.ok(picker.html().includes(person.partyId));cleanup();
});

// The control that was used disappears when a person is chosen or changed, so focus would otherwise fall to <body>.
test('choosing or changing a person moves keyboard focus to the control that replaced the one used',async()=>{
 const focused=[],target=name=>({focus:()=>focused.push(name)});
 const props={client:{request:async()=>({parties:[person]})},person:null,choose:next=>{props.person=next;}};
 const picker=harness('EventsDialog','PeopleSearch',props);
 find(picker.render(),node=>node.type==='input').props.onChange({target:{value:'ja'}});picker.render();
 const cleanup=picker.effects[0]();await new Promise(resolve=>setTimeout(resolve,300));cleanup();
 find(picker.render(),node=>node.type==='button').props.onClick();
 find(picker.render(),node=>node.type==='button').props.ref.current=target('change');picker.effects[1]();
 picker.click('Change person');
 find(picker.render(),node=>node.type==='input').props.ref.current=target('search');picker.effects[1]();
 assert.deepEqual(focused,['change','search']);
});

test('an event change not sent because confirmation was cancelled is not called unconfirmed until it is a retry',async()=>{
 const dialog=reply=>harness('EventsDialog','default',{client:{request:async()=>reply()},action:'check-in',detail,registration:first,
  access:owner,onSaved(){},onClose(){},onReload(){}});
 const h=dialog(declined);await h.submit();saysNotSent(h.html());
 let tries=0;
 const lost=dialog(()=>++tries===1?fail(503):declined());
 await lost.submit();await lost.submit();saysStillUnconfirmed(lost.html());assert.match(lost.html(),/Retry save/);
});
