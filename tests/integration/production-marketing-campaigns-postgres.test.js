import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {recordChecksum} from '../../server/persistence/contract.js';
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

const audiences='/api/marketing/audiences',templates='/api/marketing/templates';
const command=(expectedVersion=0)=>({requestId:randomUUID(),expectedVersion});
const all={name:'Whole directory',partyType:'all',tag:null,list:null};
const content={name:'Spring newsletter',subject:'Local preview only',body:'Private draft line one.\n\nLine two for review.'};
const preview=(id,version=1,page=1)=>audiences+'/'+id+'/preview?version='+version+'&page='+page;
const counts=(result,matched,eligible)=>{
 assert.deepEqual([result.matchedCount,result.eligibleCount,result.excludedCount],[matched,eligible,matched-eligible]);
 assert.match(result.sourceDigest,/^[a-f0-9]{64}$/);
};
const exactlyOnce=(results,expected)=>{
 assert.deepEqual(results.find(r=>!r.replayed),{...expected,replayed:false});
 assert.deepEqual(results.find(r=>r.replayed),{...expected,replayed:true});
};

// Set-based synthetic CRM fixture in the isolated tenant. Each current grant
// goes through the real decision and receipt constraints, including the actor.
async function seed(tenantPool,tenantId,actor){
 const people=Array.from({length:502},()=>randomUUID()).sort().map((partyId,i)=>({
  partyId,contactId:randomUUID(),partyName:'Local person '+(i+1),email:'local-'+(i+1)+'@example.invalid',
  partyVersion:1,contactVersion:1,consentVersion:1
 }));
 // Historical CRM names can contain controls. Both preview and SQL approval
 // must hash the same escaped JSON, including the vertical tab.
 people[0].partyName='Local person\tFirst\nSecond\u000bThird';
 const source=people.map(({partyId,contactId,partyName,email})=>{
  const body={...command(),contactVersion:1,partyVersion:1,action:'grant',reason:'Local synthetic fixture'};
  return {party_id:partyId,contact_id:contactId,name:partyName,email,request_id:body.requestId,
   checksum:recordChecksum({operation:'marketing-contact-decision',contactId,body})};
 });
 await tenantPool.withTransaction(tenantId,async db=>{
  await db.query("SELECT public.wimblo_crm_write_gate(),set_config('wimblo.actor_identity_id',$1,true)",[actor]);
  const items='jsonb_to_recordset($2::jsonb) AS x(party_id uuid,contact_id uuid,name text,email text,request_id uuid,checksum text)';
  const insert=async(sql,actorBound=false)=>{
   const result=await db.query(sql+' FROM '+items,[tenantId,JSON.stringify(source),...(actorBound?[actor]:[])]);
   assert.equal(result.rowCount,people.length);
  };
  await insert("INSERT INTO parties(tenant_id,party_id,party_type,display_name) SELECT $1,party_id,'person',name");
  await insert("INSERT INTO people(tenant_id,party_id,first_name,last_name) SELECT $1,party_id,'Local','Person'");
  await insert(`INSERT INTO contact_points(tenant_id,contact_id,party_id,type,normalized_value,display_value,is_primary)
   SELECT $1,contact_id,party_id,'email',email,email,true`);
  await insert(`INSERT INTO marketing_contact_events(tenant_id,contact_id,party_id,version,contact_version,party_version,
   action,consent,suppressed,reason,actor_identity_id,request_id)
   SELECT $1,contact_id,party_id,1,1,1,'grant','granted',false,'Local synthetic fixture',$3,request_id`,true);
  await insert(`INSERT INTO marketing_requests(tenant_id,request_id,actor_identity_id,request_sha256,result)
   SELECT $1,request_id,$3,checksum,jsonb_build_object('requestId',request_id,'contactId',contact_id,'version',1,
    'action','grant','replayed',false)`,true);
 });
 return people;
}

const campaigns='/api/marketing/campaigns';
const item=id=>campaigns+'/'+id;
const detail=(id,version,page=1)=>item(id)+'?version='+version+'&page='+page;
const review=(version,{sourceDigest,eligibleCount})=>({...command(version),sourceDigest,eligibleCount});
const receipt=(campaignId,{requestId,expectedVersion,sourceDigest,eligibleCount})=>({
 campaignId,requestId,version:expectedVersion+1,status:sourceDigest?'approved':'draft',
 recipientCount:eligibleCount??null,sourceDigest:sourceDigest??null,replayed:false
});

