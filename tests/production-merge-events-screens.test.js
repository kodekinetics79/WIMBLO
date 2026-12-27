import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createEventsApi,eventAccess,eventCommand} from '../src/production/EventsApi.js';
import {createSponsorApi} from '../src/production/EventSponsorApi.js';
import {createHelperApi} from '../src/production/EventHelperApi.js';
import {createVolunteerApi} from '../src/production/VolunteerApi.js';

function component(name,react=React){
 const entry=fileURLToPath(new URL('../src/production/'+name+'.jsx',import.meta.url));
 const result=buildSync({entryPoints:[entry],write:false,platform:'node',bundle:true,format:'cjs',loader:{'.css':'empty'},external:['react']});
 const module={exports:{}};
 new Function('require','module','exports',result.outputFiles[0].text)(id=>{assert.equal(id,'react');return react===React?react:{...react,useContext:context=>context._currentValue};},module,module.exports);
 return module.exports;
}
function find(node,predicate){
 if(!React.isValidElement(node))return;
 if(predicate(node))return node;
 for(const child of React.Children.toArray(node.props.children)){const result=find(child,predicate);if(result)return result;}
}
function harness(name,exportName,props){
 const state=[];
 let i=0;
 const Component=component(name,{...React,
  useState(v){const k=i++;if(!(k in state))state[k]=typeof v==='function'?v():v;return [state[k],n=>state[k]=typeof n==='function'?n(state[k]):n];},
  useRef(v){return state[i++]??={current:v};},useEffect(){},useMemo(fn){return fn();}})[exportName];
 const render=()=>{i=0;return Component(props);};
 return {html:()=>renderToStaticMarkup(render()),submit:()=>find(render(),n=>n.type==='form').props.onSubmit({preventDefault(){}})};
}
const markup=(component,props)=>renderToStaticMarkup(React.createElement(component,props));
const now='2026-10-10T12:00:00.000Z',later='2026-10-10T16:00:00.000Z';
const [eventId,ticketTypeId,registrationId,earlier,survivor,opportunityId,shiftId,signupId]=Array.from({length:8},()=>randomUUID());
const recorded={recordedName:'Old Name',personPartyId:survivor};
const BOTH=/Current Name[\s\S]*Recorded under Old Name/;
const owner=eventAccess({membership:{role:'owner'}},false);
const event={eventId,name:'Workshop',location:'Hall',startsAt:now,endsAt:later,capacity:2,status:'open',version:1,confirmedCount:1,waitlistedCount:0,checkedInCount:0};
const registration={registrationId,partyId:earlier,ticketTypeId,displayName:'Current Name',version:1,status:'confirmed',createdAt:now,checkedInAt:null,cancelledAt:null,creditMinor:0,creditVersion:0,dueMinor:0,...recorded};
const detail={event,ticketTypes:[{ticketTypeId,name:'Day',capacity:2,confirmedCount:1,waitlistedCount:0,priceMinor:0,currency:null,currencyScale:null}],registrations:[registration],
 history:[{activityId:randomUUID(),action:'registered',at:now,registrationId,actorIdentityId:randomUUID()}]};
const signup={signupId,shiftId,partyId:earlier,displayName:'Current Name',status:'confirmed',eligible:true,hoursLocked:false,version:1,createdAt:now,...recorded};
const shift={shiftId,name:'Morning',startsAt:now,endsAt:later,capacity:2,confirmedCount:1,waitlistedCount:0};
const merged=()=>{throw Object.assign(new Error('This record was merged into another one. Use the current record.'),{status:409,code:'PARTY_MERGED'});};

test('person and organization pickers leave merged records out',async()=>{
 const paths=[],client={request:async path=>{paths.push(path);return {parties:[]};}};
 await createEventsApi(client).people('a',0);
 await createSponsorApi(client).organizations('a',0);
 assert.equal(paths.length,2);
 for(const path of paths)assert.match(path,/[?&]excludeMerged=true/);
});

test('a row from an earlier record is checked, and the person already registered under it is not registered again',async()=>{
 const bad={recordedName:'',personPartyId:'x'};
 const one=value=>createEventsApi({request:async()=>value}).detail(eventId);
 await one(detail);
 await assert.rejects(()=>one({...detail,registrations:[{...registration,...bad}]}));
 const page=items=>createVolunteerApi({request:async()=>({items,nextCursor:null})}).signups(opportunityId,shiftId,{});
 await page([signup]);
 await assert.rejects(()=>page([{...signup,...bad}]));
 assert.throws(()=>eventCommand('register',detail,null,{person:{partyId:survivor},ticketTypeId}),/already registered/);
 const attendee={registrationId,displayName:'Current Name',ticketName:'Day',status:'confirmed',version:1,recordedName:'Old Name'};
 const roster=await createHelperApi({request:async()=>({event:{...event,assignmentVersion:1},attendees:[attendee]})}).roster({eventId,assignmentVersion:1});
 assert.equal(roster.attendees[0].recordedName,'Old Name');
});

