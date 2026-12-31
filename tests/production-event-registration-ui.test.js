// The staff side of public registration: the page switch, who registered online, and adding them to the event.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createEventsApi,eventAccess,eventCommand,saveMessage} from '../src/production/EventsApi.js';

function component(name){
 const entry=fileURLToPath(new URL('../src/production/'+name+'.jsx',import.meta.url));
 const result=buildSync({entryPoints:[entry],write:false,platform:'node',bundle:true,format:'cjs',loader:{'.css':'empty'},external:['react']});
 const module={exports:{}};
 new Function('require','module','exports',result.outputFiles[0].text)(()=>React,module,module.exports);
 return module.exports;
}
const eventId=randomUUID(),ticketTypeId=randomUUID(),now='2026-10-10T12:00:00.000Z';
const event={eventId,name:'Gala',location:'Hall',startsAt:now,endsAt:'2026-10-10T16:00:00.000Z',capacity:5,status:'open',version:1,confirmedCount:0,waitlistedCount:0,checkedInCount:0};
const ticket={ticketTypeId,name:'Seat',capacity:5,confirmedCount:0,waitlistedCount:0,priceMinor:5000,currency:'USD',currencyScale:2};
const online=(over={})=>({onlineId:randomUUID(),ticketTypeId,name:'Sam Lee',email:'sam@example.invalid',amountMinor:5000,currency:'USD',currencyScale:2,status:'confirmed',paid:true,refundedMinor:0,disputed:false,added:false,overdue:false,createdAt:now,...over});
const paid=online(),held=online({name:'Jo Park',status:'held',paid:false}),late=online({name:'Kim Day',status:'full'});
const detail={event,ticketTypes:[ticket],registrations:[],history:[],publicPage:{status:'open',slug:'gala-0123456789ab',dailyLimit:200},online:[paid,held,late]};
const access=role=>eventAccess({membership:{role,membershipId:randomUUID()}},false);
const html=(role,over={})=>renderToStaticMarkup(React.createElement(component('EventsWorkspace').EventDetail,{detail:{...detail,...over},access:access(role)}));
const person={partyId:randomUUID(),displayName:'Sam Lee'};

test('administrators switch the page, staff handle registrants and viewers only read',()=>{
 const owner=html('owner');
 assert.match(owner,/Public registration/);assert.match(owner,/href="\/register\/gala-0123456789ab"/);assert.match(owner,/Turn off page/);
 assert.match(owner,/Sam Lee/);assert.match(owner,/USD 50\.00 paid online/);assert.match(owner,/Payment not finished/);assert.match(owner,/No place was left/);
 assert.equal((owner.match(/>Add to event</g)||[]).length,1,'only a confirmed registrant can be added');
 assert.equal((owner.match(/>Release place</g)||[]).length,3);
 const staff=html('staff');
 assert.doesNotMatch(staff,/Turn off page|Turn on page/);assert.match(staff,/>Add to event</);
 const viewer=html('viewer');
 assert.match(viewer,/Sam Lee/);assert.doesNotMatch(viewer,/>Add to event<|>Release place<|Turn off page/);
 assert.match(html('owner',{publicPage:null,online:[]}),/Turn on page/);
});

test('the commands name the registrant and are checked against the refreshed event',async()=>{
 const toggle=eventCommand('public-page',detail,{status:'closed'},{});
 assert.equal(toggle.path,`/events/${eventId}/public-page`);assert.deepEqual(toggle.body,{requestId:toggle.body.requestId,status:'closed'});
 const add=eventCommand('add-online',detail,paid,{person});
 assert.equal(add.path,`/events/${eventId}/online/${paid.onlineId}/add`);assert.deepEqual(add.body,{requestId:add.body.requestId,partyId:person.partyId});
 assert.throws(()=>eventCommand('add-online',detail,paid,{}),/from the results/);
 assert.throws(()=>eventCommand('add-online',detail,held,{person}),/confirmed/);
 const release=eventCommand('release-online',detail,held,{});
 assert.equal(release.path,`/events/${eventId}/online/${held.onlineId}/release`);
 const answer=(command,registrationId=null)=>({requestId:command.body.requestId,eventId,registrationId,promotedRegistrationId:null,alreadyCheckedIn:false,replayed:false});
 for(const [command,result] of [[toggle,answer(toggle)],[release,answer(release)],[add,answer(add,randomUUID())]])
  assert.deepEqual(await createEventsApi({request:async()=>result}).save(command),result);
 assert.match(saveMessage(toggle,answer(toggle),{...detail,publicPage:{...detail.publicPage,status:'closed'}}),/turned off/);
 assert.match(saveMessage(release,answer(release),{...detail,online:[paid,late]}),/released/);
});

test('refunds, disputes and cancelled attendees are named, with what staff can still do',()=>{
 const partly=online({name:'Ann One',refundedMinor:1000}),disputed=online({name:'Bo Two',disputed:true}),
  refunded=online({name:'Cy Three',status:'review',refundedMinor:5000,added:true}),cancelled=online({name:'Di Four',added:true});
 const text=html('owner',{online:[partly,disputed,refunded,cancelled]});
 assert.match(text,/USD 10\.00 refunded/);assert.match(text,/Disputed/);assert.match(text,/Refunded in full/);assert.match(text,/Attendee cancelled/);
 assert.equal((text.match(/>Add to event</g)||[]).length,3,'partly refunded, disputed and cancelled can be added');
 assert.equal((text.match(/>Clear</g)||[]).length,1);assert.equal((text.match(/>Release place</g)||[]).length,2,'a cancelled attendee holds no place');
});

