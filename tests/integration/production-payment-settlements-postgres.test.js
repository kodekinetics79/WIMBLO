import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createPostgresPool} from '../../server/persistence/index.js';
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
 const {origin,accounts,tenantPool,database,grantMembership,restartWeb,paymentReceipts:envelopes}=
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
  settlements:await rows('SELECT * FROM payment_settlements WHERE tenant_id=$1 ORDER BY settlement_id,version'),
  postings:await rows('SELECT * FROM payment_postings WHERE tenant_id=$1 ORDER BY posting_id'),
  requests:await rows('SELECT * FROM payment_requests WHERE tenant_id=$1 ORDER BY request_id'),
  audit:await rows(`SELECT transaction_key,actor_identity_id,action,target_type,target_id,details FROM wimblo_platform.sensitive_audit
   WHERE tenant_id=$1 AND target_type='payment_settlement' ORDER BY audit_id`)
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
 return {a,b,tenantId,tenantPool,owner,staff,viewer,helper,foreign,rows,envelopes,grantMembership,restartWeb,privileged,
  ledger,effects,baseline,ada};
}

const directory='/api/payments/settlements',detail=id=>directory+'/'+id;
const intake=({amountMinor:grossMinor,currency,currencyScale}=kwd,feeMinor=0,refundMinor=0,lossMinor=0)=>({
 requestId:randomUUID(),currency,currencyScale,grossMinor,feeMinor,refundMinor,lossMinor,netMinor:grossMinor-feeMinor-refundMinor-lossMinor
});
const match=(intentId,intentVersion=2,expectedVersion=1)=>({...action(expectedVersion),intentId,intentVersion});
const post=(expectedVersion,intentVersion)=>({...action(expectedVersion),intentVersion});
const settled=(settlementId,command,status,postingId=null,replayed=false)=>({
 requestId:command.requestId,settlementId,status,version:(command.expectedVersion??0)+1,postingId,replayed
});
const winner=results=>{
 assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
 return results.findIndex(r=>r.status===200);
};

