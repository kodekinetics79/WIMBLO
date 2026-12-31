import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {transformSync} from 'esbuild';
import {batchTotals,createGiftBatch,focusAfterRemove} from '../src/production/giftBatch.js';
import {giftBatchFor,holdGiftBatches} from '../src/production/giftBatchStore.js';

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
  assert.match(batch.get().rows[0].message,/confirm it’s you/i);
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

// ---- after review ------------------------------------------------------------------------------------------

test('an answer that cannot be read is never "not recorded": the row locks and resends its key',async()=>{
  for(const lost of [failure(201,'unreadable','UNREADABLE_RESPONSE'),failure(400,'unreadable','UNREADABLE_RESPONSE'),failure(408,'timeout'),failure(200,'odd'),failure(302,'moved')]){
    const s=server(call=>call===1?{lose:lost}:null),batch=filled(s.api,['1','2']);
    await batch.post(options);
    assert.deepEqual(statuses(batch),['unknown','draft'],`${lost.status} ${lost.code}`);
    await batch.post(options);
    assert.equal(s.calls[1].key,s.calls[0].key);assert.equal(s.gifts.size,2);
  }
});

test('once unconfirmed, no refusal unlocks the row: only the server confirming it does',async()=>{
  for(const refusal of [failure(201,'x','UNREADABLE_RESPONSE'),failure(408,'x'),failure(400,'x','REQUEST_REFUSED'),failure(404,'x','REQUEST_REFUSED'),
    failure(409,'deadlock','REQUEST_REFUSED'),failure(409,'settings','CONFLICT_REFUSED'),failure(429,'x','RATE_LIMITED'),failure(401,'x','REQUEST_REFUSED')]){
    const s=server(call=>call===1?{lose:failure(0)}:call===2?{refuse:refusal}:null),batch=filled(s.api,['1']);
    await batch.post(options);await batch.post(options);
    assert.deepEqual(statuses(batch),['unknown'],`${refusal.status} ${refusal.code}`);
    batch.setRow(batch.get().rows[0].id,{amount:'9'});
    await batch.post(options);
    assert.equal(s.calls[2].key,s.calls[0].key);assert.deepEqual(statuses(batch),['posted']);assert.equal(s.gifts.size,1);
  }
});

test('stopping lets the row in flight record its outcome and sends no more',async()=>{
  const s=server(),batch=filled({createGift:async(body,key)=>{batch.stop();return s.api.createGift(body,key);}},['1','2','3']);
  await batch.post(options);
  assert.deepEqual(statuses(batch),['posted','draft','draft']);
  assert.deepEqual(batch.get().result.notSent,[2,3]);assert.equal(batch.get().posting,false);
});

test('a kept batch belongs to one person in one organization until cleared',async()=>{
  const make=()=>createGiftBatch({api:server().api,today:'2026-12-28'});
  const mine=giftBatchFor('person-a|tenant-1',make);
  mine.setRow(mine.get().rows[0].id,{amount:'5'});
  assert.equal(giftBatchFor('person-a|tenant-1',make),mine);
  assert.equal(giftBatchFor('person-b|tenant-1',make).unposted(),0);
  assert.equal(giftBatchFor('person-a|tenant-2',make).unposted(),0);
  assert.notEqual(giftBatchFor(null,make),giftBatchFor(null,make),'without an owner nothing is kept');
  holdGiftBatches('person-a').clear();
  assert.equal(giftBatchFor('person-a|tenant-1',make).unposted(),0);
});

test('holding while a run is in flight stops the run',async()=>{
  const s=server(),batch=giftBatchFor('held|t',()=>filled({createGift:async(body,key)=>{holdGiftBatches('held');return s.api.createGift(body,key);}},['1','2']));
  await batch.post(options);
  assert.equal(s.calls.length,1);
});

test('a new row is dated the day it is made; a typed date is carried down',()=>{
  let day='2026-12-28';
  const batch=createGiftBatch({api:server().api,today:()=>day});
  day='2026-12-29';
  batch.refreshDates();
  assert.equal(batch.get().rows[0].giftDate,'2026-12-29','an untouched row follows the day the screen is opened');
  batch.setRow(batch.get().rows[0].id,{amount:'1'});
  day='2026-12-30';batch.addRow();
  assert.deepEqual(batch.get().rows.map(row=>row.giftDate),['2026-12-29','2026-12-30']);
  batch.setRow(batch.get().rows[1].id,{giftDate:'2026-12-01',amount:'2'});
  day='2026-12-31';batch.addRow();batch.refreshDates();
  assert.equal(batch.get().rows[2].giftDate,'2026-12-01');
});