test('Internal campaign drafts and frozen approval snapshots through authenticated HTTPS and PostgreSQL',async t=>{
 const {origin,accounts,tenantPool,grantMembership,database}=await createProductionHarness(root,cleanup=>t.after(cleanup),
  {includeMarketing:true,includeStaff:true,includeHelper:true});
 const {desktop:a,mobile:b}=accounts,{tenantId}=a;
 const [owner,staff,viewer,helper,foreign]=await Promise.all([a.owner,a.staff,a.viewer,a.helper,b.owner].map(user=>login(t,origin,user)));
 const rows=async(sql,...params)=>(await tenantPool.withTenantSession(tenantId,db=>db.query(sql,[tenantId,...params]))).rows;
 const local=localDatabaseUrl();local.pathname='/'+database;
 const fixture=createPostgresPool({connectionString:local.toString(),max:1,acquireAttempts:1});
 t.after(()=>fixture.end());
 const privileged=(sql,...args)=>fixture.withAdminSession(db=>db.query(sql,args));
 const ledger=async()=>({
  campaigns:await rows('SELECT * FROM marketing_campaigns WHERE tenant_id=$1 ORDER BY campaign_id,version'),
  recipients:await rows('SELECT * FROM marketing_recipients WHERE tenant_id=$1 ORDER BY campaign_id,campaign_version,position'),
  requests:await rows("SELECT * FROM marketing_requests WHERE tenant_id=$1 AND result ? 'campaignId' ORDER BY request_id"),
  audit:await rows(`SELECT transaction_key,actor_identity_id,action,target_type,target_id,details FROM wimblo_platform.sensitive_audit
   WHERE tenant_id=$1 AND target_type='marketing_campaign' ORDER BY audit_id`)
 });
 const effects=()=>rows(`SELECT
  (SELECT count(*) FROM wimblo_platform.durable_jobs WHERE tenant_id=$1) AS jobs,
  (SELECT count(*) FROM crm_notices WHERE tenant_id=$1) AS notices,
  (SELECT count(*) FROM crm_tasks WHERE tenant_id=$1) AS tasks`);
 // Plan from statistics taken before the 502 people exist, as a busy server does between analyses.
 for(const table of ['parties','people','contact_points','crm_party_merges','marketing_contact_events','marketing_recipients']){
  await privileged('ALTER TABLE public.'+table+' SET (autovacuum_enabled=false)');
  await privileged('ANALYZE public.'+table);
 }
 const people=await seed(tenantPool,tenantId,a.owner.identityId);
 const baseline=await effects();
 const {audienceId}=await owner(audiences,{...command(),...all});
 const {templateId}=await owner(templates,{...command(),...content});
 const sources={name:'Local campaign',audienceId,audienceVersion:1,templateId,templateVersion:2};
 const input={...command(),...sources};
 const live=version=>staff(preview(audienceId,version));
 const permission=(person,action,expectedVersion)=>owner('/api/marketing/contacts/'+person.contactId+'/decisions',
  {...command(expectedVersion),action,partyVersion:person.partyVersion,contactVersion:person.contactVersion,reason:'Local synthetic evidence'});
 const template={subject:content.subject,body:content.body};
 await t.test('only current approved material and current audiences are admitted, with no delivery or client recipient fields',async()=>{
  assert.deepEqual(await staff(campaigns),{campaigns:[],page:1,hasMore:false});
  for(const actor of [viewer,helper])await actor(campaigns,undefined,403);
  for(const actor of [staff,viewer,helper])await actor(campaigns,input,403);
  await owner(campaigns,input,403,'POST',{'X-CSRF-Token':'invalid'});
  for(const extra of [{subject:'Injected'},{body:'Injected'},{name:''},{name:'x'.repeat(121)},{expectedVersion:1},
   {recipients:[people[0]]},{send:true},{status:'sent'},{recipientCount:1}]){
   await owner(campaigns,{...input,...extra},400);
  }
  await owner(campaigns,{...input,templateVersion:1},409);
  await owner(templates+'/'+templateId+'/approve',command(1));
  await owner(campaigns,{...input,templateVersion:1},409);
  await owner(campaigns,{...input,audienceVersion:2},409);
  await owner(campaigns,{...input,templateId:randomUUID()},404);
  await owner(campaigns,{...input,audienceId:randomUUID()},404);
  await foreign(campaigns,input,404);
  assert.deepEqual(await ledger(),{campaigns:[],recipients:[],requests:[],audit:[]});
 });

 const pair=await Promise.all([owner(campaigns,input),owner(campaigns,input)]);
 const {campaignId}=pair[0],path=item(campaignId),approve=path+'/approve';
 const draft={campaignId,version:1,...sources,audienceName:all.name,templateName:content.name,status:'draft',recipientCount:null,sourceDigest:null};
 const draftView={campaign:draft,template,recipients:[],page:1,hasMore:false,current:true};
 const original=await live(1),first=review(1,original);
 await t.test('draft writes and reads are isolated by actor, campaign, revision and tenant',async()=>{
  exactlyOnce(pair,receipt(campaignId,input));
  assert.deepEqual(await staff(detail(campaignId,1)),draftView);
  assert.deepEqual(await staff(campaigns),{campaigns:[draft],page:1,hasMore:false});
  counts(original,502,502);
  assert.equal(original.recipients[0].partyName,'Local person\tFirst\nSecond\u000bThird');
  await staff(path,undefined,400);
  await owner(detail(campaignId,2),undefined,404);
  await viewer(detail(campaignId,1),undefined,403);
  await owner(path,{...command(1),...sources},409);
  await staff(path,{...command(1),...sources,name:'Changed'},403);
  await owner(campaigns,{...input,name:'Changed'},409);
  assert.deepEqual((await foreign(campaigns)).campaigns,[]);
  await foreign(detail(campaignId,1),undefined,404);
  await foreign(approve,first,404);
  for(const actor of [viewer,helper,staff])await actor(approve,first,403);
  await owner(approve,first,403,'POST',{'X-CSRF-Token':'invalid'});
  for(const fields of [{recipients:original.recipients},{subject:'Injected'},{sourceDigest:'not-a-digest'},{eligibleCount:0},{sent:true}]){
   await owner(approve,{...first,...fields},400);
  }
  await owner(approve,{...first,sourceDigest:'0'.repeat(64)},409);
  await owner(approve,{...first,eligibleCount:501},409);
  await owner(approve,{...first,expectedVersion:2},409);
  assert.deepEqual((await ledger()).recipients,[]);
 });
 const {membershipId}=await grantMembership({tenantId,identityId:b.owner.identityId,role:'admin'});
 await foreign('/api/auth/tenant',{membershipId});
 const admin=foreign;
 await admin(campaigns,input,409);

 const denied=(op,code='42501')=>assert.rejects(op,error=>error.detail?.pgCode===code);
 const rawApproval=(actor,entries)=>tenantPool.withTransaction(tenantId,async db=>{
  const attempt=review(1,original),result=receipt(campaignId,attempt);
  await db.query("SELECT public.wimblo_crm_write_gate(),set_config('wimblo.actor_identity_id',$1,true)",[actor]);
  await db.query(`INSERT INTO marketing_campaigns
   (tenant_id,campaign_id,version,name,audience_id,audience_version,template_id,template_version,status,recipient_count,
    source_digest,actor_identity_id,request_id,at)
   VALUES($1,$2,2,$3,$4,1,$5,2,'approved',$6,$7,$8,$9,now())`,
   [tenantId,campaignId,sources.name,audienceId,templateId,result.recipientCount,result.sourceDigest,actor,attempt.requestId]);
  await db.query(`INSERT INTO marketing_recipients
   (tenant_id,campaign_id,campaign_version,position,party_id,party_name,party_version,contact_id,email,contact_version,consent_version)
   SELECT $1,$2,2,seq,(r->>'partyId')::uuid,r->>'partyName',(r->>'partyVersion')::int,
    (r->>'contactId')::uuid,r->>'email',(r->>'contactVersion')::int,(r->>'consentVersion')::int
   FROM jsonb_array_elements($3::jsonb) WITH ORDINALITY AS data(r,seq)`,[tenantId,campaignId,JSON.stringify(entries)]);
  await db.query(`INSERT INTO marketing_requests(tenant_id,request_id,actor_identity_id,request_sha256,result,at)
   VALUES($1,$2,$3,$4,$5::jsonb,now())`,[tenantId,attempt.requestId,actor,recordChecksum(attempt),JSON.stringify(result)]);
  await db.query('SET CONSTRAINTS ALL IMMEDIATE');
  assert.fail('Invalid campaign approval was accepted');
 });
 await t.test('tenant SQL rejects unauthorized approvals, missing recipients and a forged address past the first 500',async()=>{
  const before=await ledger();
  await denied(()=>rawApproval(a.staff.identityId,people));
  await denied(()=>rawApproval(a.owner.identityId,people.slice(0,501)),'23514');
  const forged=people.map((p,i)=>i===500?{...p,email:'forged@example.invalid'}:p);
  await denied(()=>rawApproval(a.owner.identityId,forged),'23514');
  assert.deepEqual(await ledger(),before);
 });

 await t.test('changing a CRM name, withdrawing or suppressing beyond the visible page invalidates a prior review',async()=>{
  const before=await ledger();
  const renamed='Zoë "Local" '+String.fromCharCode(92)+' Équipe';
  const person=people[501];
  await owner('/api/crm/parties/'+person.partyId,{displayName:renamed,expectedVersion:1},200,'PATCH');
  Object.assign(person,{partyName:renamed,partyVersion:2});
  const changed=await live(1);
  counts(changed,502,502);
  assert.deepEqual(changed.recipients,original.recipients);
  assert.notEqual(changed.sourceDigest,original.sourceDigest);
  await owner(approve,first,409);
  await permission(people[500],'withdraw',1);
  await owner(approve,review(1,changed),409);
  const withdrawn=await live(1);
  counts(withdrawn,502,501);
  await permission(people[500],'grant',2);
  await permission(people[499],'suppress',1);
  const suppressed=await live(1);
  counts(suppressed,502,501);
  assert.notEqual(suppressed.sourceDigest,withdrawn.sourceDigest);
  await admin(approve,review(1,withdrawn),409);
  await permission(people[499],'release',2);
  await permission(people[499],'grant',3);
  people[500].consentVersion=3;
  people[499].consentVersion=4;
  await owner(approve,review(1,suppressed),409);
  await owner(approve,review(1,changed),409);
  assert.deepEqual(await ledger(),before);
 });

 const checked=await live(1),approval=review(1,checked);
 const approved={...draft,version:2,status:'approved',recipientCount:502,sourceDigest:checked.sourceDigest};
 await t.test('failed approval audit rolls back the whole campaign revision, recipients and idempotency key',async()=>{
  const before=await ledger();
  try{
   await privileged(`CREATE FUNCTION fail_campaign_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.action='marketing.campaign_approved' THEN RAISE EXCEPTION 'Synthetic audit outage'; END IF; RETURN NEW; END $$`);
   await privileged('CREATE TRIGGER fail_campaign_audit BEFORE INSERT ON wimblo_platform.sensitive_audit FOR EACH ROW EXECUTE FUNCTION fail_campaign_audit()');
   const failure=await admin(approve,approval,null);
   assert.ok([500,503].includes(failure.status),JSON.stringify(failure));
   assert.deepEqual(await ledger(),before);
   assert.deepEqual(await staff(detail(campaignId,1)),draftView);
  }finally{
   await privileged('DROP TRIGGER IF EXISTS fail_campaign_audit ON wimblo_platform.sensitive_audit');
   await privileged('DROP FUNCTION IF EXISTS fail_campaign_audit()');
  }
 });

 await t.test('a retried approval freezes all 502 eligible recipients in exact order across 21 pages',async()=>{
  counts(checked,502,502);
  const started=performance.now();
  const attempts=await Promise.all([admin(approve,approval),admin(approve,approval)]);
  const elapsed=performance.now()-started;
  assert.ok(elapsed<3000,`approving 502 recipients took ${Math.round(elapsed)} ms`);
  exactlyOnce(attempts,receipt(campaignId,approval));
  await owner(approve,approval,409);
  await admin(approve,{...approval,eligibleCount:501},409);
  await admin(approve,review(2,checked),409);
  assert.deepEqual(await owner(campaigns),{campaigns:[approved],page:1,hasMore:false});
  assert.deepEqual(await staff(detail(campaignId,1)),{...draftView,current:false});
  for(let page=1;page<=21;page++){
   assert.deepEqual(await staff(detail(campaignId,2,page)),{
    campaign:approved,template,recipients:people.slice((page-1)*25,page*25),page,hasMore:page<21,current:true
   });
  }
  const records=(await ledger()).recipients;
  assert.equal(records.length,502);
  assert.deepEqual(records.map(r=>[r.position,r.party_id,r.contact_id,r.profile_version]),
   people.map((p,i)=>[i+1,p.partyId,p.contactId,null]));
  assert.deepEqual(await effects(),baseline);
 });

 await t.test('frozen history persists through later withdrawal and source edits, with no hidden refresh on replay',async()=>{
  const before=await ledger(),tail=await staff(detail(campaignId,2,21));
  await permission(people[500],'withdraw',3);
  await rows(`UPDATE contact_points SET normalized_value='replaced@example.invalid',display_value='replaced@example.invalid',
   version=version+1 WHERE tenant_id=$1 AND contact_id=$2`,people[501].contactId);
  const current=await live(1);
  counts(current,502,500);
  assert.notEqual(current.sourceDigest,approval.sourceDigest);
  assert.deepEqual(await admin(approve,approval),{...receipt(campaignId,approval),replayed:true});
  assert.deepEqual(await staff(detail(campaignId,2,21)),tail);
  assert.deepEqual(await ledger(),before);
  for(const table of ['marketing_campaigns','marketing_recipients']){
   const hidden=await tenantPool.withTenantSession(b.tenantId,db=>db.query('SELECT tenant_id FROM '+table));
   assert.deepEqual(hidden.rows,[]);
   await denied(()=>rows('DELETE FROM '+table+' WHERE tenant_id=$1'));
   await denied(()=>rows('UPDATE '+table+' SET campaign_id=campaign_id WHERE tenant_id=$1'));
  }
  assert.deepEqual(await ledger(),before);
 });

 const fresh={...command(2),...sources};
 await t.test('a new draft for the same definitions requires another review and two independent approvals cannot both win',async()=>{
  assert.deepEqual(await owner(path,fresh),receipt(campaignId,fresh));
  await owner(path,{...command(3),...sources},409);
  await owner(approve,review(3,checked),409);
  const current=await live(1),actions=[review(3,current),review(3,current)];
  const race=await Promise.all([owner(approve,actions[0],null),admin(approve,actions[1],null)]);
  assert.deepEqual(race.map(r=>r.status).sort(),[200,409]);
  const winner=race.findIndex(r=>r.status===200);
  assert.deepEqual(race[winner].body,receipt(campaignId,actions[winner]));
  const tail=await staff(detail(campaignId,4,20));
  assert.equal(tail.hasMore,false);
  assert.equal(tail.campaign.recipientCount,500);
  assert.deepEqual(tail.recipients,people.slice(475,500));
  const old=await staff(detail(campaignId,2,21));
  assert.deepEqual(old,{campaign:approved,template,recipients:people.slice(500),page:21,hasMore:false,current:false});
  assert.deepEqual(await owner(path,fresh),{...receipt(campaignId,fresh),replayed:true});
  assert.deepEqual(await admin(approve,approval),{...receipt(campaignId,approval),replayed:true});
  assert.equal((await ledger()).recipients.length,1002);
 });

 const latest={...sources,audienceVersion:2,templateVersion:4};
 const newBody='Updated local copy for the next review.';
 await t.test('edited template or audience blocks stale approval and old history retains the original copy and source names',async()=>{
  await owner(path,{...command(4),...sources,name:'Later draft'});
  const current=await live(1);
  await owner(templates+'/'+templateId,{...command(2),...content,body:newBody});
  await admin(approve,review(5,current),409);
  await owner(templates+'/'+templateId+'/approve',command(3));
  await admin(approve,review(5,current),409);
  await owner(path,{...command(5),...sources,templateVersion:4});
  await owner(audiences+'/'+audienceId,{...command(1),...all,name:'Updated directory'});
  await admin(approve,review(6,current),409);
  await owner(campaigns,{...command(),...sources,templateVersion:4},409);
  await owner(campaigns,{...command(),...sources,audienceVersion:2},409);
  await admin(path,{...command(6),...latest});
  const changed=await live(2);
  counts(changed,502,500);
  assert.notEqual(changed.sourceDigest,current.sourceDigest);
  await owner(approve,review(7,current),409);
  const currentView=await staff(detail(campaignId,7));
  assert.equal(currentView.campaign.status,'draft');
  assert.equal(currentView.campaign.audienceName,'Updated directory');
  assert.deepEqual(currentView.template,{subject:content.subject,body:newBody});
  const history=await staff(detail(campaignId,2));
  assert.deepEqual(history.campaign,approved);
  assert.deepEqual(history.template,template);
  assert.deepEqual(history.recipients,people.slice(0,25));
  assert.equal((await staff(campaigns)).campaigns.length,1);
 });

 await t.test('empty criteria cannot be overridden by a supplied count and scoped approvals bind profile versions',async()=>{
  const filter={...all,name:'Local list',tag:'North'};
  const created=await owner(audiences,{...command(),...filter});
  const scoped={...command(),...latest,name:'Scoped campaign',audienceId:created.audienceId,audienceVersion:1};
  const {campaignId:id}=await owner(campaigns,scoped);
  const scopedApprove=item(id)+'/approve';
  const empty=await staff(preview(created.audienceId));
  counts(empty,0,0);
  await admin(scopedApprove,review(1,{...empty,eligibleCount:1}),409);
  const profile='/api/crm/parties/'+people[0].partyId+'/profile';
  const edit=(expectedVersion,lists)=>owner(profile,{expectedVersion,fieldValues:{},tags:['North'],lists},200,'PUT');
  await edit(0,[]);
  const before=await staff(preview(created.audienceId));
  counts(before,1,1);
  await edit(1,['Additional label']);
  const after=await staff(preview(created.audienceId));
  assert.deepEqual(before.recipients,after.recipients);
  assert.notEqual(before.sourceDigest,after.sourceDigest);
  await owner(scopedApprove,review(1,before),409);
  await admin(scopedApprove,review(1,after));
  assert.deepEqual((await staff(detail(id,2))).recipients,[people[0]]);
  assert.deepEqual(await rows('SELECT profile_version FROM marketing_recipients WHERE tenant_id=$1 AND campaign_id=$2',id),[{profile_version:2}]);
 });

 await t.test('operator evidence identifies each revision without recipient or message data and there are no delivery effects',async()=>{
  const data=await ledger();
  assert.equal(data.campaigns.length,9);
  assert.equal(data.recipients.length,1003);
  assert.equal(data.requests.length,data.campaigns.length);
  assert.equal(data.audit.length,data.campaigns.length);
  for(const row of data.campaigns){
   const request=data.requests.find(r=>r.request_id===row.request_id);
   assert.equal(request.actor_identity_id,row.actor_identity_id);
   const details={version:row.version,status:row.status,recipientCount:row.recipient_count};
   assert.deepEqual(request.result,{requestId:row.request_id,campaignId:row.campaign_id,...details,sourceDigest:row.source_digest,replayed:false});
   const audit=data.audit.find(r=>r.transaction_key===row.request_id);
   assert.deepEqual(audit,{transaction_key:row.request_id,actor_identity_id:row.actor_identity_id,
    action:row.status==='approved'?'marketing.campaign_approved':'marketing.campaign_saved',
    target_type:'marketing_campaign',target_id:row.campaign_id,details});
  }
  const evidence=JSON.stringify([data.audit,data.requests]);
  for(const secret of ['@example.invalid','Local person',people[0].partyId,people[0].contactId,content.subject,content.body.split('\n')[0],newBody]){
   assert.equal(evidence.includes(secret),false);
  }
  assert.deepEqual(await effects(),baseline);
 });

 await t.test('suspension keeps authorized historical reads but blocks both fresh writes and exact retries',async()=>{
  const modules=createModuleService({tenantPool}),previous=(await modules.list(tenantId)).find(m=>m.code==='marketing');
  const before=await ledger(),listing=await staff(campaigns),history=await staff(detail(campaignId,2,21));
  await modules.suspend({tenantId,code:'marketing',expectedVersion:previous.version,reason:'Synthetic suspension'});
  const suspended={status:403,body:{error:'Capability is unavailable for this action.',code:'MODULE_UNAVAILABLE',module:'marketing',state:'suspended'}};
  await owner(campaigns,input,suspended);
  await admin(approve,approval,suspended);
  await owner(path,{...command(7),...latest,name:'New name'},suspended);
  assert.deepEqual(await owner(campaigns),listing);
  assert.deepEqual(await staff(detail(campaignId,2,21)),history);
  assert.deepEqual(await ledger(),before);
 });
});
