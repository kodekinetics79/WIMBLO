import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createPostgresPool} from '../../server/persistence/index.js';
import {createPaymentService} from '../../server/production/paymentService.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
async function login(t,origin,{email,password,secret}){
 assert.equal(new URL(origin).hostname,'127.0.0.1');
 const client=await request.newContext({baseURL:origin,ignoreHTTPSErrors:true,extraHTTPHeaders:{Origin:origin},maxRedirects:0});
 t.after(()=>client.dispose());
 const {challengeToken}=await (await client.post('/api/auth/login',{data:{email,password}})).json();
 const verified=await client.post('/api/auth/mfa/verify',{data:{challengeToken,code:totp(secret)}});
 assert.equal(verified.status(),200);
 let {csrfToken}=await verified.json();
 return async(url,data,expected=200,method=data?'POST':'GET',extraHeaders={})=>{
  const response=await client.fetch(url,{method,data,headers:{'X-CSRF-Token':csrfToken,...extraHeaders}});
  const status=response.status(),body=await response.json();
  if(expected?.status)return assert.deepEqual({status,body},expected);
  if(expected!==null)assert.equal(status,expected,method+' '+url+' '+JSON.stringify(body));
  if(status>=400&&status<500)assert.deepEqual(body,{error:'This could not be done. Refresh the page, check what you entered and try again. If it still fails, ask your workspace owner.',code:'REQUEST_REFUSED'});
  if(url==='/api/auth/tenant'&&status===200)csrfToken=body.csrfToken;
  return expected===null?{status,body}:body;
 };
}

const intents='/api/payments/intents',item=id=>intents+'/'+id;
const kwd={amountMinor:12345,currency:'KWD',currencyScale:3};
const jpy={amountMinor:777,currency:'JPY',currencyScale:0};
const usd={amountMinor:Number.MAX_SAFE_INTEGER,currency:'USD',currencyScale:2};
const prepare=(partyId,amount=kwd,partyVersion=1)=>({requestId:randomUUID(),partyId,partyVersion,...amount});
const action=(expectedVersion=1)=>({requestId:randomUUID(),expectedVersion});
const receipt=(intentId,body,status,replayed=false)=>({requestId:body.requestId,intentId,version:(body.expectedVersion??0)+1,status,replayed});
const exactlyOnce=(results,expected)=>{
 assert.deepEqual(results.find(r=>!r.replayed),expected);
 assert.deepEqual(results.find(r=>r.replayed),{...expected,replayed:true});
};
const iso=value=>new Date(value).toISOString();

