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

test('Saved Marketing audiences, live eligibility previews and explicitly approved template revisions over HTTPS and PostgreSQL',async t=>{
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
  audiences:await rows('SELECT * FROM marketing_audiences WHERE tenant_id=$1 ORDER BY audience_id,version'),
  templates:await rows('SELECT * FROM marketing_templates WHERE tenant_id=$1 ORDER BY template_id,version'),
  requests:await rows("SELECT * FROM marketing_requests WHERE tenant_id=$1 AND NOT (result ? 'contactId') ORDER BY request_id"),
  audit:await rows(`SELECT transaction_key,actor_identity_id,action,target_type,target_id,details FROM wimblo_platform.sensitive_audit
   WHERE tenant_id=$1 AND target_type IN ('marketing_audience','marketing_template') ORDER BY audit_id`)
 });
 const effects=()=>rows(`SELECT
  (SELECT count(*) FROM wimblo_platform.durable_jobs WHERE tenant_id=$1) AS jobs,
  (SELECT count(*) FROM crm_notices WHERE tenant_id=$1) AS notices,
  (SELECT count(*) FROM crm_tasks WHERE tenant_id=$1) AS tasks`);
 const baseline=await effects();
 const input={...command(),...all},draft={...command(),...content};
 await t.test('readers cannot write, helpers and viewers have no access and write bodies are strict',async()=>{
  for(const [url,key,body] of [[audiences,'audiences',input],[templates,'templates',draft]]){
   assert.deepEqual(await staff(url),{[key]:[],page:1,hasMore:false});
   for(const actor of [helper,viewer]){
    await actor(url,undefined,403);
    await actor(url,body,403);
   }
   await staff(url,body,403);
   await owner(url,body,403,'POST',{'X-CSRF-Token':'invalid'});
   await staff(url+'?page=0',undefined,400);
   for(const fields of [{name:''},{name:'x'.repeat(121)},{expectedVersion:1},{send:true}])await owner(url,{...body,...fields},400);
  }
  for(const extra of [{partyType:'account'},{list:''},{tag:'a'.repeat(81)}])await owner(audiences,{...input,...extra},400);
  for(const extra of [{status:'approved'},{body:'<p>Raw markup</p>'},{body:'hidden\u200btext'},{subject:'a\nb'},{body:' '},{body:'x'.repeat(10001)}])await owner(templates,{...draft,...extra},400);
  assert.deepEqual(await ledger(),{audiences:[],templates:[],requests:[],audit:[]});
 });

 const created=await Promise.all([owner(audiences,input),owner(audiences,input)]);
 const {audienceId}=created[0],audiencePath=audiences+'/'+audienceId;
 const initial=await owner(templates,draft),{templateId}=initial,templatePath=templates+'/'+templateId,approve=templatePath+'/approve';
 await t.test('idempotent creation binds exact inputs, tenant and command type',async()=>{
  exactlyOnce(created,{audienceId,requestId:input.requestId,version:1});
  assert.deepEqual(initial,{templateId,requestId:draft.requestId,version:1,status:'draft',replayed:false});
  assert.deepEqual(await owner(templates,draft),{...initial,replayed:true});
  await owner(audiences,{...input,name:'Changed'},409);
  await owner(templates,{...draft,requestId:input.requestId},409);
  await owner(templatePath,{...command(1),...content},409);
  await owner(audiencePath,{...command(1),...all},409);
  await staff(approve,command(1),403);
  await staff(audiencePath,{...command(1),...all},403);
  await viewer(preview(audienceId),undefined,403);
  await staff(audiencePath+'/preview',undefined,400);
  await staff(preview(audienceId,2),undefined,409);
  await foreign(preview(audienceId),undefined,404);
  await foreign(approve,command(1),404);
  await foreign(audiencePath,{...command(1),...all},404);
  assert.deepEqual((await foreign(templates)).templates,[]);
  assert.deepEqual((await foreign(audiences)).audiences,[]);
 });
 const {membershipId}=await grantMembership({tenantId,identityId:b.owner.identityId,role:'admin'});
 await foreign('/api/auth/tenant',{membershipId});
 const admin=foreign;
 await admin(audiences,input,409);
 await admin(templates,draft,409);

 const people=await seed(tenantPool,tenantId,a.owner.identityId);
 const permission=(contactId,action,expectedVersion,contactVersion=1)=>owner('/api/marketing/contacts/'+contactId+'/decisions',
  {...command(expectedVersion),action,contactVersion,partyVersion:1,reason:'Private review reference'});
 await t.test('all 502 eligible parties are ordered by UUID, with exact totals and one digest across 21 pages',async()=>{
  const before=await ledger();
  let digest;
  for(let page=1;page<=21;page++){
   const result=await staff(preview(audienceId,1,page));
   counts(result,502,502);
   digest??=result.sourceDigest;
   assert.deepEqual(result,{audience:{audienceId,version:1,...all},page,hasMore:page<21,sourceDigest:digest,
    recipients:people.slice((page-1)*25,page*25),matchedCount:502,eligibleCount:502,excludedCount:0});
  }
  const beyond=await admin(preview(audienceId,1,22));
  counts(beyond,502,502);
  assert.deepEqual(beyond.recipients,[]);
  assert.equal(beyond.sourceDigest,digest);
  assert.deepEqual(await ledger(),before);
 });

 await t.test('a change to recipient 501 changes the page-one digest and invalidates eligibility beyond the visible page',async()=>{
  const before=await staff(preview(audienceId)),person=people[500];
  await permission(person.contactId,'suppress',1);
  const removed=await staff(preview(audienceId)),tail=await owner(preview(audienceId,1,21));
  counts(removed,502,501);
  assert.deepEqual(removed.recipients,before.recipients);
  assert.notEqual(removed.sourceDigest,before.sourceDigest);
  assert.equal(removed.sourceDigest,tail.sourceDigest);
  assert.deepEqual(tail.recipients,[people[501]]);
  assert.equal(JSON.stringify(tail).includes(person.email),false);
  await permission(person.contactId,'release',2);
  counts(await staff(preview(audienceId)),502,501);
  await permission(person.contactId,'grant',3);
  const restored=await admin(preview(audienceId,1,21));
  counts(restored,502,502);
  assert.deepEqual(restored.recipients,[{...person,consentVersion:4},people[501]]);
  assert.notEqual(restored.sourceDigest,before.sourceDigest);
  await rows(`UPDATE contact_points SET normalized_value='changed@example.invalid',display_value='changed@example.invalid',
   version=version+1 WHERE tenant_id=$1 AND contact_id=$2`,person.contactId);
  const changed=await staff(preview(audienceId,1,21));
  counts(changed,502,501);
  assert.deepEqual(changed.recipients,[people[501]]);
  assert.equal(JSON.stringify(changed).includes('changed@example.invalid'),false);
 });

 const profile=(partyId,tags=['North'],lists=['Spring'],expectedVersion=0)=>owner('/api/crm/parties/'+partyId+'/profile',
  {expectedVersion,fieldValues:{},tags,lists},200,'PUT');
 const saveAudience=(version,fields)=>admin(audiencePath,{...command(version),...all,...fields});
 const filters={tag:'North',list:'Spring'};
 await t.test('criteria intersect exact profile values, keep missing addresses in matched totals and omit inactive parties',async()=>{
  const {party:organization}=await owner('/api/crm/organizations',{legalName:'Local group',displayName:'Local group'},201);
  const {contact:email}=await owner('/api/crm/parties/'+organization.partyId+'/contacts',
   {type:'email',value:'local-group@example.invalid',isPrimary:true},201);
  await permission(email.contactId,'grant',0);
  const person=async firstName=>(await owner('/api/crm/people',{firstName,lastName:'Local',displayName:firstName+' Local'},201)).party.partyId;
  const missing=await person('Missing'),inactive=await person('Inactive'),deceased=await person('Deceased');
  for(const id of [organization.partyId,missing,inactive,deceased,people[0].partyId])await profile(id);
  await profile(people[1].partyId,['north']);
  await profile(people[2].partyId,['North'],['Springtime']);
  await profile(people[3].partyId,['North'],[]);
  await owner('/api/crm/parties/'+inactive,{expectedVersion:1,status:'inactive'},200,'PATCH');
  await rows('UPDATE people SET is_deceased=true WHERE tenant_id=$1 AND party_id=$2',deceased);
  await saveAudience(1,filters);
  await staff(preview(audienceId),undefined,409);
  await owner(audiencePath,{...command(1),...all,name:'Stale'},409);
  const result=await staff(preview(audienceId,2));
  counts(result,3,2);
  assert.deepEqual(result.recipients.map(r=>r.partyId),[people[0].partyId,organization.partyId].sort());
  for(const id of [missing,inactive,deceased])assert.equal(JSON.stringify(result).includes(id),false);
  await profile(people[0].partyId,['North','Extra'],['Spring'],1);
  const renewed=await staff(preview(audienceId,2));
  assert.deepEqual(renewed.recipients,result.recipients);
  assert.notEqual(renewed.sourceDigest,result.sourceDigest);
  await saveAudience(2,{...filters,partyType:'person'});
  const selected=await admin(preview(audienceId,3));
  counts(selected,2,1);
  assert.deepEqual(selected.recipients,[people[0]]);
  await saveAudience(3,{...filters,partyType:'organization'});
  const organizations=await staff(preview(audienceId,4));
  counts(organizations,1,1);
  assert.equal(organizations.recipients[0].partyId,organization.partyId);
  await saveAudience(4,{...filters,tag:'Missing label'});
  const nonexistent=await staff(preview(audienceId,5));
  counts(nonexistent,0,0);
  assert.deepEqual(nonexistent.recipients,[]);
  await saveAudience(5,filters);
  const again=await staff(preview(audienceId,6));
  assert.deepEqual(again.recipients,renewed.recipients);
  assert.notEqual(again.sourceDigest,renewed.sourceDigest);
  await permission(people[0].contactId,'withdraw',1);
  const excluded=await staff(preview(audienceId,6));
  counts(excluded,3,1);
  assert.notEqual(excluded.sourceDigest,again.sourceDigest);
  assert.equal(JSON.stringify(excluded).includes(people[0].email),false);
  const latest=await staff(audiences);
  assert.deepEqual(latest.audiences,[{audienceId,version:6,...all,...filters}]);
 });

 await t.test('tenant SQL cannot edit history, impersonate a writer or alter approved content',async()=>{
  const before=await ledger();
  const refused=(op,code='42501')=>assert.rejects(op,error=>error.detail?.pgCode===code);
  for(const table of ['marketing_audiences','marketing_templates']){
   const hidden=await tenantPool.withTenantSession(b.tenantId,db=>db.query('SELECT tenant_id FROM '+table));
   assert.deepEqual(hidden.rows,[]);
   await refused(()=>rows('DELETE FROM '+table+' WHERE tenant_id=$1'));
   await refused(()=>rows('UPDATE '+table+' SET name=name WHERE tenant_id=$1'));
  }
  const raw=(actor,status,version)=>tenantPool.withTransaction(tenantId,async db=>{
   await db.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);
   await db.query(`INSERT INTO marketing_templates(tenant_id,template_id,version,name,subject,body,status,actor_identity_id,request_id,at)
    VALUES ($1,$2,$3,'Unreviewed','Private subject','Changed content',$4,$5,$6,now())`,
    [tenantId,templateId,version,status,actor,randomUUID()]);
   assert.fail('The revision bypassed approval and version checks');
  });
  await refused(()=>raw(a.staff.identityId,'draft',2));
  await refused(()=>raw(a.owner.identityId,'approved',2),'23514');
  await refused(()=>raw(a.owner.identityId,'draft',7),'23514');
  assert.deepEqual(await ledger(),before);
 });

 const review=command(1);
 await t.test('approval audit failure rolls back revision, receipt and latest status',async()=>{
  const before=await ledger();
  try{
   await privileged(`CREATE FUNCTION fail_template_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.action='marketing.template_approved' THEN RAISE EXCEPTION 'Synthetic audit outage'; END IF; RETURN NEW; END $$`);
   await privileged('CREATE TRIGGER fail_template_audit BEFORE INSERT ON wimblo_platform.sensitive_audit FOR EACH ROW EXECUTE FUNCTION fail_template_audit()');
   const response=await admin(approve,review,null);
   assert.ok([500,503].includes(response.status),JSON.stringify(response));
   assert.deepEqual(await ledger(),before);
   assert.deepEqual((await staff(templates)).templates,[{templateId,version:1,...content,status:'draft'}]);
  }finally{
   await privileged('DROP TRIGGER IF EXISTS fail_template_audit ON wimblo_platform.sensitive_audit');
   await privileged('DROP FUNCTION IF EXISTS fail_template_audit()');
  }
 });

 const revised={...content,body:'Revised private draft.\nApproval required again.'};
 await t.test('approval copies an exact draft, retries never restore approval after an edit and stale writers lose',async()=>{
  const pair=await Promise.all([admin(approve,review),admin(approve,review)]);
  const approved={requestId:review.requestId,templateId,version:2,status:'approved'};
  exactlyOnce(pair,approved);
  assert.deepEqual((await staff(templates)).templates,[{templateId,version:2,...content,status:'approved'}]);
  await owner(approve,review,409);
  await owner(approve,command(2),409);
  await admin(templatePath,{...command(2),...content},409);
  await owner(templatePath,{...command(2),...revised});
  await admin(approve,command(1),409);
  assert.deepEqual(await admin(approve,review),{...approved,replayed:true});
  assert.deepEqual((await staff(templates)).templates,[{templateId,version:3,...revised,status:'draft'}]);
  const attempts=await Promise.all([owner(approve,command(3),null),admin(approve,command(3),null)]);
  assert.deepEqual(attempts.map(r=>r.status).sort(),[200,409]);
  assert.deepEqual((await owner(templates)).templates,[{templateId,version:4,...revised,status:'approved'}]);
  const history=(await ledger()).templates;
  assert.deepEqual(history.map(r=>[r.version,r.status,r.name,r.subject,r.body]),[
   [1,'draft',content.name,content.subject,content.body],[2,'approved',content.name,content.subject,content.body],
   [3,'draft',revised.name,revised.subject,revised.body],[4,'approved',revised.name,revised.subject,revised.body]
  ]);
 });

 await t.test('definition lists expose only the latest revisions on deterministic disjoint pages',async()=>{
  for(const [url,key,id,fields] of [[audiences,'audiences','audienceId',all],[templates,'templates','templateId',content]]){
   const saved=new Set([key==='templates'?templateId:audienceId]);
   for(let i=1;i<=25;i++)saved.add((await owner(url,{...command(),...fields,name:'Local '+key+' '+i}))[id]);
   const first=await staff(url+'?page=1'),second=await staff(url+'?page=2');
   assert.deepEqual([first.page,first.hasMore,first[key].length],[1,true,25]);
   assert.deepEqual([second.page,second.hasMore,second[key].length],[2,false,1]);
   assert.deepEqual(new Set([...first[key],...second[key]].map(item=>item[id])),saved);
   assert.deepEqual(await admin(url),first);
  }
 });

 await t.test('minimal audits and receipts identify the exact saved revision without content, recipients or delivery effects',async()=>{
  const logs=await ledger();
  const revisions=[...logs.audiences,...logs.templates];
  assert.equal(revisions.length,60);
  assert.equal(logs.requests.length,revisions.length);
  assert.equal(logs.audit.length,revisions.length);
  for(const item of revisions){
   const id=item.template_id??item.audience_id,kind=item.template_id?'template':'audience';
   const request=logs.requests.find(r=>r.request_id===item.request_id);
   assert.equal(request.actor_identity_id,item.actor_identity_id);
   const data=item.template_id?{version:item.version,status:item.status}:{version:item.version};
   assert.deepEqual(request.result,{requestId:item.request_id,[kind+'Id']:id,...data,replayed:false});
   const audit=logs.audit.find(r=>r.transaction_key===item.request_id);
   assert.deepEqual(audit,{transaction_key:item.request_id,actor_identity_id:item.actor_identity_id,
    target_type:'marketing_'+kind,target_id:id,action:'marketing.'+kind+(item.status==='approved'?'_approved':'_saved'),details:data});
  }
  const serialized=JSON.stringify({requests:logs.requests,audit:logs.audit});
  for(const secret of [content.name,content.subject,content.body.split('\n')[0],revised.body.split('\n')[0],'@example.invalid']){
   assert.equal(serialized.includes(secret),false);
  }
  assert.deepEqual(await effects(),baseline);
 });

 await t.test('suspension permits read-only previews and denies new writes and previously successful approvals',async()=>{
  const modules=createModuleService({tenantPool}),previous=(await modules.list(tenantId)).find(m=>m.code==='marketing');
  const before=await ledger(),listing=await staff(templates),data=await staff(preview(audienceId,6));
  await modules.suspend({tenantId,code:'marketing',expectedVersion:previous.version,reason:'Synthetic suspension'});
  const suspended={status:403,body:{error:'Capability is unavailable for this action.',code:'MODULE_UNAVAILABLE',module:'marketing',state:'suspended'}};
  await owner(audiences,input,suspended);
  await admin(approve,review,suspended);
  await owner(templatePath,{...command(4),...content},suspended);
  assert.deepEqual(await owner(templates),listing);
  assert.deepEqual(await staff(preview(audienceId,6)),data);
  assert.deepEqual(await ledger(),before);
 });
});
