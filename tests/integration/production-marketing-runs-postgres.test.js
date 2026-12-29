import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createMarketingRunService} from '../../server/production/marketingRuns.js';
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

const audiences='/api/marketing/audiences',templates='/api/marketing/templates';
const command=(expectedVersion=0)=>({requestId:randomUUID(),expectedVersion});
const all={name:'Whole directory',partyType:'all',tag:null,list:null};
const content={name:'Spring newsletter',subject:'Local preview only',body:'Private draft line one.\n\nLine two for review.'};
const preview=(id,version=1,page=1)=>audiences+'/'+id+'/preview?version='+version+'&page='+page;
const campaigns='/api/marketing/campaigns';
const endpoint=id=>campaigns+'/'+id+'/test-run';
const status=(id,version=2)=>endpoint(id)+'?version='+version;
const runBody=({version,sourceDigest})=>({...command(version),sourceDigest});
const iso=value=>new Date(value).toISOString();
const denied=(operation,code='42501')=>assert.rejects(operation,error=>error.detail?.pgCode===code);

async function fixture(t,marketingTestOnly){
 const options={includeMarketing:true,includeStaff:true,includeHelper:true};
 if(marketingTestOnly)options.marketingTestOnly=true;
 const harness=await createProductionHarness(root,cleanup=>t.after(cleanup),options);
 const {origin,accounts,tenantPool,grantMembership,database,marketingProvider:provider,marketingReceipts:envelopes}=harness;
 const {desktop:a,mobile:b}=accounts,{tenantId}=a;
 const [owner,staff,viewer,helper,foreign]=await Promise.all([a.owner,a.staff,a.viewer,a.helper,b.owner].map(user=>login(t,origin,user)));
 const rows=async(sql,...params)=>(await tenantPool.withTenantSession(tenantId,db=>db.query(sql,[tenantId,...params]))).rows;
 const local=localDatabaseUrl();local.pathname='/'+database;
 const db=createPostgresPool({connectionString:local.toString(),max:1,acquireAttempts:1});
 t.after(()=>db.end());
 const privileged=(sql,...args)=>db.withAdminSession(session=>session.query(sql,args));
 const effects=()=>rows(`SELECT
  (SELECT count(*) FROM wimblo_platform.durable_jobs WHERE tenant_id=$1) AS jobs,
  (SELECT count(*) FROM crm_notices WHERE tenant_id=$1) AS notices,
  (SELECT count(*) FROM crm_tasks WHERE tenant_id=$1) AS tasks,
  (SELECT count(*) FROM fundraising_gifts WHERE tenant_id=$1) AS gifts`);
 const ledger=async()=>({
  runs:await rows('SELECT * FROM marketing_test_runs WHERE tenant_id=$1 ORDER BY run_id'),
  events:await rows('SELECT * FROM marketing_test_events WHERE tenant_id=$1 ORDER BY event_id'),
  requests:await rows("SELECT * FROM marketing_requests WHERE tenant_id=$1 AND result ? 'runId' ORDER BY request_id"),
  audit:await rows(`SELECT transaction_key,actor_identity_id,action,target_type,target_id,details FROM wimblo_platform.sensitive_audit
   WHERE tenant_id=$1 AND action='marketing.test_run_recorded' ORDER BY audit_id`)
 });
 const permission=(contactId,action,expectedVersion)=>owner('/api/marketing/contacts/'+contactId+'/decisions',
  {...command(expectedVersion),action,partyVersion:1,contactVersion:1,reason:'Local synthetic evidence'});
 const people=[];
 for(const name of ['Ada','Bea','Cal']){
  const {party:{partyId}}=await owner('/api/crm/people',{firstName:name,lastName:'Local',displayName:name+' Local'},201);
  const {contact:{contactId}}=await owner('/api/crm/parties/'+partyId+'/contacts',
   {type:'email',value:name.toLowerCase()+'@example.invalid',isPrimary:true},201);
  await permission(contactId,'grant',0);
  people.push({partyId,contactId});
 }
 const {audienceId}=await owner(audiences,{...command(),...all});
 const {templateId}=await owner(templates,{...command(),...content});
 await owner(templates+'/'+templateId+'/approve',command(1));
 const definitions={audienceId,audienceVersion:1,templateId,templateVersion:2};
 const prepare=async(name,fields=definitions)=>{
  const {campaignId}=await owner(campaigns,{...command(),name,...fields});
  const {sourceDigest,eligibleCount}=await staff(preview(fields.audienceId,fields.audienceVersion));
  return owner(campaigns+'/'+campaignId+'/approve',{...command(1),sourceDigest,eligibleCount});
 };
 const raw=(actor,approval,includeReceipt=false)=>tenantPool.withTransaction(tenantId,async tx=>{
  const requestId=randomUUID(),runId=randomUUID();
  await tx.query("SELECT public.wimblo_crm_write_gate(),set_config('wimblo.actor_identity_id',$1,true)",[actor]);
  await tx.query(`INSERT INTO marketing_test_runs
   (tenant_id,run_id,campaign_id,campaign_version,simulated_count,source_digest,actor_identity_id,request_id,at)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,now())`,
   [tenantId,runId,approval.campaignId,approval.version,approval.recipientCount,approval.sourceDigest,actor,requestId]);
  if(includeReceipt){
   const receipt={requestId,campaignId:approval.campaignId,version:approval.version,runId,simulatedCount:approval.recipientCount,sent:0,replayed:false};
   await tx.query(`INSERT INTO marketing_requests (tenant_id,request_id,actor_identity_id,request_sha256,result,at)
    VALUES($1,$2,$3,$4,$5::jsonb,now())`,[tenantId,requestId,actor,'0'.repeat(64),JSON.stringify(receipt)]);
  }
  await tx.query('SET CONSTRAINTS ALL IMMEDIATE');
  assert.fail('A run without a valid matching proof and receipt must fail');
 });
 const baseline=await effects();
 const approval=await prepare('Local test campaign');
 assert.equal(approval.recipientCount,3);
 return {tenantId,tenantPool,grantMembership,a,b,owner,staff,viewer,helper,foreign,provider,envelopes,privileged,ledger,rows,effects,
  approval,people,permission,prepare,definitions,baseline,raw};
}

