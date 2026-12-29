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

const base='/api/marketing/contacts';
const detail=id=>base+'/'+id;
const decide=id=>detail(id)+'/decisions';
const body=(action,expectedVersion=0,contactVersion=1,partyVersion=1)=>({
 requestId:randomUUID(),action,expectedVersion,contactVersion,partyVersion,reason:'Private reference '+action+' '+(expectedVersion+1)
});
const receipt=(contactId,input,replayed=false)=>({contactId,requestId:input.requestId,version:input.expectedVersion+1,action:input.action,replayed});

test('Internal email permissions and suppression through authenticated HTTPS and PostgreSQL',async t=>{
 const {origin,accounts,tenantPool,grantMembership,database}=await createProductionHarness(root,cleanup=>t.after(cleanup),
  {includeMarketing:true,includeStaff:true,includeHelper:true});
 const {desktop:a,mobile:b}=accounts,{tenantId}=a;
 const [owner,staff,viewer,helper,other]=await Promise.all([a.owner,a.staff,a.viewer,a.helper,b.owner].map(user=>login(t,origin,user)));
 const local=localDatabaseUrl();local.pathname='/'+database;
 const fixture=createPostgresPool({connectionString:local.toString(),max:1,acquireAttempts:1});
 t.after(()=>fixture.end());
 const privileged=(sql,...values)=>fixture.withAdminSession(db=>db.query(sql,values));
 const rows=async(sql,...params)=>(await tenantPool.withTenantSession(tenantId,db=>db.query(sql,[tenantId,...params]))).rows;
 const ledger=async()=>({
  history:await rows('SELECT * FROM marketing_contact_events WHERE tenant_id=$1 ORDER BY contact_id,version'),
  requests:await rows('SELECT * FROM marketing_requests WHERE tenant_id=$1 ORDER BY request_id'),
  audit:await rows("SELECT transaction_key,actor_identity_id,action,target_type,target_id,details FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1 AND action LIKE 'marketing.%' ORDER BY audit_id")
 });
 const effects=()=>rows(`SELECT
  (SELECT count(*) FROM wimblo_platform.durable_jobs WHERE tenant_id=$1) AS jobs,
  (SELECT count(*) FROM crm_notices WHERE tenant_id=$1) AS notices,
  (SELECT count(*) FROM crm_tasks WHERE tenant_id=$1) AS tasks`);
 const person=async(firstName,fields={},actor=owner)=>(await actor('/api/crm/people',
  {firstName,lastName:'Local',displayName:firstName+' Local',status:'active',...fields},201)).party.partyId;
 const contact=async(partyId,value,isPrimary=true,type='email',actor=owner)=>{
  const {contactId}=(await actor('/api/crm/parties/'+partyId+'/contacts',{type,value,isPrimary},201)).contact;
  // No client can declare a contact verified, so the scenario stores the date directly.
  await tenantPool.withTransaction(tenantId,db=>db.query("UPDATE contact_points SET verified_at='2025-05-01T00:00:00.000Z' WHERE tenant_id=$1 AND contact_id=$2",[tenantId,contactId]));
  return contactId;
 };
 const ada=await person('Ada'),bea=await person('Bea'),cal=await person('Cal',{isDeceased:true});
 const {party:org}=await owner('/api/crm/organizations',{legalName:'Local group',displayName:'Local group'},201);
 const address='ada_primary@example.invalid',primary=await contact(ada,address);
 const secondary=await contact(ada,'alternate@example.invalid',false);
 const phone=await contact(ada,'+15550000000',true,'phone');
 const inactive=await contact(bea,'inactive@example.invalid'),deceased=await contact(cal,'deceased@example.invalid');
 const office=await contact(org.partyId,'community@example.invalid');
 const foreign=await contact(await person('Other',{},other),'other@example.invalid',true,'email',other);
 await owner('/api/crm/parties/'+bea,{expectedVersion:1,status:'inactive'},200,'PATCH');
 const initial=body('grant'),target=decide(primary),page=detail(primary);
 const original={contactId:primary,partyId:ada,partyName:'Ada Local',email:address,contactVersion:1,partyVersion:1,primary:true,
  active:true,version:0,consent:'unknown',suppressed:false,eligible:false};
 const state=async(id,version,consent,suppressed,eligible)=>{
  const result=await staff(detail(id));
  const c=result.contact;
  assert.deepEqual([c.contactId,c.version,c.consent,c.suppressed,c.eligible],[id,version,consent,suppressed,eligible]);
  return result;
 };
 const baseline=await effects();

 await t.test('verified emails start unknown, literal search includes secondary and inactive contacts but no phone or foreign data',async()=>{
  const data=await staff(base);
  assert.deepEqual([data.page,data.hasMore,data.contacts.length],[1,false,5]);
  assert.deepEqual(data.contacts.find(c=>c.contactId===primary),original);
  assert.ok(data.contacts.every(c=>c.consent==='unknown'&&!c.suppressed&&!c.eligible));
  assert.equal(data.contacts.find(c=>c.contactId===secondary).primary,false);
  for(const id of [inactive,deceased])assert.equal(data.contacts.find(c=>c.contactId===id).active,false);
  assert.equal(data.contacts.find(c=>c.contactId===office).active,true);
  assert.deepEqual(await owner(page),{contact:original,events:[],page:1,hasMore:false});
  assert.deepEqual((await staff(base+'?q=ADA%20lOCAL')).contacts.map(c=>c.contactId).sort(),[primary,secondary].sort());
  for(const q of ['_','ADA_PRIMARY@EXAMPLE'])assert.deepEqual((await owner(base+'?q='+q)).contacts,[original]);
  assert.deepEqual((await staff(base+'?q=%25')).contacts,[]);
  assert.deepEqual((await other(base)).contacts.map(c=>c.contactId),[foreign]);
 });

 await t.test('staff inspect only, viewers and helpers are denied, and all decisions bind the session and exact email',async()=>{
  for(const actor of [viewer,helper]){
   await actor(base,undefined,403);
   await actor(page,undefined,403);
   await actor(target,initial,403);
  }
  await staff(target,initial,403);
  await owner(target,initial,403,'POST',{'X-CSRF-Token':'invalid'});
  for(const id of [phone,foreign,randomUUID()]){
   await owner(detail(id),undefined,404);
   await owner(decide(id),initial,404);
  }
  await other(page,undefined,404);
  await other(target,initial,404);
  for(const url of [base+'?page=0',base+'?page=2.1',base+'?unknown=1',page+'?q=hidden'])await staff(url,undefined,400);
  for(const fields of [{reason:' '},{reason:'x'.repeat(501)},{action:'send'},{expectedVersion:-1},{partyVersion:0},
   {contactVersion:0},{contactId:primary},{email:address},{eligible:true},{actorIdentityId:a.staff.identityId}]){
   await owner(target,{...initial,...fields},400);
  }
  await owner(target+'?confirm=true',initial,400);
  for(const id of [secondary,inactive,deceased])await owner(decide(id),body('grant'),409);
  for(const command of [body('grant',1),body('grant',0,2),body('grant',0,1,2),body('release')])await owner(target,command,409);
  assert.deepEqual(await ledger(),{history:[],requests:[],audit:[]});
 });

 await t.test('recent authentication is required for list, private history and writes',async()=>{
  const {rows:[originalSession]}=await privileged(`SELECT recent_authenticated_at::text stamp FROM wimblo_platform.opaque_sessions
   WHERE tenant_id=$1 AND identity_id=$2 AND revoked_at IS NULL`,tenantId,a.owner.identityId);
  const set=at=>privileged(`UPDATE wimblo_platform.opaque_sessions SET recent_authenticated_at=$3::timestamptz
   WHERE tenant_id=$1 AND identity_id=$2 AND revoked_at IS NULL`,tenantId,a.owner.identityId,at);
  await set(new Date(Date.now()-3600000).toISOString());
  try{
   await owner(base,undefined,signInAgain);
   await owner(page,undefined,signInAgain);
   await owner(target,initial,signInAgain);
  }finally{await set(originalSession.stamp);}
 });

 const {membershipId}=await grantMembership({tenantId,identityId:b.owner.identityId,role:'admin'});
 await other('/api/auth/tenant',{membershipId});
 const admin=other;
 await t.test('audit failure rolls back both history and request, allowing the identical key to retry',async()=>{
  const before=await ledger();
  try{
   await privileged(`CREATE FUNCTION fail_marketing_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.action='marketing.contact_granted' THEN RAISE EXCEPTION 'Synthetic audit outage'; END IF; RETURN NEW; END $$`);
   await privileged('CREATE TRIGGER fail_marketing_audit BEFORE INSERT ON wimblo_platform.sensitive_audit FOR EACH ROW EXECUTE FUNCTION fail_marketing_audit()');
   const failure=await owner(target,initial,null);
   assert.ok([500,503].includes(failure.status),JSON.stringify(failure));
   assert.deepEqual(await ledger(),before);
   await state(primary,0,'unknown',false,false);
  }finally{
   await privileged('DROP TRIGGER IF EXISTS fail_marketing_audit ON wimblo_platform.sensitive_audit');
   await privileged('DROP FUNCTION IF EXISTS fail_marketing_audit()');
  }
 });

 await t.test('concurrent identical requests grant exactly once and bind actor, reason and target',async()=>{
  const pair=await Promise.all([owner(target,initial),owner(target,initial)]);
  assert.deepEqual(pair.find(r=>!r.replayed),receipt(primary,initial));
  assert.deepEqual(pair.find(r=>r.replayed),receipt(primary,initial,true));
  await admin(target,initial,409);
  await owner(target,{...initial,reason:'Different evidence'},409);
  await owner(decide(office),initial,409);
  await owner(target,body('grant',1),409);
  const result=await state(primary,1,'granted',false,true);
  assert.equal(result.events.length,1);
  assert.deepEqual(result.events[0],{version:1,contactVersion:1,action:'grant',reason:initial.reason,actorIdentityId:a.owner.identityId,
   at:new Date(result.events[0].at).toISOString()});
  await state(secondary,0,'unknown',false,false);
  assert.equal((await ledger()).requests.length,1);
 });

 await t.test('suppression withdraws permission, release never restores it and stale receipts do not change consent',async()=>{
  const stop=body('suppress',1),release=body('release',2);
  assert.deepEqual(await admin(target,stop),receipt(primary,stop));
  await state(primary,2,'withdrawn',true,false);
  for(const action of ['grant','withdraw','suppress'])await owner(target,body(action,2),409);
  assert.deepEqual(await owner(target,initial),receipt(primary,initial,true));
  await state(primary,2,'withdrawn',true,false);
  assert.deepEqual(await owner(target,release),receipt(primary,release));
  await state(primary,3,'withdrawn',false,false);
  await owner(target,body('withdraw',3),409);
  await owner(target,body('release',3),409);
  await owner(target,body('grant',3));
  await state(primary,4,'granted',false,true);
  await admin(target,body('withdraw',4));
  const {events}=await state(primary,5,'withdrawn',false,false);
  assert.deepEqual(events.map(e=>[e.version,e.action]),[[5,'withdraw'],[4,'grant'],[3,'release'],[2,'suppress'],[1,'grant']]);
 });

 await t.test('racing admin and owner actions on an organization email serialize to one version',async()=>{
  const url=decide(office),grant=body('grant'),withdraw=body('withdraw');
  const results=await Promise.all([owner(url,grant,null),admin(url,withdraw,null)]);
  assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
  const winner=results[0].status===200?grant:withdraw;
  assert.deepEqual(results.find(r=>r.status===200).body,receipt(office,winner));
  const current=await state(office,1,winner.action==='grant'?'granted':'withdrawn',false,winner.action==='grant');
  assert.equal(current.events.length,1);
 });

 await t.test('inactive, secondary, deceased and malformed sources allow safety decisions but cannot grant',async()=>{
  const invalid=await contact(await person('Invalid'),'invalid@example.invalid');
  await rows("UPDATE contact_points SET normalized_value='synthetic-invalid',version=version+1 WHERE tenant_id=$1 AND contact_id=$2",invalid);
  assert.equal((await staff(detail(invalid))).contact.active,false);
  for(const [id,partyVersion] of [[inactive,2],[secondary,1],[deceased,1],[invalid,1]]){
   const act=(action,version)=>body(action,version,id===invalid?2:1,partyVersion);
   await owner(decide(id),act('grant',0),409);
   await owner(decide(id),act('withdraw',0));
   await owner(decide(id),act('suppress',1));
   await state(id,2,'withdrawn',true,false);
   if(id!==secondary)await owner(decide(id),act('release',2),409);
  }
 });

 const rejectSql=(run,code='23514')=>assert.rejects(run,error=>error.detail?.pgCode===code);
 const raw=(actor,contactVersion,action='grant')=>tenantPool.withTransaction(tenantId,async db=>{
  await db.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);
  await db.query(`INSERT INTO marketing_contact_events
   (tenant_id,contact_id,party_id,version,contact_version,party_version,action,consent,suppressed,reason,actor_identity_id,request_id,at)
   VALUES($1,$2,$3,6,$4,1,$5,$6,false,'Synthetic source',$7,$8,now())`,
   [tenantId,primary,ada,contactVersion,action,action==='grant'?'granted':'withdrawn',actor,randomUUID()]);
  await db.query('SET CONSTRAINTS ALL IMMEDIATE');
 });
 await t.test('tenant isolation, role checks and immutable history hold below HTTP',async()=>{
  const before=await ledger();
  for(const table of ['marketing_requests','marketing_contact_events']){
   const hidden=await tenantPool.withTenantSession(b.tenantId,db=>db.query('SELECT tenant_id FROM '+table));
   assert.deepEqual(hidden.rows,[]);
   await rejectSql(()=>rows('UPDATE '+table+' SET request_id=request_id WHERE tenant_id=$1'),'42501');
   await rejectSql(()=>rows('DELETE FROM '+table+' WHERE tenant_id=$1'),'42501');
  }
  await rejectSql(()=>raw(a.staff.identityId,1),'42501');
  await rejectSql(()=>raw(a.owner.identityId,2));
  await rejectSql(()=>raw(a.owner.identityId,1,'withdraw'));
  await rejectSql(()=>rows("UPDATE contact_points SET normalized_value='hidden-change@example.invalid' WHERE tenant_id=$1 AND contact_id=$2",primary));
  await rejectSql(()=>rows('UPDATE contact_points SET party_id=$3,version=version+1 WHERE tenant_id=$1 AND contact_id=$2',primary,org.partyId));
  assert.deepEqual(await ledger(),before);
 });

 const changeAddress=async value=>{
  const changed=await rows(`UPDATE contact_points SET normalized_value=$3,display_value=$3,version=version+1,updated_at=now()
   WHERE tenant_id=$1 AND contact_id=$2 RETURNING version`,primary,value);
  assert.equal(changed.length,1);
  return changed[0].version;
 };
 await t.test('address changes preserve withdrawal and suppression but invalidate an earlier grant, even on exact retry',async()=>{
  assert.equal(await changeAddress('updated@example.invalid'),2);
  await state(primary,5,'withdrawn',false,false);
  await owner(target,body('grant',5,1),409);
  await owner(target,body('suppress',5,2));
  assert.equal(await changeAddress('protected@example.invalid'),3);
  await state(primary,6,'withdrawn',true,false);
  await owner(target,body('grant',6,3),409);
  await owner(target,body('release',6,3));
  const active=body('grant',7,3);
  await owner(target,active);
  await state(primary,8,'granted',false,true);
  assert.equal(await changeAddress('fresh@example.invalid'),4);
  assert.deepEqual(await owner(target,active),receipt(primary,active,true));
  const current=await state(primary,8,'unknown',false,false);
  assert.equal(current.contact.email,'fresh@example.invalid');
  assert.equal(current.contact.contactVersion,4);
  assert.deepEqual(current.events.filter(e=>e.action==='grant').map(e=>[e.version,e.contactVersion]),[[8,3],[4,1],[1,1]]);
  for(const old of [address,'updated@example.invalid','protected@example.invalid'])assert.equal(JSON.stringify(current).includes(old),false);
  assert.equal(JSON.stringify(current.events).includes('@example.invalid'),false);
  await owner(target,body('grant',8,3),409);
  await owner(target,body('grant',8,4));
  await state(primary,9,'granted',false,true);
  const replacement=await contact(ada,'replacement@example.invalid');
  const old=await state(primary,9,'unknown',false,false);
  assert.equal(old.contact.primary,false);
  assert.equal(old.contact.contactVersion,5);
  await state(replacement,0,'unknown',false,false);
 });

 await t.test('directory and private history have stable, disjoint pages of 25',async()=>{
  const group=await person('Directory'),id=await contact(group,'directory-0@example.invalid');
  for(let i=1;i<26;i++)await contact(group,'directory-'+i+'@example.invalid',false);
  const search=base+'?q=directory-&page=';
  const first=await staff(search+'1'),second=await staff(search+'2');
  assert.deepEqual([first.page,first.hasMore,first.contacts.length],[1,true,25]);
  assert.deepEqual([second.page,second.hasMore,second.contacts.length],[2,false,1]);
  assert.equal(new Set([...first.contacts,...second.contacts].map(c=>c.contactId)).size,26);
  assert.deepEqual(await owner(search+'1'),first);
  for(let i=0;i<26;i++)await owner(decide(id),body(i%2?'release':'suppress',i));
  const recent=await staff(detail(id)),earliest=await staff(detail(id)+'?page=2');
  assert.deepEqual([recent.page,recent.hasMore,recent.events.length],[1,true,25]);
  assert.deepEqual([earliest.page,earliest.hasMore,earliest.events.length],[2,false,1]);
  assert.deepEqual([...recent.events,...earliest.events].map(e=>e.version),Array.from({length:26},(_,i)=>26-i));
 });

 await t.test('one minimal audit and receipt per decision, with evidence and addresses confined to contact history and CRM',async()=>{
  const {history,requests,audit}=await ledger();
  assert.equal(history.length,9+1+8+26);
  assert.equal(requests.length,history.length);
  assert.equal(audit.length,history.length);
  const actions={grant:'granted',withdraw:'withdrawn',suppress:'suppressed',release:'released'};
  for(const row of history){
   const request=requests.find(r=>r.request_id===row.request_id),item=audit.find(r=>r.transaction_key===row.request_id);
   assert.equal(request.actor_identity_id,row.actor_identity_id);
   assert.equal(request.result.contactId,row.contact_id);
   assert.equal(request.result.version,row.version);
   assert.equal(request.result.action,row.action);
   assert.deepEqual(item,{transaction_key:row.request_id,actor_identity_id:row.actor_identity_id,action:'marketing.contact_'+actions[row.action],
    target_type:'marketing_contact',target_id:row.contact_id,details:{version:row.version,contactVersion:row.contact_version,partyVersion:row.party_version}});
  }
  assert.doesNotMatch(JSON.stringify({requests,audit}),/Private reference|@example\.invalid|synthetic-invalid/i);
  assert.deepEqual(await effects(),baseline);
 });

 const guardedSource=async(partyId,value)=>{
  const id=randomUUID();
  await rows(`INSERT INTO contact_points (tenant_id,contact_id,party_id,type,normalized_value,display_value,is_primary)
   VALUES ($1,$2,$3,'email',$4,$4,true)`,id,partyId,value);
  const current=await state(id,0,'unknown',false,false);
  assert.equal(current.contact.primary,true);
  assert.equal(current.contact.active,false);
  const url=decide(id);
  await owner(url,body('grant'),409);
  await owner(url,body('withdraw'));
  await admin(url,body('suppress',1));
  await owner(url,body('release',2),409);
  await state(id,2,'withdrawn',true,false);
 };

 await t.test('zero-width, bidi and control characters in a primary email prevent grant and release',async()=>{
  for(const [name,code] of [['Zero',0x200b],['Bidi',0x202e],['Bell',0x0007],['Control',0x0085]]){
   await guardedSource(await person(name),'unsafe'+String.fromCodePoint(code)+'local@example.invalid');
  }
 });

 await t.test('an organization party missing its subtype cannot grant or release a suppression',async()=>{
  const missing=randomUUID();
  await rows(`INSERT INTO parties (tenant_id,party_id,party_type,display_name) VALUES ($1,$2,'organization','Incomplete fixture')`,missing);
  await guardedSource(missing,'incomplete@example.invalid');
 });

 await t.test('suspension preserves staff read-only review but denies new and replayed changes',async()=>{
  const modules=createModuleService({tenantPool}),previous=(await modules.list(tenantId)).find(m=>m.code==='marketing');
  const before=await ledger(),directory=await staff(base),history=await staff(page);
  await modules.suspend({tenantId,code:'marketing',expectedVersion:previous.version,reason:'Synthetic suspension'});
  const suspended={status:403,body:{error:'Capability is unavailable for this action.',code:'MODULE_UNAVAILABLE',module:'marketing',state:'suspended'}};
  await owner(target,initial,suspended);
  await admin(target,body('suppress',9,5),suspended);
  assert.deepEqual(await staff(base),directory);
  assert.deepEqual(await owner(page),history);
  assert.deepEqual(await ledger(),before);
 });
});