test('focus after removing a row goes to the next open row, then the one before, then Add row',()=>{
  const rows=[{id:1,status:'posted'},{id:2,status:'draft',donor:null},{id:3,status:'draft',donor:donor(3)},{id:4,status:'unknown',donor:donor(4)}];
  assert.equal(focusAfterRemove(rows,2),'fr-batch-3-amount');
  assert.equal(focusAfterRemove(rows,3),'fr-batch-4-remove');
  assert.equal(focusAfterRemove(rows,4),'fr-batch-3-amount');
  assert.equal(focusAfterRemove(rows.slice(0,2),2),'fr-batch-add');
  assert.equal(focusAfterRemove([rows[1]],2),null,'the last row is replaced by an empty one');
});

test('a row\'s server message describes its fieldset',async()=>{
  const s=server(()=>({refuse:failure(400,'The donor was not found.')})),batch=filled(s.api,['1']);
  await batch.post(options);
  const markup=renderToStaticMarkup(React.createElement(load('GiftBatch'),{client:{},batch,currency:'USD',designations:[]}));
  assert.match(markup,/<fieldset aria-describedby="fr-batch-1-message"/);
  assert.match(markup,/id="fr-batch-1-message"[^>]*>The donor was not found\./);
  assert.match(markup,/<button[^>]*id="fr-batch-add"/);
});

test('leaving the screen stops the run',()=>{
  const built=buildSync({entryPoints:[fileURLToPath(new URL('../src/production/GiftBatch.jsx',import.meta.url))],bundle:true,write:false,platform:'node',format:'cjs',loader:{'.css':'empty'},external:['react']});
  const module={exports:{}},cleanups=[];
  const mock={...React,useContext:context=>context._currentValue,useState:value=>[value,()=>{}],useRef:value=>({current:value}),useEffect:effect=>{const off=effect();if(off)cleanups.push(off);}};
  new Function('require','module','exports',built.outputFiles[0].text)(()=>mock,module,module.exports);
  let stopped=0;
  const real=createGiftBatch({api:server().api,today:'2026-12-28'});
  module.exports.default({client:{},batch:{...real,stop:()=>stopped++},currency:'USD'});
  cleanups.forEach(off=>off());
  assert.equal(stopped,1);
});

test('the workspace shows a kept batch only to its owner',()=>{
  const built=buildSync({stdin:{contents:"export {default as Workspace} from './FundraisingWorkspace.jsx';export {giftBatchFor} from './giftBatchStore.js';export {createGiftBatch} from './giftBatch.js';",
    resolveDir:fileURLToPath(new URL('../src/production',import.meta.url))},bundle:true,write:false,platform:'node',format:'cjs',jsx:'automatic',loader:{'.css':'empty','.js':'jsx'},external:['react','react/jsx-runtime']});
  const module={exports:{}},require=createRequire(import.meta.url);
  new Function('require','module','exports',built.outputFiles[0].text)(require,module,module.exports);
  const {Workspace,giftBatchFor:keep,createGiftBatch:make}=module.exports;
  const batch=keep('me|org',()=>make({api:{},today:'2026-12-28'}));
  batch.setRow(batch.get().rows[0].id,{amount:'5'});
  const modules=['core','fundraising'].map(code=>({code,state:'enabled',capabilities:{read:true,write:true}}));
  const seed={settings:{configured:true,baseCurrency:'USD'},reference:{campaigns:[],designations:[]},gifts:{gifts:[],nextCursor:null}};
  const view=batchOwner=>renderToStaticMarkup(React.createElement(Workspace,{client:{},modules,seed,role:'staff',initialTab:'gifts',batchOwner}));
  assert.match(view('me|org'),/Continue batch \(1 not posted\)/);
  assert.match(view('other|org'),/Enter a batch of gifts/);
});