test('Local reconciliation matches one simulated capture and posts exactly once without downstream effects',async t=>{
 const {a,b,tenantId,tenantPool,owner,staff,viewer,helper,foreign,envelopes,grantMembership,restartWeb,privileged,rows,
  ledger,effects,baseline,ada}=await fixture(t);
 const unchanged=async(before,count)=>{
  assert.deepEqual(await ledger(),before);
  assert.equal(envelopes.length,count);
  assert.deepEqual(await effects(),baseline);
 };
 const capture=async(amount=kwd)=>{
  const {intentId}=await owner(intents,prepare(ada,amount));
  const body=action();
  assert.deepEqual(await owner(item(intentId)+'/simulate',body),receipt(intentId,body,'simulated'));
  return intentId;
 };
 const intentId=await capture(),source=item(intentId);
 const refund={...action(2),amountMinor:1500};
 await owner(source+'/refund',refund);
 await owner(source+'/dispute',{...action(3),amountMinor:3000});
 const input=intake(kwd,45,1500,3000);
 const empty={settlements:[],page:1,hasMore:false};
 await t.test('intake requires an enabled administrator and exact nonnegative, explicitly balanced minor units',async()=>{
  const before=await ledger(),count=envelopes.length;
  assert.deepEqual(await owner(directory),empty);
  for(const actor of [staff,viewer,helper]){
   await actor(directory,undefined,403);
   await actor(directory,input,403);
  }
  await owner(directory,input,403,'POST',{'X-CSRF-Token':'invalid'});
  for(const field of ['grossMinor','feeMinor','refundMinor','lossMinor','netMinor']){
   for(const value of [undefined,-1,0.5,'0',Number.MAX_SAFE_INTEGER+1])await owner(directory,{...input,[field]:value},400);
  }
  for(const fields of [{grossMinor:0,feeMinor:0,refundMinor:0,lossMinor:0,netMinor:0},{netMinor:input.netMinor+1},
   {currency:'kwd'},{currency:'ZZZ',currencyScale:2},{currencyScale:2},{currencyScale:undefined},{currencyScale:'3'},
   {currency:'JPY',currencyScale:2},{currency:'USD',currencyScale:0},{grossMinor:1,feeMinor:1,refundMinor:1,lossMinor:0,netMinor:0},
   {reference:'extra'},{reason:'extra'},{card:{}},{bank:{}},{intentId},{postingId:randomUUID()},{provider:'test'}]){
   await owner(directory,{...input,...fields},400);
  }
  for(const query of ['?page=0','?page=1&page=2','?q=test'])await owner(directory+query,undefined,400);
  await owner(directory+'?test=true',input,400);
  await unchanged(before,count);
 });

 const results=await Promise.all([owner(directory,input),owner(directory,input)]);
 const {settlementId:id}=results[0],url=detail(id);
 const link=match(intentId,5),posting=post(2,5);
 await t.test('unmatched funds have no posting and foreign actors cannot enumerate or modify the record',async()=>{
  exactlyOnce(results,settled(id,input,'unmatched'));
  const view=await owner(url),{createdAt}=view.settlement;
  assert.equal(createdAt,iso(createdAt));
  const {requestId,...amount}=input;
  const record={...amount,settlementId:id,postingId:null,version:1,intentId:null,intentVersion:null,
   status:'unmatched',createdAt,updatedAt:createdAt};
  assert.deepEqual(view,{settlement:record,events:[{action:'create',version:1,at:createdAt,actorIdentityId:a.owner.identityId,
   intentId:null,intentVersion:null}],page:1,hasMore:false});
  assert.deepEqual(await owner(directory),{...empty,settlements:[record]});
  assert.deepEqual(await foreign(directory),empty);
  for(const actor of [staff,viewer,helper,foreign]){
   const expected=actor===foreign?404:403;
   await actor(url,undefined,expected);
   for(const [type,command] of [['match',link],['unmatch',action()],['post',post(1,5)]])await actor(url+'/'+type,command,expected);
  }
  for(const query of ['?page=0','?page=1&page=2','?q=test'])await owner(url+query,undefined,400);
  await owner(directory,{...input,feeMinor:46,netMinor:input.netMinor-1},409);
  await owner(url+'/match',{...link,requestId},409);
  await owner(url+'/match',link,403,'POST',{'X-CSRF-Token':'invalid'});
  await owner(url+'/match',{...link,intentVersion:undefined},400);
  await owner(url+'/match',{...link,netMinor:input.netMinor},400);
  await owner(url+'/unmatch',{...action(),reason:'extra'},400);
  await owner(url+'/post',action(),400);
  await owner(url+'/unmatch',action(),409);
  await owner(url+'/post',post(1,5),409);
  const {settlementId:other}=await foreign(directory,intake());
  await foreign(detail(other)+'/match',match(intentId,4),404);
  await owner(detail(other),undefined,404);
  await owner(url+'/match',match(randomUUID(),5),404);
  const state=await ledger();
  assert.deepEqual([state.settlements.length,state.postings.length,state.audit.length],[1,0,1]);
 });

 const {membershipId}=await grantMembership({tenantId,identityId:b.owner.identityId,role:'admin'});
 await foreign('/api/auth/tenant',{membershipId});
 const admin=foreign;
 await t.test('match checks dispute state, gross, currency, independent refunds and losses, and both current revisions',async()=>{
  const unresolved=await owner(directory,intake(kwd,45,1500));
  await owner(detail(unresolved.settlementId)+'/match',match(intentId,4),409);
  await owner(source+'/loss',action(4));
  assert.deepEqual((await owner(source)).balances,{capturedMinor:12345,refundedMinor:1500,disputedMinor:0,lostMinor:3000,availableMinor:7845});
  for(const body of [intake({...kwd,amountMinor:12346},46,1500,3000),intake({...jpy,amountMinor:12345},45,1500,3000),
   intake(kwd,45,1501,2999),intake(kwd,45,1500,2999),intake(kwd,45,1499,3000)]){
   const other=await owner(directory,body);
   await owner(detail(other.settlementId)+'/match',match(intentId,5),409);
  }
  const pending=await owner(intents,prepare(ada));
  await owner(detail(unresolved.settlementId)+'/match',match(pending.intentId,1),409);
  await owner(item(pending.intentId)+'/cancel',action());
  await owner(detail(unresolved.settlementId)+'/match',match(pending.intentId,2),409);
  await owner(url+'/match',match(intentId,4),409);
  await owner(url+'/match',match(intentId,5,2),409);
  await admin(directory,input,409);
  assert.equal((await owner(source)).settlement,null);
  assert.equal((await owner(url)).settlement.status,'unmatched');
  assert.deepEqual((await ledger()).postings,[]);
 });

 const matched={settlementId:id,status:'matched',version:2};
 await t.test('an exact duplicate match is safe, linked amounts are frozen and an old authorized refund still replays',async()=>{
  const count=envelopes.length;
  exactlyOnce(await Promise.all([admin(url+'/match',link),admin(url+'/match',link)]),settled(id,link,'matched'));
  assert.deepEqual((await owner(source)).settlement,matched);
  const view=await admin(url),before=await ledger();
  assert.equal(view.settlement.intentId,intentId);
  assert.equal(view.settlement.intentVersion,5);
  assert.equal(view.settlement.postingId,null);
  assert.equal(view.events[0].actorIdentityId,b.owner.identityId);
  assert.equal(view.events[0].action,'match');
  await owner(url+'/match',link,409);
  await admin(url+'/match',match(intentId,5,2),409);
  await owner(url+'/post',post(1,5),409);
  await owner(url+'/post',post(2,4),409);
  await owner(url+'/unmatch',action(1),409);
  for(const type of ['refund','dispute'])await owner(source+'/'+type,{...action(5),amountMinor:1},409);
  assert.deepEqual(await owner(source+'/refund',refund),receipt(intentId,refund,'simulated',true));
  await unchanged(before,count);
 });

 await t.test('a failed posting audit rolls back the reference, snapshot and receipt together',async()=>{
  const before=await ledger(),count=envelopes.length;
  try{
   await privileged(`CREATE FUNCTION fail_posting_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.action='payments.settlement_posted' THEN RAISE EXCEPTION 'Synthetic audit outage'; END IF; RETURN NEW; END $$`);
   await privileged('CREATE TRIGGER fail_posting_audit BEFORE INSERT ON wimblo_platform.sensitive_audit FOR EACH ROW EXECUTE FUNCTION fail_posting_audit()');
   const response=await owner(url+'/post',posting,null);
   assert.ok([500,503].includes(response.status),JSON.stringify(response));
   assert.deepEqual((await owner(source)).settlement,matched);
   await unchanged(before,count);
  }finally{
   await privileged('DROP TRIGGER IF EXISTS fail_posting_audit ON wimblo_platform.sensitive_audit');
   await privileged('DROP FUNCTION IF EXISTS fail_posting_audit()');
  }
 });

 const directAdjustment=()=>tenantPool.withTransaction(tenantId,async db=>{
  const actor=a.owner.identityId;
  await db.query("SELECT public.wimblo_crm_write_gate(),set_config('wimblo.actor_identity_id',$1,true)",[actor]);
  await db.query(`INSERT INTO payment_intents
   (tenant_id,intent_id,version,party_id,party_version,amount_minor,currency,currency_scale,status,actor_identity_id,request_id,at)
   VALUES($1,$2,6,$3,1,12345,'KWD',3,'simulated',$4,$5,date_trunc('milliseconds',now()))`,[tenantId,intentId,ada,actor,randomUUID()]);
  assert.fail('An adjustment on a reconciled intent was accepted');
 });
 const locked=()=>assert.rejects(directAdjustment,e=>e.detail?.pgCode==='23514');
 let postingId;
 await t.test('retry after rollback creates a single stable posting, and a competing command cannot post or unmatch twice',async()=>{
  await locked();
  const path=url+'/post';
  const replies=await Promise.all([owner(path,posting),owner(path,posting)]);
  postingId=replies[0].postingId;
  assert.match(postingId,/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
  exactlyOnce(replies,settled(id,posting,'posted',postingId));
  const before=await ledger(),count=envelopes.length,view=await admin(url);
  assert.equal(before.postings.length,1);
  const [row]=before.postings;
  assert.deepEqual([row.posting_id,row.settlement_id,row.settlement_version,row.intent_id,row.intent_version,row.currency,row.currency_scale,
   Number(row.net_minor),row.actor_identity_id,row.request_id],[postingId,id,3,intentId,5,'KWD',3,7800,a.owner.identityId,posting.requestId]);
  assert.deepEqual(view.events.map(e=>[e.version,e.action,e.intentId,e.intentVersion]),[
   [3,'post',intentId,5],[2,'match',intentId,5],[1,'create',null,null]]);
  assert.equal(view.settlement.postingId,postingId);
  assert.equal(view.settlement.updatedAt,view.events[0].at);
  assert.deepEqual((await owner(source)).settlement,{settlementId:id,version:3,status:'posted'});
  assert.equal((await owner(intents)).intents.find(row=>row.intentId===intentId).settlement,undefined);
  await admin(path,posting,409);
  await admin(path,post(2,5),409);
  await owner(path,post(3,5),409);
  await owner(url+'/unmatch',action(3),409);
  await unchanged(before,count);
  const duplicate=await owner(directory,{...input,requestId:randomUUID()});
  await owner(detail(duplicate.settlementId)+'/match',match(intentId,5),409);
  // After posting the money can be refunded; the posted settlement itself does not change.
  await owner(source+'/refund',{...action(5),amountMinor:1});
  const refunded=await owner(url);
  assert.deepEqual(refunded.settlement,view.settlement);
  assert.deepEqual(refunded.afterPosting,{refundedMinor:1,lostMinor:0,disputedMinor:0});
 });

 await t.test('two settlements compete for the same capture, and explicit unmatch frees it for correction and rematching',async()=>{
  const intent=await capture(jpy),path=item(intent);
  const candidates=await Promise.all([owner(directory,intake(jpy)),admin(directory,intake(jpy))]);
  const paths=candidates.map(r=>detail(r.settlementId));
  const index=winner(await Promise.all(paths.map((p,i)=>(i?owner:admin)(p+'/match',match(intent),null))));
  const picked=paths[index],other=paths[1-index],chosen=candidates[index].settlementId;
  assert.deepEqual((await owner(path)).settlement,{settlementId:chosen,status:'matched',version:2});
  assert.equal((await owner(other)).settlement.status,'unmatched');
  const undo=action(2);
  exactlyOnce(await Promise.all([owner(picked+'/unmatch',undo),owner(picked+'/unmatch',undo)]),settled(chosen,undo,'unmatched'));
  const released=await owner(picked);
  for(const row of [released.settlement,released.events[0]]){
   assert.equal(row.intentId,null);
   assert.equal(row.intentVersion,null);
  }
  assert.equal(released.events[1].intentId,intent);
  assert.equal((await owner(path)).settlement,null);
  await admin(other+'/match',match(intent));
  await admin(other+'/unmatch',action(2));
  await owner(path+'/refund',{...action(2),amountMinor:1});
  await owner(picked+'/match',match(intent,3,3),409);
  const adjusted=await owner(directory,intake(jpy,1,1));
  await owner(detail(adjusted.settlementId)+'/match',match(intent,3));
  assert.equal((await owner(path)).settlement.settlementId,adjusted.settlementId);
 });

 await t.test('matching races a refund or a dispute without accepting a stale snapshot or invoking a blocked simulation',async()=>{
  for(const type of ['refund','dispute']){
   const intent=await capture(jpy),path=item(intent);
   const {settlementId}=await owner(directory,intake(jpy,7));
   const route=detail(settlementId),count=envelopes.length;
   const index=winner(await Promise.all([
    owner(route+'/match',match(intent),null),admin(path+'/'+type,{...action(2),amountMinor:1},null)
   ]));
   const view=await owner(path),state=(await owner(route)).settlement;
   assert.equal(envelopes.length,count+index);
   assert.equal(state.status,index?'unmatched':'matched');
   assert.equal(view.intent.version,index?3:2);
   assert.equal(view.balances.availableMinor,777-index);
   assert.deepEqual(view.settlement,index?null:{settlementId,version:2,status:'matched'});
   if(index)await admin(route+'/match',match(intent,3),409);
   else await owner(path+'/'+type,{...action(2),amountMinor:1},409);
  }
 });

 await t.test('one resolution wins when posting races unmatching',async()=>{
  const intent=await capture(jpy),{settlementId}=await owner(directory,intake(jpy,777));
  const route=detail(settlementId);
  await owner(route+'/match',match(intent));
  const index=winner(await Promise.all([admin(route+'/post',post(2,2),null),owner(route+'/unmatch',action(2),null)]));
  const view=await owner(route),linked=await owner(item(intent));
  assert.equal(view.settlement.status,index?'unmatched':'posted');
  const postings=(await ledger()).postings.filter(row=>row.settlement_id===settlementId);
  assert.equal(postings.length,index?0:1);
  assert.equal(view.settlement.postingId,postings[0]?.posting_id??null);
  assert.deepEqual(linked.settlement,index?null:{settlementId,version:3,status:'posted'});
 });

 const openIntent=await capture(usd),large=await owner(directory,intake(usd,1));
 const open=detail(large.settlementId);
 await t.test('full-range values and paged history remain exact across repeated releases and matches',async()=>{
  for(let i=1;i<=25;i++){
   if(i%2)await admin(open+'/match',match(openIntent,2,i));
   else await admin(open+'/unmatch',action(i));
  }
  const first=await owner(open+'?page=1'),last=await owner(open+'?page=2');
  assert.deepEqual(first.settlement,last.settlement);
  assert.equal(first.settlement.netMinor,Number.MAX_SAFE_INTEGER-1);
  assert.deepEqual([first.page,first.hasMore,first.events.length,last.page,last.hasMore,last.events.length],[1,true,25,2,false,1]);
  assert.deepEqual([...first.events,...last.events].map(e=>e.version),Array.from({length:26},(_,i)=>26-i));
  for(let i=0;i<15;i++)await admin(directory,intake(jpy,i));
  const one=await owner(directory),two=await owner(directory+'?page=2');
  assert.deepEqual([one.page,one.hasMore,one.settlements.length,two.page,two.hasMore],[1,true,25,2,false]);
  const all=[...one.settlements,...two.settlements];
  assert.equal(new Set(all.map(s=>s.settlementId)).size,all.length);
  assert.equal(all.length,(await ledger()).settlements.filter(row=>row.version===1).length);
  assert.equal(all.find(row=>row.settlementId===id).postingId,postingId);
  assert.deepEqual(all.find(row=>row.settlementId===large.settlementId),first.settlement);
 });

 await t.test('immutable settlement history and postings have matching receipts and minimal audit within the tenant',async()=>{
  const before=await ledger(),count=envelopes.length;
  const visible=(table,actor)=>tenantPool.withTransaction(tenantId,async db=>{
   await db.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);
   return (await db.query('SELECT request_id FROM '+table)).rows;
  });
  for(const table of ['payment_settlements','payment_postings']){
   const hidden=await tenantPool.withTenantSession(b.tenantId,db=>db.query('SELECT request_id FROM '+table+' WHERE tenant_id=$1',[tenantId]));
   assert.deepEqual(hidden.rows,[]);
   assert.ok((await visible(table,a.owner.identityId)).length>0);
   for(const who of [a.staff,a.viewer,a.helper])assert.deepEqual(await visible(table,who.identityId),[]);
   for(const sql of ['UPDATE '+table+' SET request_id=request_id','DELETE FROM '+table]){
    await assert.rejects(()=>rows(sql+' WHERE tenant_id=$1'),e=>e.detail?.pgCode==='42501');
   }
  }
  assert.equal(before.audit.length,before.settlements.length);
  assert.equal(before.postings.length,before.settlements.filter(s=>s.status==='posted').length);
  for(const row of before.settlements){
   const request=before.requests.find(r=>r.request_id===row.request_id);
   const facts={version:row.version,status:row.status,postingId:row.posting_id};
   assert.equal(request.actor_identity_id,row.actor_identity_id);
   assert.deepEqual(request.result,{requestId:row.request_id,settlementId:row.settlement_id,...facts,replayed:false});
   const actionName={create:'created',match:'matched',unmatch:'unmatched',post:'posted'}[row.action];
   assert.deepEqual(before.audit.find(e=>e.transaction_key===row.request_id),{
    transaction_key:row.request_id,actor_identity_id:row.actor_identity_id,action:'payments.settlement_'+actionName,
    target_type:'payment_settlement',target_id:row.settlement_id,details:facts
   });
  }
  await unchanged(before,count);
 });

 await t.test('disabled mode retains settlement history and exact receipts across restart while rejecting fresh activity',async()=>{
  const before=await ledger(),count=envelopes.length,prior=await owner(url),held=await admin(open);
  await restartWeb({disablePayments:true});
  assert.deepEqual(await admin(url),prior);
  assert.deepEqual(await owner(open),held);
  assert.equal((await owner(source)).settlement.status,'posted');
  assert.deepEqual(await owner(url+'/post',posting),settled(id,posting,'posted',postingId,true));
  assert.deepEqual(await admin(url+'/match',link),settled(id,link,'matched',null,true));
  assert.deepEqual(await owner(directory,input),settled(id,input,'unmatched',null,true));
  await viewer(url+'/post',posting,403);
  await admin(url+'/post',posting,409);
  await owner(directory,intake(),409);
  await admin(open+'/post',post(26,2),409);
  await admin(open+'/unmatch',action(26),409);
  await unchanged(before,count);
 });

 await t.test('suspended access is read-only including for previously successful requests',async()=>{
  const before=await ledger(),count=envelopes.length,prior=await owner(url);
  const modules=createModuleService({tenantPool}),current=(await modules.list(tenantId)).find(m=>m.code==='payments');
  await modules.suspend({tenantId,code:'payments',expectedVersion:current.version,reason:'Synthetic suspension'});
  const suspended={status:403,body:{error:'Capability is unavailable for this action.',code:'MODULE_UNAVAILABLE',module:'payments',state:'suspended'}};
  await owner(directory,input,suspended);
  await owner(url+'/post',posting,suspended);
  await admin(url+'/match',link,suspended);
  assert.deepEqual(await owner(url),prior);
  await unchanged(before,count);
 });
});
