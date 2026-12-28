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
const online=(over={})=>({onlineId:randomUUID(),ticketTypeId,name:'Sam Lee',email:'sam@example.invalid',amountMinor:5000,currency:'USD',currencyScale:2,status:'confirmed',paid:true,createdAt:now,...over});
const paid=online(),held=online({name:'Jo Park',status:'held',paid:false}),late=online({name:'Kim Day',status:'full'});
const detail={event,ticketTypes:[ticket],registrations:[],history:[],publicPage:{status:'open',slug:'gala-0123456789ab'},online:[paid,held,late]};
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

test('an attendee who paid online owes nothing, and the response is verified',async()=>{
 const registrationId=randomUUID();
 const row={registrationId,partyId:person.partyId,ticketTypeId,displayName:'Sam Lee',version:1,status:'confirmed',createdAt:now,checkedInAt:null,cancelledAt:null,creditMinor:0,creditVersion:0,dueMinor:0,onlineMinor:5000};
 const current={...detail,event:{...event,confirmedCount:1},ticketTypes:[{...ticket,confirmedCount:1}],registrations:[row]};
 const get=reply=>createEventsApi({request:async()=>reply}).detail(eventId);
 assert.deepEqual(await get(current),current);
 await assert.rejects(get({...current,registrations:[{...row,dueMinor:5000}]}));
 await assert.rejects(get({...current,online:[{...paid,status:'unknown'}]}));
});