// The app shell, driven without a DOM, over the real batch store.
async function shell({identityId='me',onLogout=async()=>{}}={}){
  const store=await import('../src/production/giftBatchStore.js');
  const source=readFileSync(new URL('../src/production/ProductionApp.jsx',import.meta.url),'utf8');
  let index=0,state=[],effects=[],listener,logouts=0;
  const mock={...React,useState(initial){const i=index++;if(!(i in state))state[i]=typeof initial==='function'?initial():initial;return[state[i],value=>state[i]=typeof value==='function'?value(state[i]):value];},
    useRef(value){const i=index++;return state[i]??={current:value};},useEffect:effect=>effects.push(effect)};
  const client={synthetic:false,clear(){},setCsrf(){},subscribeSession:next=>{listener=next;return()=>{};},
    restore:async()=>({identity:{identityId},membership:{membershipId:'m1',tenantId:'org',role:'staff'}}),
    request:async path=>{if(path==='/auth/logout'){logouts++;await onLogout();return {};}return path==='/auth/tenants'?{memberships:[]}:{modules:[]};}};
  const module={exports:{}},code=transformSync(source,{loader:'jsx',format:'cjs'}).code;
  const require=id=>id==='react'?mock:id.endsWith('.css')?{}:id==='./productionApi.js'?{__esModule:true,productionApi:client}
    :id==='./giftBatchStore.js'?store:{__esModule:true,default:function Stub(){return null;},WordingProvider:({children})=>children};
  new Function('require','module','exports',code)(require,module,module.exports);
  const render=()=>{index=0;effects=[];return module.exports.default({client});};
  const flush=()=>new Promise(resolve=>setTimeout(resolve,0));
  render();effects.forEach(effect=>effect());await flush();
  const workspace=()=>{const find=node=>{if(!node||typeof node!=='object')return null;if(node.props?.onSignOut)return node.props;for(const child of React.Children.toArray(node.props?.children)){const hit=find(child);if(hit)return hit;}return null;};return find(render());};
  // Signs out, answering any question with `answer`; returns what was asked.
  const signOut=async(answer=true)=>{
    const asked=[];
    globalThis.window={confirm:text=>{asked.push(text);return answer;}};
    try{await workspace().onSignOut();}finally{delete globalThis.window;}
    return asked;
  };
  return {signOut,dismiss:()=>workspace().banner.props.onDismiss(),emit:event=>listener(event),logouts:()=>logouts};
}
const kept=(owner,api,amounts=['1'])=>giftBatchFor(owner,()=>filled(api,amounts));
const has=owner=>giftBatchFor(owner,()=>createGiftBatch({api:server().api,today:'2026-12-28'})).unposted();
// A run whose first row is still waiting for its answer.
function waiting(owner){
  const s=server();
  let answer,sent=0;
  const gate=new Promise(resolve=>answer=resolve);
  const batch=kept(owner,{createGift:async(body,key)=>{if(++sent===1)await gate;return s.api.createGift(body,key);}},['1','2','3']);
  const run=batch.post(options);
  return {batch,run,answer,sent:()=>sent};
}

test('sign-out during a run asks first; cancelling keeps the batch and sends no further row',async()=>{
  const app=await shell({identityId:'cancel'}),w=waiting('cancel|org');
  const asked=await app.signOut(false);
  w.answer();await w.run;
  assert.equal(asked.length,1);
  assert.match(asked[0],/0 rows were posted/);assert.match(asked[0],/1 row is unconfirmed/);assert.match(asked[0],/check the gift list before/i);
  assert.equal(app.logouts(),0);
  assert.equal(w.sent(),1);
  assert.equal(has('cancel|org'),2);
  await w.batch.post(options);
  assert.equal(w.sent(),3,'after cancelling, Post works again');
});

test('confirming sign-out during a run stops it before logout, even if Post is pressed meanwhile',async()=>{
  let w;
  const app=await shell({identityId:'confirm',onLogout:async()=>{w.answer();await w.run;await w.batch.post(options);}});
  w=waiting('confirm|org');
  const asked=await app.signOut(true);
  assert.equal(asked.length,1);assert.equal(app.logouts(),1);
  assert.equal(w.sent(),1);
  assert.equal(has('confirm|org'),0);
});

test('sign-out with an unconfirmed row asks and says so',async()=>{
  const app=await shell({identityId:'unsure'}),s=server(call=>call===2?{lose:failure(0)}:null),batch=kept('unsure|org',s.api,['1','2']);
  await batch.post(options);
  const asked=await app.signOut(false);
  assert.match(asked[0]??'',/1 row was posted.*1 row is unconfirmed/s);
  assert.equal(app.logouts(),0);assert.equal(has('unsure|org'),1);
});

test('rows left after others posted are asked about; a batch nobody posted is not',async()=>{
  const half=await shell({identityId:'half'}),batch=kept('half|org',server(call=>call===2?{refuse:failure(400)}:null).api,['1','2']);
  await batch.post(options);
  assert.equal((await half.signOut(false)).length,1);
  const fresh=await shell({identityId:'typed'});
  kept('typed|org',server().api);
  assert.deepEqual(await fresh.signOut(true),[]);
  assert.equal(has('typed|org'),0);
});

test('one person signing out leaves another\'s kept batch, and clears their own in every organization',async()=>{
  kept('a|org',server().api);kept('b|org',server().api);kept('b|other',server().api);
  await (await shell({identityId:'b'})).signOut();
  assert.equal(has('a|org'),1);assert.equal(has('b|org'),0);assert.equal(has('b|other'),0);
});

test('an expired session keeps the batch, and so does signing out to sign in again as the server asked',async()=>{
  const app=await shell({identityId:'stale'});
  kept('stale|org',server().api);
  app.emit({type:'expired'});
  assert.equal(has('stale|org'),1);
  const again=await shell({identityId:'stale'});
  again.emit({type:'sign-in-again'});
  assert.deepEqual(await again.signOut(),[]);
  assert.equal(has('stale|org'),1);
});

test('cancelling the sign-in confirmation makes the next sign-out an ordinary one',async()=>{
  const app=await shell({identityId:'dismissed'});
  kept('dismissed|org',server().api);
  app.emit({type:'sign-in-again'});app.dismiss();
  await app.signOut();
  assert.equal(has('dismissed|org'),0);
});
