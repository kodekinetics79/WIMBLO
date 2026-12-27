import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {canonicalJson,sha256} from '../server/persistence/contract.js';
import {PERSISTENCE_CODES} from '../server/persistence/index.js';
import {createFundraisingRepository} from '../server/production/fundraisingRepository.js';
import {createFundraisingService} from '../server/production/fundraisingService.js';
import {giftRequestHash,normalizeGiftInput,normalizeHistoricalPledgeInput,pledgeSchedule} from '../server/production/fundraisingRules.js';
import {runWithAuditSession} from '../server/production/auditContext.js';

const NOW='2026-06-15T12:00:00.000Z',clock=()=>new Date(NOW);
const tenantId=randomUUID(),actorIdentityId=randomUUID(),otherActor=randomUUID();
const partyId=randomUUID(),d1=randomUUID(),d2=randomUUID(),campaignId=randomUUID(),pledgeId=randomUUID(),giftId=randomUUID();
const code=expected=>error=>{assert.equal(error.code,expected,error.message);return true;};
const historicalRequestHash=pledge=>sha256(canonicalJson({request:'fundraising.pledge.import',version:1,pledge:{
 partyId:pledge.partyId,name:pledge.name,amountCents:pledge.amountCents,currency:pledge.currency,startDate:pledge.startDate,
 installments:pledge.installments,frequency:pledge.frequency,designationId:pledge.designationId,campaignId:pledge.campaignId,
 status:pledge.status,notes:pledge.notes,externalRef:pledge.externalRef,importSourceSha256:pledge.importSourceSha256}}));
const INVALID=code(PERSISTENCE_CODES.INVALID),CONFLICT=code(PERSISTENCE_CODES.CONFLICT),NOT_FOUND=code(PERSISTENCE_CODES.NOT_FOUND),ISOLATION=code(PERSISTENCE_CODES.ISOLATION);

