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
const emptyBalances={capturedMinor:0,refundedMinor:0,disputedMinor:0,lostMinor:0,availableMinor:0};

async function fixture(t,paymentsTestOnly){
 const options={includePayments:true,includeStaff:true,includeHelper:true};
 if(paymentsTestOnly)options.paymentsTestOnly=true;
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
 return {a,b,tenantId,tenantPool,owner,staff,viewer,helper,foreign,provider,envelopes,grantMembership,restartWeb,rows,privileged,
  ledger,effects,baseline,ada,person};
}

test('Production default says no payment provider is connected and stores no new intent, before and after restart',async t=>{
 const {owner,restartWeb,ledger,ada,baseline,effects,envelopes}=await fixture(t,false);
 const nothing={provider:'disabled',intents:[],page:1,hasMore:false},history=await ledger();
 const refused=async()=>{
  await owner(intents,prepare(ada,jpy),{status:409,body:{error:'Not available yet: no payment provider is connected.',code:'CONFLICT_REFUSED'}});
  assert.deepEqual(await owner(intents),nothing);
  assert.deepEqual(await ledger(),history);
 };
 await refused();
 await restartWeb();
 await refused();
 assert.deepEqual(envelopes,[]);
 assert.deepEqual(await effects(),baseline);
});

test('An intent prepared with a provider can still be read, replayed and cancelled once no provider is connected',async t=>{
 const {owner,restartWeb,ledger,ada,baseline,effects}=await fixture(t,true);
 const input=prepare(ada),created=await owner(intents,input),url=item(created.intentId);
 const before=(await owner(url)).intent;
 await restartWeb({disablePayments:true});
 const read=await owner(url);
 assert.equal(read.provider,'disabled');
 assert.deepEqual(read.intent,before);
 assert.deepEqual(await owner(intents,input),{...created,replayed:true});
 const cancel=action(),cancelled=await owner(url+'/cancel',cancel);
 assert.deepEqual(cancelled,receipt(created.intentId,cancel,'cancelled'));
 assert.deepEqual(await owner(url+'/cancel',cancel),{...cancelled,replayed:true});
 assert.equal((await owner(url)).intent.status,'cancelled');
 assert.deepEqual((await ledger()).events,[]);
 assert.deepEqual(await effects(),baseline);
});

