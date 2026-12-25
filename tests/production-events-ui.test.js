import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import * as states from '../src/production/EventsStates.jsx';

const html=model=>renderToStaticMarkup(model);
test('Events has distinct truthful loading, empty, denied, unavailable, suspended, provider-disabled, conflict and retry states',()=>{
 assert.match(html(states.loadingState('Loading events…')),/Loading events/);
 assert.match(html(states.emptyState('No events yet','This is a successful empty result.')),/successful empty result/);
 assert.match(html(states.errorState({kind:'forbidden',message:'You do not have permission.'})),/Access required/);
 assert.match(html(states.errorState({kind:'unavailable',message:'Events is not available.'})),/Events unavailable/);
 assert.match(html(states.readOnlyBanner('suspended')),/read and export only/);
 assert.match(html(states.providerState({provider:'Online ticket payment',enabled:false,message:'Payment provider is not configured.'})),/Payment provider is not configured/);
 assert.match(html(states.errorState({kind:'conflict',message:'Changed'},{onReload:()=>{}})),/Reload/);
 assert.match(html(states.errorState({kind:'network',message:'Workspace unreachable'},{onRetry:()=>{}})),/Try again/);
});
test('Events access gates public registration, helpers, viewers, financial links and check-in reversal',async()=>{
 const mods=[{code:'core',state:'enabled',capabilities:['read','write']},{code:'events',state:'enabled',capabilities:['read','write']},{code:'fundraising',state:'enabled',capabilities:['read']}];
 const {eventsAccess}=await import('../src/production/EventsApi.js');
 const staff=eventsAccess(mods,'staff');assert.equal(staff.canRead,true);assert.equal(staff.canWrite,true);assert.equal(staff.canCheckIn,true);assert.equal(staff.canLinkPayments,true);assert.equal(staff.canReverseCheckIn,false);
 const viewer=eventsAccess(mods,'viewer');assert.equal(viewer.canRead,true);assert.equal(viewer.canWrite,false);
 const helper=eventsAccess(mods,'helper');assert.equal(helper.canRead,false);assert.equal(helper.canCheckIn,true);assert.equal(helper.helperOnly,true);
 assert.equal(eventsAccess(mods.map(m=>m.code==='fundraising'?{...m,state:'disabled'}:m),'staff').canLinkPayments,false);
 assert.equal(eventsAccess([mods[0],{...mods[1],state:'suspended'}],'staff').readOnly,true);
});
test('production Events UI has no synthetic fallback and exposes the principal workflow controls',()=>{
 const source=readFileSync(new URL('../src/production/EventsWorkspace.jsx',import.meta.url),'utf8');
 assert.doesNotMatch(source,/synthetic|placeholder metrics|sample event/i);
 for(const text of ['Create event','Publish','Ticket types','Registrations','Waitlist','Issue ticket','Check in','Sponsorships','Payment links','Event tasks'])assert.match(source,new RegExp(text,'i'),text);
 assert.match(source,/public registration/i);
});
