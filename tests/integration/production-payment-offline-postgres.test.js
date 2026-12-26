// Money received by hand for membership dues (migration 88).
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createOfflinePaymentService} from '../../server/production/paymentOffline.js';
import {mergeFixture,code,pgCode} from './partyMergeFixture.js';
import {offlineWorkspace,today,date,reason,STATUS} from './paymentOfflineFixture.js';

const refused=(status,text)=>error=>error.status===status&&(!text||error.message===text);
const duplicate=error=>error.status===409&&typeof error.detail?.paymentDuplicate==='string';
const COLUMNS=['tenant_id','payment_id','version','action','status','kind','enrollment_id','term_version','dues_version','amount_minor','returned_minor',
 'currency','currency_scale','method','reference','received_on','returned_on','reason','actor_identity_id','request_id','at'];
const LATEST=`SELECT ${COLUMNS.map(name=>name.endsWith('_on')?`${name}::text AS ${name}`:name).join(',')}
 FROM payment_offline_events WHERE payment_id=$1 ORDER BY version DESC LIMIT 1`;
const INSERT=`INSERT INTO payment_offline_events(${COLUMNS.join(',')}) VALUES(${COLUMNS.map((_,i)=>`$${i+1}`).join(',')})`;
const NOW="SELECT date_trunc('milliseconds',transaction_timestamp()) AS at";
const counts=async w=>(await w.q('SELECT (SELECT count(*)::int FROM payment_offline_events) AS events,(SELECT count(*)::int FROM payment_requests) AS requests'))[0];

// A version written straight to the database as the runtime role, with the receipt the service would write.
const raw=(w,base,changes,{at,receipt=true,actor}={})=>w.tx(async db=>{
 if(actor)await db.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);
 const {rows:[now]}=await db.query(NOW);
 const row={...base,version:base.version+1,action:'correct',reason,request_id:randomUUID(),actor_identity_id:actor??w.identityId,tenant_id:w.tenantId,at:at??now.at,...changes};
 await db.query(INSERT,COLUMNS.map(name=>row[name]));
 if(receipt)await db.query('INSERT INTO payment_requests(tenant_id,request_id,actor_identity_id,request_sha256,result,at) VALUES($1,$2,$3,$4,$5::jsonb,$6)',
  [w.tenantId,row.request_id,row.actor_identity_id,'d'.repeat(64),JSON.stringify({requestId:row.request_id,paymentId:row.payment_id,version:row.version,status:row.status,replayed:false}),row.at]);
 return row;
});
const latest=(w,paid)=>w.q(LATEST,[paid.paymentId]).then(rows=>rows[0]);
const said=(pg,text)=>error=>pgCode(error)===pg&&text.test(`${error.message} ${error.cause?.message??''}`);
const member=async(f,w,role)=>{
 const id=randomUUID();
 await f.owner.withAdminSession(async s=>{
  await s.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Second actor','fixture')",[id,`${id}@example.invalid`]);
  await s.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,$4,'active')",[randomUUID(),w.tenantId,id,role]);
 });
 return id;
};
const first=extra=>({payment_id:randomUUID(),version:1,action:'record',reason:null,...extra});

