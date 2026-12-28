import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {batchTotals,createGiftBatch} from '../src/production/giftBatch.js';

const id=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const donor=n=>({partyId:id(n),displayName:`Donor ${n}`}),fund=id(90);
const options={currency:'USD',locale:'en-US'};
const failure=(status,message='refused',code)=>Object.assign(new Error(message),{status,code:code||(status?'X':'NETWORK_ERROR')});

// A stand-in for the server's idempotency rule: one gift per key, a replay returns it.
function server(plan=()=>null){
  const gifts=new Map(),calls=[];
  return {gifts,calls,api:{async createGift(body,key){
    calls.push({body,key});
    const outcome=plan(calls.length,body,key)||{};
    if(outcome.refuse)throw outcome.refuse;
    if(!gifts.has(key))gifts.set(key,{...body,giftId:id(500+gifts.size)});
    if(outcome.lose)throw outcome.lose;
    return gifts.get(key);
  }}};
}
function filled(api,amounts){
  let keys=0;
  const batch=createGiftBatch({api,today:'2026-12-28',newKey:()=>`key-${++keys}`});
  amounts.forEach((amount,index)=>{
    if(index)batch.addRow();
    batch.setRow(batch.get().rows[index].id,{donor:donor(index+1),amount,designationId:fund});
  });
  return batch;
}
const statuses=batch=>batch.get().rows.map(row=>row.status);

test('running count and total are exact cents and ignore an untouched row',()=>{
  const batch=filled(server().api,['0.10','0.20','19.99']);
  batch.addRow();
  assert.deepEqual(batchTotals(batch.get().rows),{count:3,totalCents:2029,unreadable:0});
  batch.setRow(batch.get().rows[0].id,{amount:'1,000'});
  assert.deepEqual(batchTotals(batch.get().rows),{count:3,totalCents:2019,unreadable:1});
});

test('a new row carries the date, method and fund of the row before it',()=>{
  const batch=filled(server().api,['5']);
  batch.setRow(batch.get().rows[0].id,{giftDate:'2026-12-20',paymentMethod:'cash'});
  batch.addRow();
  const row=batch.get().rows[1];
  assert.deepEqual([row.giftDate,row.paymentMethod,row.designationId,row.amount,row.donor],['2026-12-20','cash',fund,'',null]);
});

test('each row is posted once through the single-gift route body, with its own key',async()=>{
  const s=server(),batch=filled(s.api,['25.00','4.35']);
  batch.setRow(batch.get().rows[0].id,{externalRef:' 1041 '});
  await batch.post(options);
  assert.deepEqual(s.calls[0].body,{partyId:id(1),giftDate:'2026-12-28',amountCents:2500,currency:'USD',giftType:'cash',paymentMethod:'check',giftKind:'one_time',
    externalRef:'1041',allocations:[{designationId:fund,amountCents:2500}]});
  assert.deepEqual(s.calls.map(call=>call.key),['key-1','key-2']);
  assert.deepEqual(statuses(batch),['posted','posted']);
  await batch.post(options);
  assert.equal(s.calls.length,2,'posted rows are never sent again');
});

test('a double click sends one request per row',async()=>{
  const s=server(),batch=filled(s.api,['1','2']);
  await Promise.all([batch.post(options),batch.post(options)]);
  assert.equal(s.calls.length,2);assert.equal(s.gifts.size,2);
});

test('one invalid row stops the whole batch before anything is sent',async()=>{
  const s=server(),batch=filled(s.api,['1','1.005']);
  await batch.post(options);
  assert.equal(s.calls.length,0);
  assert.match(batch.get().rows[1].errors.a0a,/two decimal/i);
  assert.match(batch.get().result.problem,/row 2/i);
});

test('a count or total that does not match the paper stops the batch',async()=>{
  const s=server(),batch=filled(s.api,['10','20']);
  batch.setExpected('total','31.00');await batch.post(options);
  assert.equal(s.calls.length,0);assert.match(batch.get().result.problem,/total/i);
  batch.setExpected('total','30.00');batch.setExpected('count','3');await batch.post(options);
  assert.equal(s.calls.length,0);assert.match(batch.get().result.problem,/count/i);
  batch.setExpected('count','2');await batch.post(options);
  assert.equal(s.gifts.size,2);
});

