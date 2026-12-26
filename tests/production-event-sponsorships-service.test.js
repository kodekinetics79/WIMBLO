import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createEventSponsorshipService} from '../server/production/eventSponsorships.js';

const tenantId=randomUUID(),eventId=randomUUID(),partyId=randomUUID(),giftId=randomUUID(),actor=randomUUID();
const auth={tenantId,identityId:actor,membership:{role:'admin',status:'active'},tenant:{status:'active'}};
const role=value=>({...auth,membership:{...auth.membership,role:value}});
const create=()=>({auth,eventId,action:'create',body:{requestId:randomUUID(),partyId,title:'Community partner',amountCents:9000,currency:'USD',benefits:['Table','Sign']}});
const change=(sponsorshipId,action,expectedVersion,extra={})=>({auth,eventId,sponsorshipId,action,body:{
 requestId:randomUUID(),expectedVersion,...(action==='benefit'?{index:0,completed:true}:{giftId,giftVersion:1}),
 ...(action==='unlink'?{reason:'Allocation correction'}:{}),...extra}});

function fixture(){
 const gift={gift_id:giftId,version:1,gift_date:'2026-12-20',amount_cents:'5000',status:'posted',eligible:true};
 const state={role:'admin',event:{status:'open'},org:{active:true},currency:'USD',gift,dates:'2026-12-20T23:59:59Z',
  agreements:[],actions:[],receipts:new Map(),audits:[]};
 const one=value=>({rows:value?[value]:[]});
 const db={async query(sql,args){
  if(sql.includes('wimblo_crm_write_gate()')||sql.includes('pg_advisory_xact_lock'))return one();
  assert.equal(args[0],tenantId);
  if(sql.includes('/*party:unmerged*/'))return {rows:[]};
  switch(sql.match(/\/\*sponsor:([a-z-]+)\*\//)?.[1]){
   case 'actor':
    assert.match(sql,/wimblo_crm_customization_role/);
    assert.match(sql,/FOR SHARE/);
    return one({role:state.role});
   case 'event':
    assert.match(sql,/FOR (UPDATE|SHARE)/);
    return one(args[1]===eventId?state.event:null);
   case 'settings':return one(state.currency?{base_currency:state.currency}:null);
   case 'organization':
    assert.match(sql,/party_type='organization'/);
    assert.match(sql,/import_retired_at IS NULL/);
    return one(args[1]===partyId?state.org:null);
   case 'duplicate':
    return one(state.agreements.find(r=>r.event_id===args[1]&&r.party_id===args[2]&&r.title.toLowerCase()===args[3].toLowerCase()));
   case 'request':return one(state.receipts.get(args[1]));
   case 'remember':{
    const [,key,actor_identity_id,request_sha256,result]=args;
    state.receipts.set(key,{actor_identity_id,request_sha256,result:JSON.parse(result)});
    break;
   }
   case 'create':{
    const [,event_id,sponsorship_id,party_id,title,amount_cents,currency,benefits]=args;
    state.agreements.push({event_id,sponsorship_id,party_id,title,amount_cents,currency,benefits:JSON.parse(benefits),display_name:'Community club'});
    break;
   }
   case 'agreements':
    return {rows:state.agreements.filter(r=>args[1]===r.event_id&&(!args[2]||r.sponsorship_id===args[2]))
     .map(row=>({...row,organization_active:sql.includes('AS organization_active')&&state.org.active}))};
   case 'history':
    return {rows:state.actions.filter(a=>a.event_id===args[1]&&(!args[2]||a.sponsorship_id===args[2])).map(a=>({...a,
     current_gift_version:state.gift.version,gift_status:state.gift.status}))};
   case 'eligible':
    for(const constraint of ["gift_type='sponsorship'","gift_kind='one_time'","status='posted'",'pledge_id IS NULL',
     'grant_gift_links','unlinked_at IS NULL','wimblo_crm_event_gift_in_use','amount_cents<=','LIMIT 51'])assert.ok(sql.includes(constraint),constraint);
    assert.deepEqual(args.slice(1,3),[partyId,'USD']);
    state.remaining=args[3];
    return {rows:state.page.slice(args[4],args[4]+51)};
   case 'gift':
    assert.match(sql,/FOR UPDATE/);
    assert.match(sql,/wimblo_crm_event_gift_in_use/);
    return one(args[4]===giftId?gift:null);
   case 'action':{
    const [,event_id,sponsorship_id,version,action,benefit_index,completed,gift_id,gift_version,amount_cents,gift_date,reason]=args;
    state.actions.push({event_id,sponsorship_id,version,action,benefit_index,completed,gift_id,gift_version,amount_cents,gift_date,reason});
    break;
   }
   default:assert.fail(sql);
  }
  return {rowCount:1};
 }};
 const service=createEventSponsorshipService({
  tenantPool:{async withTransaction(id,run){assert.equal(id,tenantId);return run(db);}},
  clock:()=>new Date(state.dates),
  moduleService:{async authorize({tenantId:id,code,action},session){
   assert.equal(id,tenantId);assert.equal(action,'write');assert.equal(session,db);
   return {allowed:code!==state.disabled};
  }},
  auditService:{async assertActor(session,id,identityId,context){
   assert.equal(session,db);assert.equal(id,tenantId);assert.equal(identityId,context.identityId);
  },async recordInTransaction(session,entry){
   assert.equal(session,db);
   if(state.auditError)throw new Error('Audit failure');
   state.audits.push(entry);
  }}
 });
 return {state,service,mutate:service.mutate,read:async()=>(await service.list({auth,eventId})).sponsorships[0]};
}

test('create once per title and organization with receipt bound to actor and canonical payload',async()=>{
 const {state,mutate,read}=fixture(),input=create(),saved=await mutate(input);
 assert.deepEqual(saved,{requestId:input.body.requestId,sponsorshipId:saved.sponsorshipId,version:1,replayed:false});
 assert.deepEqual(await mutate(input),{...saved,replayed:true});
 await assert.rejects(mutate({...input,auth:{...auth,identityId:randomUUID()}}),{status:409});
 await assert.rejects(mutate({...input,body:{...input.body,title:'Updated'}}),{status:409});
 await assert.rejects(mutate({...input,body:{...create().body,title:'COMMUNITY PARTNER'}}),{status:409});
 assert.deepEqual(state.audits.map(a=>[a.action,a.targetType,a.transactionKey,a.details]),[
  ['events.sponsorship_created','event_sponsorship',input.body.requestId,{eventId,version:1}]
 ]);
 const snapshot=await read();
 assert.deepEqual(snapshot.benefits,[{name:'Table',completed:false},{name:'Sign',completed:false}]);
 assert.equal(snapshot.balanceCents,9000);
 assert.equal(snapshot.receivedCents,0);
});

test('missing or nonstandard settings, closed events and invalid organizations prevent new agreements',async()=>{
 const {state,service,mutate}=fixture();
 for(const currency of [null,'JPY','KWD']){
  state.currency=currency;
  assert.deepEqual(await service.list({auth,eventId}),{currency:null,sponsorships:[]});
  await assert.rejects(mutate(create()),{status:409});
 }
 state.currency='CAD';
 await assert.rejects(mutate(create()),{status:409});
 state.currency='USD';state.event.status='closed';
 await assert.rejects(mutate(create()),{status:409});
 state.event.status='open';state.org.active=false;
 await assert.rejects(mutate(create()),{status:409});
 const input=create();
 await assert.rejects(mutate({...input,body:{...input.body,partyId:randomUUID()}}),{status:404});
 await assert.rejects(mutate({...input,eventId:randomUUID()}),{status:404});
 assert.equal(state.receipts.size,0);
});

test('staff can fulfill benefits after close but cannot see candidates or link funds',async()=>{
 const {state,service,mutate}=fixture(),{sponsorshipId}=await mutate(create());
 state.event.status='closed';state.role='staff';
 const staff=role('staff');
 const input={...change(sponsorshipId,'benefit',1),auth:staff};
 assert.equal((await mutate(input)).version,2);
 assert.equal((await service.list({auth:staff,eventId})).sponsorships[0].benefits[0].completed,true);
 await assert.rejects(mutate({...change(sponsorshipId,'benefit',2),auth:staff}),{status:409});
 await assert.rejects(mutate({...change(sponsorshipId,'benefit',1,{index:1}),auth:staff}),{status:409});
 await assert.rejects(mutate({...change(sponsorshipId,'link',2),auth:staff}),{status:403});
 await assert.rejects(service.eligible({auth:staff,eventId,sponsorshipId}),{status:403});
 assert.deepEqual(state.audits.map(a=>a.action),['events.sponsorship_created','events.sponsorship_benefit']);
});

test('future gifts reserve capacity, become received at UTC midnight, and release on refund without losing their snapshot',async()=>{
 const {state,service,mutate,read}=fixture(),{sponsorshipId}=await mutate(create());
 state.gift.gift_date='2026-12-21';state.page=[];
 const link=change(sponsorshipId,'link',1);
 const receipt=await mutate(link);
 assert.deepEqual(await mutate(link),{...receipt,replayed:true});
 const amounts=async()=>{const item=await read();return [item.reservedCents,item.receivedCents,item.balanceCents];};
 assert.deepEqual(await amounts(),[5000,0,9000]);
 await service.eligible({auth,eventId,sponsorshipId});
 assert.equal(state.remaining,4000);
 state.dates='2026-12-21T00:00:00Z';
 assert.deepEqual(await amounts(),[0,5000,4000]);
 state.gift.version=2;state.gift.status='refunded';
 assert.deepEqual(await amounts(),[0,0,9000]);
 assert.deepEqual((await read()).links,[{giftId,amountCents:5000,giftDate:'2026-12-21',giftVersion:2,status:'refunded',linked:true}]);
 await assert.rejects(mutate(change(sponsorshipId,'unlink',2)),{status:409});
 state.org.active=false;
 await mutate(change(sponsorshipId,'unlink',2,{giftVersion:2}));
 assert.equal((await read()).links[0].linked,false);
 assert.deepEqual(state.audits.map(a=>a.action),['events.sponsorship_created','events.sponsorship_link','events.sponsorship_unlink']);
});

test('each relink preserves the earlier release without counting its amount twice',async()=>{
 const {mutate,read}=fixture(),{sponsorshipId}=await mutate(create());
 await mutate(change(sponsorshipId,'link',1));
 await mutate(change(sponsorshipId,'unlink',2));
 await mutate(change(sponsorshipId,'link',3));
 const item=await read();
 assert.equal(item.receivedCents,5000);
 assert.equal(item.version,4);
 assert.deepEqual(item.links.map(a=>a.linked),[false,true]);
});

test('eligible gifts page in groups of 50 and mutation always rechecks scope, version, capacity and eligibility',async()=>{
 const {state,mutate,service}=fixture(),{sponsorshipId}=await mutate(create());
 state.page=Array.from({length:51},()=>({...state.gift,gift_id:randomUUID()}));
 const args={auth,eventId,sponsorshipId};
 const first=await service.eligible({...args,offset:0});
 assert.equal(first.gifts.length,50);
 assert.equal(first.nextOffset,50);
 const next=await service.eligible({...args,offset:50});
 assert.deepEqual(next,{gifts:[{giftId:state.page[50].gift_id,amountCents:5000,giftDate:'2026-12-20',version:1}],nextOffset:null});
 await assert.rejects(mutate(change(randomUUID(),'link',1)),{status:404});
 await assert.rejects(mutate(change(sponsorshipId,'link',1,{giftId:randomUUID()})),{status:404});
 await assert.rejects(mutate(change(sponsorshipId,'link',1,{giftVersion:2})),{status:409});
 state.gift.eligible=false;
 await assert.rejects(mutate(change(sponsorshipId,'link',1)),{status:409});
 state.gift.eligible=true;state.gift.amount_cents='9001';
 await assert.rejects(mutate(change(sponsorshipId,'link',1)),{status:409});
 assert.equal(state.actions.length,0);
});

test('current access applies even on replay, and audit failures never write receipts',async()=>{
 const {service,state,mutate}=fixture(),input=create();
 await mutate(input);
 for(const value of ['viewer','helper']){
  await assert.rejects(service.list({auth:role(value),eventId}),{status:403});
 }
 for(const code of ['events','fundraising','core']){
  state.disabled=code;
  await assert.rejects(mutate(input),{status:403});
 }
 state.disabled=null;state.auditError=true;
 await assert.rejects(mutate(change(state.agreements[0].sponsorship_id,'benefit',1)),/Audit failure/);
 assert.equal(state.receipts.size,1);
});

test('organization eligibility changes without hiding history or preventing corrective unlink',async()=>{
 const {state,read,mutate,service}=fixture(),{sponsorshipId}=await mutate(create());
 assert.equal((await read()).organizationActive,true);
 await mutate(change(sponsorshipId,'link',1));
 const before=await read();
 state.org.active=false;
 assert.deepEqual(await read(),{...before,organizationActive:false});
 await assert.rejects(service.eligible({auth,eventId,sponsorshipId}),{status:409});
 await assert.rejects(mutate(change(sponsorshipId,'benefit',2)),{status:409});
 await assert.rejects(mutate(change(sponsorshipId,'link',2)),{status:409});
 await mutate(change(sponsorshipId,'unlink',2));
 const released=await read();
 assert.equal(released.organizationActive,false);
 assert.equal(released.links[0].linked,false);
 assert.equal(released.receivedCents,0);
 state.org.active=true;
 assert.equal((await read()).organizationActive,true);
});