async function fixture(t){
 const options={includePayments:true,includeStaff:true,includeHelper:true,paymentsTestOnly:true};
 const {origin,accounts,tenantPool,database,grantMembership,restartWeb,paymentProvider:provider,paymentReceipts:envelopes}=
  await createProductionHarness(root,cleanup=>t.after(cleanup),options);
 const {desktop:a,mobile:b}=accounts,{tenantId}=a;
 const [owner,staff,viewer,helper,foreign]=await Promise.all([a.owner,a.staff,a.viewer,a.helper,b.owner].map(user=>login(t,origin,user)));
 const rows=async(sql,...params)=>(await tenantPool.withTenantSession(tenantId,db=>db.query(sql,[tenantId,...params]))).rows;
 const local=localDatabaseUrl();local.pathname='/'+database;
 const pool=createPostgresPool({connectionString:local.toString(),max:1,acquireAttempts:1});
 t.after(()=>pool.end());
 const privileged=(sql,...args)=>pool.withAdminSession(db=>db.query(sql,args));
 const ledger=async()=>({
  intents:await rows('SELECT * FROM payment_intents WHERE tenant_id=$1 ORDER BY intent_id,version'),
  events:await rows('SELECT * FROM payment_events WHERE tenant_id=$1 ORDER BY event_id'),
  requests:await rows('SELECT * FROM payment_requests WHERE tenant_id=$1 ORDER BY request_id'),
  audit:await rows(`SELECT transaction_key,actor_identity_id,action,target_type,target_id,details FROM wimblo_platform.sensitive_audit
   WHERE tenant_id=$1 AND target_type='payment_intent' ORDER BY audit_id`)
 });
 const effects=()=>rows(`SELECT
  (SELECT count(*) FROM wimblo_platform.durable_jobs WHERE tenant_id=$1) AS jobs,
  (SELECT count(*) FROM crm_notices WHERE tenant_id=$1) AS notices,
  (SELECT count(*) FROM crm_tasks WHERE tenant_id=$1) AS tasks,
  (SELECT count(*) FROM fundraising_gifts WHERE tenant_id=$1) AS gifts,
  (SELECT count(*) FROM fundraising_gift_allocations WHERE tenant_id=$1) AS allocations,
  (SELECT count(*) FROM fundraising_gift_adjustments WHERE tenant_id=$1) AS adjustments,
  (SELECT count(*) FROM fundraising_events WHERE tenant_id=$1) AS events,
  (SELECT count(*) FROM fundraising_annual_receipts WHERE tenant_id=$1) AS annual,
  (SELECT count(*) FROM fundraising_receipts WHERE tenant_id=$1) AS receipts,
  (SELECT count(*) FROM fundraising_receipt_counters WHERE tenant_id=$1) AS counters,
  (SELECT count(*) FROM fundraising_pledges WHERE tenant_id=$1) AS pledges,
  (SELECT count(*) FROM membership_terms WHERE tenant_id=$1) AS terms,
  (SELECT count(*) FROM membership_dues WHERE tenant_id=$1) AS dues`);
 const person=async(name,changes={},actor=owner)=>(await actor('/api/crm/people',{firstName:name,lastName:'Local',
  displayName:name+' Local',status:'active',...changes},201)).party.partyId;
 const ada=await person('Ada');
 const baseline=await effects();
 return {a,b,tenantId,tenantPool,owner,staff,viewer,helper,foreign,provider,envelopes,grantMembership,restartWeb,privileged,
  ledger,effects,baseline,ada};
}

const move=(version,amountMinor)=>({...action(version),...(amountMinor===undefined?{}:{amountMinor})});
const totals=(capturedMinor,refundedMinor=0,disputedMinor=0,lostMinor=0)=>({
 capturedMinor,refundedMinor,disputedMinor,lostMinor,availableMinor:capturedMinor-refundedMinor-disputedMinor-lostMinor
});
const commands=['refund','dispute','release','loss'];