test('Suppression on an imported secondary email blocks fresh reversal review and an earlier review token',async t=>{
 const {origin,accounts,tenantPool}=await createProductionHarness(root,cleanup=>t.after(cleanup),{includeMarketing:true,includeStaff:true});
 const {tenantId,owner:account}=accounts.desktop;
 const owner=await login(t,origin,account);
 const imports='/api/crm/imports';
 const importOne=async(entity,csv)=>{
  const headers={'Content-Type':'text/csv','X-Entity-Type':entity,'X-Source-System':'marketing-reversal','Idempotency-Key':randomUUID()};
  const {batch}=await owner(imports+'/preview',csv,201,'POST',headers);
  const {batch:committed}=await owner(imports+'/'+batch.batchId+'/commit',csv,200,'POST',
   {...headers,'If-Match':String(batch.version),'X-Source-SHA256':batch.sourceSha256});
  assert.equal(committed.insertedCount,1);
  return committed.batchId;
 };
 await importOne('people','external_key,display_name,first_name,last_name\nlocal,Imported Local,Imported,Local\n');
 const batchId=await importOne('contacts','external_key,party_type,party_external_key,type,value\nsecondary,people,local,email,imported@example.invalid\n');
 const reversal=imports+'/'+batchId+'/reversal/';
 const {review}=await owner(reversal+'review',{});
 assert.equal(review.batchId,batchId);
 assert.equal(review.reversedCount,1);
 assert.ok(typeof review.reviewedToken==='string'&&review.reviewedToken.length>0);
 const {contacts}=await owner(base+'?q=imported%40example.invalid');
 assert.equal(contacts.length,1);
 const [entry]=contacts;
 assert.deepEqual([entry.primary,entry.active,entry.version,entry.contactVersion],[false,true,0,1]);
 const {contactId}=entry;
 const retained=()=>tenantPool.withTenantSession(tenantId,async db=>{
  const read=async(sql,id)=>(await db.query(sql,[tenantId,id])).rows;
  return {
   contact:await read('SELECT * FROM contact_points WHERE tenant_id=$1 AND contact_id=$2',contactId),
   mapping:await read('SELECT * FROM crm_import_source_mappings WHERE tenant_id=$1 AND target_subject_id=$2',contactId),
   reversals:await read('SELECT * FROM crm_import_reversals WHERE tenant_id=$1 AND batch_id=$2',batchId),
   events:await read('SELECT * FROM marketing_contact_events WHERE tenant_id=$1 AND contact_id=$2',contactId)
  };
 });
 const original=await retained();
 assert.equal(original.mapping.length,1);
 assert.equal(original.contact.length,1);
 assert.deepEqual(original.reversals,[]);
 assert.deepEqual(original.events,[]);
 const suppression=body('suppress',0,entry.contactVersion,entry.partyVersion);
 assert.deepEqual(await owner(decide(contactId),suppression),receipt(contactId,suppression));
 const protectedState=await retained();
 assert.deepEqual({...protectedState,events:[]},original);
 assert.equal(protectedState.events.length,1);
 assert.equal(protectedState.events[0].request_id,suppression.requestId);
 await owner(reversal+'review',{},409);
 await owner(reversal+'apply',{reviewedToken:review.reviewedToken,reason:'Synthetic import reversal review'},409,'POST',{'Idempotency-Key':randomUUID()});
 assert.deepEqual(await retained(),protectedState);
 const saved=await owner(detail(contactId));
 assert.deepEqual(saved.contact,{...entry,version:1,consent:'withdrawn',suppressed:true,eligible:false});
 assert.equal(saved.events[0].action,'suppress');
});