test('hand-recorded payments in PostgreSQL',async t=>{
 const f=await mergeFixture(t),w=await offlineWorkspace(f),other=await offlineWorkspace(f);

 await t.test('record, part pay and pay in full',async()=>{
  const item=await w.owing(await w.person('Part'));
  assert.equal(await w.status(item),'unpaid');
  await w.record(item,{amountMinor:2000});
  assert.equal(await w.status(item),'part_paid');
  await w.record(item,{amountMinor:3000,method:'transfer',reference:'T-1'});
  assert.equal(await w.status(item),'paid');
  const view=await w.list(item);
  assert.deepEqual([view.status,view.dueMinor,view.heldMinor,view.duesVersion,view.canRecord,view.payments.length],['paid',5000,5000,1,false,2]);
  assert.equal(view.today,today);
  await assert.rejects(()=>w.record(item,{amountMinor:1}),refused(409,'This term is already paid in full.'));
 });

 await t.test('one minor unit too much is refused by the service and by the database',async()=>{
  const item=await w.owing(await w.person('Over'));
  const paid=await w.record(item,{amountMinor:2000});
  await assert.rejects(()=>w.record(item,{amountMinor:3001}),refused(409,'Only USD 30.00 is still owed for this term.'));
  const base=await latest(w,paid),locked=code('23514','payment_intent_conflict');
  await assert.rejects(()=>raw(w,base,first({amount_minor:3001})),locked);
  await assert.rejects(()=>raw(w,base,{amount_minor:5001}),locked);
  // The same writes with an amount that fits are accepted, so it is the amount that was refused.
  await raw(w,base,first({amount_minor:2999}));
  await raw(w,base,{amount_minor:2001});
  assert.equal(await w.status(item),'paid');
 });

 await t.test('two payments at once, and one request sent twice',async()=>{
  const full=await w.owing(await w.person('Race full'));
  const two=await Promise.allSettled([w.record(full),w.record(full)]);
  assert.deepEqual(two.map(r=>r.status).sort(),['fulfilled','rejected']);
  assert.equal(two.find(r=>r.status==='rejected').reason.status,409);
  const part=await w.owing(await w.person('Race part'));
  const same={amountMinor:1000,method:'cheque',reference:'RACE-1',confirmDuplicate:false};
  const cheques=await Promise.allSettled([w.record(part,same),w.record(part,same)]);
  assert.deepEqual(cheques.map(r=>r.status).sort(),['fulfilled','rejected']);
  assert.ok(duplicate(cheques.find(r=>r.status==='rejected').reason));
  const once=await w.owing(await w.person('Replay')),body=w.fields(once,{amountMinor:1000});
  const send=()=>w.call(auth=>w.offline.record({auth,body}));
  const results=await Promise.all([send(),send()]);
  assert.deepEqual(results.map(r=>r.replayed).sort(),[false,true]);
  assert.equal(results[0].paymentId,results[1].paymentId);
  assert.equal((await w.list(once)).payments.length,1);
  await assert.rejects(()=>w.call(auth=>w.offline.record({auth,body:{...body,amountMinor:999}})),refused(409));
 });

 await t.test('correct, return in two parts and void, with the history kept',async()=>{
  const item=await w.owing(await w.person('History'));
  const paid=await w.record(item,{amountMinor:4000,method:'cheque',reference:'1042',receivedOn:date(-3)});
  await w.correct(paid,1,{amountMinor:4500,method:'cheque',reference:'1043',receivedOn:date(-3)});
  await w.giveBack(paid,2,1000,{returnedOn:date(-2)});
  await assert.rejects(()=>w.giveBack(paid,3,3501),refused(409,'Only USD 35.00 of this payment is left to return.'));
  await assert.rejects(()=>w.giveBack(paid,3,1,{returnedOn:date(-3)}),refused(409,'The return date must be between the received date and today.'));
  await assert.rejects(()=>w.correct(paid,3,{amountMinor:1}),refused(409,'Money was already returned from this payment. Void it and record it again.'));
  await w.giveBack(paid,3,500);
  assert.equal((await w.list(item)).heldMinor,3000);
  await w.voided(paid,4);
  assert.equal(await w.status(item),'unpaid');
  await assert.rejects(()=>w.voided(paid,5),refused(409,'This payment was already voided.'));
  const {events}=await w.history(paid);
  assert.deepEqual(events.map(e=>[e.version,e.action,e.status,e.amountMinor,e.returnedMinor,e.reference]),
   [[5,'void','void',4500,1500,'1043'],[4,'return','received',4500,1500,'1043'],[3,'return','received',4500,1000,'1043'],
    [2,'correct','received',4500,0,'1043'],[1,'record','received',4000,0,'1042']]);
  // Changing a stored row is refused, to the runtime role by its grants and to the owner by the guard.
  const change='UPDATE payment_offline_events SET amount_minor=1 WHERE payment_id=$1';
  await assert.rejects(()=>w.q(change,[paid.paymentId]),code('42501'));
  await assert.rejects(()=>w.asOwner(db=>db.query(change,[paid.paymentId])),code('42501'));
 });

 await t.test('the database refuses a version that does not follow from the one before',async()=>{
  const item=await w.owing(await w.person('Chain'));
  const paid=await w.record(item,{amountMinor:2000,method:'cheque',reference:'C-1'});
  const base=await latest(w,paid),locked=error=>pgCode(error)==='23514';
  const second=await w.owing(await w.person('Chain other'));
  await assert.rejects(()=>raw(w,base,{version:3,amount_minor:2100}),locked,'skips a version');
  await assert.rejects(()=>raw(w,base,{enrollment_id:second.id,amount_minor:2100}),locked,'changes the term');
  await assert.rejects(()=>raw(w,base,{currency:'EUR',amount_minor:2100}),locked,'changes the currency');
  await assert.rejects(()=>raw(w,base,{action:'return',returned_minor:2001,returned_on:today}),locked,'returns more than held');
  await assert.rejects(()=>raw(w,base,{}),locked,'changes nothing');
  await assert.rejects(()=>raw(w,base,{amount_minor:2100},{at:new Date(Date.now()-60000).toISOString()}),locked,'backdated');
  await assert.rejects(()=>raw(w,base,{amount_minor:2100,received_on:date(2)}),locked,'future date');
  await assert.rejects(()=>raw(w,base,{amount_minor:2100},{receipt:false}),error=>/^23/.test(pgCode(error)),'has no receipt');
  await w.voided(paid,1);
  const gone=await latest(w,paid);
  await assert.rejects(()=>raw(w,gone,{status:'received',amount_minor:2100}),locked,'un-voids');
 });

 await t.test('the database alone refuses money the rules do not allow, and the wrong person or module',async()=>{
  const owedNot=said('23514',/requires an amount still owed/),denied=said('42501',/requires administrator and module access/);
  const partyId=await w.person('Guarded'),item=await w.owing(partyId);
  const seed=await w.record(await w.owing(await w.person('Template')),{amountMinor:100});
  const base=await latest(w,seed);
  const write=(term,extra={},options)=>raw(w,base,first({enrollment_id:term.id,term_version:term.termVersion,amount_minor:100,...extra}),options);

  // A live provider link.
  const settlementId=await w.paidByProvider(partyId);
  await w.link(settlementId,item);
  await assert.rejects(()=>write(item),owedNot,'live provider link');
  await w.link(settlementId,item,false);
  await write(item);

  // Money already held in another currency.
  const mixed=await w.owing(await w.person('Mixed'));
  const usd=await w.record(mixed,{amountMinor:100});
  await w.decide(mixed,'void',1,5000);await w.decide(mixed,'assess',2,5000,'EUR',2);
  const euro={dues_version:3,currency:'EUR'};
  await assert.rejects(()=>write(mixed,euro),owedNot,'mixed currency');
  await w.voided(usd,1);
  await write(mixed,euro);

  // An assessment that is no longer the current one.
  const stale=await w.owing(await w.person('Stale'));
  await w.decide(stale,'void',1,5000);await w.decide(stale,'assess',2,5000);
  await assert.rejects(()=>write(stale,{dues_version:1}),owedNot,'stale dues version');
  await write(stale,{dues_version:3});

  const kept=await write(stale,{dues_version:3});
  const admin=await member(f,w,'admin'),staff=await member(f,w,'staff');
  await assert.rejects(()=>write(stale,{dues_version:3},{actor:staff}),denied,'staff role');
  await assert.rejects(()=>write(stale,{dues_version:3,actor_identity_id:admin}),denied,'spoofed actor');
  await write(stale,{dues_version:3},{actor:admin});

  await w.moduleState('payments','suspended');
  await assert.rejects(()=>write(stale,{dues_version:3}),denied,'record with Payments paused');
  await assert.rejects(()=>raw(w,kept,{amount_minor:101}),denied,'correct with Payments paused');
  await w.moduleState('payments','enabled');
  await w.moduleState('membership','suspended');
  await assert.rejects(()=>write(stale,{dues_version:3}),denied,'record with Membership paused');
  await raw(w,kept,{amount_minor:101});
  await w.moduleState('membership','enabled');
 });

 await t.test('the received date is judged in the workspace time zone',async()=>{
  const item=await w.owing(await w.person('Zones'),100000);
  const zone=name=>w.asOwner(s=>s.query("UPDATE wimblo_platform.tenant_modules SET config=config||jsonb_build_object('displayTimezone',$2::text) WHERE tenant_id=$1 AND module_key='core'",[w.tenantId,name]));
  const days=[];
  for(const name of ['Pacific/Kiritimati','Pacific/Pago_Pago']){
   await zone(name);
   const [{here}]=await w.q('SELECT public.wimblo_crm_workspace_today()::text AS here');days.push(here);
   const tomorrow=new Date(Date.parse(here+'T00:00:00Z')+86400000).toISOString().slice(0,10);
   assert.equal((await w.list(item)).today,here);
   const paid=await w.record(item,{amountMinor:100,receivedOn:here});
   await assert.rejects(()=>w.record(item,{amountMinor:100,receivedOn:tomorrow}),refused(409,'The received date cannot be after today.'));
   const base=await latest(w,paid);
   await assert.rejects(()=>raw(w,base,{amount_minor:101,received_on:tomorrow}),code('23514','payment_intent_conflict'));
  }
  // The two zones are 25 hours apart, so they never share a date.
  assert.notEqual(days[0],days[1]);
  await zone('UTC');
 });

 await t.test('currencies with scale 0, 2 and 3, and the largest safe amount',async()=>{
  for(const [currency,currencyScale,amountMinor] of [['JPY',0,5000],['USD',2,Number.MAX_SAFE_INTEGER],['KWD',3,12345]]){
   const item=await w.owing(await w.person(currency),amountMinor,{currency,currencyScale});
   await w.record(item,{amountMinor,currency,currencyScale});
   const view=await w.list(item);
   assert.deepEqual([view.status,view.heldMinor,view.currency,view.currencyScale],['paid',amountMinor,currency,currencyScale]);
  }
 });

 await t.test('dues changed or cancelled after payment: the status follows and the payment can still be fixed',async()=>{
  const paidTerm=async name=>{const item=await w.owing(await w.person(name));return {item,paid:await w.record(item)};};
  const gone=await paidTerm('Voided');await w.decide(gone.item,'void',1,5000);
  assert.equal(await w.status(gone.item),'refund_due');
  await assert.rejects(()=>w.record(gone.item,{amountMinor:1,duesVersion:2}),refused(409,'Nothing is owed for this term.'));
  const less=await paidTerm('Reduced');await w.decide(less.item,'void',1,5000);await w.decide(less.item,'assess',2,4000);
  assert.equal(await w.status(less.item),'refund_due');
  const more=await paidTerm('Raised');await w.decide(more.item,'void',1,5000);await w.decide(more.item,'assess',2,9000);
  assert.equal(await w.status(more.item),'part_paid');
  await assert.rejects(()=>w.record(more.item,{amountMinor:100}),refused(409,'The dues for this term changed. Refresh and check the amount.'));
  const swapped=await paidTerm('Swapped');await w.decide(swapped.item,'void',1,5000);await w.decide(swapped.item,'assess',2,5000,'EUR',2);
  assert.equal(await w.status(swapped.item),'review');
  const other=await w.list(swapped.item);
  assert.deepEqual([other.currency,other.heldMinor,other.heldOther],['EUR',0,[{currency:'USD',currencyScale:2,heldMinor:5000}]]);
  await assert.rejects(()=>w.record(swapped.item,{duesVersion:3,currency:'EUR'}),
   refused(409,'Earlier payments for this term are in USD. Before recording EUR, record that money as returned, or void it if it was entered by mistake.'));
  const ended=await paidTerm('Cancelled');await w.cancel(ended.item);
  assert.equal(await w.status(ended.item),'refund_due');
  for(const {paid} of [gone,less,more,swapped,ended]){
   await w.correct(paid,1,{method:'transfer',reference:`FIX-${paid.paymentId}`});
   await w.giveBack(paid,2,100);
   await w.voided(paid,3);
  }
 });

 await t.test('a provider link and a hand-recorded payment never share a term',async()=>{
  const partyId=await w.person('Linked');
  const item=await w.owing(partyId),settlementId=await w.paidByProvider(partyId);
  await w.link(settlementId,item);
  assert.equal(await w.status(item),'paid');
  await assert.rejects(()=>w.record(item),refused(409,'A provider payment is linked to this term. Unlink it in Payments first.'));
  assert.equal((await w.list(item)).canRecord,false);
  await w.link(settlementId,item,false);
  const paid=await w.record(item,{amountMinor:1000});
  assert.ok(!(await w.candidates(settlementId)).includes(item.id));
  await assert.rejects(()=>w.link(settlementId,item),refused(409));
  await w.voided(paid,1);
  assert.ok((await w.candidates(settlementId)).includes(item.id));
  const again=await w.record(item,{amountMinor:1000});
  await w.giveBack(again,1,400);
  assert.ok(!(await w.candidates(settlementId)).includes(item.id),'part returned money is still held');
  await w.giveBack(again,2,600);
  assert.ok((await w.candidates(settlementId)).includes(item.id));
  await w.link(settlementId,item);
  assert.equal(await w.status(item),'paid');
 });

 await t.test('merged, deceased and inactive members take all four actions',async()=>{
  const four=async item=>{
   const paid=await w.record(item,{amountMinor:2000});
   await w.correct(paid,1,{amountMinor:3000});
   await w.giveBack(paid,2,500);
   await w.voided(paid,3);
  };
  const [a,b]=[await w.person('Earlier'),await w.person('Survivor')];
  const merged=await w.owing(a);await w.merge(a,b);await four(merged);
  const late=await w.owing(await w.person('Late'));
  await w.q('UPDATE people SET is_deceased=true WHERE party_id=$1',[late.partyId]);await four(late);
  const idle=await w.owing(await w.person('Idle'));
  await w.q("UPDATE parties SET status='inactive',version=version+1 WHERE party_id=$1",[idle.partyId]);await four(idle);
 });

 await t.test('what each module state allows',async()=>{
  const item=await w.owing(await w.person('Modules'),100000);
  // payments, membership, read, record, correct/return/void
  const cells=[
   ['enabled','enabled',true,true,true],
   ['enabled','suspended',true,false,true],
   ['enabled','retiring',true,false,true],
   ['suspended','enabled',true,false,false],
   ['retiring','enabled',true,false,false],
   ['suspended','suspended',true,false,false],
   ['disabled','enabled',false,false,false],
   ['enabled','disabled',false,false,false]
  ];
  for(const [payments,membership,read,record,change] of cells){
   const name=`payments ${payments}, membership ${membership}`;
   await w.moduleState('payments','enabled');await w.moduleState('membership','enabled');
   const paid=await w.record(item,{amountMinor:100});
   await w.moduleState('payments',payments);await w.moduleState('membership',membership);
   const attempt=async(allowed,work)=>{if(allowed)await work();else await assert.rejects(work,error=>[403,409].includes(error.status),name);};
   await attempt(read,()=>w.list(item));
   await attempt(read,()=>w.history(paid));
   await attempt(record,()=>w.record(item,{amountMinor:100}));
   await attempt(change,()=>w.correct(paid,1,{amountMinor:200}));
   await attempt(change,()=>w.giveBack(paid,2,50));
   await attempt(change,()=>w.voided(paid,3));
  }
  await w.moduleState('payments','enabled');await w.moduleState('membership','enabled');
 });

 await t.test('another workspace sees and changes nothing, and staff read no rows',async()=>{
  const item=await w.owing(await w.person('Private'));
  const paid=await w.record(item,{amountMinor:1000});
  await assert.rejects(()=>other.list(item),refused(404));
  await assert.rejects(()=>other.history(paid),refused(404));
  await assert.rejects(()=>other.voided(paid,1),refused(404));
  assert.deepEqual(await other.q('SELECT * FROM payment_offline_events'),[]);
  const base=await latest(w,paid);
  await assert.rejects(()=>raw(other,base,first({amount_minor:100})),error=>['23503','23514','42501'].includes(pgCode(error)));
  const staff=randomUUID();
  await f.owner.withAdminSession(async s=>{
   await s.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Staff actor','fixture')",[staff,`${staff}@example.invalid`]);
   await s.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,'staff','active')",[randomUUID(),w.tenantId,staff]);
  });
  const rows=await f.tenantPool.withTransaction(w.tenantId,async s=>{await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[staff]);
   return (await s.query('SELECT * FROM payment_offline_events')).rows;});
  assert.deepEqual(rows,[]);
  assert.ok((await w.q('SELECT 1 FROM payment_offline_events')).length>0);
 });

 await t.test('a failed audit write leaves no payment and no request',async()=>{
  const item=await w.owing(await w.person('Audit'));
  const broken=createOfflinePaymentService({...w.deps,auditService:{...f.auditService,recordInTransaction:async()=>{throw new Error('audit is down');}}});
  const before=await counts(w);
  await assert.rejects(()=>w.call(auth=>broken.record({auth,body:w.fields(item)})),/audit is down/);
  assert.deepEqual(await counts(w),before);
 });

});