test('a closed event still lets staff add and release the people who registered',()=>{
 const closed={...detail,event:{...event,status:'closed'}};
 const text=html('staff',{event:closed.event});
 assert.match(text,/>Add to event</);assert.match(text,/>Release place</);
 assert.doesNotMatch(html('owner',{event:closed.event,publicPage:{...detail.publicPage,status:'closed'}}),/Turn on page|Turn off page|Change daily limit/);
 assert.equal(eventCommand('add-online',closed,paid,{person}).path,`/events/${eventId}/online/${paid.onlineId}/add`);
 assert.equal(eventCommand('release-online',closed,held,{}).path,`/events/${eventId}/online/${held.onlineId}/release`);
 assert.throws(()=>eventCommand('public-page',closed,{status:'open'},{}),/closed/);
 const dialog=component('EventsDialog').default;
 const close=renderToStaticMarkup(React.createElement(dialog,{action:'close',detail,registration:{},access:access('owner'),client:{}}));
 assert.match(close,/3 public registrations are not yet added/);
});

test('a free place whose email link was not opened yet says so, and staff can only release it',()=>{
 const waiting=online({name:'Jo Park',status:'held',paid:false,amountMinor:0,currency:null,currencyScale:null});
 const text=html('staff',{online:[waiting]});
 assert.match(text,/Waiting for email confirmation/);assert.doesNotMatch(text,/Payment not finished|>Add to event</);assert.match(text,/>Release place</);
});

test('the daily limit is shown and can be changed',()=>{
 assert.match(html('owner'),/Change daily limit/);
 const command=eventCommand('public-page',detail,{status:'open'},{dailyLimit:'500'});
 assert.deepEqual(command.body,{requestId:command.body.requestId,status:'open',dailyLimit:500});
 assert.throws(()=>eventCommand('public-page',detail,{status:'open'},{dailyLimit:'0'}),/1 to 10,000/);
 const dialog=renderToStaticMarkup(React.createElement(component('EventsDialog').default,{action:'public-page',detail,registration:{status:'open'},access:access('owner'),client:{}}));
 assert.match(dialog,/per day/);assert.match(dialog,/value="200"/);
});

test('an attendee who paid online owes nothing, and the response is verified',async()=>{
 const registrationId=randomUUID();
 const row={registrationId,partyId:person.partyId,ticketTypeId,displayName:'Sam Lee',version:1,status:'confirmed',createdAt:now,checkedInAt:null,cancelledAt:null,creditMinor:0,creditVersion:0,dueMinor:0,onlineMinor:5000};
 const current={...detail,event:{...event,confirmedCount:1},ticketTypes:[{...ticket,confirmedCount:1}],registrations:[row]};
 const get=reply=>createEventsApi({request:async()=>reply}).detail(eventId);
 assert.deepEqual(await get(current),current);
 await assert.rejects(get({...current,registrations:[{...row,dueMinor:5000}]}));
 await assert.rejects(get({...current,online:[{...paid,status:'unknown'}]}));
});

test('an overdue place can be given up after checking the payment in Stripe',async()=>{
 const stuck=online({name:'Jo Park',status:'held',paid:false,overdue:true});
 const current={...detail,online:[stuck,held]};
 const dialog=row=>renderToStaticMarkup(React.createElement(component('EventsDialog').default,{action:'release-online',detail:current,registration:row,access:access('staff'),client:{}}));
 assert.match(dialog(stuck),/type="checkbox"/);assert.match(dialog(stuck),/no payment was taken/);
 assert.doesNotMatch(dialog(held),/type="checkbox"/);
 assert.equal(eventCommand('release-online',current,stuck,{checked:true}).body.checked,true);
 assert.equal('checked' in eventCommand('release-online',current,stuck,{}).body,false);
});

test('a cancelled attendee can be dismissed, and cancelled on a closed event when they registered online',async()=>{
 const gone=online({name:'Di Four',added:true});
 const text=html('staff',{online:[gone]});
 assert.match(text,/>Dismiss</);assert.doesNotMatch(text,/>Release place</);
 const command=eventCommand('release-online',{...detail,online:[gone]},gone,{});
 assert.equal(command.dismiss,true);
 const answer={requestId:command.body.requestId,eventId,registrationId:null,promotedRegistrationId:null,alreadyCheckedIn:false,replayed:false};
 assert.equal(saveMessage(command,answer,{...detail,online:[]}),'Removed from the list.');
 const row=(over)=>({registrationId:randomUUID(),partyId:randomUUID(),ticketTypeId,displayName:'Sam Lee',version:1,status:'confirmed',createdAt:now,checkedInAt:null,cancelledAt:null,creditMinor:0,creditVersion:0,dueMinor:5000,onlineMinor:0,...over});
 const rows=[row({online:true,displayName:'Online One'}),row({displayName:'Walk In'})];
 const closed={...detail,event:{...event,status:'closed',confirmedCount:2},ticketTypes:[{...ticket,confirmedCount:2}],registrations:rows,online:[]};
 assert.equal((html('staff',closed).match(/>Cancel registration</g)||[]).length,1);
 assert.doesNotMatch(html('viewer',closed),/>Cancel registration</);
 assert.equal(eventCommand('cancel',closed,rows[0],{reason:'Wrong person'}).path,`/events/${eventId}/registrations/${rows[0].registrationId}/cancel`);
 assert.throws(()=>eventCommand('cancel',closed,rows[1],{reason:'Wrong person'}),/closed/);
 assert.deepEqual(await createEventsApi({request:async()=>closed}).detail(eventId),closed);
});