test('Default production mode refuses every attempt to simulate or send an approved campaign',async t=>{
 const {owner,staff,ledger,approval,envelopes,effects,baseline}=await fixture(t,false);
 const {campaignId}=approval;
 const before={mode:'disabled',sent:0,current:true,eligible:true,run:null};
 assert.deepEqual(await owner(status(campaignId)),before);
 await owner(endpoint(campaignId),runBody(approval),{status:409,body:{error:'Not available yet: no email provider is connected.',code:'CONFLICT_REFUSED'}});
 await staff(endpoint(campaignId),runBody(approval),403);
 await owner(endpoint(campaignId),{...runBody(approval),mode:'test_only'},400);
 assert.deepEqual(await staff(status(campaignId)),before);
 assert.deepEqual(await ledger(),{runs:[],events:[],requests:[],audit:[]});
 assert.deepEqual(envelopes,[]);
 assert.deepEqual(await effects(),baseline);
});

test('In-process simulations bind a current campaign to one verified event, with no outbound activity',async t=>{
 const {tenantId,tenantPool,grantMembership,a,b,owner,staff,viewer,helper,foreign,provider,envelopes,privileged,ledger,rows,
  effects,approval,people,permission,prepare,definitions,baseline,raw}=await fixture(t,true);
 const {campaignId}=approval,url=endpoint(campaignId),view=status(campaignId),input=runBody(approval);
 const initial={mode:'test_only',sent:0,current:true,eligible:true,run:null};
 const service=createMarketingRunService({tenantPool,provider});
 const ingest=envelope=>service.ingest(envelope);
 const refused=envelope=>assert.rejects(async()=>ingest(envelope));
 const unchanged=async(before,length)=>{
  assert.deepEqual(await ledger(),before);
  assert.equal(envelopes.length,length);
  assert.deepEqual(await effects(),baseline);
 };

 await t.test('only authorized administrators can act, and no client may supply delivery facts or credentials',async()=>{
  const before=await ledger();
  assert.deepEqual(await staff(view),initial);
  for(const actor of [viewer,helper])await actor(view,undefined,403);
  for(const actor of [viewer,helper,staff])await actor(url,input,403);
  await foreign(view,undefined,404);
  await foreign(url,input,404);
  await owner(url,input,403,'POST',{'X-CSRF-Token':'invalid'});
  await owner(url,undefined,400);
  await owner(view,input,400);
  await owner(status(campaignId,1),undefined,409);
  await owner(url,{...input,expectedVersion:1},409);
  await owner(url,{...input,sourceDigest:'0'.repeat(64)},409);
  for(const extra of [{sourceDigest:'short'},{recipientCount:3},{recipients:['local@example.invalid']},{provider:'test_only'},
   {sent:0},{runId:randomUUID()},{mode:'disabled'},{signature:'x'}])await owner(url,{...input,...extra},400);
  await denied(()=>raw(a.staff.identityId,approval));
  // The FK rejects a missing request. A matched receipt must still fail without the signed event.
  await denied(()=>raw(a.owner.identityId,approval),'23503');
  await denied(()=>raw(a.owner.identityId,approval,true),'23514');
  await unchanged(before,0);
 });
 const {membershipId}=await grantMembership({tenantId,identityId:b.owner.identityId,role:'admin'});
 await foreign('/api/auth/tenant',{membershipId});
 const admin=foreign;
 const consent=()=>rows('SELECT * FROM marketing_contact_events WHERE tenant_id=$1 ORDER BY contact_id,version');
 const initialConsent=await consent();
 let orphan;
 await t.test('audit failure discards the run, receipt and event, and its signed proof cannot create a missing run',async()=>{
  const before=await ledger();
  try{
   await privileged(`CREATE FUNCTION fail_run_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.action='marketing.test_run_recorded' THEN RAISE EXCEPTION 'Synthetic audit outage'; END IF; RETURN NEW; END $$`);
   await privileged('CREATE TRIGGER fail_run_audit BEFORE INSERT ON wimblo_platform.sensitive_audit FOR EACH ROW EXECUTE FUNCTION fail_run_audit()');
   const failure=await admin(url,input,null);
   assert.ok([500,503].includes(failure.status),JSON.stringify(failure));
   assert.equal(envelopes.length,1);
   [orphan]=envelopes;
   assert.equal(provider.verify(orphan).campaignId,campaignId);
   await refused(orphan);
   assert.deepEqual(await staff(view),initial);
   await unchanged(before,1);
  }finally{
   await privileged('DROP TRIGGER IF EXISTS fail_run_audit ON wimblo_platform.sensitive_audit');
   await privileged('DROP FUNCTION IF EXISTS fail_run_audit()');
  }
 });

 const attempts=await Promise.all([admin(url,input),admin(url,input)]);
 const runId=attempts[0].runId;
 const expected={requestId:input.requestId,campaignId,version:2,runId,simulatedCount:3,sent:0};
 const envelope=envelopes[1];
 await t.test('racing identical commands simulate once and the exact retry returns the original zero-sent receipt',async()=>{
  assert.deepEqual(attempts.slice().sort((a,b)=>Number(a.replayed)-Number(b.replayed)),
   [{...expected,replayed:false},{...expected,replayed:true}]);
  assert.deepEqual(await admin(url,input),{...expected,replayed:true});
  await owner(url,input,409);
  await admin(url,{...input,sourceDigest:'f'.repeat(64)},409);
  await admin(url,runBody(approval),409);
  await owner(url,runBody(approval),409);
  const data=await ledger();
  for(const items of Object.values(data))assert.equal(items.length,1);
  assert.deepEqual(data.requests[0].result,{...expected,replayed:false});
  const [run]=data.runs,[event]=data.events;
  assert.deepEqual([run.run_id,run.actor_identity_id,run.source_digest],[runId,b.owner.identityId,approval.sourceDigest]);
  assert.deepEqual(data.audit,[{transaction_key:input.requestId,actor_identity_id:b.owner.identityId,
   target_type:'marketing_campaign',target_id:campaignId,action:'marketing.test_run_recorded',details:{version:2,runId,simulatedCount:3,sent:0}}]);
  assert.deepEqual(await staff(view),{...initial,run:{runId,version:2,simulatedCount:3,at:iso(run.at),
   events:[{eventId:event.event_id,kind:'simulation_completed',at:iso(event.at)}]}});
  assert.deepEqual(await consent(),initialConsent);
  await unchanged(data,2);
 });

 await t.test('private signed proof includes only opaque identifiers, count, event and time, with exact replay only',async()=>{
  const before=await ledger(),[event]=before.events;
  const facts=provider.verify(envelope);
  assert.deepEqual(facts,{tenantId,campaignId,version:2,runId,simulatedCount:3,eventId:event.event_id,
   kind:'simulation_completed',at:iso(event.at)});
  assert.deepEqual(JSON.parse(envelope.payload),facts);
  assert.match(envelope.signature,/^[0-9a-f]{64}$/);
  assert.equal(event.payload_sha256,createHash('sha256').update(envelope.payload).digest('hex'));
  assert.deepEqual(await ingest(envelope),{eventId:facts.eventId,runId,replayed:true});
  await refused({payload:envelope.payload});
  await refused({...envelope,signature:'0'.repeat(64)});
  await refused({...envelope,payload:JSON.stringify({...facts,simulatedCount:4})});
  await refused({...envelope,payload:JSON.stringify({...facts,tenantId:b.tenantId})});
  await refused(orphan);
  const differentEvent=provider.simulate({tenantId,campaignId,version:2,runId,simulatedCount:3});
  assert.notEqual(provider.verify(differentEvent).eventId,facts.eventId);
  await refused(differentEvent);
  const unrecognized=provider.simulate({tenantId,campaignId,version:2,runId:randomUUID(),simulatedCount:3});
  await refused(unrecognized);
  assert.deepEqual(await ledger(),before);
  const evidence=JSON.stringify([before,await staff(view)]);
  for(const secret of [envelope.payload,envelope.signature,'@example.invalid','Local synthetic evidence',people[0].partyId,
   people[0].contactId,content.subject,content.body.split('\n')[0]])assert.equal(evidence.includes(secret),false);
 });

 await t.test('tenant SQL cannot see other tenants or rewrite proof history, and a stale session cannot replay a command',async()=>{
  const before=await ledger(),length=envelopes.length;
  for(const table of ['marketing_test_runs','marketing_test_events']){
   const hidden=await tenantPool.withTenantSession(b.tenantId,db=>db.query('SELECT run_id FROM '+table));
   assert.deepEqual(hidden.rows,[]);
   await denied(()=>rows('DELETE FROM '+table+' WHERE tenant_id=$1'));
   await denied(()=>rows('UPDATE '+table+' SET run_id=run_id WHERE tenant_id=$1'));
  }
  const {rows:[original]}=await privileged(`SELECT recent_authenticated_at::text AS stamp FROM wimblo_platform.opaque_sessions
   WHERE tenant_id=$1 AND identity_id=$2 AND revoked_at IS NULL`,tenantId,b.owner.identityId);
  const set=at=>privileged(`UPDATE wimblo_platform.opaque_sessions SET recent_authenticated_at=$3::timestamptz
   WHERE tenant_id=$1 AND identity_id=$2 AND revoked_at IS NULL`,tenantId,b.owner.identityId,at);
  await set(new Date(Date.now()-3600000).toISOString());
  try{await admin(view,undefined,signInAgain);await admin(url,input,signInAgain);}finally{await set(original.stamp);}
  await unchanged(before,length);
 });

 await t.test('different request keys compete for the same approved revision, never producing two runs',async()=>{
  const next=await prepare('Race fixture'),path=endpoint(next.campaignId);
  const length=envelopes.length;
  await admin(path,input,409);
  const attempts=[runBody(next),runBody(next)];
  const race=await Promise.all([owner(path,attempts[0],null),admin(path,attempts[1],null)]);
  assert.deepEqual(race.map(r=>r.status).sort(),[200,409]);
  const i=race.findIndex(r=>r.status===200),winner=race[i].body;
  assert.deepEqual(winner,{requestId:attempts[i].requestId,campaignId:next.campaignId,version:2,runId:winner.runId,
   simulatedCount:3,sent:0,replayed:false});
  assert.deepEqual(await [owner,admin][i](path,attempts[i]),{...winner,replayed:true});
  assert.equal(envelopes.length,length+1);
  const data=await ledger();
  for(const items of Object.values(data))assert.equal(items.length,2);
  assert.deepEqual(await consent(),initialConsent);
  assert.deepEqual(await effects(),baseline);
 });

 const stale=async(approved,current=true)=>{
  const path=endpoint(approved.campaignId),prior=await ledger(),length=envelopes.length;
  assert.deepEqual(await staff(status(approved.campaignId)),{...initial,current,eligible:false});
  await owner(path,runBody(approved),409);
  await unchanged(prior,length);
 };
 await t.test('superseding a campaign disallows the previous approved revision',async()=>{
  const superseded=await prepare('Previous version');
  await owner(campaigns+'/'+superseded.campaignId,{...command(2),...definitions,name:'Newer draft'});
  await stale(superseded,false);
 });

 await t.test('withdrawal, suppression, release and later re-grant never authorize an old snapshot',async()=>{
  const pending=await prepare('Before withdrawal');
  const previous=await staff(view);
  await permission(people[0].contactId,'withdraw',1);
  await stale(pending);
  const before=await ledger(),length=envelopes.length;
  assert.deepEqual(await staff(view),{...previous,eligible:false});
  assert.deepEqual(await admin(url,input),{...expected,replayed:true});
  assert.deepEqual(await ingest(envelope),{eventId:before.events.find(e=>e.run_id===runId).event_id,runId,replayed:true});
  await denied(()=>raw(a.owner.identityId,pending),'23514');
  await unchanged(before,length);
  await permission(people[0].contactId,'grant',2);
  await stale(pending);
  const suppressed=await prepare('Before suppression');
  await permission(people[1].contactId,'suppress',1);
  await stale(suppressed);
  await permission(people[1].contactId,'release',2);
  await stale(suppressed);
  await permission(people[1].contactId,'grant',3);
  await stale(suppressed);
 });

 await t.test('address changes and equal-count edits to audience or template must be reviewed again',async()=>{
  const edited=await prepare('Before address change');
  await rows(`UPDATE contact_points SET normalized_value='changed@example.invalid',display_value='changed@example.invalid',
   version=version+1 WHERE tenant_id=$1 AND contact_id=$2`,people[2].contactId);
  await stale(edited);
  const oldTemplate=await prepare('Before template changes');
  await owner(templates+'/'+definitions.templateId,{...command(2),...content,body:'Private revised text'});
  await stale(oldTemplate);
  await owner(templates+'/'+definitions.templateId+'/approve',command(3));
  await stale(oldTemplate);
  const latest={...definitions,templateVersion:4};
  const oldAudience=await prepare('Before audience changes',latest);
  await owner(audiences+'/'+definitions.audienceId,{...command(1),...all,name:'Revised directory'});
  await stale(oldAudience);
  const next=await prepare('After fresh review',{...latest,audienceVersion:2});
  assert.deepEqual(await staff(status(next.campaignId)),initial);
  const before=await consent();
  const completed=await owner(endpoint(next.campaignId),runBody(next));
  assert.equal(completed.simulatedCount,2);
  assert.equal(completed.sent,0);
  assert.deepEqual(await consent(),before);
  assert.deepEqual(await effects(),baseline);
 });

 await t.test('suspension preserves historical evidence and bars fresh simulations and exact command replay',async()=>{
  const modules=createModuleService({tenantPool}),module=(await modules.list(tenantId)).find(m=>m.code==='marketing');
  const before=await ledger(),length=envelopes.length,history=await staff(view);
  await modules.suspend({tenantId,code:'marketing',expectedVersion:module.version,reason:'Synthetic suspension'});
  const suspended={status:403,body:{error:'Capability is unavailable for this action.',code:'MODULE_UNAVAILABLE',module:'marketing',state:'suspended'}};
  await admin(url,input,suspended);
  await owner(url,runBody(approval),suspended);
  assert.deepEqual(await staff(view),history);
  await unchanged(before,length);
 });
});