// A connection keeps the plan it made while the tables were small. Autovacuum is off, so nothing tells it they grew.
test('status, record and list stay fast on one connection as payments grow',async t=>{
 const f=await mergeFixture(t),w=await offlineWorkspace(f);
 await f.owner.withAdminSession(async s=>{
  for(const table of ['payment_offline_events','payment_requests','payment_source_events','membership_terms','membership_dues'])
   await s.query(`ALTER TABLE ${table} SET (autovacuum_enabled=false)`);
 });
 const planId=await w.newPlan(),items=[];
 for(let index=0;index<100;index+=1)items.push(await w.owing(await w.person(`Member ${index}`),5000,{planId}));
 for(const item of items.slice(0,3))await w.record(item,{amountMinor:1});
 await f.owner.withAdminSession(async s=>{for(const table of ['payment_offline_events','payment_requests','payment_source_events','membership_terms','membership_dues'])await s.query(`ANALYZE ${table}`);});

 await f.tenantPool.withTenantSession(w.tenantId,async session=>{
  // The service on this one connection.
  const pinned={async withTransaction(_tenant,work){
   await session.query('BEGIN');
   try{
    await session.query('SELECT public.wimblo_crm_write_gate()');
    const result=await work(session);await session.query('COMMIT');return result;
   }finally{await session.query('ROLLBACK');}
  }};
  const offline=createOfflinePaymentService({...w.deps,tenantPool:pinned});
  const status=async()=>{
   await session.query("SELECT set_config('wimblo.actor_identity_id',$1,false)",[w.identityId]);
   try{return (await session.query(STATUS,['dues',items.map(i=>i.id),items.map(i=>i.part)])).rows.map(row=>row.status);}
   finally{await session.query("SELECT set_config('wimblo.actor_identity_id','',false)");}
  };
  const record=item=>w.call(auth=>offline.record({auth,body:w.fields(item,{amountMinor:1,method:'cheque',reference:randomUUID(),confirmDuplicate:false,receivedOn:date(-2)})}));
  const list=item=>w.call(auth=>offline.list({auth,sourceId:item.id,termVersion:item.termVersion}));
  const timed=async(name,work)=>{
   const started=performance.now(),result=await work(),elapsed=performance.now()-started;
   t.diagnostic(`${name} took ${Math.round(elapsed)} ms`);
   assert.ok(elapsed<1000,`${name} took ${Math.round(elapsed)} ms`);
   return result;
  };
  // PostgreSQL keeps one general plan after a few runs.
  for(let run=0;run<7;run+=1){await status();await record(items[10+run]);await list(items[10+run]);}
  // 3000 payments, 30 to a term, as a restore would load them.
  await f.owner.withTransaction(w.tenantId,async s=>{
   await s.query(`WITH made AS (SELECT gen_random_uuid() AS payment_id,gen_random_uuid() AS request_id,($2::uuid[])[1+g%100] AS enrollment_id,
       date_trunc('milliseconds',transaction_timestamp()) AS at FROM generate_series(1,3000) g),
     rows AS (INSERT INTO payment_offline_events(tenant_id,payment_id,version,action,status,kind,enrollment_id,term_version,dues_version,
       amount_minor,currency,currency_scale,method,received_on,actor_identity_id,request_id,at)
      SELECT $1,payment_id,1,'record','received','dues',enrollment_id,1,1,1,'USD',2,'cash',current_date-1,$3,request_id,at FROM made)
    INSERT INTO payment_requests(tenant_id,request_id,actor_identity_id,request_sha256,result,at)
     SELECT $1,request_id,$3,repeat('d',64),jsonb_build_object('requestId',request_id,'paymentId',payment_id,'version',1,'status','received','replayed',false),at FROM made`,
    [w.tenantId,items.map(i=>i.id),w.identityId]);
  });
  const answers=await timed('100 statuses',status);
  assert.deepEqual(answers,Array(100).fill('part_paid'));
  await timed('one record',()=>record(items[50]));
  const view=await timed('one list',()=>list(items[50]));
  assert.deepEqual([view.heldMinor,view.payments.length,view.hasMore],[31,25,true]);
 });
});
