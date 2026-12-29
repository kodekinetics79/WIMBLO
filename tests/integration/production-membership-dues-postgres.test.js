import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createPostgresPool} from '../../server/persistence/index.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';
import {SIGN_IN_AGAIN_MESSAGE} from '../../shared/signInAgain.js';

// The answer to an old sign-in, whole: it is not the answer to a missing role.
const signInAgain={status:403,body:{error:SIGN_IN_AGAIN_MESSAGE,code:'SIGN_IN_AGAIN'}};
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

const plans='/api/membership/plans',enrollments='/api/membership/enrollments';
const entry=id=>enrollments+'/'+id;
const key=()=>({requestId:randomUUID()});
const fields={name:'Local program',description:'Internal program description',active:true,graceDays:0};
const plan=(expectedVersion=0,changes={})=>({...key(),expectedVersion,...fields,...changes});
const reason='Private program evidence';
const cancel=expectedVersion=>({...key(),expectedVersion,reason});
const pair=(results,expected)=>{
 assert.deepEqual(results.find(r=>!r.replayed),expected);
 assert.deepEqual(results.find(r=>r.replayed),{...expected,replayed:true});
};

const due=id=>entry(id)+'/dues';
const kwd={amountMinor:12345,currency:'KWD',currencyScale:3};
const jpy={amountMinor:777,currency:'JPY',currencyScale:0};
const usd={amountMinor:Number.MAX_SAFE_INTEGER,currency:'USD',currencyScale:2};
const privateReason='Private assessment evidence';
const command=(expectedTermVersion,expectedVersion,action='assess',amount=kwd)=>({
 ...key(),expectedTermVersion,expectedVersion,action,...amount,reason:privateReason
});
const receipt=(enrollmentId,termVersion,body)=>({requestId:body.requestId,enrollmentId,termVersion,
 version:body.expectedVersion+1,status:body.action==='void'?'void':'assessed',replayed:false});
const total=({currency,currencyScale,amountMinor},minor=amountMinor)=>({currency,currencyScale,assessedMinor:String(minor)});

