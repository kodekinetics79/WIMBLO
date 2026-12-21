import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {installRecognitionRoutes} from '../server/production/fundraisingRecognitionRoutes.js';
import {PERSISTENCE_CODES} from '../server/persistence/contract.js';

const gift='/api/fundraising/gifts/:giftId/recognition',party='/api/fundraising/recognition';
const grant={requestId:randomUUID(),expectedGiftVersion:1,expectedRevision:0,action:'grant',partyId:randomUUID(),kind:'soft_credit'};
const withdraw={requestId:randomUUID(),expectedGiftVersion:1,expectedRevision:1,action:'withdraw',recognitionId:randomUUID(),reason:'Wrong record'};
function harness(role='staff',effective=role,paused=null){
 const routes=new Map(),session=()=>{},csrf=()=>{},recent=()=>{},calls=[];
 const db={query:async sql=>{calls.push(sql);return {rows:[{role:effective}]};}};
 const tenantPool={withTransaction:async(tenantId,handler)=>handler(db)};
 const auth={tenantId:randomUUID(),identityId:randomUUID(),membership:{role}};
 installRecognitionRoutes({get(path,...args){routes.set('GET '+path,args);},post(path,...args){routes.set('POST '+path,args);}},{
  tenantPool,moduleService:{async authorize({code,action},tx){assert.equal(tx,db);assert.equal(action,'write');return {allowed:code!==paused};}},
  auditService:{async assertActor(tx,tenantId,identityId,actor){assert.equal(tx,db);assert.equal(actor,auth);calls.push('actor');}},
  requireTenantSession:session,requireCsrf:csrf,requireRecentAuthentication:recent
 });
 function run(path,{body,query={},giftId=randomUUID()}={}){
  const chain=routes.get(path);
  assert.ok(chain);
  assert.deepEqual(chain.slice(0,-1),path.startsWith('POST')?[session,csrf,recent]:[session,recent]);
  return chain.at(-1)({productionSession:auth,params:{giftId},query,body},{});
 }
 return {run,calls};
}
test('viewer and unsupported roles cannot read associations or choose their own actor',async()=>{
 for(const role of ['viewer','operator','']){
  const h=harness(role);
  for(const path of ['GET '+gift,'GET '+party,'POST '+gift])await assert.rejects(h.run(path),{code:PERSISTENCE_CODES.ISOLATION});
  assert.deepEqual(h.calls,[]);
 }
});
test('recognition refuses amounts, mixed actions, missing versions, invalid reasons and unbounded searches',async()=>{
 const h=harness(),bad={code:PERSISTENCE_CODES.INVALID};
 for(const body of [{...grant,amountCents:99},{...grant,actorIdentityId:randomUUID()},{...grant,expectedRevision:'0'},
  {...grant,expectedGiftVersion:0},{...grant,expectedRevision:100},{...grant,kind:'public'},{...grant,requestId:undefined},
  {...withdraw,reason:'   '},{...withdraw,reason:'a\nb'},{...withdraw,reason:'a'.repeat(501)},{...withdraw,partyId:grant.partyId}]){
  await assert.rejects(h.run('POST '+gift,{body}),bad);
 }
 for(const query of [{},{partyId:'bad'},{partyId:grant.partyId,limit:'26'},{partyId:grant.partyId,offset:'1e3'},{partyId:grant.partyId,tenantId:randomUUID()}])
  await assert.rejects(h.run('GET '+party,{query}),bad);
 await assert.rejects(h.run('GET '+gift,{giftId:'bad'}),bad);
 assert.deepEqual(h.calls,[]);
});
test('membership drift and suspended requirements fail inside the transaction for reads and writes',async()=>{
 for(const h of [harness('admin','staff'),harness('owner','owner','core'),harness('staff','staff','fundraising')]){
  for(const [path,args] of [['GET '+gift,{}],['GET '+party,{query:{partyId:grant.partyId}}],['POST '+gift,{body:grant}],['POST '+gift,{body:withdraw}]])
   await assert.rejects(h.run(path,args),{code:PERSISTENCE_CODES.ISOLATION});
  assert.equal(h.calls.filter(tag=>tag==='actor').length,4);
  assert.ok(h.calls.every(tag=>!tag.includes('fundraising_recognition_events')));
 }
});