test('lists and dialogs show the current name and the record the row was made on',()=>{
 assert.match(markup(component('EventsWorkspace').EventDetail,{detail,access:owner}),BOTH);
 assert.match(markup(component('EventsDialog').default,{action:'check-in',detail,registration,access:owner}),BOTH);
 const {SignupList,HistoryEntries}=component('VolunteerSchedule');
 assert.match(markup(SignupList,{shift,rows:[signup],write:true,act(){}}),BOTH);
 assert.match(markup(HistoryEntries,{items:[{activityId:randomUUID(),action:'confirmed',actorIdentityId:randomUUID(),at:now,shiftId,signupId,shiftName:'Morning',displayName:'Current Name',...recorded}]}),BOTH);
 const {HourCard,HourDialog}=component('VolunteerHours'),props={signup,shift,record:null,identityId:randomUUID(),access:owner,open(){}};
 assert.match(markup(HourCard,props),BOTH);
 assert.match(markup(HourDialog,{...props,action:'submit',detail:{opportunity:{opportunityId}}}),BOTH);
 assert.match(markup(component('VolunteerDialog').VolunteerDialog,{action:'cancel',detail:{opportunity:{opportunityId,status:'open'}},shift,signup,access:owner}),BOTH);
 const sponsor={sponsorshipId:randomUUID(),partyId:earlier,title:'Gold',displayName:'Current Name',benefits:[{name:'Logo',completed:false}],links:[],version:1,organizationActive:true,...recorded};
 assert.match(markup(component('EventSponsorships').SponsorDialog,{event,action:'benefit',sponsor,index:0,currency:'USD'}),BOTH);
 assert.match(markup(component('EventFollowUps').FollowUpDialog,{event,person:{...registration,status:'checked_in'},members:[]}),BOTH);
 const attendee={registrationId,displayName:'Current Name',ticketName:'Day',status:'confirmed',version:1,recordedName:'Old Name'};
 const {HelperRoster,HelperDialog}=component('EventHelpers');
 assert.match(markup(HelperRoster,{data:{event,attendees:[attendee]},select(){}}),BOTH);
 assert.match(markup(HelperDialog,{event,attendee}),BOTH);
});

test('a refusal for a merged record shows the sentence and keeps the form open',async()=>{
 const client={request:async()=>merged()},refused=[];
 const sentence=/This record was merged into another one\. Use the current record\./;
 const person={partyId:earlier,displayName:'Chosen Person'};
 const fields={person,ticketTypeId,reason:''};
 const body={requestId:randomUUID(),partyId:earlier,ticketTypeId};
 const opportunity={opportunityId,status:'open',assignmentVersion:1};
 const cases=[
  harness('EventsDialog','default',{client,action:'register',detail,access:owner,recovery:{fields,command:{action:'register',path:'/events/x',body}}}),
  harness('VolunteerDialog','VolunteerDialog',{client,action:'signup',detail:{opportunity},shift,access:owner,recovery:{fields:{person},command:{action:'signup',path:'/x',body}},onReload(){}}),
  harness('EventSponsorships','SponsorDialog',{client,event,action:'create',currency:'USD',access:owner,onRefused:status=>refused.push(status),
   recovery:{fields:{org:{partyId:earlier,displayName:'Chosen Person'},title:'Gold',amount:'1',benefits:['Logo'],reason:'',gift:null},command:{action:'create',path:'/x',body:{...body,currency:'USD'}}}}),
  harness('VolunteerSelfDialog','SelfDialog',{client,opportunity,helper:{identityId:randomUUID(),displayName:'Helper',assigned:false,version:0},onRefused:status=>refused.push(status),
   recovery:{person,command:{action:'access',path:'/x',body:{...body,identityId:randomUUID(),reason:'Self service',assigned:true,expectedVersion:0}}}})
 ];
 for(const dialog of cases){
  await dialog.submit();
  const html=dialog.html();
  assert.match(html,sentence);assert.match(html,/Chosen Person/);
  assert.doesNotMatch(html,/Retry save|Retry this|Reload<\/button>|<fieldset disabled/);
 }
 assert.deepEqual(refused,[]);
});