test('Signed payment simulations preserve independent balances and commit each correction at most once',async t=>{
 const {a,b,tenantId,tenantPool,owner,staff,viewer,helper,foreign,provider,envelopes,grantMembership,restartWeb,privileged,
  ledger,effects,baseline,ada}=await fixture(t);
 const service=createPaymentService({tenantPool,provider});
 const refuse=proof=>assert.rejects(async()=>service.ingest(proof),e=>e.status===403);
 const unchanged=async(before,count)=>{
  assert.deepEqual(await ledger(),before);
  assert.equal(envelopes.length,count);
  assert.deepEqual(await effects(),baseline);
 };
 const capture=async amount=>{
  const {intentId}=await owner(intents,prepare(ada,amount));
  const body=action();
  assert.deepEqual(await owner(item(intentId)+'/simulate',body),receipt(intentId,body,'simulated'));
  return intentId;
 };
 const verify=async(id,version,balances,events)=>{
  const current=await owner(item(id));
  assert.equal(current.intent.status,'simulated');
  assert.equal(current.intent.version,version);
  assert.equal(current.intent.amountMinor,balances.capturedMinor);
  assert.deepEqual(current.balances,balances);
  assert.equal(current.page,1);
  assert.equal(current.hasMore,false);
  assert.equal(current.events.length,version-1);
  assert.deepEqual(current.events.map(e=>[e.type,e.amountMinor]),events);
  return current;
 };
 const id=await capture(kwd),url=item(id),original=envelopes[0];
 const refund=move(2,2345);
 const cap=['capture',12345],ref=['refund',2345];
 await t.test('authority, tenancy, CSRF and strict action bodies are enforced before any adapter calls',async()=>{
  const initial=await ledger();
  await verify(id,2,totals(12345),[cap]);
  for(const type of commands){
   const path=url+'/'+type,amount=type==='refund'||type==='dispute';
   const input=move(2,amount?1:undefined);
   for(const actor of [staff,viewer,helper])await actor(path,input,403);
   await foreign(path,input,404);
   await owner(path,input,403,'POST',{'X-CSRF-Token':'invalid'});
   await owner(path+'?extra=true',input,400);
   await owner(path,{...input,expectedVersion:1},409);
   const invalid=amount?[undefined,0,-1,1.5,'1',Number.MAX_SAFE_INTEGER+1]:[1];
   for(const amountMinor of invalid)await owner(path,{...input,amountMinor},400);
   for(const field of ['type','reference','reason','currency','currencyScale','payload','eventId','card','bank']){
    await owner(path,{...input,[field]:'extra'},400);
   }
   if(!amount)await owner(path,input,409);
  }
  for(const suffix of ['?page=0','?page=1&page=2','?q=test'])await owner(url+suffix,undefined,400);
  await unchanged(initial,1);
 });

 const {membershipId}=await grantMembership({tenantId,identityId:b.owner.identityId,role:'admin'});
 await foreign('/api/auth/tenant',{membershipId});
 const admin=foreign;
 let orphan,proof;
 await t.test('failed audit rolls back the simulated refund and the orphan signed delivery is never recognized',async()=>{
  const before=await ledger();
  try{
   await privileged(`CREATE FUNCTION fail_adjustment_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.action='payments.intent_refund' THEN RAISE EXCEPTION 'Synthetic audit outage'; END IF; RETURN NEW; END $$`);
   await privileged('CREATE TRIGGER fail_adjustment_audit BEFORE INSERT ON wimblo_platform.sensitive_audit FOR EACH ROW EXECUTE FUNCTION fail_adjustment_audit()');
   const response=await admin(url+'/refund',refund,null);
   assert.ok([500,503].includes(response.status),JSON.stringify(response));
   assert.equal(envelopes.length,2);
   orphan=envelopes[1];
   assert.equal((await provider.verify(orphan)).type,'refund');
   await refuse(orphan);
   await unchanged(before,2);
  }finally{
   await privileged('DROP TRIGGER IF EXISTS fail_adjustment_audit ON wimblo_platform.sensitive_audit');
   await privileged('DROP FUNCTION IF EXISTS fail_adjustment_audit()');
  }
 });

 await t.test('simultaneous same-key partial refunds create a single adjustment, scoped to actor and reviewed body',async()=>{
  const path=url+'/refund';
  exactlyOnce(await Promise.all([admin(path,refund),admin(path,refund)]),receipt(id,refund,'simulated'));
  assert.equal(envelopes.length,3);
  proof=envelopes[2];
  const before=await ledger();
  assert.deepEqual([before.events.length,before.intents.length,before.requests.length,before.audit.length],[2,3,3,3]);
  const detail=await verify(id,3,totals(12345,2345),[ref,cap]);
  assert.deepEqual(await admin(path,refund),receipt(id,refund,'simulated',true));
  await owner(path,refund,409);
  await admin(path,{...refund,amountMinor:2344},409);
  await admin(url+'/dispute',refund,409);
  await admin(path,move(2,1),409);
  await admin(url+'/cancel',action(3),409);
  await admin(url+'/simulate',action(3),409);
  await admin(path,move(3,10001),409);
  await admin(url+'/dispute',move(3,10001),409);
  assert.deepEqual(await owner(url),detail);
  await unchanged(before,3);
 });

 await t.test('signed delivery only acknowledges exact committed evidence, never conflicting or future events',async()=>{
  const before=await ledger(),facts=await provider.verify(proof);
  const stored=before.events.find(row=>row.request_id===refund.requestId);
  const input={tenantId,intentId:id,requestId:refund.requestId,expectedVersion:2,type:'refund',...kwd,amountMinor:2345};
  assert.deepEqual(facts,{...input,eventId:stored.event_id,at:iso(stored.at)});
  assert.equal(stored.intent_version,3);
  assert.deepEqual(await service.ingest(proof),{eventId:facts.eventId,intentId:id,replayed:true});
  await refuse(orphan);
  await refuse({...proof,signature:'0'.repeat(64)});
  await refuse({...proof,payload:JSON.stringify({...facts,expectedVersion:7})});
  for(const changes of [{},{type:'dispute'},{tenantId:b.tenantId},{expectedVersion:5},{intentId:randomUUID()},
   {requestId:randomUUID()},{amountMinor:2344},jpy]){
   const other=await provider.simulate({...input,...changes});
   await refuse(other);
  }
  assert.deepEqual(await ledger(),before);
  assert.deepEqual(await effects(),baseline);
 });

 await t.test('the application SQL role cannot over-refund or settle a dispute that does not exist',async()=>{
  const before=await ledger();
  const invalid=(type,amount)=>tenantPool.withTransaction(tenantId,async db=>{
   const actor=a.owner.identityId,requestId=randomUUID();
   await db.query("SELECT public.wimblo_crm_write_gate(),set_config('wimblo.actor_identity_id',$1,true)",[actor]);
   await db.query(`INSERT INTO payment_intents
    (tenant_id,intent_id,version,party_id,party_version,amount_minor,currency,currency_scale,status,actor_identity_id,request_id,at)
    VALUES ($1,$2,4,$3,1,12345,'KWD',3,'simulated',$4,$5,date_trunc('milliseconds',now()))`,[tenantId,id,ada,actor,requestId]);
   await db.query(`INSERT INTO payment_events
    (tenant_id,event_id,intent_id,intent_version,type,amount_minor,currency,currency_scale,request_id,at)
    VALUES ($1,$2,$3,4,$4,$5,'KWD',3,$6,date_trunc('milliseconds',now()))`,[tenantId,randomUUID(),id,type,amount,requestId]);
   assert.fail('Unbalanced simulated event was accepted');
  });
  for(const [type,amount] of [['refund',10001],['release',100],['loss',100]]){
   await assert.rejects(()=>invalid(type,amount),e=>e.detail?.pgCode==='23514');
  }
  assert.deepEqual(await ledger(),before);
 });

 const race=async(path,calls)=>{
  const before=envelopes.length;
  const results=await Promise.all(calls.map(({actor,type,body})=>actor(path+'/'+type,body,null)));
  assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
  const index=results.findIndex(r=>r.status===200),winner=calls[index];
  assert.equal(envelopes.length,before+1);
  assert.deepEqual(results[index].body,receipt(path.slice(intents.length+1),winner.body,'simulated'));
  assert.deepEqual(await winner.actor(path+'/'+winner.type,winner.body),{...results[index].body,replayed:true});
  assert.equal(envelopes.length,before+1);
  return winner;
 };
 await t.test('different keys racing on the last minor unit and on mutually exclusive decisions cannot spend twice',async()=>{
  const one=await capture({...jpy,amountMinor:1}),path=item(one);
  const winner=await race(path,[{actor:owner,type:'refund',body:move(2,1)},{actor:admin,type:'dispute',body:move(2,1)}]);
  const disputed=winner.type==='dispute';
  await verify(one,3,totals(1,disputed?0:1,disputed?1:0),[[winner.type,1],['capture',1]]);
  for(const type of ['refund','dispute'])await owner(path+'/'+type,move(3,1),409);
  const other=await capture(jpy);
  await owner(item(other)+'/dispute',move(2,125));
  const decision=await race(item(other),[{actor:owner,type:'release',body:move(3)},{actor:admin,type:'loss',body:move(3)}]);
  await verify(other,4,totals(777,0,0,decision.type==='loss'?125:0),[[decision.type,125],['dispute',125],['capture',777]]);
  for(const type of ['release','loss'])await owner(item(other)+'/'+type,move(4),409);
 });

 await t.test('pages are ordered by intent version, balances include the entire history and large values stay exact',async()=>{
  const large=await capture(usd),path=item(large);
  const {amountMinor}=usd;
  for(let i=1;i<=26;i++){
   const command=move(1+i,i);
   assert.deepEqual(await admin(path+'/refund',command),receipt(large,command,'simulated'));
  }
  const first=await owner(path+'?page=1'),second=await owner(path+'?page=2');
  assert.deepEqual([first.page,first.hasMore,first.events.length,second.page,second.hasMore,second.events.length],[1,true,25,2,false,2]);
  assert.deepEqual(first.balances,totals(amountMinor,351));
  assert.deepEqual(second.balances,first.balances);
  assert.deepEqual(first.intent,second.intent);
  assert.equal(first.intent.version,28);
  const events=[...first.events,...second.events];
  assert.equal(new Set(events.map(e=>e.eventId)).size,27);
  assert.deepEqual(events.map(e=>e.amountMinor),[...Array.from({length:26},(_,i)=>26-i),amountMinor]);
  assert.equal(events.at(-1).type,'capture');
  const finished=move(28,amountMinor-351);
  await admin(path+'/refund',finished);
  assert.deepEqual((await owner(path)).balances,totals(amountMinor,amountMinor));
  await owner(path+'/dispute',move(29,1),409);
 });

 const pending=await capture(jpy),pendingPath=item(pending);
 const pendingBody=move(2,200);
 await admin(pendingPath+'/dispute',pendingBody);
 const dispute=move(3,7500),release=move(5),loss=move(7);
 await t.test('a disputed amount is reserved, then released or lost in full, even after party inactivation',async()=>{
  await owner('/api/crm/parties/'+ada,{expectedVersion:1,status:'inactive'},200,'PATCH');
  const history=[ref,cap];
  const change=async(type,body,expected,amount=body.amountMinor)=>{
   const result=await owner(url+'/'+type,body);
   assert.deepEqual(result,receipt(id,body,'simulated'));
   history.unshift([type,amount]);
   const detail=await verify(id,result.version,expected,history);
   assert.equal(detail.intent.partyActive,false);
   assert.equal(detail.intent.partyVersionCurrent,false);
  };
  await change('dispute',dispute,totals(12345,2345,7500));
  await admin(url+'/dispute',move(4,1),409);
  await owner(url+'/refund',move(4,2501),409);
  await change('refund',move(4,2500),totals(12345,4845,7500));
  await admin(url+'/refund',move(5,1),409);
  await change('release',release,totals(12345,4845),7500);
  await admin(url+'/loss',move(6),409);
  await change('dispute',move(6,7400),totals(12345,4845,7400));
  await change('loss',loss,totals(12345,4845,0,7400),7400);
  await owner(url+'/release',move(8),409);
  await admin(url+'/refund',move(8,101),409);
  await change('refund',move(8,100),totals(12345,4945,0,7400));
  await owner(url+'/refund',move(9,1),409);
  await owner(url+'/dispute',move(9,1),409);
  assert.deepEqual(await admin(url+'/refund',refund),receipt(id,refund,'simulated',true));
  for(const [type,body] of [['dispute',dispute],['release',release],['loss',loss]]){
   assert.deepEqual(await owner(url+'/'+type,body),receipt(id,body,'simulated',true));
  }
 });

 await t.test('every revision has matching amounts, an actor-bound receipt and a minimal audit, without downstream activity',async()=>{
  const data=await ledger();
  assert.equal(data.requests.length,data.intents.length);
  assert.equal(data.audit.length,data.requests.length);
  assert.equal(data.events.length,data.intents.filter(row=>row.version>1).length);
  for(const row of data.intents){
   const event=data.events.find(e=>e.request_id===row.request_id);
   const type=event&&event.type!=='capture'?event.type:row.status;
   const details={version:row.version,status:row.status};
   const request=data.requests.find(r=>r.request_id===row.request_id);
   assert.equal(request.actor_identity_id,row.actor_identity_id);
   assert.deepEqual(request.result,{requestId:row.request_id,intentId:row.intent_id,...details,replayed:false});
   assert.deepEqual(data.audit.find(r=>r.transaction_key===row.request_id),{
    transaction_key:row.request_id,actor_identity_id:row.actor_identity_id,action:'payments.intent_'+type,
    target_type:'payment_intent',target_id:row.intent_id,details
   });
   if(row.version===1)continue;
   assert.equal(event.intent_id,row.intent_id);
   assert.equal(event.intent_version,row.version);
   assert.equal(event.currency,row.currency);
   assert.equal(event.currency_scale,row.currency_scale);
   const first=data.intents.find(r=>r.intent_id===row.intent_id&&r.version===1);
   assert.equal(row.amount_minor,first.amount_minor);
   const envelope=envelopes.find(e=>JSON.parse(e.payload).eventId===event.event_id);
   const facts=await provider.verify(envelope);
   const expected={tenantId,intentId:row.intent_id,requestId:row.request_id,eventId:event.event_id,type:event.type,
    at:iso(event.at),amountMinor:Number(event.amount_minor),currency:event.currency,currencyScale:event.currency_scale};
   if(event.type!=='capture')expected.expectedVersion=row.version-1;
   assert.deepEqual(facts,expected);
  }
  assert.doesNotMatch(JSON.stringify([data,await owner(url)]),/"(signature|payload|secret|card|bank|checkoutUrl)"/i);
  assert.deepEqual(await effects(),baseline);
 });

 await t.test('restart keeps signed history, historical delivery and authorized replay without repeating an adjustment',async()=>{
  const before=await ledger(),saved=await owner(url),count=envelopes.length;
  await restartWeb();
  assert.deepEqual(await owner(url),saved);
  assert.deepEqual(await admin(url+'/refund',refund),receipt(id,refund,'simulated',true));
  const matching=envelopes.filter(e=>saved.events.some(row=>row.eventId===JSON.parse(e.payload).eventId));
  assert.equal(matching.length,saved.events.length);
  assert.ok(matching.includes(original)&&matching.includes(proof));
  for(const envelope of matching.reverse()){
   const {eventId}=await provider.verify(envelope);
   assert.deepEqual(await service.ingest(envelope),{eventId,intentId:id,replayed:true});
  }
  await refuse(orphan);
  await unchanged(before,count);
 });

 await t.test('switching to disabled mode returns existing receipts to authorized actors but never accepts a new adjustment',async()=>{
  const saved=await owner(pendingPath),before=await ledger(),count=envelopes.length;
  assert.deepEqual(saved.balances,totals(777,0,200));
  await restartWeb({disablePayments:true});
  assert.deepEqual(await owner(pendingPath),{...saved,provider:'disabled'});
  assert.deepEqual(await admin(pendingPath+'/dispute',pendingBody),receipt(pending,pendingBody,'simulated',true));
  assert.deepEqual(await admin(url+'/refund',refund),receipt(id,refund,'simulated',true));
  await staff(pendingPath+'/dispute',pendingBody,403);
  await owner(pendingPath+'/dispute',pendingBody,409);
  for(const type of commands){
   const body=move(3,['refund','dispute'].includes(type)?1:undefined);
   await admin(pendingPath+'/'+type,body,409);
  }
  assert.deepEqual(await owner(pendingPath),{...saved,provider:'disabled'});
  await unchanged(before,count);
 });

 await t.test('suspension revokes mutation and retry authority even where a receipt exists',async()=>{
  const before=await ledger(),count=envelopes.length,saved=await admin(url);
  const modules=createModuleService({tenantPool}),current=(await modules.list(tenantId)).find(m=>m.code==='payments');
  await modules.suspend({tenantId,code:'payments',expectedVersion:current.version,reason:'Synthetic suspension'});
  const suspended={status:403,body:{error:'Capability is unavailable for this action.',code:'MODULE_UNAVAILABLE',module:'payments',state:'suspended'}};
  await admin(url+'/refund',refund,suspended);
  await owner(url+'/loss',loss,suspended);
  await admin(pendingPath+'/release',move(3),suspended);
  assert.deepEqual(await admin(url),saved);
  await unchanged(before,count);
 });
});