test('Only an injected provider can simulate a capture, with isolated receipts and no financial effects',async t=>{
 const {a,b,tenantId,tenantPool,owner,staff,viewer,helper,foreign,provider,envelopes,grantMembership,rows,privileged,
  ledger,effects,baseline,ada,person}=await fixture(t,true);
 const inactive=await person('Inactive',{status:'inactive'}),deceased=await person('Deceased',{isDeceased:true});
 const outside=await person('Outside',{},foreign),bea=await person('Bea');
 const {party:{partyId:org}}=await owner('/api/crm/organizations',{legalName:'Local group',displayName:'Local group'},201);
 const input=prepare(ada),expectedEmpty={provider:'test',intents:[],page:1,hasMore:false};
 const unchanged=async(before,length)=>{
  assert.deepEqual(await ledger(),before);
  assert.equal(envelopes.length,length);
  assert.deepEqual(await effects(),baseline);
 };
 await t.test('the strict preparation contract excludes free text, arbitrary scales, unsafe amounts and unauthorized parties',async()=>{
  assert.deepEqual(await owner(intents),expectedEmpty);
  const before=await ledger();
  for(const actor of [staff,viewer,helper]){
   await actor(intents,undefined,403);
   await actor(intents,input,403);
  }
  await owner(intents,input,403,'POST',{'X-CSRF-Token':'invalid'});
  await owner(intents,prepare(outside),404);
  await foreign(intents,input,404);
  for(const id of [inactive,deceased])await owner(intents,prepare(id),409);
  await owner(intents,prepare(ada,kwd,2),409);
  for(const fields of [{amountMinor:0},{amountMinor:-1},{amountMinor:2.25},{amountMinor:'5'},{amountMinor:Number.MAX_SAFE_INTEGER+1},
   {currencyScale:undefined},{currencyScale:2},{currencyScale:'3'},{currency:'kwd'},{currency:'ZZZ',currencyScale:2},
   {currency:'JPY',currencyScale:2},{currency:'USD',currencyScale:undefined},{currency:'USD',currencyScale:0},{reason:'extra'},
   {reference:'extra'},{notes:'extra'},{provider:'test'},{status:'paid'},{card:{}},{bank:{}},{checkoutUrl:'extra'}]){
   await owner(intents,{...input,...fields},400);
  }
  await owner(intents+'?page=0',undefined,400);
  await owner(intents+'?provider=test',undefined,400);
  await unchanged(before,0);
 });

 const created=await Promise.all([owner(intents,input),owner(intents,input)]);
 const {intentId}=created[0],url=item(intentId),capture=url+'/simulate',cancel=url+'/cancel',simulate=action();
 await t.test('same-key retries prepare once, and never cross tenant, role, target or amount boundaries',async()=>{
  exactlyOnce(created,receipt(intentId,input,'prepared'));
  const detail=await owner(url),{createdAt}=detail.intent;
  assert.equal(createdAt,iso(createdAt));
  assert.deepEqual(detail,{provider:'test',settlement:null,page:1,hasMore:false,balances:emptyBalances,events:[],intent:{intentId,partyId:ada,partyName:'Ada Local',partyActive:true,partyVersionCurrent:true,
   version:1,...kwd,status:'prepared',createdAt,updatedAt:createdAt}});
  assert.deepEqual(await foreign(intents),expectedEmpty);
  for(const actor of [staff,viewer,helper,foreign]){
   const expected=actor===foreign?404:403;
   await actor(url,undefined,expected);
   await actor(cancel,action(),expected);
   await actor(capture,simulate,expected);
  }
  await owner(intents,{...input,amountMinor:kwd.amountMinor+1},409);
  await owner(intents,{...input,partyId:bea},409);
  await owner(capture,{...simulate,requestId:input.requestId},409);
  await owner(capture,simulate,403,'POST',{'X-CSRF-Token':'invalid'});
  await owner(capture,action(2),409);
  for(const path of [capture,cancel]){
   for(const extra of [{amountMinor:1},{type:'capture'},{payload:'extra'},{reason:'extra'},{provider:'test'},{eventId:randomUUID()}]){
    await owner(path,{...action(),...extra},400);
   }
  }
  assert.equal((await ledger()).requests.length,1);
  assert.deepEqual(envelopes,[]);
 });

 const {membershipId}=await grantMembership({tenantId,identityId:b.owner.identityId,role:'admin'});
 await foreign('/api/auth/tenant',{membershipId});
 const admin=foreign;
 await admin(intents,input,409);
 const service=createPaymentService({tenantPool,provider});
 const ingest=envelope=>service.ingest(envelope);
 const rejectEnvelope=envelope=>assert.rejects(async()=>ingest(envelope),error=>error.status===403);
 let orphan;
 await t.test('failed audit rolls back the event, receipt and state, and the orphan proof cannot be used for ingestion',async()=>{
  const before=await ledger(),detail=await owner(url);
  try{
   await privileged(`CREATE FUNCTION fail_payment_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.action='payments.intent_simulated' THEN RAISE EXCEPTION 'Synthetic audit outage'; END IF; RETURN NEW; END $$`);
   await privileged('CREATE TRIGGER fail_payment_audit BEFORE INSERT ON wimblo_platform.sensitive_audit FOR EACH ROW EXECUTE FUNCTION fail_payment_audit()');
   const response=await admin(capture,simulate,null);
   assert.ok([500,503].includes(response.status),JSON.stringify(response));
   assert.equal(envelopes.length,1);
   [orphan]=envelopes;
   assert.equal((await provider.verify(orphan)).intentId,intentId);
   await rejectEnvelope(orphan);
   assert.deepEqual(await owner(url),detail);
   await unchanged(before,1);
  }finally{
   await privileged('DROP TRIGGER IF EXISTS fail_payment_audit ON wimblo_platform.sensitive_audit');
   await privileged('DROP FUNCTION IF EXISTS fail_payment_audit()');
  }
 });

 const captured=receipt(intentId,simulate,'simulated');
 await t.test('simultaneous identical commands commit one simulated capture and retries never reinvoke the adapter',async()=>{
  exactlyOnce(await Promise.all([admin(capture,simulate),admin(capture,simulate)]),captured);
  const data=await ledger();
  assert.deepEqual([data.intents.length,data.events.length,data.requests.length,data.audit.length],[2,1,2,2]);
  const [event]=data.events,view=await owner(url);
  const [opened,updated]=data.intents;
  assert.deepEqual(view,{provider:'test',settlement:null,page:1,hasMore:false,
   balances:{...emptyBalances,capturedMinor:kwd.amountMinor,availableMinor:kwd.amountMinor},intent:{intentId,partyId:ada,partyName:'Ada Local',partyActive:true,partyVersionCurrent:true,version:2,...kwd,
   status:'simulated',createdAt:iso(opened.at),updatedAt:iso(updated.at)},events:[{eventId:event.event_id,type:'capture',...kwd,at:iso(event.at)}]});
  assert.deepEqual(await admin(capture,simulate),{...captured,replayed:true});
  assert.deepEqual(await owner(intents,input),receipt(intentId,input,'prepared',true));
  await owner(capture,simulate,409);
  await admin(cancel,simulate,409);
  await owner(capture,action(2),409);
  await owner(cancel,action(2),409);
  await unchanged(data,2);
 });

 await t.test('only an exact verified test event may be replayed and no signed payload is persisted or returned',async()=>{
  const before=await ledger(),[event]=before.events,envelope=envelopes[1];
  const facts=await provider.verify(envelope);
  const source={tenantId,intentId,requestId:simulate.requestId,...kwd};
  assert.deepEqual(facts,{...source,type:'capture',eventId:event.event_id,at:iso(event.at)});
  assert.deepEqual(JSON.parse(envelope.payload),facts);
  assert.match(envelope.signature,/^[0-9a-f]{64}$/);
  assert.deepEqual(await ingest(envelope),{eventId:event.event_id,intentId,replayed:true});
  await rejectEnvelope(orphan);
  await rejectEnvelope({payload:envelope.payload});
  await rejectEnvelope({...envelope,signature:'0'.repeat(64)});
  await rejectEnvelope({...envelope,payload:JSON.stringify({...facts,amountMinor:1})});
  for(const bad of [{},{tenantId:b.tenantId},{intentId:randomUUID()},{requestId:randomUUID()},{amountMinor:7},jpy]){
   const different=await provider.simulate({...source,...bad});
   await rejectEnvelope(different);
  }
  const evidence=JSON.stringify([await admin(url),before,await admin(intents)]);
  assert.equal(evidence.includes(envelope.signature),false);
  assert.equal(evidence.includes(envelope.payload),false);
  assert.doesNotMatch(evidence,/"(signature|payload|checkoutUrl|secret|card|bank)"/i);
  assert.deepEqual(await ledger(),before);
 });

 await t.test('the runtime role cannot read across tenants, mutate history or bypass actor, source and precision guards',async()=>{
  const before=await ledger();
  const denied=(run,code='42501')=>assert.rejects(run,e=>e.detail?.pgCode===code);
  const visible=(table,actor)=>tenantPool.withTransaction(tenantId,async db=>{
   await db.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);
   return (await db.query('SELECT request_id FROM '+table)).rows;
  });
  for(const table of ['payment_intents','payment_events','payment_requests']){
   const hidden=await tenantPool.withTenantSession(b.tenantId,db=>db.query('SELECT tenant_id FROM '+table));
   assert.deepEqual(hidden.rows,[]);
   assert.ok((await visible(table,a.owner.identityId)).length>0);
   for(const who of [a.staff,a.viewer,a.helper])assert.deepEqual(await visible(table,who.identityId),[]);
   await denied(()=>rows('UPDATE '+table+' SET request_id=request_id WHERE tenant_id=$1'));
   await denied(()=>rows('DELETE FROM '+table+' WHERE tenant_id=$1'));
  }
  const attempt=(actor,version=1,amount='1',scale=3)=>tenantPool.withTransaction(tenantId,async db=>{
   await db.query("SELECT public.wimblo_crm_write_gate(),set_config('wimblo.actor_identity_id',$1,true)",[actor]);
   await db.query(`INSERT INTO payment_intents
    (tenant_id,intent_id,version,party_id,party_version,amount_minor,currency,currency_scale,status,actor_identity_id,request_id,at)
    VALUES($1,$2,1,$3,$4,$5,'KWD',$6,'prepared',$7,$8,now())`,
    [tenantId,randomUUID(),ada,version,amount,scale,actor,randomUUID()]);
   assert.fail('Unreviewed payment was accepted');
  });
  await denied(()=>attempt(a.staff.identityId));
  await denied(()=>attempt(a.owner.identityId,2),'23514');
  await denied(()=>attempt(a.owner.identityId,1,'9007199254740992'),'23514');
  await denied(()=>attempt(a.owner.identityId,1,'1',2),'23514');
  assert.deepEqual(await ledger(),before);
 });

 await t.test('different keys competing for an organization intent have one winner and at most one capture',async()=>{
  for(const competing of ['simulate','cancel']){
   const body=prepare(org,jpy),{intentId:id}=await admin(intents,body);
   const route=item(id),before=envelopes.length;
   const calls=[{actor:owner,path:'/simulate',command:action()},{actor:admin,path:'/'+competing,command:action()}];
   const results=await Promise.all(calls.map(({actor,path,command})=>actor(route+path,command,null)));
   assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
   const index=results.findIndex(r=>r.status===200),{actor,path,command}=calls[index];
   const status=path==='/simulate'?'simulated':'cancelled';
   assert.deepEqual(results[index].body,receipt(id,command,status));
   assert.deepEqual(await actor(route+path,command),receipt(id,command,status,true));
   const {intent,events}=await owner(route);
   assert.equal(intent.status,status);
   assert.equal(intent.version,2);
   assert.equal(intent.currencyScale,0);
   assert.equal(intent.amountMinor,jpy.amountMinor);
   assert.equal(events.length,status==='simulated'?1:0);
   assert.equal(envelopes.length,before+events.length);
   if(events.length)assert.deepEqual(events[0],{...jpy,type:'capture',eventId:events[0].eventId,at:iso(events[0].at)});
  }
 });

 await t.test('changed CRM versions require a new review and cancellation stays available even on inactive sources',async()=>{
  const {intentId:id}=await owner(intents,prepare(bea,usd));
  const route=item(id),update=(expectedVersion,status)=>owner('/api/crm/parties/'+bea,{expectedVersion,status},200,'PATCH');
  const before=envelopes.length;
  assert.equal((await owner(route)).intent.amountMinor,Number.MAX_SAFE_INTEGER);
  await update(1,'inactive');
  assert.equal((await admin(route)).intent.partyActive,false);
  await owner(route+'/simulate',action(),409);
  await update(2,'active');
  const stale=(await admin(route)).intent;
  assert.equal(stale.partyActive,true);
  assert.equal(stale.partyVersionCurrent,false);
  assert.equal((await owner(intents+'?q=Bea')).intents.find(row=>row.intentId===id).partyVersionCurrent,false);
  await owner(route+'/simulate',action(),409);
  const fresh=await owner(intents,prepare(bea,usd,3));
  assert.equal((await admin(item(fresh.intentId))).intent.partyVersionCurrent,true);
  await update(3,'inactive');
  for(const target of [id,fresh.intentId]){
   const command=action();
   assert.deepEqual(await admin(item(target)+'/cancel',command),receipt(target,command,'cancelled'));
   assert.deepEqual(await admin(item(target)+'/cancel',command),receipt(target,command,'cancelled',true));
   await admin(item(target)+'/simulate',action(2),409);
   assert.deepEqual((await owner(item(target))).events,[]);
  }
  await owner('/api/crm/parties/'+ada,{expectedVersion:1,status:'inactive'},200,'PATCH');
  assert.deepEqual(await admin(capture,simulate),{...captured,replayed:true});
  assert.deepEqual(await owner(intents,input),receipt(intentId,input,'prepared',true));
  assert.equal(envelopes.length,before);
 });

 await t.test('cancelled intents still protect imported people against fresh and previously reviewed reversal',async()=>{
  const csv='external_key,display_name,first_name,last_name\npayer,Imported Local,Imported,Local\n';
  const headers={'Content-Type':'text/csv','X-Entity-Type':'people','X-Source-System':'intent-fixture','Idempotency-Key':randomUUID()};
  const {batch}=await owner('/api/crm/imports/preview',csv,201,'POST',headers);
  const imported='/api/crm/imports/'+batch.batchId;
  await owner(imported+'/commit',csv,200,'POST',{...headers,'If-Match':String(batch.version),'X-Source-SHA256':batch.sourceSha256});
  const {review}=await owner(imported+'/reversal/review',{});
  assert.ok(review.reviewedToken);
  const [{target_subject_id:partyId}]=await rows(`SELECT target_subject_id FROM crm_import_source_mappings
   WHERE tenant_id=$1 AND last_batch_id=$2 AND entity_type='people'`,batch.batchId);
  const {intentId:id}=await owner(intents,prepare(partyId));
  await owner(item(id)+'/cancel',action());
  const prior=await owner(item(id));
  assert.equal(prior.intent.status,'cancelled');
  await owner(imported+'/reversal/review',{},409);
  await owner(imported+'/reversal/apply',{reviewedToken:review.reviewedToken,reason:'Synthetic batch review'},409,'POST',{'Idempotency-Key':randomUUID()});
  assert.deepEqual(await owner(item(id)),prior);
  assert.deepEqual(await rows('SELECT status,import_retired_at FROM parties WHERE tenant_id=$1 AND party_id=$2',partyId),
   [{status:'active',import_retired_at:null}]);
 });

 await t.test('directory filtering uses literal names and pages without duplicates',async()=>{
  const subject=await person('Directory'),ids=[];
  for(let i=0;i<26;i++)ids.push((await admin(intents,prepare(subject,{...usd,amountMinor:i+1}))).intentId);
  const first=await owner(intents+'?q=dirEcTory'),second=await owner(intents+'?page=2&q=directory');
  assert.deepEqual([first.page,first.hasMore,first.intents.length,second.page,second.hasMore,second.intents.length],[1,true,25,2,false,1]);
  const records=[...first.intents,...second.intents];
  assert.deepEqual(new Set(records.map(row=>row.intentId)),new Set(ids));
  assert.ok(records.every((row,i)=>row.partyId===subject&&(!i||row.createdAt<=records[i-1].createdAt)));
  for(const q of ['%25','_'])assert.deepEqual(await owner(intents+'?q='+q),expectedEmpty);
 });

 await t.test('every transition has exactly one matching receipt and minimal audit, with no financial or delivery changes',async()=>{
  const data=await ledger();
  assert.equal(data.intents.length,data.requests.length);
  assert.equal(data.intents.length,data.audit.length);
  assert.equal(data.events.length,data.intents.filter(row=>row.status==='simulated').length);
  for(const row of data.intents){
   const match=data.requests.find(r=>r.request_id===row.request_id);
   assert.equal(match.actor_identity_id,row.actor_identity_id);
   assert.deepEqual(match.result,{requestId:row.request_id,intentId:row.intent_id,version:row.version,status:row.status,replayed:false});
   assert.deepEqual(data.audit.find(r=>r.transaction_key===row.request_id),{
    transaction_key:row.request_id,actor_identity_id:row.actor_identity_id,action:'payments.intent_'+row.status,
    target_type:'payment_intent',target_id:row.intent_id,details:{version:row.version,status:row.status}
   });
  }
  assert.deepEqual(await effects(),baseline);
 });

 await t.test('suspension preserves authorized read access but blocks even an exact retry',async()=>{
  const prior=await admin(url),before=await ledger(),length=envelopes.length;
  const modules=createModuleService({tenantPool}),current=(await modules.list(tenantId)).find(m=>m.code==='payments');
  await modules.suspend({tenantId,code:'payments',expectedVersion:current.version,reason:'Synthetic suspension'});
  const suspended={status:403,body:{error:'Capability is unavailable for this action.',code:'MODULE_UNAVAILABLE',module:'payments',state:'suspended'}};
  await owner(intents,input,suspended);
  await admin(capture,simulate,suspended);
  await owner(cancel,action(2),suspended);
  assert.deepEqual(await admin(url),prior);
  assert.equal((await owner(intents)).provider,'test');
  await unchanged(before,length);
 });
});
