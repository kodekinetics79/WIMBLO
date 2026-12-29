import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createSettlementsApi,buildSettlement,checkMatch,settlementCommand,verifyReceipt} from '../src/production/PaymentsSettlementApi.js';
const settlementId=randomUUID(),intentId=randomUUID(),postingId=randomUUID(),actorIdentityId=randomUUID();
const createdAt='2026-12-13T00:00:00.000Z';
const fields={currency:'KWD',gross:'12.346',fee:'0.123',refund:'2.001',loss:'0',net:'10.222'};
const amounts={currency:'KWD',currencyScale:3,grossMinor:12346,feeMinor:123,refundMinor:2001,lossMinor:0,netMinor:10222};
const unmatched={settlementId,version:1,status:'unmatched',...amounts,createdAt,updatedAt:createdAt,postingId:null,intentId:null,intentVersion:null};
const matched={...unmatched,status:'matched',version:2,intentId,intentVersion:3};
const posted={...matched,status:'posted',version:3,postingId};
const capture={provider:'test',intent:{intentId,version:3,status:'simulated',amountMinor:12346,currency:'KWD',currencyScale:3},
 settlement:null,balances:{capturedMinor:12346,refundedMinor:2001,lostMinor:0,availableMinor:10345,disputedMinor:0}};
const linked={...capture,settlement:{settlementId,status:'matched',version:2}};
const actor={role:'admin',admin:true,writable:true};
const detail=settlement=>({settlement,page:1,hasMore:false,events:['create','match','post'].slice(0,settlement.version).map((action,i)=>
 ({action,version:i+1,actorIdentityId,at:createdAt,intentId:i?intentId:null,intentVersion:i?3:null})).reverse(),
 // The server sends what happened since posting with every posted settlement.
 ...(settlement.status==='posted'?{afterPosting:{refundedMinor:0,lostMinor:0,disputedMinor:0}}:{})});