test('Administrative membership dues stay separate from coverage, payment, donations and receipts over HTTPS and PostgreSQL',async t=>{
 const {origin,accounts,tenantPool,grantMembership,database,restartWeb}=await createProductionHarness(root,cleanup=>t.after(cleanup),
  {includeMembership:true,includeStaff:true,includeHelper:true});
 const {desktop:a,mobile:b}=accounts,{tenantId}=a;
 const [owner,staff,viewer,helper,foreign]=await Promise.all([a.owner,a.staff,a.viewer,a.helper,b.owner].map(user=>login(t,origin,user)));
 const rows=async(sql,...params)=>(await tenantPool.withTenantSession(tenantId,db=>db.query(sql,[tenantId,...params]))).rows;
 const local=localDatabaseUrl();local.pathname='/'+database;
 const fixture=createPostgresPool({connectionString:local.toString(),max:1,acquireAttempts:1});
 t.after(()=>fixture.end());
 const privileged=(sql,...args)=>fixture.withAdminSession(db=>db.query(sql,args));
 const ledger=async()=>({
  dues:await rows('SELECT * FROM membership_dues WHERE tenant_id=$1 ORDER BY enrollment_id,term_version,version'),
  requests:await rows("SELECT * FROM membership_requests WHERE tenant_id=$1 AND result ? 'termVersion' ORDER BY request_id"),
  audit:await rows(`SELECT transaction_key,actor_identity_id,action,target_type,target_id,details FROM wimblo_platform.sensitive_audit
   WHERE tenant_id=$1 AND action IN ('membership.dues_assessed','membership.dues_voided') ORDER BY audit_id`)
 });
 const effects=async()=>({
  members:(await privileged('SELECT identity_id,role,status,version FROM wimblo_platform.memberships WHERE tenant_id=$1 ORDER BY identity_id',tenantId)).rows,
  activity:await rows(`SELECT
   (SELECT count(*) FROM wimblo_platform.durable_jobs WHERE tenant_id=$1) AS jobs,
   (SELECT count(*) FROM crm_notices WHERE tenant_id=$1) AS notices,
   (SELECT count(*) FROM crm_tasks WHERE tenant_id=$1) AS tasks,
   (SELECT count(*) FROM fundraising_gifts WHERE tenant_id=$1) AS gifts,
   (SELECT count(*) FROM fundraising_gift_allocations WHERE tenant_id=$1) AS allocations,
   (SELECT count(*) FROM fundraising_events WHERE tenant_id=$1) AS events,
   (SELECT count(*) FROM fundraising_annual_receipts WHERE tenant_id=$1) AS annual,
   (SELECT count(*) FROM fundraising_receipts WHERE tenant_id=$1) AS receipts,
   (SELECT count(*) FROM fundraising_receipt_counters WHERE tenant_id=$1) AS counters,
   (SELECT count(*) FROM fundraising_pledges WHERE tenant_id=$1) AS pledges`)
 });
 const today=new Date().toISOString().slice(0,10);
 const day=n=>new Date(Date.parse(today+'T00:00:00Z')+n*86400000).toISOString().slice(0,10);
 const person=async name=>(await owner('/api/crm/people',{firstName:name,lastName:'Local',displayName:name+' Local',status:'active'},201)).party.partyId;
 const ada=await person('Ada'),bea=await person('Bea'),cal=await person('Cal');
 const {planId}=await owner(plans,plan());
 const enroll=async(partyId,start,end)=>(await staff(enrollments,{...key(),partyId,partyVersion:1,planId,planVersion:1,
  startsOn:day(start),endsOn:day(end),reason})).enrollmentId;
 const id=await enroll(ada,-2,0),second=await enroll(bea,0,20),cancelled=await enroll(cal,1,20),expired=await enroll(ada,-20,-10);
 const path=entry(id),list=due(id),first=list+'/1',input=command(1,0);
 const renew=version=>staff(path+'/renew',{...cancel(version),planVersion:1,partyVersion:1,endsOn:day(version)});
 const summary=async(version,totals,cancelled=false)=>{
  const data=await owner(list);
  assert.deepEqual([data.enrollmentId,data.enrollmentVersion,data.cancelled,data.totals],[id,version,cancelled,totals]);
  return data;
 };
 await owner(path+'/access',{...key(),expectedVersion:0,identityId:a.helper.identityId,assigned:true,expectedTermVersion:1,reason});
 const portal='/api/member-self/enrollments';
 const coverage=async()=>({
  staff:await staff(path),member:await helper(portal),
  terms:await rows('SELECT * FROM membership_terms WHERE tenant_id=$1 AND enrollment_id=$2 ORDER BY version',id)
 });
 const untouched=await coverage();
 assert.equal(untouched.staff.enrollment.access,true);
 assert.equal(untouched.member.enrollments[0].enrollmentId,id);
 await t.test('administrative only, no implicit amount, no cross-tenant read or mutation, no client-supplied collection state',async()=>{
  assert.deepEqual(await owner(list),{enrollmentId:id,enrollmentVersion:1,cancelled:false,terms:[
   {termVersion:1,planName:fields.name,startsOn:day(-2),endsOn:today,assessment:null}
  ],page:1,hasMore:false,totals:[]});
  assert.deepEqual(await owner(first),{enrollmentId:id,termVersion:1,events:[],page:1,hasMore:false});
  for(const actor of [staff,viewer,helper]){
   await actor(list,undefined,403);
   await actor(first,undefined,403);
   await actor(first,input,403);
  }
  await foreign(list,undefined,404);
  await foreign(first,undefined,404);
  await foreign(first,input,404);
  await owner(list+'/2',undefined,404);
  await owner(list+'/2',input,404);
  await owner(first,input,403,'POST',{'X-CSRF-Token':'invalid'});
  await owner(list+'?page=0',undefined,400);
  await owner(first+'?page=1',input,400);
  for(const change of [{action:'pay'},{paid:true},{autoCollect:true},{receiptId:randomUUID()},{reason:' '},{reason:'two\nlines'},
   {amountMinor:0},{amountMinor:-1},{amountMinor:1.5},{amountMinor:'5'},{amountMinor:Number.MAX_SAFE_INTEGER+1},
   {currency:'kwd'},{currency:'ZZZ'},{currencyScale:undefined},{currencyScale:'3'},{currencyScale:2},
   {currency:'JPY',currencyScale:2},{currency:'USD',currencyScale:0},{currency:'USD',currencyScale:undefined}]){
   await owner(first,{...input,...change},400);
  }
  await owner(first,command(1,0,'void'),409);
  await owner(first,command(2,0),409);
  await owner(first,command(1,1),409);
  assert.deepEqual(await ledger(),{dues:[],requests:[],audit:[]});
 });

 const {membershipId}=await grantMembership({tenantId,identityId:b.owner.identityId,role:'admin'});
 await foreign('/api/auth/tenant',{membershipId});
 const admin=foreign,baseline=await effects();
 await t.test('stale authentication cannot inspect history or record an assessment',async()=>{
  const {rows:[original]}=await privileged(`SELECT recent_authenticated_at::text AS stamp FROM wimblo_platform.opaque_sessions
   WHERE tenant_id=$1 AND identity_id=$2 AND revoked_at IS NULL`,tenantId,a.owner.identityId);
  const set=stamp=>privileged(`UPDATE wimblo_platform.opaque_sessions SET recent_authenticated_at=$3::timestamptz
   WHERE tenant_id=$1 AND identity_id=$2 AND revoked_at IS NULL`,tenantId,a.owner.identityId,stamp);
  await set(new Date(Date.now()-3600000).toISOString());
  try{await owner(list,undefined,signInAgain);await owner(first,undefined,signInAgain);await owner(first,input,signInAgain);}finally{await set(original.stamp);}
 });

 await t.test('audit failure leaves no dues, total, history or receipt and the same request remains usable',async()=>{
  const before=await ledger();
  try{
   await privileged(`CREATE FUNCTION fail_dues_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.action='membership.dues_assessed' THEN RAISE EXCEPTION 'Synthetic audit outage'; END IF; RETURN NEW; END $$`);
   await privileged('CREATE TRIGGER fail_dues_audit BEFORE INSERT ON wimblo_platform.sensitive_audit FOR EACH ROW EXECUTE FUNCTION fail_dues_audit()');
   const failure=await owner(first,input,null);
   assert.ok([500,503].includes(failure.status),JSON.stringify(failure));
   assert.deepEqual(await ledger(),before);
   await summary(1,[]);
   assert.deepEqual(await coverage(),untouched);
  }finally{
   await privileged('DROP TRIGGER IF EXISTS fail_dues_audit ON wimblo_platform.sensitive_audit');
   await privileged('DROP FUNCTION IF EXISTS fail_dues_audit()');
  }
 });

 const original=receipt(id,1,input);
 await t.test('same-key retries persist one three-decimal assessment bound to actor, term and reviewed amounts',async()=>{
  pair(await Promise.all([owner(first,input),owner(first,input)]),original);
  await admin(first,input,409);
  await owner(due(second)+'/1',input,409);
  await owner(first,{...input,reason:'Other review'},409);
  await owner(first,{...input,amountMinor:1},409);
  await owner(first,command(1,1),409);
  const current=await summary(1,[total(kwd)]);
  const assessment=current.terms[0].assessment;
  assert.deepEqual(assessment,{version:1,status:'assessed',...kwd,dueOn:day(-2),reason:privateReason,
   actorIdentityId:a.owner.identityId,at:new Date(assessment.at).toISOString()});
  assert.deepEqual((await admin(first)).events,[assessment]);
  assert.deepEqual(await coverage(),untouched);
  assert.deepEqual(await effects(),baseline);
 });

 await t.test('a fresh HTTPS app and new runtime pools recover the term, grant, dues and exact receipt',async()=>{
  const before=await ledger(),terms=await owner(path),assessed=await owner(list);
  await restartWeb();
  assert.deepEqual(await owner(path),terms);
  assert.deepEqual(await owner(list),assessed);
  assert.deepEqual(await owner(first,input),{...original,replayed:true});
  assert.deepEqual(await coverage(),untouched);
  assert.deepEqual(await ledger(),before);
  await staff(first,undefined,403);
  await helper(first,undefined,403);
 });

 const attempt=(actor,termVersion,enrollmentVersion,amountMinor,scale,status='void')=>tenantPool.withTransaction(tenantId,async db=>{
  await db.query("SELECT public.wimblo_crm_write_gate(),set_config('wimblo.actor_identity_id',$1,true)",[actor]);
  await db.query(`INSERT INTO membership_dues
   (tenant_id,enrollment_id,term_version,version,enrollment_version,status,amount_minor,currency,currency_scale,reason,actor_identity_id,request_id,at)
   VALUES($1,$2,$3,2,$4,$5,$6,'KWD',$7,'Synthetic correction',$8,$9,now())`,
   [tenantId,id,termVersion,enrollmentVersion,status,amountMinor,scale,actor,randomUUID()]);
  assert.fail('Unreviewed dues write was accepted');
 });
 await t.test('tenant database protects history and checks the exact amount, currency, actor and enrollment version',async()=>{
  const before=await ledger();
  const denied=(run,code='42501')=>assert.rejects(run,e=>e.detail?.pgCode===code);
  const visible=actor=>tenantPool.withTransaction(tenantId,async db=>{
   await db.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);
   return (await db.query('SELECT enrollment_id FROM membership_dues WHERE tenant_id=$1',[tenantId])).rows;
  });
  assert.deepEqual(await visible(a.owner.identityId),[{enrollment_id:id}]);
  for(const user of [a.staff,a.viewer,a.helper])assert.deepEqual(await visible(user.identityId),[]);
  const hidden=await tenantPool.withTenantSession(b.tenantId,db=>db.query('SELECT tenant_id FROM membership_dues'));
  assert.deepEqual(hidden.rows,[]);
  await denied(()=>rows('UPDATE membership_dues SET reason=reason WHERE tenant_id=$1'));
  await denied(()=>rows('DELETE FROM membership_dues WHERE tenant_id=$1'));
  await denied(()=>attempt(a.staff.identityId,1,1,kwd.amountMinor,3));
  await denied(()=>attempt(a.owner.identityId,1,1,kwd.amountMinor,2),'23514');
  await denied(()=>attempt(a.owner.identityId,1,1,kwd.amountMinor+1,3),'23514');
  await denied(()=>attempt(a.owner.identityId,1,1,kwd.amountMinor,3,'assessed'),'23514');
  await denied(()=>attempt(a.owner.identityId,1,2,kwd.amountMinor,3),'23514');
  assert.deepEqual(await ledger(),before);
 });

 const voidOne=command(1,1,'void'),corrected={...kwd,amountMinor:10001};
 await t.test('void requires exact original amount and currency, preserves its history and permits corrected reassessment',async()=>{
  for(const change of [{amountMinor:kwd.amountMinor+1},{currency:'BHD'},{currency:'USD',currencyScale:2}]){
   await owner(first,{...voidOne,...change},409);
  }
  assert.deepEqual(await admin(first,voidOne),receipt(id,1,voidOne));
  assert.deepEqual(await admin(first,voidOne),{...receipt(id,1,voidOne),replayed:true});
  assert.equal((await summary(1,[])).terms[0].assessment.status,'void');
  await owner(first,command(1,2,'void'),409);
  const fix=command(1,2,'assess',corrected);
  assert.deepEqual(await owner(first,fix),receipt(id,1,fix));
  assert.deepEqual(await owner(first,input),{...original,replayed:true});
  await summary(1,[total(corrected)]);
  const history=await admin(first);
  assert.deepEqual(history.events.map(e=>[e.version,e.status,e.amountMinor,e.actorIdentityId]),[
   [3,'assessed',corrected.amountMinor,a.owner.identityId],[2,'void',kwd.amountMinor,b.owner.identityId],
   [1,'assessed',kwd.amountMinor,a.owner.identityId]
  ]);
  assert.deepEqual(await coverage(),untouched);
 });

 await t.test('renewal creates a separate unassessed term, stale commands conflict and simultaneous decisions cannot double count',async()=>{
  await renew(1);
  const before=await coverage();
  const renewed=await summary(2,[total(corrected)]);
  assert.deepEqual(renewed.terms[0],{termVersion:2,planName:fields.name,startsOn:day(1),endsOn:day(1),assessment:null});
  await owner(first,command(1,3,'void',corrected),409);
  await owner(list+'/2',command(1,0,'assess',jpy),409);
  await owner(list+'/2',input,409);
  const attempts=[command(2,0,'assess',jpy),command(2,0,'assess',jpy)];
  const race=await Promise.all([owner(list+'/2',attempts[0],null),admin(list+'/2',attempts[1],null)]);
  assert.deepEqual(race.map(r=>r.status).sort(),[200,409]);
  const i=race.findIndex(r=>r.status===200);
  assert.deepEqual(race[i].body,receipt(id,2,attempts[i]));
  await summary(2,[total(jpy),total(corrected)]);
  assert.deepEqual(await coverage(),before);
 });

 await t.test('all terms contribute exact per-currency totals beyond Number safety and beyond the first page',async()=>{
  await renew(2);
  await admin(list+'/3',command(3,0,'assess',usd));
  await renew(3);
  await owner(list+'/4',command(4,0,'assess',usd));
  for(let version=4;version<26;version++)await renew(version);
  const totals=[total(jpy),total(corrected),total(usd,2n*BigInt(usd.amountMinor))];
  const newest=await summary(26,totals),oldest=await admin(list+'?page=2');
  assert.deepEqual([newest.page,newest.hasMore,newest.terms.length,oldest.page,oldest.hasMore,oldest.terms.length],[1,true,25,2,false,1]);
  assert.deepEqual(oldest.totals,totals);
  assert.deepEqual([...newest.terms,...oldest.terms].map(t=>t.termVersion),Array.from({length:26},(_,i)=>26-i));
  assert.equal(oldest.terms[0].assessment.amountMinor,corrected.amountMinor);
  assert.equal(newest.terms.find(t=>t.termVersion===3).assessment.amountMinor,Number.MAX_SAFE_INTEGER);
  const before=await coverage();
  for(let version=3;version<27;version++)await owner(first,command(26,version,version%2?'void':'assess',corrected));
  const p1=await owner(first),p2=await admin(first+'?page=2');
  assert.deepEqual([p1.hasMore,p1.events.length,p2.hasMore,p2.events.length],[true,25,false,2]);
  assert.deepEqual([...p1.events,...p2.events].map(e=>e.version),Array.from({length:27},(_,i)=>27-i));
  assert.deepEqual(await coverage(),before);
  await summary(26,totals);
  assert.deepEqual(await effects(),baseline);
 });

 const noDues=due(cancelled),oldDues=due(expired),other=due(second);
 await t.test('cancellation before assessment prevents new charges and cancellation rows cannot be assessed',async()=>{
  await staff(entry(cancelled)+'/cancel',cancel(1));
  const listing=await admin(noDues);
  assert.equal(listing.cancelled,true);
  assert.deepEqual(listing.terms.map(t=>t.termVersion),[1]);
  assert.deepEqual(listing.totals,[]);
  await owner(noDues+'/1',command(2,0),409);
  await owner(noDues+'/2',command(2,0),404);
  await owner(noDues+'/2',undefined,404);
 });

 await t.test('inactive people cannot be assessed but prior assessments survive and may be explicitly voided',async()=>{
  const update=(expectedVersion,status)=>owner('/api/crm/parties/'+bea,{expectedVersion,status},200,'PATCH');
  await update(1,'inactive');
  await owner(other+'/1',command(1,0),409);
  await update(2,'active');
  await admin(other+'/1',command(1,0));
  await update(3,'inactive');
  assert.deepEqual((await owner(other)).totals,[total(kwd)]);
  await owner(other+'/1',command(1,1,'void'));
  assert.deepEqual((await owner(other)).totals,[]);
  await owner(other+'/1',command(1,2),409);
  assert.equal((await staff(entry(second))).enrollment.access,false);
 });

 const held=command(26,1,'void',jpy);
 await t.test('expired and retired plan terms retain history, cancellation never infers a refund or waiver',async()=>{
  await admin(oldDues+'/1',command(1,0));
  await owner(plans+'/'+planId,plan(1,{active:false}));
  await owner(oldDues+'/1',command(1,1,'void'));
  assert.deepEqual((await admin(oldDues)).totals,[]);
  assert.equal((await staff(entry(expired))).enrollment.status,'lapsed');
  const before=(await ledger()).dues;
  await staff(path+'/cancel',cancel(26));
  assert.deepEqual((await ledger()).dues,before);
  const totals=[total(jpy),total(corrected),total(usd,2n*BigInt(usd.amountMinor))];
  await summary(27,totals,true);
  const cancelledCoverage=await coverage();
  assert.equal(cancelledCoverage.staff.enrollment.access,false);
  assert.deepEqual(cancelledCoverage.member.enrollments,[]);
  await owner(list+'/2',held,409);
  await owner(list+'/5',command(27,0),409);
  await owner(list+'/27',undefined,404);
  const clear=command(27,1,'void',jpy);
  assert.deepEqual(await owner(list+'/2',clear),receipt(id,2,clear));
  await summary(27,totals.slice(1),true);
  await owner(list+'/2',command(27,2,'assess',jpy),409);
  assert.deepEqual(await owner(first,input),{...original,replayed:true});
  assert.deepEqual(await coverage(),cancelledCoverage);
 });

 await t.test('one minimal receipt and audit per change with no disclosure to staff or effect on gifts, login or collection',async()=>{
  const data=await ledger();
  assert.equal(data.dues.length,35);
  assert.equal(data.requests.length,data.dues.length);
  assert.equal(data.audit.length,data.dues.length);
  for(const row of data.dues){
   const request=data.requests.find(r=>r.request_id===row.request_id);
   assert.equal(request.actor_identity_id,row.actor_identity_id);
   assert.deepEqual(request.result,{requestId:row.request_id,enrollmentId:row.enrollment_id,termVersion:row.term_version,
    version:row.version,status:row.status,replayed:false});
   const audit=data.audit.find(r=>r.transaction_key===row.request_id);
   assert.deepEqual(audit,{actor_identity_id:row.actor_identity_id,transaction_key:row.request_id,
    target_type:'membership_enrollment',target_id:row.enrollment_id,
    action:row.status==='assessed'?'membership.dues_assessed':'membership.dues_voided',
    details:{termVersion:row.term_version,version:row.version,enrollmentVersion:row.enrollment_version}});
  }
  const publicViews=JSON.stringify([await staff(path),await staff(enrollments),await helper(portal),data.requests,data.audit]);
  for(const secret of ['amountMinor','currencyScale','assessedMinor',privateReason,'KWD','JPY','USD']){
   assert.equal(publicViews.includes(secret),false);
  }
  assert.deepEqual(await effects(),baseline);
 });

 await t.test('read-only suspension retains private review but prevents fresh writes and retries',async()=>{
  const modules=createModuleService({tenantPool}),current=(await modules.list(tenantId)).find(m=>m.code==='membership');
  const before=await ledger(),history=await owner(first),listing=await admin(list);
  await modules.suspend({tenantId,code:'membership',expectedVersion:current.version,reason:'Synthetic suspension'});
  const suspended={status:403,body:{error:'Capability is unavailable for this action.',code:'MODULE_UNAVAILABLE',module:'membership',state:'suspended'}};
  await owner(first,input,suspended);
  await admin(first,command(27,27,'void',corrected),suspended);
  assert.deepEqual(await admin(first),history);
  assert.deepEqual(await owner(list),listing);
  assert.deepEqual(await ledger(),before);
 });
});