test('a refused row is named, the others post, and an edit gets a new key',async()=>{
  const s=server(call=>call===2?{refuse:failure(409,'That fund is closed.','CONFLICT_REFUSED')}:null),batch=filled(s.api,['1','2','3']);
  await batch.post(options);
  assert.deepEqual(statuses(batch),['posted','failed','posted']);
  assert.deepEqual(batch.get().result,{problem:'',posted:[1,3],failed:[2],unknown:[],notSent:[]});
  assert.equal(batch.get().rows[1].message,'That fund is closed.');
  batch.setRow(batch.get().rows[1].id,{amount:'2.50'});
  await batch.post(options);
  assert.deepEqual(statuses(batch),['posted','posted','posted']);
  assert.equal(s.calls.at(-1).key,'key-4');assert.equal(s.gifts.size,3);
});

test('a lost answer locks the row, stops the run, and a retry records it once',async()=>{
  const s=server(call=>call===2?{lose:failure(0)}:null),batch=filled(s.api,['1','2','3']);
  await batch.post(options);
  assert.deepEqual(statuses(batch),['posted','unknown','draft']);
  assert.deepEqual(batch.get().result,{problem:'',posted:[1],failed:[],unknown:[2],notSent:[3]});
  batch.setRow(batch.get().rows[1].id,{amount:'9'});
  assert.equal(batch.get().rows[1].amount,'2','an unconfirmed row cannot be edited into a second gift');
  await batch.post(options);
  assert.equal(s.calls[2].key,s.calls[1].key);assert.deepEqual(s.calls[2].body,s.calls[1].body);
  assert.deepEqual(statuses(batch),['posted','posted','posted']);assert.equal(s.gifts.size,3);
});

test('a stale sign-in on the retry does not unlock an unconfirmed row',async()=>{
  const s=server(call=>call===1?{lose:failure(503)}:call===2?{refuse:failure(403,'x','SIGN_IN_AGAIN')}:null),batch=filled(s.api,['1']);
  await batch.post(options);await batch.post(options);
  assert.deepEqual(statuses(batch),['unknown']);
});

test('a session refusal stops the run and leaves the rest unsent and editable',async()=>{
  const s=server(()=>({refuse:failure(403,'x','SIGN_IN_AGAIN')})),batch=filled(s.api,['1','2']);
  await batch.post(options);
  assert.equal(s.calls.length,1);
  assert.deepEqual(statuses(batch),['failed','draft']);
  assert.match(batch.get().rows[0].message,/sign in again/i);
});

test('the batch says when there is unposted work, and a finished batch can be cleared',async()=>{
  const batch=filled(server().api,['1']);
  assert.equal(batch.unposted(),1);
  await batch.post(options);
  assert.equal(batch.unposted(),0);
  batch.reset();
  assert.equal(batch.get().rows.length,1);assert.equal(batch.get().rows[0].amount,'');assert.equal(batch.get().result,null);
});

function load(name){
  const entry=fileURLToPath(new URL(`../src/production/${name}.jsx`,import.meta.url));
  const built=buildSync({entryPoints:[entry],bundle:true,write:false,platform:'node',format:'cjs',loader:{'.css':'empty'},external:['react']});
  const module={exports:{}};
  new Function('require','module','exports',built.outputFiles[0].text)(()=>React,module,module.exports);
  return module.exports.default;
}

test('the screen labels every field per row, shows count and total, and names what happened',async()=>{
  const s=server(call=>call===2?{refuse:failure(400,'The donor was not found.')}:null),batch=filled(s.api,['12.50','7.50']);
  await batch.post(options);
  const markup=renderToStaticMarkup(React.createElement(load('GiftBatch'),{client:{},batch,currency:'USD',locale:'en-US',
    designations:[{designationId:fund,name:'Housing',status:'active'}],onClose(){}}));
  for(const label of ['Gift date, row 2','Amount, row 2','Payment method, row 2','Designation, row 2','Check number or reference, row 2','Expected count','Expected total'])
    assert.match(markup,new RegExp(label));
  assert.match(markup,/2 gifts/);assert.match(markup,/\$20\.00/);
  assert.match(markup,/Posted row 1\./);assert.match(markup,/Not recorded: row 2/);assert.match(markup,/The donor was not found/);
  assert.match(markup,/role="alert"/);
  assert.doesNotMatch(markup,/type="submit"/,'Enter must never post the stack');
});