const run=(action,row,candidate,access=actor,provider='test')=>settlementCommand(access,provider,action,row,candidate,fields);
test('independent explicit payout inputs enforce exact currency units, zero net and arithmetic without rounding',()=>{
 assert.deepEqual(buildSettlement(fields),amounts);
 for(const patch of [{currency:'JPY'},{currency:'USD'},{net:'10.223'},{fee:''},{refund:''},{loss:''},{loss:'-1'},
  {gross:'0'},{gross:'9007199254740.992'},{currency:'ZZZ'}])assert.throws(()=>buildSettlement({...fields,...patch}));
 for(const [currency,gross,fee,expected] of [['USD','1.10','1.10',110],['JPY','9','9',9],['KWD','0.001','0.001',1]]){
  const totals=buildSettlement({currency,gross,fee,refund:'0',loss:'0',net:'0'});
  assert.equal(totals.netMinor,0);assert.equal(totals.grossMinor,expected);
 }
});
test('only a current available capture with exact scale, gross, losses and refunds is matchable',()=>{
 checkMatch(unmatched,capture);checkMatch(matched,linked);
 for(const patch of [{settlement:linked.settlement},{intent:{...capture.intent,status:'prepared'}},{intent:{...capture.intent,currency:'USD'}},
  {intent:{...capture.intent,currencyScale:0}},...['disputedMinor','lostMinor','refundedMinor','capturedMinor'].map(key=>({balances:{...capture.balances,[key]:1}}))]){
  assert.throws(()=>checkMatch(unmatched,{...capture,...patch}));
 }
 assert.throws(()=>checkMatch(matched,capture));
 assert.throws(()=>checkMatch({...matched,intentVersion:2},linked));
});
test('commands use exact versions and no payer details, real provider actions or changes after posting',()=>{
 for(const [action,row,candidate,expected] of [['create',null,null,amounts],['match',unmatched,capture,{expectedVersion:1,intentId,intentVersion:3}],
  ['unmatch',matched,linked,{expectedVersion:2}],['post',matched,linked,{expectedVersion:2,intentVersion:3}]]){
  const cmd=run(action,row,candidate);
  assert.deepEqual(cmd.body,{requestId:cmd.body.requestId,...expected});
  assert.throws(()=>run(action,row,candidate,actor,'disabled'));
  assert.throws(()=>run(action,row,candidate,{...actor,writable:false}));
  assert.throws(()=>run(action,row,candidate,{...actor,role:'staff'}));
  assert.throws(()=>run(action,posted,candidate));
 }
 assert.throws(()=>run('post',unmatched,capture));assert.throws(()=>run('match',matched,capture));
});
test('directory and paged detail validate money, history and unique IDs before display',async()=>{
 const api=result=>createSettlementsApi({request:async()=>result});
 for(const settlement of [unmatched,matched,posted])assert.deepEqual(await api(detail(settlement)).detail(settlementId,1),detail(settlement));
 for(const patch of [{status:'paid'},{postingId:null},{intentId:null},{intentVersion:1},{feeMinor:-1},{netMinor:10223},{version:2},{currencyScale:0}]){
  await assert.rejects(api(detail({...posted,...patch})).detail(settlementId,1));
 }
 for(const patch of [{hasMore:true},{page:2},{events:[]},{events:detail(posted).events.reverse()},
  {events:detail(posted).events.map(e=>({...e,actorIdentityId:'???'}))}])await assert.rejects(api({...detail(posted),...patch}).detail(settlementId,1));
 await assert.rejects(api({settlements:[posted,posted],page:1,hasMore:false}).list(1));
});
test('a replay must identify the exact internal posting and version, even across a lost reply',async()=>{
 const command=run('post',matched,linked);
 const saved={requestId:command.body.requestId,settlementId,status:'posted',version:3,replayed:true,postingId};
 const api=result=>createSettlementsApi({request:async()=>result});
 assert.deepEqual(await api(saved).save(command),saved);
 for(const patch of [{settlementId:randomUUID()},{status:'paid'},{postingId:null},{version:4},{requestId:randomUUID()},{replayed:'yes'}])
  await assert.rejects(api({...saved,...patch}).save(command));
 assert.match(verifyReceipt(detail(posted),{command,result:saved}),/marked final/);
 assert.throws(()=>verifyReceipt(detail({...posted,postingId:randomUUID()}),{command,result:saved}));
});

test('a posted settlement carries the money taken back since posting, checked strictly',async()=>{
 const api=result=>createSettlementsApi({request:async()=>result});
 const after={refundedMinor:100,lostMinor:5,disputedMinor:7};
 assert.deepEqual((await api({...detail(posted),afterPosting:after}).detail(settlementId,1)).afterPosting,after);
 for(const bad of [undefined,null,{},{...after,refundedMinor:-1},{...after,lostMinor:1.5},{...after,disputedMinor:'7'},
  {...after,refundedMinor:12346-2001+1}]){
  await assert.rejects(api({...detail(posted),afterPosting:bad}).detail(settlementId,1),undefined,JSON.stringify(bad));
 }
});
test('a posted capture must show exactly what was taken back since posting',()=>{
 const after={refundedMinor:100,lostMinor:5,disputedMinor:7};
 const now={...capture,intent:{...capture.intent,version:6},settlement:{settlementId,status:'posted',version:3},
  balances:{capturedMinor:12346,refundedMinor:2101,lostMinor:5,availableMinor:10233,disputedMinor:7}};
 checkMatch(posted,now,after);
 assert.throws(()=>checkMatch(posted,now));
 assert.throws(()=>checkMatch(posted,{...now,intent:{...now.intent,version:2}},after));
 assert.throws(()=>checkMatch(posted,{...now,settlement:null},after));
 for(const key of ['capturedMinor','refundedMinor','lostMinor','disputedMinor'])
  assert.throws(()=>checkMatch(posted,{...now,balances:{...now.balances,[key]:now.balances[key]+1}},after),undefined,key);
 // Until it is posted, nothing may differ.
 assert.throws(()=>checkMatch(matched,{...now,settlement:linked.settlement},after));
});