// A scripted pool: every statement carries a /*marker*/, and the test supplies the rows for the markers it expects.
function scripted(handlers={}){
  const calls=[],all={'membership:active':[{active:true}],'fr-fiscal:latest':[],'fr-gift:fiscal-version':[],'fr-adjustment:insert':[{adjustment_id:randomUUID(),gift_id:giftId,kind:'correction',effective_date:'2026-06-01',amount_cents:'10000',before_facts:{},after_facts:{},reason:'x',actor_identity_id:actorIdentityId,created_at:NOW}],'fr-gift:adjustments':[],
    'fr-gift:refunded':[],'fr-gift:grant-link':[],'fr-gift:sponsorship-link':[{used:false}],'fr-workspace:zone':[],...handlers};
  const session={async query(sql,values=[]){
    const text=String(sql).trim();calls.push({sql:text,values});
    if(['BEGIN','COMMIT','ROLLBACK'].includes(text)||text.includes('/*fr-constraints:immediate*/'))return {rows:[],rowCount:0};
    const marker=Object.keys(all).find(key=>text.includes(`/*${key}*/`));
    if(!marker)throw new Error(`Unexpected fundraising query: ${text.slice(0,140)}`);
    const out=typeof all[marker]==='function'?all[marker](values,text,calls):all[marker];
    return Array.isArray(out)?{rows:out,rowCount:out.length}:out;
  }};
  const pool={
    async withTenantSession(tenant,fn){assert.equal(tenant,tenantId);if(tenant!==tenantId)throw new Error('wrong tenant');return runWithAuditSession({tenantId,identityId:actorIdentityId,membership:{status:'active',role:'staff'},tenant:{status:'active'}},()=>fn(session));},
    async withTransaction(tenant,fn){
      assert.equal(tenant,tenantId);return runWithAuditSession({tenantId,identityId:actorIdentityId,membership:{status:'active',role:'staff'},tenant:{status:'active'}},async()=>{await session.query('BEGIN');
      try{const result=await fn(session);await session.query('COMMIT');return result;}catch(error){await session.query('ROLLBACK');throw error;}});
    }
  };
  const names=()=>calls.map(call=>(call.sql.match(/^\/\*([^*]+)\*\//)||[null,call.sql])[1]);
  return {calls,pool,session,names};
}
// Defence in depth: RLS is the second line, so every statement must name the tenant itself and bind it first.
const assertScoped=calls=>{for(const call of calls){if(['BEGIN','COMMIT','ROLLBACK'].includes(call.sql)||call.sql.includes('/*fr-constraints:immediate*/'))continue;assert.match(call.sql,/tenant_id/,call.sql.slice(0,100));assert.equal(call.values[0],tenantId,`first bind of ${call.sql.slice(0,60)}`);}};

const settingsRow=(over={})=>({base_currency:'USD',fiscal_year_start_month:7,acknowledgement_task_enabled:false,version:3,created_at:NOW,updated_at:NOW,...over});
const giftRow=(over={})=>({
  gift_id:giftId,party_id:partyId,gift_date:'2026-06-01',amount_cents:'10000',currency:'USD',gift_type:'cash',payment_method:'check',gift_kind:'one_time',status:'posted',status_reason:null,
  refund_date:null,campaign_id:null,pledge_id:null,external_ref:null,notes:null,acknowledged_on:null,acknowledgement_channel:null,acknowledgement_notes:null,
  recorded_by_identity_id:actorIdentityId,version:1,created_at:NOW,updated_at:NOW,request_sha256:'0'.repeat(64),...over
});
const pledgeRow=(over={})=>({pledge_id:pledgeId,party_id:partyId,name:'Annual pledge',amount_cents:'100000',currency:'USD',start_date:'2026-01-31',installments:4,frequency:'monthly',designation_id:null,campaign_id:null,status:'active',notes:null,created_by_identity_id:actorIdentityId,version:2,...over});
const input=(over={})=>({partyId,giftDate:'2026-06-01',amountCents:10000,currency:'USD',giftType:'cash',paymentMethod:'check',allocations:[{designationId:d1,amountCents:10000}],...over});
const base={tenantId,actorRole:'staff',actorIdentityId};
const allocationRows=[{gift_id:giftId,designation_id:d1,amount_cents:'10000',currency:'USD'}];

function giftCreateHandlers(extra={}){
  const inserts=[];
  return {inserts,handlers:{
    'fr-settings:share':[settingsRow()],'fr-gift:idempotent':[],'fr-party:exists':[{ok:1}],'fr-designation:usable':[{designation_id:d1,status:'active'}],
    'fr-gift:insert':values=>{inserts.push(values);return [giftRow({idempotency_key:values[3]})];},
    'fr-allocation:insert':{rows:[],rowCount:1},'fr-event:insert':{rows:[],rowCount:1},'fr-gift:allocations':allocationRows,'fr-gift:active-receipts':[],...extra
  }};
}

// ---- service: authorization and roles ---------------------------------------

function stubRepository(){
  const calls=[],make=name=>async(...args)=>{calls.push(name);return {name,args};};
  const names=['getSettings','updateSettings','listCampaigns','createCampaign','updateCampaign','listDesignations','createDesignation','updateDesignation','listGifts','getGift','createGift','correctGift','voidGift','refundGift','acknowledgeGift','listPledges','getPledge','createPledge','updatePledge','getDonorSummary'];
  return {calls,repository:Object.fromEntries(names.map(name=>[name,make(name)]))};
}
const moduleServiceFor=(states={fundraising:'enabled',core:'enabled'})=>{
  const calls=[];
  return {calls,authorize:async({tenantId:tenant,code:pack,action})=>{calls.push({tenant,pack,action});const state=states[pack]??'disabled',allowed=state==='enabled'||(['suspended','retiring'].includes(state)&&['read','export'].includes(action));return {allowed,state,code:pack,action};}};
};

const ROUTES=[
  ['getSettings','read','viewer'],['updateSettings','write','admin'],['listCampaigns','read','viewer'],['createCampaign','write','staff'],['updateCampaign','write','staff'],
  ['listDesignations','read','viewer'],['createDesignation','write','staff'],['updateDesignation','write','staff'],['listGifts','read','viewer'],['getGift','read','viewer'],
  ['createGift','write','staff'],['correctGift','write','staff'],['voidGift','write','staff'],['refundGift','write','admin'],['acknowledgeGift','write','staff'],
  ['listPledges','read','viewer'],['getPledge','read','viewer'],['createPledge','write','staff'],['updatePledge','write','staff'],['getDonorSummary','read','viewer']
];

test('service checks both packs for the right action and the role before every repository call',async()=>{
  for(const [method,action,lowest] of ROUTES){
    const stub=stubRepository(),modules=moduleServiceFor(),service=createFundraisingService({repository:stub.repository,moduleService:modules});
    await service[method]({...base,actorRole:'owner'});
    assert.deepEqual(modules.calls.map(call=>[call.pack,call.action]),[['fundraising',action],['core',action]],method);
    assert.ok(modules.calls.every(call=>call.tenant===tenantId));
    assert.deepEqual(stub.calls,[method]);
    // Roles: viewer reads only; settings update and refund are owner/admin only.
    const roleResults={};
    for(const role of ['owner','admin','staff','viewer','guest',undefined]){
      const fresh=stubRepository(),svc=createFundraisingService({repository:fresh.repository,moduleService:moduleServiceFor()});
      roleResults[role]=await svc[method]({...base,actorRole:role}).then(()=>true,error=>{assert.equal(error.code,PERSISTENCE_CODES.ISOLATION);assert.equal(fresh.calls.length,0,'repository untouched on refusal');return false;});
    }
    const expected={owner:true,admin:true,staff:lowest!=='admin',viewer:lowest==='viewer',guest:false,undefined:false};
    assert.deepEqual(roleResults,expected,method);
  }
});

test('service refuses writes when a pack is suspended or retiring, refuses everything when disabled, and keeps reads working',async()=>{
  for(const state of ['suspended','retiring']){
    const stub=stubRepository(),service=createFundraisingService({repository:stub.repository,moduleService:moduleServiceFor({fundraising:state,core:'enabled'})});
    await service.listGifts({...base});await service.getDonorSummary({...base,partyId});
    await assert.rejects(service.createGift({...base}),ISOLATION);await assert.rejects(service.updateSettings({...base,actorRole:'owner'}),ISOLATION);
    assert.deepEqual(stub.calls,['listGifts','getDonorSummary']);
  }
  const stub=stubRepository(),service=createFundraisingService({repository:stub.repository,moduleService:moduleServiceFor({fundraising:'disabled',core:'enabled'})});
  await assert.rejects(service.listGifts({...base}),ISOLATION);
  const coreDown=createFundraisingService({repository:stub.repository,moduleService:moduleServiceFor({fundraising:'enabled',core:'suspended'})});
  await assert.rejects(coreDown.createGift({...base}),ISOLATION);await coreDown.listGifts({...base});
  assert.deepEqual(stub.calls,['listGifts'],'only the permitted read reached the repository');
});

test('giving summary delegates to the summary service and is unavailable without one',async()=>{
  const stub=stubRepository(),seen=[],summary={summarize:async value=>{seen.push(value);return {rows:[]};}};
  const service=createFundraisingService({repository:stub.repository,moduleService:moduleServiceFor(),summary});
  assert.deepEqual(await service.givingSummary({...base,actorRole:'viewer',groupBy:'campaign',from:'2026-01-01',to:'2026-12-31',includeFees:false}),{rows:[]});
  assert.equal(seen[0].tenantId,tenantId);assert.equal(seen[0].groupBy,'campaign');assert.equal(seen[0].includeFees,false);
  const absent=createFundraisingService({repository:stub.repository,moduleService:moduleServiceFor()});
  await assert.rejects(absent.givingSummary({...base,groupBy:'campaign'}),NOT_FOUND);
  const gated=createFundraisingService({repository:stub.repository,moduleService:moduleServiceFor({fundraising:'disabled',core:'enabled'}),summary});
  await assert.rejects(gated.givingSummary({...base,groupBy:'campaign'}),ISOLATION);
});

test('service construction requires a repository and a module service',()=>{
  assert.throws(()=>createFundraisingService({}),INVALID);
  assert.throws(()=>createFundraisingService({repository:stubRepository().repository}),INVALID);
  assert.throws(()=>createFundraisingService({repository:stubRepository().repository,moduleService:{}}),INVALID);
  assert.throws(()=>createFundraisingRepository({}),INVALID);
});

// ---- repository: gift creation ----------------------------------------------

test('gift creation is one tenant-scoped transaction that checks membership, currency, party and designations, then writes gift, allocations and event',async()=>{
  const {inserts,handlers}=giftCreateHandlers(),f=scripted(handlers),jobs={enqueueInTransaction:async()=>{throw new Error('job must not be enqueued');}};
  const repo=createFundraisingRepository({tenantPool:f.pool,jobRepository:jobs,clock});
  const result=await repo.createGift({...base,idempotencyKey:'key-1',...input({externalRef:' CHK-9 '})});
  assert.equal(result.created,true);
  assert.deepEqual(result.gift,{
    giftId,partyId,giftDate:'2026-06-01',amountCents:10000,currency:'USD',giftType:'cash',paymentMethod:'check',giftKind:'one_time',status:'posted',statusReason:null,refundDate:null,
    campaignId:null,pledgeId:null,externalRef:null,notes:null,acknowledgement:null,allocations:[{designationId:d1,amountCents:10000,currency:'USD'}],activeReceipt:null,
    recordedByIdentityId:actorIdentityId,version:1,createdAt:NOW,updatedAt:NOW
  });
  assert.deepEqual(f.names().filter(name=>!['BEGIN','COMMIT'].includes(name)).slice(0,6),['membership:active','fr-settings:share','fr-gift:idempotent','fr-party:exists','fr-designation:usable','fr-gift:insert']);
  assert.equal(f.names()[0],'BEGIN');assert.equal(f.names().at(-1),'COMMIT');
  assert.ok(f.names().includes('fr-allocation:insert'));assert.ok(f.names().includes('fr-event:insert'));
  // The deferred allocation-sum check must fire inside the transaction (a COMMIT-time failure is an ambiguous commit that drops the connection).
  assert.ok(f.names().lastIndexOf('fr-allocation:insert')<f.names().indexOf('fr-constraints:immediate'));assert.ok(f.names().indexOf('fr-constraints:immediate')<f.names().indexOf('COMMIT'));
  assertScoped(f.calls);
  const insert=f.calls.find(call=>call.sql.includes('/*fr-gift:insert*/'));
  assert.match(insert.sql,/ON CONFLICT \(tenant_id,idempotency_key\) DO NOTHING/);
  assert.ok(insert.values.includes(actorIdentityId),'recorder is the session actor');assert.ok(insert.values.includes('CHK-9'),'reference trimmed');
  assert.ok(insert.values.includes(giftRequestHash(normalizeGiftInput(input({externalRef:'CHK-9'})))),'stored request hash');
  const event=f.calls.find(call=>call.sql.includes('/*fr-event:insert*/'));
  assert.ok(event.values.includes('gift')&&event.values.includes('gift.created')&&event.values.includes(actorIdentityId));
  assert.equal(inserts.length,1);
});

test('gift creation enqueues one acknowledgement task in the same transaction only when the setting is on',async()=>{
  const enqueued=[],jobs={enqueueInTransaction:async(session,job)=>{enqueued.push({session,job});return {created:true};}};
  const on=giftCreateHandlers({'fr-settings:share':[settingsRow({acknowledgement_task_enabled:true})]}),f=scripted(on.handlers);
  const result=await createFundraisingRepository({tenantPool:f.pool,jobRepository:jobs,clock}).createGift({...base,idempotencyKey:'key-1',...input()});
  assert.equal(enqueued.length,1);assert.equal(enqueued[0].session,f.session,'enqueue shares the gift transaction');
  assert.deepEqual(enqueued[0].job,{tenantId,kind:'fundraising.acknowledgement_task',idempotencyKey:`fundraising.ack-task:${giftId}`,payload:{giftId,partyId,giftVersion:1}});
  assert.equal(result.created,true);
  // A failure after the enqueue rolls the transaction back, so the caller sees the error and COMMIT never ran.
  const failing=scripted({...on.handlers,'fr-event:insert':()=>{throw new Error('boom');}}),failingJobs={enqueueInTransaction:async()=>{throw new Error('must not be reached');}};
  await assert.rejects(createFundraisingRepository({tenantPool:failing.pool,jobRepository:failingJobs,clock}).createGift({...base,idempotencyKey:'key-1',...input()}),/boom/);
  assert.equal(failing.names().at(-1),'ROLLBACK');assert.ok(!failing.names().includes('COMMIT'));
  const late=scripted(on.handlers);
  await assert.rejects(createFundraisingRepository({tenantPool:late.pool,jobRepository:{enqueueInTransaction:async()=>{throw new Error('queue down');}},clock}).createGift({...base,idempotencyKey:'key-1',...input()}),/queue down/);
  assert.equal(late.names().at(-1),'ROLLBACK','a failed enqueue rolls the gift back');
  await assert.rejects(createFundraisingRepository({tenantPool:scripted(on.handlers).pool,clock}).createGift({...base,idempotencyKey:'key-1',...input()}),INVALID);
});

test('replaying the same key and body returns the original with created:false and writes nothing',async()=>{
  const hash=giftRequestHash(normalizeGiftInput(input())),{handlers}=giftCreateHandlers({'fr-gift:idempotent':[giftRow({request_sha256:hash})]}),f=scripted(handlers);
  const result=await createFundraisingRepository({tenantPool:f.pool,clock}).createGift({...base,idempotencyKey:'key-1',...input()});
  assert.equal(result.created,false);assert.equal(result.gift.giftId,giftId);assert.deepEqual(result.gift.allocations,[{designationId:d1,amountCents:10000,currency:'USD'}]);
  for(const name of ['fr-gift:insert','fr-allocation:insert','fr-event:insert'])assert.ok(!f.names().includes(name),name);
  assertScoped(f.calls);
  const different=scripted(giftCreateHandlers({'fr-gift:idempotent':[giftRow({request_sha256:hash})]}).handlers);
  await assert.rejects(createFundraisingRepository({tenantPool:different.pool,clock}).createGift({...base,idempotencyKey:'key-1',...input({amountCents:10001,allocations:[{designationId:d1,amountCents:10001}]})}),CONFLICT);
  assert.ok(!different.names().includes('fr-gift:insert'));
});

test('a concurrent insert that wins the key race is resolved by re-reading the key',async()=>{
  const hash=giftRequestHash(normalizeGiftInput(input()));let reads=0;
  const {handlers}=giftCreateHandlers({'fr-gift:idempotent':()=>(++reads===1?[]:[giftRow({request_sha256:hash})]),'fr-gift:insert':{rows:[],rowCount:0}}),f=scripted(handlers);
  const result=await createFundraisingRepository({tenantPool:f.pool,clock}).createGift({...base,idempotencyKey:'key-1',...input()});
  assert.equal(result.created,false);assert.equal(reads,2);assert.ok(!f.names().includes('fr-allocation:insert'));
  let reads2=0;
  const mismatch=scripted(giftCreateHandlers({'fr-gift:idempotent':()=>(++reads2===1?[]:[giftRow({request_sha256:'f'.repeat(64)})]),'fr-gift:insert':{rows:[],rowCount:0}}).handlers);
  await assert.rejects(createFundraisingRepository({tenantPool:mismatch.pool,clock}).createGift({...base,idempotencyKey:'key-1',...input()}),CONFLICT);
});

test('gift creation refuses bad input, wrong currency, missing settings, inactive designations and unknown parties before inserting',async()=>{
  const attempt=async(overrides,handlerOverrides={},inputOverrides={})=>{
    const f=scripted(giftCreateHandlers(handlerOverrides).handlers);
    const outcome=await createFundraisingRepository({tenantPool:f.pool,clock}).createGift({...base,idempotencyKey:'key-1',...input(inputOverrides),...overrides}).then(()=>null,error=>error);
    assert.ok(!f.names().includes('fr-gift:insert'),'no insert');return {error:outcome,f};
  };
  assert.equal((await attempt({},{},{currency:'EUR'})).error.code,PERSISTENCE_CODES.INVALID);
  assert.equal((await attempt({},{'fr-settings:share':[]})).error.code,PERSISTENCE_CODES.CONFLICT);
  assert.equal((await attempt({},{'fr-party:exists':[]})).error.code,PERSISTENCE_CODES.INVALID);
  assert.equal((await attempt({},{'fr-designation:usable':[{designation_id:d1,status:'inactive'}]})).error.code,PERSISTENCE_CODES.INVALID);
  assert.equal((await attempt({},{'fr-designation:usable':[]})).error.code,PERSISTENCE_CODES.INVALID);
  assert.equal((await attempt({},{},{allocations:[{designationId:d1,amountCents:9999}]})).error.code,PERSISTENCE_CODES.INVALID);
  assert.equal((await attempt({idempotencyKey:''})).error.code,PERSISTENCE_CODES.INVALID);
  assert.equal((await attempt({idempotencyKey:'k'.repeat(201)})).error.code,PERSISTENCE_CODES.INVALID);
  assert.equal((await attempt({tenantId:'nope'})).error.code,PERSISTENCE_CODES.INVALID);
  const notMember=await attempt({},{'membership:active':[{active:false}]});
  assert.equal(notMember.error.code,PERSISTENCE_CODES.ISOLATION);assert.deepEqual(notMember.f.names().filter(name=>!['BEGIN','ROLLBACK'].includes(name)),['membership:active']);
  const campaign=await attempt({},{'fr-campaign:exists':[]},{campaignId});
  assert.equal(campaign.error.code,PERSISTENCE_CODES.INVALID);
});

test('pledge-linked gifts lock the pledge row and refuse over-fulfilment, wrong donor and wrong currency',async()=>{
  const pledgeHandlers=over=>giftCreateHandlers({'fr-pledge:lock':[pledgeRow()],'fr-pledge:received':[{received_cents:'90000'}],...over});
  const ok=pledgeHandlers(),f=scripted(ok.handlers);
  await createFundraisingRepository({tenantPool:f.pool,clock}).createGift({...base,idempotencyKey:'key-1',...input({pledgeId,amountCents:10000})});
  const names=f.names();
  assert.ok(names.indexOf('fr-pledge:lock')<names.indexOf('fr-pledge:received')&&names.indexOf('fr-pledge:received')<names.indexOf('fr-gift:insert'),'lock, sum, then insert');
  assert.match(f.calls.find(call=>call.sql.includes('/*fr-pledge:lock*/')).sql,/FOR UPDATE/);
  assertScoped(f.calls);
  const over=scripted(pledgeHandlers({'fr-pledge:received':[{received_cents:'90001'}]}).handlers);
  await assert.rejects(createFundraisingRepository({tenantPool:over.pool,clock}).createGift({...base,idempotencyKey:'key-1',...input({pledgeId})}),CONFLICT);
  assert.ok(!over.names().includes('fr-gift:insert'));
  const wrongDonor=scripted(pledgeHandlers({'fr-pledge:lock':[pledgeRow({party_id:randomUUID()})]}).handlers);
  await assert.rejects(createFundraisingRepository({tenantPool:wrongDonor.pool,clock}).createGift({...base,idempotencyKey:'key-1',...input({pledgeId})}),INVALID);
  const missing=scripted(pledgeHandlers({'fr-pledge:lock':[]}).handlers);
  await assert.rejects(createFundraisingRepository({tenantPool:missing.pool,clock}).createGift({...base,idempotencyKey:'key-1',...input({pledgeId})}),INVALID);
  const wrongCurrency=scripted(pledgeHandlers({'fr-pledge:lock':[pledgeRow({currency:'EUR'})]}).handlers);
  await assert.rejects(createFundraisingRepository({tenantPool:wrongCurrency.pool,clock}).createGift({...base,idempotencyKey:'key-1',...input({pledgeId})}),INVALID);
});

// ---- repository: corrections and state changes ------------------------------

const lockedGift=(over={})=>giftRow({...over});
function correctionHandlers(extra={}){
  return {
    'fr-gift:lock':[lockedGift()],'fr-gift:allocations':[{gift_id:giftId,designation_id:d1,amount_cents:'6000',currency:'USD'},{gift_id:giftId,designation_id:d2,amount_cents:'4000',currency:'USD'}],
    'fr-receipt:issued':[],'fr-annual-receipt:issued':[],'fr-party:exists':[{ok:1}],'fr-designation:usable':[{designation_id:d1,status:'active'},{designation_id:d2,status:'active'}],
    'fr-gift:update':[giftRow({version:2,gift_date:'2026-06-02'})],'fr-allocation:delete':{rows:[],rowCount:2},'fr-allocation:insert':{rows:[],rowCount:2},'fr-event:insert':{rows:[],rowCount:1},'fr-gift:active-receipts':[],...extra
  };
}
const correct=(handlers,patch)=>{const f=scripted(correctionHandlers(handlers));return {f,run:()=>createFundraisingRepository({tenantPool:f.pool,clock}).correctGift({...base,giftId,expectedVersion:1,...patch})};};

test('a correction locks the gift, refuses an issued receipt, records before and after, and replaces allocations only when they change',async()=>{
  const dated=correct({},{giftDate:'2026-06-02',reason:'keyed the wrong day'});
  const result=await dated.run();
  assert.equal(result.gift.version,2);
  const names=dated.f.names();
  assert.ok(names.indexOf('fr-gift:lock')<names.indexOf('fr-receipt:issued')&&names.indexOf('fr-receipt:issued')<names.indexOf('fr-gift:update'));
  assert.match(dated.f.calls.find(call=>call.sql.includes('/*fr-gift:lock*/')).sql,/FOR UPDATE/);
  assert.match(dated.f.calls.find(call=>call.sql.includes('/*fr-receipt:issued*/')).sql,/fundraising_receipts[\s\S]*status='issued'/);
  assert.ok(!names.includes('fr-allocation:delete'),'allocations untouched when unchanged');
  assertScoped(dated.f.calls);
  const update=dated.f.calls.find(call=>call.sql.includes('/*fr-gift:update*/'));assert.match(update.sql,/version=\$\d+/);assert.ok(update.values.includes(1));
  const event=dated.f.calls.find(call=>call.sql.includes('/*fr-event:insert*/')),details=JSON.parse(event.values.find(value=>typeof value==='string'&&value.startsWith('{')));
  assert.equal(details.reason,'keyed the wrong day');assert.deepEqual(details.changedFields,['giftDate']);assert.equal(details.before.giftDate,'2026-06-01');assert.equal(details.after.giftDate,'2026-06-02');
  assert.ok(event.values.includes('gift.corrected'));

  const split=correct({},{allocations:[{designationId:d1,amountCents:5000},{designationId:d2,amountCents:5000}],reason:'split'});await split.run();
  assert.ok(split.f.names().includes('fr-allocation:delete')&&split.f.names().includes('fr-allocation:insert'));assertScoped(split.f.calls);
  assert.ok(split.f.names().lastIndexOf('fr-allocation:insert')<split.f.names().indexOf('fr-constraints:immediate'),'replaced allocations are balance-checked inside the transaction');

  const moved=correct({'fr-gift:merged-donor':[]},{allocations:[{designationId:d1,amountCents:10000}],reason:'one fund'});await moved.run();
  assert.ok(moved.f.names().includes('fr-allocation:delete')&&moved.f.names().includes('fr-allocation:insert'),'a removed fund is allowed when the donor was not merged');assertScoped(moved.f.calls);

  await assert.rejects(correct({'fr-receipt:issued':[{ok:1}]},{giftDate:'2026-06-02',reason:'x'}).run(),CONFLICT);
  await assert.rejects(correct({},{giftDate:'2026-06-02'}).run(),INVALID);
  await assert.rejects(correct({},{expectedVersion:7,giftDate:'2026-06-02',reason:'x'}).run(),CONFLICT);
  await assert.rejects(correct({'fr-gift:lock':[lockedGift({status:'voided',status_reason:'dup'})]},{giftDate:'2026-06-02',reason:'x'}).run(),CONFLICT);
  await assert.rejects(correct({'fr-gift:lock':[]},{giftDate:'2026-06-02',reason:'x'}).run(),NOT_FOUND);
  await assert.rejects(correct({'fr-gift:lock':[lockedGift({acknowledged_on:'2026-06-05',acknowledgement_channel:'email'})]},{partyId:randomUUID(),reason:'wrong donor'}).run(),CONFLICT);
  const refused=correct({'fr-receipt:issued':[{ok:1}]},{giftDate:'2026-06-02',reason:'x'});await refused.run().catch(()=>{});
  assert.ok(!refused.f.names().includes('fr-gift:update')&&!refused.f.names().includes('fr-event:insert'));
});

test('a gift inside an issued annual receipt cannot be corrected, voided or refunded until the annual receipt is voided',async()=>{
  const corrected=correct({'fr-annual-receipt:issued':[{ok:1}]},{giftDate:'2026-06-02',reason:'x'});
  await assert.rejects(corrected.run(),error=>{assert.equal(error.code,PERSISTENCE_CODES.CONFLICT);assert.match(error.message,/annual receipt/i);assert.equal(error.detail.refusal,error.message);return true;});
  const names=corrected.f.names();
  assert.ok(names.indexOf('fr-receipt:issued')<names.indexOf('fr-annual-receipt:issued'),'checked right after the individual receipt check');
  assert.ok(!names.includes('fr-gift:update')&&!names.includes('fr-event:insert'));
  const check=corrected.f.calls.find(call=>call.sql.includes('/*fr-annual-receipt:issued*/'));
  assert.match(check.sql,/fundraising_annual_receipts[\s\S]*status='issued'[\s\S]*fundraising_annual_receipt_gifts/);assert.doesNotMatch(check.sql,/\bJOIN\b/);assert.deepEqual(check.values,[tenantId,giftId]);
  for(const [method,patch] of [['voidGift',{reason:'dup'}],['refundGift',{reason:'donor request',refundDate:'2026-06-10'}]]){
    const refused=stateChange(method,patch,{'fr-annual-receipt:issued':[{ok:1}]});
    await assert.rejects(refused.run(),error=>{assert.equal(error.code,PERSISTENCE_CODES.CONFLICT);assert.match(error.message,/annual receipt/i);assert.equal(error.detail.refusal,error.message);return true;});
    const order=refused.f.names();
    assert.ok(order.indexOf('fr-gift:lock')<order.indexOf('fr-annual-receipt:issued'));
    assert.ok(!order.includes('fr-gift:status')&&!order.includes('fr-event:insert'),`${method} stops before changing the gift`);
  }
  const clear=stateChange('voidGift',{reason:'dup'});await clear.run();assert.ok(clear.f.names().includes('fr-annual-receipt:issued')&&clear.f.names().includes('fr-gift:status'));assertScoped(clear.f.calls);
});

test('a gift with an issued individual receipt cannot be voided or refunded and the refusal says to void the receipt first',async()=>{
  for(const [method,patch] of [['voidGift',{reason:'dup'}],['refundGift',{reason:'donor request',refundDate:'2026-06-10'}]]){
    const refused=stateChange(method,patch,{'fr-receipt:issued':[{ok:1}]});
    await assert.rejects(refused.run(),error=>{assert.equal(error.code,PERSISTENCE_CODES.CONFLICT);assert.match(error.message,/issued receipt\. Void the receipt before/i);assert.equal(error.detail.refusal,error.message);return true;});
    const order=refused.f.names();
    assert.ok(order.indexOf('fr-gift:lock')<order.indexOf('fr-receipt:issued'));
    assert.ok(!['fr-gift:status','fr-event:insert','fr-adjustment:insert'].some(name=>order.includes(name)),`${method} stops before changing anything`);
  }
});

test('reducing a gift on an already over-filled pledge is allowed; adding to it is refused',async()=>{
  const handlers={'fr-gift:lock':[lockedGift({pledge_id:pledgeId,amount_cents:'10000'})],'fr-gift:allocations':[{gift_id:giftId,designation_id:d1,amount_cents:'10000',currency:'USD'}],'fr-pledge:lock':[pledgeRow({amount_cents:'8000'})],'fr-pledge:received':[{received_cents:'85000'}]};
  const smaller=correct({...handlers,'fr-gift:update':[giftRow({version:2,amount_cents:'9000',pledge_id:pledgeId})]},{amountCents:9000,allocations:[{designationId:d1,amountCents:9000}],reason:'bank short'});
  await smaller.run();assert.ok(smaller.f.names().includes('fr-gift:update'));
  await assert.rejects(correct(handlers,{amountCents:10001,allocations:[{designationId:d1,amountCents:10001}],reason:'larger'}).run(),CONFLICT);
});

test('correcting amount or pledge re-checks pledge capacity under a lock that excludes the gift itself',async()=>{
  const handlers={'fr-gift:lock':[lockedGift({pledge_id:pledgeId,amount_cents:'10000'})],'fr-gift:allocations':[{gift_id:giftId,designation_id:d1,amount_cents:'10000',currency:'USD'}],'fr-pledge:lock':[pledgeRow()],'fr-pledge:received':[{received_cents:'85000'}]};
  const fits=correct({...handlers,'fr-gift:update':[giftRow({version:2,amount_cents:'15000',pledge_id:pledgeId})]},{amountCents:15000,allocations:[{designationId:d1,amountCents:15000}],reason:'larger'});
  await fits.run();
  const received=fits.f.calls.find(call=>call.sql.includes('/*fr-pledge:received*/'));assert.match(received.sql,/gift_id<>\$/);assert.ok(received.values.includes(giftId));assertScoped(fits.f.calls);
  const over=correct({...handlers,'fr-pledge:received':[{received_cents:'85001'}]},{amountCents:15000,allocations:[{designationId:d1,amountCents:15000}],reason:'larger'});
  await assert.rejects(over.run(),CONFLICT);assert.ok(!over.f.names().includes('fr-gift:update'));
});

const stateChange=(method,patch,handlers={})=>{const f=scripted({'fr-gift:lock':[lockedGift()],'fr-gift:status':[giftRow({version:2,status:'voided',status_reason:'dup'})],'fr-event:insert':{rows:[],rowCount:1},'fr-gift:allocations':allocationRows,'fr-gift:active-receipts':[],'fr-receipt:issued':[],'fr-annual-receipt:issued':[],...handlers});return {f,run:()=>createFundraisingRepository({tenantPool:f.pool,clock})[method]({...base,giftId,expectedVersion:1,...patch})};};

test('void and refund move a posted gift to a terminal state with a reason, a version guard and an event',async()=>{
  const voided=stateChange('voidGift',{reason:' duplicate entry '});
  assert.equal((await voided.run()).gift.status,'voided');assertScoped(voided.f.calls);
  const status=voided.f.calls.find(call=>call.sql.includes('/*fr-gift:status*/'));assert.ok(status.values.includes('voided')&&status.values.includes('duplicate entry'));assert.ok(status.values.includes(1));
  assert.ok(voided.f.calls.find(call=>call.sql.includes('/*fr-event:insert*/')).values.includes('gift.voided'));
  await assert.rejects(stateChange('voidGift',{reason:''}).run(),INVALID);
  await assert.rejects(stateChange('voidGift',{reason:'x',expectedVersion:9}).run(),CONFLICT);
  for(const status of ['voided','refunded'])await assert.rejects(stateChange('voidGift',{reason:'x'},{'fr-gift:lock':[lockedGift({status,status_reason:'old',refund_date:status==='refunded'?'2026-06-02':null})]}).run(),CONFLICT);
  await assert.rejects(stateChange('voidGift',{reason:'x'},{'fr-gift:lock':[]}).run(),NOT_FOUND);

  const refunded=stateChange('refundGift',{reason:'donor request',refundDate:'2026-06-10'},{'fr-gift:status':[giftRow({version:2,status:'refunded',status_reason:'donor request',refund_date:'2026-06-10'})]});
  const out=await refunded.run();assert.equal(out.gift.status,'refunded');assert.equal(out.gift.refundDate,'2026-06-10');
  assert.ok(refunded.f.calls.find(call=>call.sql.includes('/*fr-event:insert*/')).values.includes('gift.refunded'));
  await assert.rejects(stateChange('refundGift',{reason:'r',refundDate:'2026-05-31'}).run(),INVALID);
  await assert.rejects(stateChange('refundGift',{reason:'r',refundDate:'2026-06-16'}).run(),INVALID,'refund date after today');
  await assert.rejects(stateChange('refundGift',{reason:'',refundDate:'2026-06-10'}).run(),INVALID);
});

test('acknowledgement is recorded once on a posted gift between its date and today',async()=>{
  const f=stateChange('acknowledgeGift',{acknowledgedOn:'2026-06-10',channel:'email',notes:'thanked'},{'fr-gift:status':[giftRow({version:2,acknowledged_on:'2026-06-10',acknowledgement_channel:'email',acknowledgement_notes:'thanked'})]});
  const out=await f.run();assert.deepEqual(out.gift.acknowledgement,{acknowledgedOn:'2026-06-10',channel:'email',notes:'thanked'});assertScoped(f.f.calls);
  assert.ok(f.f.calls.find(call=>call.sql.includes('/*fr-event:insert*/')).values.includes('gift.acknowledged'));
  await assert.rejects(stateChange('acknowledgeGift',{acknowledgedOn:'2026-06-10',channel:'email'},{'fr-gift:lock':[lockedGift({acknowledged_on:'2026-06-09',acknowledgement_channel:'phone'})]}).run(),CONFLICT);
  await assert.rejects(stateChange('acknowledgeGift',{acknowledgedOn:'2026-06-10',channel:'email'},{'fr-gift:lock':[lockedGift({gift_type:'fee_payment'})]}).run(),CONFLICT);
  await assert.rejects(stateChange('acknowledgeGift',{acknowledgedOn:'2026-05-31',channel:'email'}).run(),INVALID);
  await assert.rejects(stateChange('acknowledgeGift',{acknowledgedOn:'2026-06-16',channel:'email'}).run(),INVALID);
  await assert.rejects(stateChange('acknowledgeGift',{acknowledgedOn:'2026-06-10',channel:'telepathy'}).run(),INVALID);
});

// ---- repository: reads -------------------------------------------------------

test('listing gifts uses a tenant-scoped keyset page bound to a creation-time snapshot and to its filters',async()=>{
  const rows=[0,1,2].map(index=>giftRow({gift_id:randomUUID(),gift_date:`2026-06-0${3-index}`}));
  const f=scripted({'fr-gift:list':rows,'fr-gift:allocations':[],'fr-gift:active-receipts':[]});
  const repo=createFundraisingRepository({tenantPool:f.pool,clock}),page=await repo.listGifts(tenantId,{limit:2,status:'posted'});
  assert.equal(page.gifts.length,2);assert.ok(page.nextCursor);assert.equal(page.asOf,NOW);assertScoped(f.calls);
  const list=f.calls.find(call=>call.sql.includes('/*fr-gift:list*/'));assert.equal(list.values.at(-1),3,'limit plus one');assert.match(list.sql,/ORDER BY gift_date DESC,gift_id DESC/);
  const next=await repo.listGifts(tenantId,{limit:2,status:'posted',cursor:page.nextCursor});
  const second=f.calls.filter(call=>call.sql.includes('/*fr-gift:list*/')).at(-1);assert.ok(second.values.includes(NOW),'asOf carried from the cursor');assert.ok(second.values.includes(page.gifts[1].giftId));assert.equal(next.gifts.length,2);
  await assert.rejects(repo.listGifts(tenantId,{limit:2,status:'voided',cursor:page.nextCursor}),INVALID,'cursor belongs to its filters');
  await assert.rejects(repo.listGifts(tenantId,{limit:2,status:'posted',cursor:'garbage'}),INVALID);
  const foreign=Buffer.from(JSON.stringify({...JSON.parse(Buffer.from(page.nextCursor,'base64url').toString()),tenantId:randomUUID()})).toString('base64url');
  await assert.rejects(repo.listGifts(tenantId,{limit:2,status:'posted',cursor:foreign}),INVALID,'cursor from another tenant');
  for(const limit of [0,101,1.5])await assert.rejects(repo.listGifts(tenantId,{limit}),INVALID);
  await assert.rejects(repo.listGifts(tenantId,{status:'archived'}),INVALID);
  await assert.rejects(repo.listGifts(tenantId,{from:'2026-13-01'}),INVALID);
});

test('getGift returns the gift with its event history and receipts, scoped to the tenant',async()=>{
  const receiptId=randomUUID(),f=scripted({
    'fr-gift:get':[giftRow()],'fr-gift:allocations':allocationRows,'fr-gift:active-receipts':[{gift_id:giftId,receipt_id:receiptId,receipt_number:'R-00000001'}],
    'fr-gift:events':[{event_id:randomUUID(),target_type:'gift',target_id:giftId,action:'gift.created',actor_identity_id:actorIdentityId,details:{amountCents:10000},at:NOW}],
    'fr-gift:receipts':[{receipt_id:receiptId,gift_id:giftId,party_id:partyId,status:'issued',receipt_number:'R-00000001',profile_version:1,snapshot:{a:1},snapshot_sha256:'a'.repeat(64),monetary_cents:'10000',currency:'USD',issue_date:'2026-06-02',issue_channel:'print',prior_receipt_id:null,void_reason:null,version:2,created_at:NOW}]
  });
  const out=await createFundraisingRepository({tenantPool:f.pool,clock}).getGift(tenantId,giftId);
  assert.equal(out.gift.activeReceipt.receiptNumber,'R-00000001');assert.equal(out.events[0].action,'gift.created');assert.equal(out.events[0].actorIdentityId,actorIdentityId);
  assert.deepEqual(out.receipts[0],{receiptId,giftId,partyId,status:'issued',receiptNumber:'R-00000001',profileVersion:1,snapshot:{a:1},snapshotSha256:'a'.repeat(64),monetaryCents:10000,currency:'USD',issueDate:'2026-06-02',channel:'print',priorReceiptId:null,voidReason:null,version:2,createdAt:NOW});
  assertScoped(f.calls);
  const events=f.calls.find(call=>call.sql.includes('/*fr-gift:events*/'));assert.match(events.sql,/target_type='receipt'[\s\S]*fundraising_receipts[\s\S]*tenant_id=\$1/);
  await assert.rejects(createFundraisingRepository({tenantPool:scripted({'fr-gift:get':[]}).pool,clock}).getGift(tenantId,giftId),NOT_FOUND);
  await assert.rejects(createFundraisingRepository({tenantPool:f.pool,clock}).getGift(tenantId,'nope'),INVALID);
});

test('getGiftForJob returns exactly the job contract shape or null',async()=>{
  const f=scripted({'fr-gift:job':[{gift_id:giftId,party_id:partyId,status:'posted',acknowledged:false,recorded_by_identity_id:actorIdentityId,amount_cents:'10000',currency:'USD',gift_date:'2026-06-01',version:1}]});
  const repo=createFundraisingRepository({tenantPool:f.pool,clock});
  assert.deepEqual(await repo.getGiftForJob(tenantId,giftId),{giftId,partyId,status:'posted',acknowledged:false,recordedByIdentityId:actorIdentityId,amountCents:10000,currency:'USD',giftDate:'2026-06-01',version:1});
  assertScoped(f.calls);
  assert.equal(await createFundraisingRepository({tenantPool:scripted({'fr-gift:job':[]}).pool,clock}).getGiftForJob(tenantId,giftId),null);
});

// ---- repository: settings, campaigns, designations, pledges, donor summary ---

test('settings refuse a currency that does not use two decimals, and keep one saved before that rule',async()=>{
  for(const code of ['HUF','PKR','IDR','COP']){
    const first=scripted({'fr-settings:lock':[],'fr-settings:insert':[settingsRow({base_currency:code})],'fr-event:insert':{rows:[],rowCount:1}});
    await createFundraisingRepository({tenantPool:first.pool,clock}).updateSettings({...base,baseCurrency:code,fiscalYearStartMonth:7,acknowledgementTaskEnabled:false});
    assert.ok(first.names().includes('fr-settings:insert'),code);
  }
  for(const code of ['JPY','KRW','KWD','BHD','TND','ZZZ']){
    const first=scripted({'fr-settings:lock':[]});
    await assert.rejects(createFundraisingRepository({tenantPool:first.pool,clock}).updateSettings({...base,baseCurrency:code,fiscalYearStartMonth:7,acknowledgementTaskEnabled:false}),INVALID,code);
    assert.ok(!first.names().includes('fr-settings:insert'),code);
    const change=scripted({'fr-settings:lock':[settingsRow()],'fr-settings:usage':[{used:false}]});
    await assert.rejects(createFundraisingRepository({tenantPool:change.pool,clock}).updateSettings({...base,baseCurrency:code,fiscalYearStartMonth:7,acknowledgementTaskEnabled:false,expectedVersion:3}),INVALID,code);
    assert.ok(!change.names().includes('fr-settings:update'),code);
  }
  const legacy=scripted({'fr-settings:lock':[settingsRow({base_currency:'JPY'})],'fr-settings:update':[settingsRow({version:4,base_currency:'JPY',fiscal_year_start_month:1})],'fr-event:insert':{rows:[],rowCount:1}});
  assert.equal((await createFundraisingRepository({tenantPool:legacy.pool,clock}).updateSettings({...base,baseCurrency:'JPY',fiscalYearStartMonth:1,acknowledgementTaskEnabled:false,expectedVersion:3})).baseCurrency,'JPY');
});

test('settings: first save needs no version, later saves are version-guarded, and the currency is frozen once records exist',async()=>{
  const first=scripted({'fr-settings:lock':[],'fr-settings:insert':[settingsRow({version:1})],'fr-event:insert':{rows:[],rowCount:1}});
  const created=await createFundraisingRepository({tenantPool:first.pool,clock}).updateSettings({...base,actorRole:'owner',baseCurrency:'usd',fiscalYearStartMonth:7,acknowledgementTaskEnabled:false});
  assert.deepEqual(created,{configured:true,baseCurrency:'USD',fiscalYearStartMonth:7,acknowledgementTaskEnabled:false,version:1,createdAt:NOW,updatedAt:NOW});assertScoped(first.calls);
  await assert.rejects(createFundraisingRepository({tenantPool:scripted({'fr-settings:lock':[]}).pool,clock}).updateSettings({...base,baseCurrency:'USD',fiscalYearStartMonth:7,acknowledgementTaskEnabled:false,expectedVersion:4}),CONFLICT);
  const update=scripted({'fr-settings:lock':[settingsRow()],'fr-settings:update':[settingsRow({version:4,fiscal_year_start_month:1})],'fr-event:insert':{rows:[],rowCount:1}});
  assert.equal((await createFundraisingRepository({tenantPool:update.pool,clock}).updateSettings({...base,baseCurrency:'USD',fiscalYearStartMonth:1,acknowledgementTaskEnabled:false,expectedVersion:3})).version,4);assertScoped(update.calls);
  assert.ok(!update.names().includes('fr-settings:usage'),'currency unchanged needs no usage check');
  await assert.rejects(createFundraisingRepository({tenantPool:scripted({'fr-settings:lock':[settingsRow()]}).pool,clock}).updateSettings({...base,baseCurrency:'USD',fiscalYearStartMonth:1,acknowledgementTaskEnabled:false}),CONFLICT,'existing settings need expectedVersion');
  await assert.rejects(createFundraisingRepository({tenantPool:scripted({'fr-settings:lock':[settingsRow()]}).pool,clock}).updateSettings({...base,baseCurrency:'USD',fiscalYearStartMonth:1,acknowledgementTaskEnabled:false,expectedVersion:2}),CONFLICT);
  const locked=scripted({'fr-settings:lock':[settingsRow()],'fr-settings:usage':[{used:true}]});
  await assert.rejects(createFundraisingRepository({tenantPool:locked.pool,clock}).updateSettings({...base,baseCurrency:'EUR',fiscalYearStartMonth:7,acknowledgementTaskEnabled:false,expectedVersion:3}),CONFLICT);
  assert.ok(!locked.names().includes('fr-settings:update'));
  const free=scripted({'fr-settings:lock':[settingsRow()],'fr-settings:usage':[{used:false}],'fr-settings:update':[settingsRow({version:4,base_currency:'EUR'})],'fr-event:insert':{rows:[],rowCount:1}});
  assert.equal((await createFundraisingRepository({tenantPool:free.pool,clock}).updateSettings({...base,baseCurrency:'EUR',fiscalYearStartMonth:7,acknowledgementTaskEnabled:false,expectedVersion:3})).baseCurrency,'EUR');
  const none=await createFundraisingRepository({tenantPool:scripted({'fr-settings:get':[]}).pool,clock}).getSettings(tenantId);
  assert.deepEqual(none,{configured:false,baseCurrency:null,fiscalYearStartMonth:7,acknowledgementTaskEnabled:false,version:0,createdAt:null,updatedAt:null});
  await assert.rejects(createFundraisingRepository({tenantPool:scripted({}).pool,clock}).updateSettings({...base,baseCurrency:'USD',fiscalYearStartMonth:13,acknowledgementTaskEnabled:false}),INVALID);
});

test('campaigns and designations: create defaults to the tenant currency, update is version guarded, hierarchy cycles are refused',async()=>{
  const campaign={campaign_id:campaignId,name:'Spring',campaign_type:'annual',goal_cents:'500000',currency:'USD',start_date:'2026-03-01',end_date:'2026-05-31',status:'planned',description:null,version:1};
  const f=scripted({'fr-settings:get':[settingsRow()],'fr-campaign:insert':[campaign],'fr-event:insert':{rows:[],rowCount:1}});
  const created=await createFundraisingRepository({tenantPool:f.pool,clock}).createCampaign({...base,name:' Spring ',campaignType:'annual',goalCents:500000,startDate:'2026-03-01',endDate:'2026-05-31'});
  assert.deepEqual(created,{campaignId,name:'Spring',campaignType:'annual',goalCents:500000,currency:'USD',startDate:'2026-03-01',endDate:'2026-05-31',status:'planned',description:null,version:1});assertScoped(f.calls);
  await assert.rejects(createFundraisingRepository({tenantPool:scripted({'fr-settings:get':[settingsRow()]}).pool,clock}).createCampaign({...base,name:'x',campaignType:'annual',goalCents:1,startDate:'2026-03-01',endDate:'2026-02-01'}),INVALID);
  await assert.rejects(createFundraisingRepository({tenantPool:scripted({'fr-settings:get':[settingsRow()]}).pool,clock}).createCampaign({...base,name:'x',campaignType:'annual',goalCents:1,startDate:'2026-03-01',currency:'EUR'}),INVALID);
  await assert.rejects(createFundraisingRepository({tenantPool:scripted({'fr-settings:get':[]}).pool,clock}).createCampaign({...base,name:'x',campaignType:'annual',goalCents:1,startDate:'2026-03-01'}),CONFLICT);
  const upd=scripted({'fr-campaign:lock':[campaign],'fr-campaign:update':[{...campaign,name:'Spring 2',version:2}],'fr-event:insert':{rows:[],rowCount:1}});
  assert.equal((await createFundraisingRepository({tenantPool:upd.pool,clock}).updateCampaign({...base,campaignId,expectedVersion:1,name:'Spring 2'})).name,'Spring 2');assertScoped(upd.calls);
  await assert.rejects(createFundraisingRepository({tenantPool:scripted({'fr-campaign:lock':[campaign]}).pool,clock}).updateCampaign({...base,campaignId,expectedVersion:5,name:'Spring 2'}),CONFLICT);
  await assert.rejects(createFundraisingRepository({tenantPool:scripted({'fr-campaign:lock':[campaign]}).pool,clock}).updateCampaign({...base,campaignId,expectedVersion:1,currency:'EUR'}),INVALID);
  await assert.rejects(createFundraisingRepository({tenantPool:scripted({'fr-campaign:lock':[campaign]}).pool,clock}).updateCampaign({...base,campaignId,expectedVersion:1,endDate:'2026-01-01'}),INVALID);
  await assert.rejects(createFundraisingRepository({tenantPool:scripted({'fr-campaign:lock':[]}).pool,clock}).updateCampaign({...base,campaignId,expectedVersion:1,name:'x'}),NOT_FOUND);

  const row={designation_id:d1,name:'General',department:null,parent_designation_id:null,account_code:'4000',description:null,status:'active',version:1};
  const move=handlers=>scripted({'fr-designation:tree-lock':{rows:[],rowCount:1},'fr-designation:lock':[row],'fr-designation:ancestors':[],'fr-designation:update':[{...row,parent_designation_id:d2,version:2}],'fr-event:insert':{rows:[],rowCount:1},...handlers});
  const ok=move({});assert.equal((await createFundraisingRepository({tenantPool:ok.pool,clock}).updateDesignation({...base,designationId:d1,expectedVersion:1,parentDesignationId:d2})).parentDesignationId,d2);
  assert.ok(ok.names().indexOf('fr-designation:tree-lock')<ok.names().indexOf('fr-designation:ancestors'),'tree is serialised before the ancestor walk');assertScoped(ok.calls);
  const cycle=move({'fr-designation:ancestors':[{designation_id:d2},{designation_id:d1}]});
  await assert.rejects(createFundraisingRepository({tenantPool:cycle.pool,clock}).updateDesignation({...base,designationId:d1,expectedVersion:1,parentDesignationId:d2}),INVALID);assert.ok(!cycle.names().includes('fr-designation:update'));
  await assert.rejects(createFundraisingRepository({tenantPool:move({}).pool,clock}).updateDesignation({...base,designationId:d1,expectedVersion:1,parentDesignationId:d1}),INVALID,'own parent');
  const made=scripted({'fr-designation:insert':[row],'fr-event:insert':{rows:[],rowCount:1}});
  assert.equal((await createFundraisingRepository({tenantPool:made.pool,clock}).createDesignation({...base,name:'General',accountCode:'4000'})).accountCode,'4000');assertScoped(made.calls);
});


test('historical pledge commitments preserve original terms, provenance and exact source identity',async()=>{
  const externalRef='LEGACY-PLEDGE-1',sourceSha256='b'.repeat(64),idempotencyKey='pledge-import:'+externalRef;
  let expectedHash;
  const handlers={
    'fr-settings:get':[settingsRow()],
    'fr-party:exists':[{ok:1}],
    'fr-designation:exists':[{ok:1}],
    'fr-campaign:exists':[{campaign_id:campaignId,status:'completed'}],
    'fr-pledge-import:idempotent':[],
    'fr-pledge:insert':values=>[pledgeRow({pledge_id:values[1],party_id:values[2],name:values[3],amount_cents:values[4],start_date:values[6],installments:values[7],frequency:values[8],designation_id:values[9],campaign_id:values[10],status:'active',created_by_identity_id:values[13],version:1,import_source_sha256:sourceSha256,import_external_ref:externalRef,import_idempotency_key:idempotencyKey})],
    'fr-event:insert':{rows:[],rowCount:1},
    'fr-pledge:gifts':[]
  };
  const f=scripted(handlers);
  const created=await createFundraisingRepository({tenantPool:f.pool,clock}).createHistoricalPledge({...base,asOf:'2026-03-15',
    partyId,name:'Archived capital pledge',amountCents:100000,startDate:'2025-01-31',installments:4,frequency:'quarterly',
    designationId:d1,campaignId,importSourceSha256:sourceSha256,externalRef});
  assert.equal(created.importSourceSha256,sourceSha256);
  assert.equal(created.externalRef,externalRef);
  assert.equal(created.amountCents,100000);
  assert.equal(created.schedule.length,4);
  const insert=f.calls.find(call=>call.sql.includes('/*fr-pledge:insert*/'));
  assert.deepEqual(insert.values.slice(-4,-1),[sourceSha256,externalRef,idempotencyKey]);
  assert.match(insert.values.at(-1),/^[a-f0-9]{64}$/);
  expectedHash=insert.values.at(-1);
  assertScoped(f.calls);

  const replay=scripted({...handlers,'fr-pledge-import:idempotent':[{pledge_id:pledgeId,pledge_request_sha256:expectedHash,import_source_sha256:sourceSha256,import_external_ref:externalRef,import_idempotency_key:idempotencyKey,party_id:partyId,name:'Archived capital pledge',amount_cents:'100000',currency:'USD',start_date:'2025-01-31',installments:4,frequency:'quarterly',designation_id:d1,campaign_id:campaignId,status:'active',notes:null,created_by_identity_id:actorIdentityId,version:1}]});
  const same=await createFundraisingRepository({tenantPool:replay.pool,clock}).createHistoricalPledge({...base,partyId,name:'Archived capital pledge',amountCents:100000,startDate:'2025-01-31',installments:4,frequency:'quarterly',designationId:d1,campaignId,importSourceSha256:sourceSha256,externalRef});
  assert.equal(same.replayed,true);
  assert.ok(!replay.names().includes('fr-pledge:insert'));

  const conflictHandlers={...handlers,'fr-pledge-import:idempotent':[{pledge_id:pledgeId,pledge_request_sha256:'d'.repeat(64),import_source_sha256:sourceSha256,import_external_ref:externalRef,import_idempotency_key:idempotencyKey,party_id:partyId,name:'Other terms',amount_cents:'100000',currency:'USD',start_date:'2025-01-31',installments:4,frequency:'quarterly',designation_id:d1,campaign_id:campaignId,status:'active',notes:null,created_by_identity_id:actorIdentityId,version:1}]};
  await assert.rejects(createFundraisingRepository({tenantPool:scripted(conflictHandlers).pool,clock}).createHistoricalPledge({...base,partyId,name:'Archived capital pledge',amountCents:100000,startDate:'2025-01-31',installments:4,frequency:'quarterly',designationId:d1,campaignId,importSourceSha256:sourceSha256,externalRef}),CONFLICT);
  await assert.rejects(createFundraisingRepository({tenantPool:scripted(handlers).pool,clock}).createHistoricalPledge({...base,partyId,name:'Archived capital pledge',amountCents:100000,startDate:'2025-01-31',installments:4,frequency:'quarterly',designationId:d1,campaignId,importSourceSha256:'bad',externalRef}),INVALID);
});

test('a simultaneous historical pledge winner is re-read and returned as an exact replay',async()=>{
 const externalRef='LEGACY-CONCURRENT',sourceSha256='c'.repeat(64),request={...base,partyId,name:'Concurrent archive',amountCents:100000,
  startDate:'2025-01-31',installments:4,frequency:'quarterly',designationId:d1,campaignId,importSourceSha256:sourceSha256,externalRef};
 const hash=historicalRequestHash({...request,notes:null,status:'active'});
 let reads=0,inserts=0;
 const winner=pledgeRow({pledge_id:'11111111-1111-4111-8111-111111111111',party_id:partyId,name:'Concurrent archive',amount_cents:'100000',start_date:'2025-01-31',installments:4,
  frequency:'quarterly',designation_id:d1,campaign_id:campaignId,status:'active',created_by_identity_id:actorIdentityId,version:1,import_source_sha256:sourceSha256,
  import_external_ref:externalRef,import_idempotency_key:'pledge-import:'+externalRef,pledge_request_sha256:hash});
 const handlers={
  'fr-settings:get':[settingsRow()],'fr-party:exists':[{ok:1}],'fr-designation:exists':[{ok:1}],
  'fr-campaign:exists':[{campaign_id:campaignId,status:'completed'}],
  'fr-pledge-import:idempotent':()=>(++reads===1?[]:[winner]),
  'fr-pledge:insert':()=>{inserts++;return [];},'fr-event:insert':{rows:[],rowCount:1},'fr-pledge:gifts':[]
 };
 const f=scripted(handlers),result=await createFundraisingRepository({tenantPool:f.pool,clock}).createHistoricalPledge(request);
 assert.equal(reads,2);assert.equal(inserts,1);assert.equal(result.pledgeId,winner.pledge_id);assert.equal(result.replayed,true);
 assert.ok(!f.names().includes('fr-event:insert'));
});

test('pledges: create validates references and currency, update cannot drop below received, reads derive the schedule',async()=>{
  const handlers={'fr-settings:get':[settingsRow()],'fr-party:exists':[{ok:1}],'fr-pledge:insert':[pledgeRow({version:1})],'fr-event:insert':{rows:[],rowCount:1},'fr-pledge:gifts':[]};
  const f=scripted(handlers),created=await createFundraisingRepository({tenantPool:f.pool,clock}).createPledge({...base,asOf:'2026-03-15',partyId,name:'Annual pledge',amountCents:100000,startDate:'2026-01-31',installments:4,frequency:'monthly'});
  assert.equal(created.pledgeId,pledgeId);assert.equal(created.createdByIdentityId,actorIdentityId);assert.equal(created.schedule.length,4);assert.equal(created.receivedCents,0);assertScoped(f.calls);
  assert.deepEqual(created.schedule.map(row=>row.dueDate),['2026-01-31','2026-02-28','2026-03-31','2026-04-30']);
  await assert.rejects(createFundraisingRepository({tenantPool:scripted({...handlers,'fr-party:exists':[]}).pool,clock}).createPledge({...base,partyId,name:'p',amountCents:1,startDate:'2026-01-31',installments:4,frequency:'monthly'}),INVALID);
  await assert.rejects(createFundraisingRepository({tenantPool:scripted(handlers).pool,clock}).createPledge({...base,partyId,name:'p',amountCents:1,startDate:'2026-01-31',installments:4,frequency:'monthly',currency:'EUR'}),INVALID);
  await assert.rejects(createFundraisingRepository({tenantPool:scripted(handlers).pool,clock}).createPledge({...base,partyId,name:'p',amountCents:1,startDate:'2026-01-31',installments:121,frequency:'monthly'}),INVALID);

  const upd=extra=>scripted({'fr-pledge:lock':[pledgeRow()],'fr-pledge:received':[{received_cents:'40000'}],'fr-pledge:update':[pledgeRow({amount_cents:'50000',version:3})],'fr-event:insert':{rows:[],rowCount:1},'fr-pledge:gifts':[],...extra});
  const ok=upd({});assert.equal((await createFundraisingRepository({tenantPool:ok.pool,clock}).updatePledge({...base,pledgeId,expectedVersion:2,amountCents:50000,reason:'Donor revised the pledge',asOf:'2026-06-15'})).amountCents,50000);assertScoped(ok.calls);
  assert.match(ok.calls.find(call=>call.sql.includes('/*fr-pledge:lock*/')).sql,/FOR UPDATE/);
  const low=upd({});await assert.rejects(createFundraisingRepository({tenantPool:low.pool,clock}).updatePledge({...base,pledgeId,expectedVersion:2,amountCents:39999,reason:'Donor revised the pledge'}),CONFLICT);assert.ok(!low.names().includes('fr-pledge:update'));
  await assert.rejects(createFundraisingRepository({tenantPool:upd({}).pool,clock}).updatePledge({...base,pledgeId,expectedVersion:1,amountCents:50000,reason:'Donor revised the pledge'}),CONFLICT);
  await assert.rejects(createFundraisingRepository({tenantPool:upd({}).pool,clock}).updatePledge({...base,pledgeId,expectedVersion:2,partyId:randomUUID()}),INVALID,'donor is immutable');
  await assert.rejects(createFundraisingRepository({tenantPool:upd({'fr-pledge:lock':[]}).pool,clock}).updatePledge({...base,pledgeId,expectedVersion:2,amountCents:50000,reason:'Donor revised the pledge'}),NOT_FOUND);

  const run=async patch=>{
    const f=upd({});await createFundraisingRepository({tenantPool:f.pool,clock}).updatePledge({...base,pledgeId,expectedVersion:2,...patch});
    return JSON.parse(f.calls.find(call=>call.sql.includes('/*fr-event:insert*/')).values.find(value=>typeof value==='string'&&value.startsWith('{')));
  };
  assert.deepEqual(await run({name:'Annual pledge',amountCents:50000,status:'cancelled',reason:'  Donor withdrew  '}),
    {changedFields:['amountCents','status'],before:{amountCents:100000,status:'active'},after:{amountCents:50000,status:'cancelled'},reason:'Donor withdrew',fromVersion:2,toVersion:3});
  assert.deepEqual(await run({name:'Renamed'}),{changedFields:['name'],before:{name:'Annual pledge'},after:{name:'Renamed'},reason:null,fromVersion:2,toVersion:3});
  for(const change of [{amountCents:50000},{startDate:'2026-02-28'},{installments:5},{frequency:'quarterly'},{status:'paused'}]){
    const refused=upd({});
    await assert.rejects(createFundraisingRepository({tenantPool:refused.pool,clock}).updatePledge({...base,pledgeId,expectedVersion:2,...change}),{code:PERSISTENCE_CODES.INVALID,message:/reason/i},JSON.stringify(change));
    assert.ok(!refused.names().includes('fr-pledge:update'));
  }
  await assert.rejects(run({name:'Annual pledge'}),INVALID,'a patch that changes nothing is still refused');
  const same=upd({});
  await assert.rejects(createFundraisingRepository({tenantPool:same.pool,clock}).updatePledge({...base,pledgeId,expectedVersion:2,name:'  Annual pledge ',notes:''}),INVALID,'values equal after normalising are no change');
  assert.ok(!same.names().some(name=>name==='fr-pledge:update'||name==='fr-event:insert'),'no version bump and no event');

  const linked=[{gift_id:'g1',party_id:partyId,pledge_id:pledgeId,status:'posted',gift_type:'cash',gift_date:'2026-02-01',amount_cents:'30000'},{gift_id:'g2',party_id:partyId,pledge_id:pledgeId,status:'voided',gift_type:'cash',gift_date:'2026-02-02',amount_cents:'30000'}];
  const read=scripted({'fr-pledge:get':[pledgeRow()],'fr-pledge:gifts':linked}),shown=await createFundraisingRepository({tenantPool:read.pool,clock}).getPledge(tenantId,pledgeId,{asOf:'2026-03-15'});
  const expected=pledgeSchedule({pledgeId,partyId,amountCents:100000,startDate:'2026-01-31',installments:4,frequency:'monthly',status:'active'},linked.map(row=>({giftId:row.gift_id,partyId:row.party_id,pledgeId:row.pledge_id,status:row.status,giftType:row.gift_type,giftDate:row.gift_date,amountCents:Number(row.amount_cents)})),'2026-03-15');
  assert.deepEqual(shown.schedule,expected.schedule);assert.equal(shown.receivedCents,30000);assert.equal(shown.balanceCents,70000);assert.equal(shown.overdueCents,expected.overdueCents);assertScoped(read.calls);
  await assert.rejects(createFundraisingRepository({tenantPool:scripted({'fr-pledge:get':[]}).pool,clock}).getPledge(tenantId,pledgeId),NOT_FOUND);
  await assert.rejects(createFundraisingRepository({tenantPool:scripted({}).pool,clock}).getPledge(tenantId,pledgeId,{asOf:'soon'}),INVALID);
});

test('donor summary combines posted monetary gifts, fiscal-year buckets and open pledge balances',async()=>{
  const f=scripted({
    'fr-party:exists':[{ok:1}],'fr-settings:get':[settingsRow()],
    'fr-summary:donor':[{lifetime_cents:'150000',gift_count:4,first_gift_date:'2023-08-01',last_gift_date:'2026-05-01',largest_gift_cents:'100000',current_cents:'60000',previous_cents:'40000'}],
    'fr-pledge:open':[pledgeRow({amount_cents:'40000',installments:4,start_date:'2026-03-01',frequency:'monthly'}),pledgeRow({pledge_id:randomUUID(),status:'paused',amount_cents:'20000',start_date:'2026-03-01',installments:2})],
    'fr-pledge:gifts':[{gift_id:'g1',party_id:partyId,pledge_id:pledgeId,status:'posted',gift_type:'cash',gift_date:'2026-03-02',amount_cents:'10000'}]
  });
  const summary=await createFundraisingRepository({tenantPool:f.pool,clock}).getDonorSummary(tenantId,partyId,{asOf:'2026-06-15'});
  assert.deepEqual(summary,{partyId,currency:'USD',lifetimeCents:150000,giftCount:4,firstGiftDate:'2023-08-01',lastGiftDate:'2026-05-01',largestGiftCents:100000,
    currentFiscalYear:{label:'2025–2026',totalCents:60000},previousFiscalYear:{label:'2024–2025',totalCents:40000},openPledgeBalanceCents:50000,overduePledgeCents:30000});
  assertScoped(f.calls);
  const query=f.calls.find(call=>call.sql.includes('/*fr-summary:donor*/'));assert.match(query.sql,/status='posted'/);assert.match(query.sql,/fee_payment/);assert.match(query.sql,/fundraising_fiscal_assignments/);assert.ok(query.values.includes(2025)&&query.values.includes(2024)&&query.values.includes(7),'effective fiscal start years and configured start month are bound');
  const empty=await createFundraisingRepository({tenantPool:scripted({'fr-party:exists':[{ok:1}],'fr-settings:get':[settingsRow({fiscal_year_start_month:1})],'fr-summary:donor':[{lifetime_cents:'0',gift_count:0,first_gift_date:null,last_gift_date:null,largest_gift_cents:'0',current_cents:'0',previous_cents:'0'}],'fr-pledge:open':[]}).pool,clock}).getDonorSummary(tenantId,partyId,{asOf:'2026-06-15'});
  assert.equal(empty.firstGiftDate,null);assert.equal(empty.currentFiscalYear.label,'2026');assert.equal(empty.previousFiscalYear.label,'2025');assert.equal(empty.openPledgeBalanceCents,0);
  await assert.rejects(createFundraisingRepository({tenantPool:scripted({'fr-party:exists':[]}).pool,clock}).getDonorSummary(tenantId,partyId),NOT_FOUND);
});

test('service wires the repository end to end and takes the actor from its input only',async()=>{
  const {handlers}=giftCreateHandlers(),f=scripted(handlers),repository=createFundraisingRepository({tenantPool:f.pool,clock}),modules=moduleServiceFor();
  const service=createFundraisingService({repository,moduleService:modules}),result=await service.createGift({...base,idempotencyKey:'abc',...input()});
  assert.equal(result.created,true);assert.deepEqual(modules.calls.map(call=>call.pack),['fundraising','core']);
  const insert=f.calls.find(call=>call.sql.includes('/*fr-gift:insert*/'));assert.ok(insert.values.includes(actorIdentityId)&&!insert.values.includes(otherActor));
  await assert.rejects(service.createGift({...base,actorRole:'viewer',idempotencyKey:'abc',...input()}),ISOLATION);
});


test('fiscal reassignment is an owner/admin fact that preserves the original gift date and supersedes the previous assignment',async()=>{
 const fiscal={assignmentId:randomUUID(),assignmentVersion:1,giftId,previousAssignmentId:null,fiscalStartYear:2027,fiscalStartMonth:7,fiscalYearLabel:'2027–2028',reason:'Board-approved reporting reassignment',assignedByIdentityId:actorIdentityId,assignedAt:NOW};
 const calls=[],updated={...giftRow({gift_date:'2027-06-30',amount_cents:'10000',version:2})};
 const f=scripted({
  'fr-settings:get':[settingsRow()],
  'fr-settings:share':[settingsRow()],
  'fr-gift:lock':[giftRow({gift_date:'2027-06-30',version:1})],
  'fr-gift:fiscal-version':[giftRow({gift_date:'2027-06-30',version:2})],
  'fr-fiscal:insert':[{assignment_id:fiscal.assignmentId,gift_id:giftId,assignment_version:'1',fiscal_start_year:'2027',fiscal_start_month:'7',previous_assignment_id:null,reason:fiscal.reason,assigned_by_identity_id:actorIdentityId,assigned_at:NOW}],
  'fr-event:insert':{rows:[],rowCount:1},
  'fr-gift:allocations':allocationRows,
  'fr-gift:active-receipts':[],
  'fr-fiscal:previous':[],
  'fr-fiscal:latest':[{assignment_id:fiscal.assignmentId,gift_id:giftId,assignment_version:'1',fiscal_start_year:'2027',fiscal_start_month:'7',previous_assignment_id:null,reason:fiscal.reason,assigned_by_identity_id:actorIdentityId,assigned_at:NOW}],
  'fr-gift:fiscal-assignments':[{assignment_id:fiscal.assignmentId,gift_id:giftId,assignment_version:'1',fiscal_start_year:'2027',fiscal_start_month:'7',previous_assignment_id:null,reason:fiscal.reason,assigned_by_identity_id:actorIdentityId,assigned_at:NOW}]
 });
 const repository=createFundraisingRepository({tenantPool:f.pool,clock});
 const service=createFundraisingService({repository,moduleService:moduleServiceFor()});
 const result=await service.assignGiftFiscalYear({...base,actorRole:'admin',giftId,expectedVersion:1,fiscalStartYear:2027,reason:fiscal.reason});
 assert.equal(result.gift.giftDate,'2027-06-30');
 assert.equal(result.gift.fiscalAssignment.fiscalStartYear,2027);
 assert.equal(result.gift.fiscalAssignment.reason,fiscal.reason);
 assert.equal(result.gift.version,2);
 await assert.rejects(service.assignGiftFiscalYear({...base,actorRole:'staff',giftId,expectedVersion:1,fiscalStartYear:2027,reason:fiscal.reason}),ISOLATION);
});


test('a correction creates a linked adjustment instead of rewriting the posted gift row',async()=>{
 const adjustmentId=randomUUID(),f=scripted({...correctionHandlers({
   'fr-gift:update':[giftRow({version:2,gift_date:'2026-06-02'})],
   'fr-adjustment:insert':[{adjustment_id:adjustmentId,gift_id:giftId,kind:'correction',effective_date:'2026-06-02',amount_cents:'10000',before_facts:'{}',after_facts:'{}',reason:'keyed the wrong day',actor_identity_id:actorIdentityId,created_at:NOW}]
 })});
 const repo=createFundraisingRepository({tenantPool:f.pool,clock});
 const result=await repo.correctGift({...base,giftId,expectedVersion:1,giftDate:'2026-06-02',reason:'keyed the wrong day'});
 assert.equal(result.adjustment.kind,'correction');
 assert.equal(result.gift.version,2);
 assert.ok(f.names().includes('fr-adjustment:insert'));
});


test('a pledge gift is capacity checked before insertion and a second pledge link would be refused',async()=>{
 const ok=scripted(giftCreateHandlers({'fr-pledge:lock':[pledgeRow()],'fr-pledge:received':[{received_cents:'90000'}]}).handlers);
 const repo=createFundraisingRepository({tenantPool:ok.pool,clock});
 const result=await repo.createGift({...base,idempotencyKey:'pledge-cap',...input({pledgeId,amountCents:10000})});
 assert.equal(result.created,true);
 const received=ok.calls.find(call=>call.sql.includes('/*fr-pledge:received*/'));
 assert.ok(received&&received.values[0]===tenantId&&received.values.includes(pledgeId));
 const over=scripted(giftCreateHandlers({'fr-pledge:lock':[pledgeRow()],'fr-pledge:received':[{received_cents:'95001'}]}).handlers);
 await assert.rejects(createFundraisingRepository({tenantPool:over.pool,clock}).createGift({...base,idempotencyKey:'pledge-over',...input({pledgeId,amountCents:5000,allocations:[{designationId:d1,amountCents:5000}]})}),CONFLICT);
 assert.ok(!over.names().includes('fr-gift:insert'));
});

test('a stale version is not marked as a business refusal, so the workspace asks for a reload',async()=>{
  await assert.rejects(stateChange('voidGift',{reason:'x',expectedVersion:9}).run(),error=>error.code===PERSISTENCE_CODES.CONFLICT&&error.detail.refusal===undefined);
});

// ---- repository: part refunds ----------------------------------------------

const requestId=randomUUID(),adjustmentId=randomUUID();
const partRefund=(over={},handlers={})=>{
  const f=scripted(correctionHandlers({'fr-gift:allocations':[{gift_id:giftId,designation_id:d1,amount_cents:'10000',currency:'USD'}],
    'fr-refund:replay':[],'fr-gift:grant-link':[],'fr-gift:sponsorship-link':[{used:false}],'fr-workspace:zone':[],
    'fr-allocation:update':{rows:[],rowCount:1},'fr-gift:update':[giftRow({version:2,amount_cents:'7500'})],...handlers}));
  return {f,run:()=>createFundraisingRepository({tenantPool:f.pool,clock}).refundGift({...base,actorRole:'owner',giftId,expectedVersion:1,reason:'Part back',refundDate:'2026-06-10',
    requestId,amountCents:2500,allocations:[{designationId:d1,amountCents:7500}],...over})};
};
const wrote=f=>f.names().filter(name=>['fr-gift:update','fr-gift:status','fr-allocation:update','fr-allocation:delete','fr-adjustment:insert','fr-event:insert'].includes(name));
const refusal=pattern=>error=>{assert.equal(error.code,PERSISTENCE_CODES.CONFLICT);assert.match(error.message,pattern);assert.equal(error.detail.refusal,error.message);return true;};

test('a part refund lowers the posted gift, lowers its allocations in place and appends one refund adjustment for the refunded cents',async()=>{
  const {f,run}=partRefund();
  assert.equal((await run()).gift.amountCents,7500);assertScoped(f.calls);
  // In place: PostgreSQL refuses removing a line of a gift held by a merged record, so lines are only replaced when one drops to nothing.
  assert.deepEqual(wrote(f),['fr-gift:update','fr-allocation:update','fr-adjustment:insert','fr-event:insert']);
  assert.deepEqual(f.calls.find(call=>call.sql.includes('/*fr-allocation:update*/')).values,[tenantId,giftId,d1,7500]);
  const update=f.calls.find(call=>call.sql.includes('/*fr-gift:update*/'));
  assert.doesNotMatch(update.sql.split('WHERE')[0],/status=|refund_date=/);assert.ok(update.values.includes(7500));
  const adjustment=f.calls.find(call=>call.sql.includes('/*fr-adjustment:insert*/'));
  assert.deepEqual([adjustment.values[3],adjustment.values[4],adjustment.values[5]],['refund','2026-06-10',2500]);
  assert.equal(JSON.parse(adjustment.values[8]).status,'posted');
  const details=JSON.parse(f.calls.find(call=>call.sql.includes('/*fr-event:insert*/')).values[6]);
  assert.deepEqual([details.requestId,details.refundedCents,details.remainingCents,details.fromVersion,details.toVersion],[requestId,2500,7500,1,2]);
});

test('a part refund needs a request id and allocations, and a full refund takes none',async()=>{
  for(const over of [{requestId:undefined},{allocations:undefined},{amountCents:undefined},{amountCents:10000},{amountCents:0}]){
    const {f,run}=partRefund(over);
    await assert.rejects(run(),INVALID,JSON.stringify(over));assert.deepEqual(wrote(f),[]);
  }
});

test('a part refund is refused while a grant or sponsorship link or a receipt holds the gift',async()=>{
  for(const [handlers,pattern] of [[{'fr-gift:grant-link':[{ok:1}]},/remove the grant link first/i],[{'fr-gift:sponsorship-link':[{used:true}]},/remove the sponsorship link first/i],
    [{'fr-receipt:issued':[{ok:1}]},/void the receipt/i]]){
    const {f,run}=partRefund({},handlers);
    await assert.rejects(run(),refusal(pattern));assert.deepEqual(wrote(f),[]);
  }
});

test('a replayed refund request returns the saved adjustment; another body or person conflicts',async()=>{
  const first=partRefund();await first.run();
  const details=JSON.parse(first.f.calls.find(call=>call.sql.includes('/*fr-event:insert*/')).values[6]);
  const saved={'fr-gift:lock':[lockedGift({version:2,amount_cents:'7500'})],'fr-refund:replay':[{actor_identity_id:actorIdentityId,details}],
    'fr-refund:adjustment':[{adjustment_id:details.adjustmentId,gift_id:giftId,kind:'refund',effective_date:'2026-06-10',amount_cents:'2500',currency:'USD',before_facts:{},after_facts:{},reason:'Part back',actor_identity_id:actorIdentityId,created_at:NOW}]};
  const replay=partRefund({},saved),result=await replay.run();
  assert.deepEqual([result.gift.amountCents,result.adjustment.amountCents],[7500,2500]);assert.deepEqual(wrote(replay.f),[]);
  await assert.rejects(partRefund({reason:'Changed'},saved).run(),CONFLICT);
  await assert.rejects(partRefund({},{...saved,'fr-refund:replay':[{actor_identity_id:otherActor,details}]}).run(),CONFLICT);
});

// ---- corrections after a refund or a link, and "today" in the workspace time zone -----------------------------

const amountPatch=amountCents=>({reason:'keyed wrong',amountCents,allocations:[{designationId:d1,amountCents:6000},{designationId:d2,amountCents:amountCents-6000}]});
const amended=amountCents=>({'fr-gift:update':[giftRow({version:2,amount_cents:String(amountCents)})]});
const notWritten=f=>assert.deepEqual(wrote(f),[]);

test('a refunded gift can be corrected up to what the latest refund left, never above it',async()=>{
  const refunded=(extra={})=>({'fr-gift:refunded':[{amount_cents:'12000'}],...extra});
  const raised=correct(refunded(),amountPatch(12001));
  await assert.rejects(raised.run(),refusal(/^Part of this gift was refunded, so its amount cannot be more than USD 120\.00\. Record a new gift instead\.$/));notWritten(raised.f);
  assert.match(raised.f.calls.find(call=>call.sql.includes('/*fr-gift:refunded*/')).sql,/kind='refund' ORDER BY \(after_facts->>'amountCents'\)::bigint LIMIT 1/);
  for(const cents of [12000,11000,9000])assert.equal((await correct(refunded(amended(cents)),amountPatch(cents)).run()).gift.amountCents,cents,String(cents));
  await correct(refunded(),{giftDate:'2026-06-02',reason:'keyed the wrong day'}).run();
});

test('on a gift whose donor was merged away, a fund cannot be added or removed, and nothing is written',async()=>{
  const gone={'fr-gift:merged-donor':[{ok:1}]},message=/^This gift belongs to a record that was merged, so the funds it is split between cannot be changed\.$/;
  const dropped=correct(gone,{allocations:[{designationId:d1,amountCents:10000}],reason:'one fund'});
  await assert.rejects(dropped.run(),refusal(message));notWritten(dropped.f);assertScoped(dropped.f.calls);
  const refund=partRefund({amountCents:4000,allocations:[{designationId:d1,amountCents:6000}]},{...gone,'fr-gift:allocations':correctionHandlers()['fr-gift:allocations']});
  await assert.rejects(refund.run(),refusal(message));notWritten(refund.f);
  const kept=correct(gone,{allocations:[{designationId:d1,amountCents:5000},{designationId:d2,amountCents:5000}],reason:'split'});await kept.run();
  assert.ok(!kept.f.names().includes('fr-gift:merged-donor'),'the same funds need no merged-donor check');
});

test('a correction that changes the amount of a linked gift is refused; one that keeps it is not',async()=>{
  for(const [handlers,pattern] of [[{'fr-gift:grant-link':[{ok:1}]},/remove the grant link first/i],[{'fr-gift:sponsorship-link':[{used:true}]},/remove the sponsorship link first/i]]){
    for(const amountCents of [9000,12000]){
      const changed=correct(handlers,amountPatch(amountCents));
      await assert.rejects(changed.run(),refusal(pattern));notWritten(changed.f);
    }
    await correct(handlers,{giftDate:'2026-06-02',reason:'keyed the wrong day'}).run();
    await correct(handlers,{reason:'split moved',amountCents:10000,allocations:[{designationId:d1,amountCents:5000},{designationId:d2,amountCents:5000}]}).run();
  }
});

// Los Angeles at 18:00 is already the next day in UTC; Karachi at 02:00 is still the day before.
const zones=[['America/Los_Angeles','2026-06-16T01:00:00.000Z','2026-06-15','2026-06-16'],['Asia/Karachi','2026-06-15T21:00:00.000Z','2026-06-16','2026-06-17']];
const atZone=(zone,instant,handlers)=>{const f=scripted({'fr-gift:lock':[lockedGift()],'fr-gift:allocations':allocationRows,'fr-receipt:issued':[],'fr-annual-receipt:issued':[],
  'fr-workspace:zone':[{zone}],'fr-gift:status':[giftRow({version:2,status:'refunded'})],'fr-event:insert':{rows:[],rowCount:1},'fr-gift:active-receipts':[],...handlers});
  return createFundraisingRepository({tenantPool:f.pool,clock:()=>new Date(instant)});};
const act={...base,actorRole:'owner',giftId,expectedVersion:1};

test('a full refund and an acknowledgement accept the workspace day and refuse its tomorrow',async()=>{
  for(const [zone,instant,day,next] of zones){
    const refundOn=refundDate=>atZone(zone,instant).refundGift({...act,reason:'r',refundDate});
    const thank=acknowledgedOn=>atZone(zone,instant).acknowledgeGift({...act,acknowledgedOn,channel:'email'});
    await refundOn(day);await thank(day);
    await assert.rejects(refundOn(next),INVALID,`${zone} ${next}`);await assert.rejects(thank(next),INVALID,`${zone} ${next}`);
  }
});

test('a void is dated by the workspace day, not the UTC day',async()=>{
  for(const [zone,instant,day] of zones){
    let dated;
    const f=scripted({'fr-gift:lock':[lockedGift()],'fr-gift:allocations':allocationRows,'fr-receipt:issued':[],'fr-annual-receipt:issued':[],'fr-workspace:zone':[{zone}],
      'fr-gift:status':[giftRow({version:2,status:'voided',status_reason:'dup'})],'fr-event:insert':{rows:[],rowCount:1},'fr-gift:active-receipts':[],'fr-adjustment:insert':values=>{dated=values;return [];}});
    await createFundraisingRepository({tenantPool:f.pool,clock:()=>new Date(instant)}).voidGift({...act,reason:'dup'});
    assert.equal(dated[4],day,zone);
  }
});
