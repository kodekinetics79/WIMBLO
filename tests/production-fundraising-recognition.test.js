import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readRecognition,listRecognition,writeRecognition} from '../server/production/fundraisingRecognition.js';

const tenantId=randomUUID(),identityId=randomUUID(),partyId=randomUUID(),giftId=randomUUID();
const stamp='2026-12-20T20:55:00.000Z';
const grant={requestId:randomUUID(),expectedGiftVersion:2,expectedRevision:0,partyId,kind:'soft_credit',action:'grant'};
function fixture(){
 const gift={gift_id:giftId,party_id:randomUUID(),status:'posted',gift_type:'cash',version:2};
 const party={party_id:partyId,status:'active',display_name:'Alex'};
 const history=[],events=[];
 const db={query:async(sql,args)=>{
  if(sql.includes('/*recognition:audit*/')){
   assert.match(sql,/wimblo.audit_transaction_key/);
   assert.equal(args[0],history.at(-1).request_id);
   return {rows:[]};
  }
  assert.equal(args[0],tenantId);
  const single=item=>({rows:item?[item]:[]});
  if(sql.includes('/*recognition:request*/'))return single(history.find(r=>r.request_id===args[1]));
  if(sql.includes('/*recognition:gift*/')){
   assert.match(sql,/FOR UPDATE/);
   return single(args[1]===giftId?gift:null);
  }
  if(sql.includes('/*recognition:party*/')){
   assert.match(sql,/FOR SHARE/);
   return single(args[1]===partyId?party:null);
  }
  if(sql.includes('/*recognition:history*/'))return {rows:[...history].reverse()};
  if(sql.includes('/*recognition:insert*/')){
   const [,gift_id,revision,recognition_id,request_id,actor_identity_id,action,party_id,kind,reason,expected_gift_version,created_at]=args;
   history.push({gift_id,revision,recognition_id,request_id,actor_identity_id,action,party_id,kind,reason,expected_gift_version,created_at});
   return {rowCount:1};
  }
  if(sql.includes('/*recognition:event*/')){
   assert.equal(args[2],giftId);
   assert.equal(args[4],identityId);
   events.push({action:args[3],details:JSON.parse(args[5])});
   return {rowCount:1};
  }
  assert.fail(sql);
 }};
 return {gift,party,events,history,write:(input,extra={})=>writeRecognition(db,{tenantId,giftId,identityId,input,stamp,...extra})};
}

test('same-actor exact replay predates freshness checks; withdrawal remains possible after closure',async()=>{
 const f=fixture(),saved=await f.write(grant);
 assert.equal(saved.revision,1);
 assert.equal(saved.replayed,false);
 f.gift.version=3;f.gift.status='refunded';f.party.status='inactive';
 assert.deepEqual(await f.write(grant),{...saved,replayed:true});
 await assert.rejects(f.write(grant,{identityId:randomUUID()}),{status:409});
 await assert.rejects(f.write({...grant,kind:'in_memory'}),{status:409});
 await assert.rejects(f.write({...grant,requestId:randomUUID()}),{status:409});
 const {recognitionId}=saved;
 const remove={requestId:randomUUID(),recognitionId,expectedGiftVersion:3,expectedRevision:1,action:'withdraw',reason:'Entered in error'};
 const withdrawn=await f.write(remove);
 assert.equal(withdrawn.revision,2);
 assert.deepEqual(await f.write(remove),{...withdrawn,replayed:true});
 await assert.rejects(f.write({...remove,reason:'Changed'}),{status:409});
 await assert.rejects(f.write({...remove,requestId:randomUUID(),expectedRevision:2}),{status:409});
 assert.deepEqual(f.events,[
  {action:'gift.recognition_granted',details:{recognitionId,kind:'soft_credit'}},
  {action:'gift.recognition_withdrawn',details:{recognitionId,kind:'soft_credit'}}
 ]);
 assert.equal(f.history.length,2);
});

test('inactive, donor soft credit, fee, unknown party and duplicate grants cannot create events',async()=>{
 const f=fixture();
 f.party.status='inactive';
 await assert.rejects(f.write(grant),{status:409});
 f.party.status='active';f.gift.party_id=partyId;
 await assert.rejects(f.write(grant),{status:409});
 f.gift.gift_type='fee_payment';
 await assert.rejects(f.write({...grant,kind:'in_memory'}),{status:409});
 f.gift.gift_type='cash';
 await assert.rejects(f.write({...grant,partyId:randomUUID()}),{status:404});
 const tribute={...grant,kind:'in_memory'};
 await f.write(tribute);
 await assert.rejects(f.write({...tribute,expectedRevision:1,requestId:randomUUID()}),{status:409});
 assert.equal(f.events.length,1);
});

test('the recognition cap reserves room for every outstanding withdrawal',async()=>{
 const f=fixture();
 for(let i=1;i<=50;i++)f.history.push({recognition_id:randomUUID(),party_id:i===1?partyId:randomUUID(),kind:'in_honor',action:'grant',revision:i});
 await assert.rejects(f.write({...grant,expectedRevision:50}),{status:409});
 const remove={requestId:randomUUID(),recognitionId:f.history[0].recognition_id,expectedGiftVersion:2,expectedRevision:50,action:'withdraw',reason:'Correct record'};
 const result=await f.write(remove);
 assert.equal(result.revision,51);
 assert.equal(f.events.length,1);
});

test('party lookup and gift detail preserve only the scoped recognition fields',async()=>{
 const recognitionId=randomUUID();
 const row={gift_id:giftId,gift_date:'2026-12-01',external_ref:'Hist-1',gift_version:2,revision:1,recognition_id:recognitionId,
  kind:'soft_credit',party_id:partyId,display_name:'Alex',party_status:'inactive',gift_status:'posted',gift_type:'cash',donor_id:identityId,
  created_at:stamp,withdrawn_at:null,reason:null,actor_identity_id:identityId};
 const db={query:async(sql,args)=>{
  assert.equal(args[0],tenantId);
  assert.match(sql,/tenant_id=\$1/);
  return {rows:args[1]===giftId||args[1]===partyId?[row]:[]};
 }};
 const expected={recognitionId,kind:'soft_credit',partyId,displayName:'Alex',status:'ineligible',createdAt:stamp,withdrawnAt:null,reason:null};
 assert.deepEqual(await readRecognition(db,{tenantId,giftId}),{giftId,giftVersion:2,revision:1,entries:[expected]});
 assert.deepEqual(await listRecognition(db,{tenantId,partyId}),{partyId,entries:[{...expected,giftId,giftDate:row.gift_date,externalRef:'Hist-1'}],hasMore:false});
 await assert.rejects(listRecognition(db,{tenantId,partyId:randomUUID()}),{status:404});
 await assert.rejects(readRecognition(db,{tenantId,giftId:randomUUID()}),{status:404});
});
