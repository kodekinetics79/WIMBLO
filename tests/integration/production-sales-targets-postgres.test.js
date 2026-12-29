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
const path='/api/crm/sales-targets';

async function login(t,origin,{email,password,secret},grant){
 assert.equal(new URL(origin).hostname,'127.0.0.1');
 const client=await request.newContext({baseURL:origin,ignoreHTTPSErrors:true,extraHTTPHeaders:{Origin:origin},maxRedirects:0});
 t.after(()=>client.dispose());
 const {challengeToken}=await (await client.post('/api/auth/login',{data:{email,password}})).json();
 const verified=await client.post('/api/auth/mfa/verify',{data:{challengeToken,code:totp(secret)}});
 assert.equal(verified.status(),200);
 let {csrfToken}=await verified.json();
 if(grant){
  const {membershipId}=await grant();
  const switched=await client.post('/api/auth/tenant',{data:{membershipId},headers:{'X-CSRF-Token':csrfToken}});
  assert.equal(switched.status(),200);
  ({csrfToken}=await switched.json());
 }
 return async(url,data,expected=200,method=data?'POST':'GET')=>{
  const response=await client.fetch(url,{method,data,headers:{'X-CSRF-Token':csrfToken}});
  const status=response.status(),body=await response.json();
  if(expected!==null)assert.equal(status,expected,method+' '+url+' '+JSON.stringify(body));
  if(status>=400&&status<500)assert.deepEqual(body,{error:'This could not be done. Refresh the page, check what you entered and try again. If it still fails, ask your workspace owner.',code:'REQUEST_REFUSED'});
  return expected===null?{status,body}:body;
 };
}

test('Sales targets use immutable monthly team snapshots over production HTTPS and PostgreSQL',async t=>{
 const {origin,accounts,tenantPool,grantMembership,database}=await createProductionHarness(root,cleanup=>t.after(cleanup),{includeStaff:true});
 const {desktop:a,mobile:b}=accounts,{tenantId}=a;
 const [owner,staff,viewer,other]=await Promise.all([a.owner,a.staff,a.viewer,b.owner].map(user=>login(t,origin,user)));
 const admin=await login(t,origin,b.viewer,()=>grantMembership({tenantId,identityId:b.viewer.identityId,role:'admin'}));
 const rows=async(sql,...params)=>(await tenantPool.withTenantSession(tenantId,db=>db.query(sql,[tenantId,...params]))).rows;
 const audit=id=>rows(`SELECT actor_identity_id,action,target_type,details FROM wimblo_platform.sensitive_audit
  WHERE tenant_id=$1 AND target_id=$2`,id);
 const modules=createModuleService({tenantPool});
 const enable=account=>modules.enable({tenantId:account.tenantId,code:'sales',expectedVersion:0,actorIdentityId:account.owner.identityId,reason:'Local target tests'});
 await owner(path+'?month=2027-01&currency=USD',undefined,403);
 const enabled=await enable(a);
 await enable(b);
 const roster={identityIds:[a.staff.identityId,a.viewer.identityId]};
 const teams='/api/auth/teams';
 const createTeam=async name=>(await owner(teams,{...roster,name},201)).team;
 const first=await createTeam('Coastal');
 const second=await createTeam('Field');
 const {teamId}=first;
 const stages=['Discovery','Won','Lost'].map((name,i)=>({
  name,stageId:randomUUID(),position:i+1,kind:['open','won','lost'][i],probability:[50,100,0][i]
 }));
 const pipelineId=randomUUID();
 await owner('/api/crm/pipelines/default',{pipelineId,name:'Fund development',stages},201);
 const {party}=await staff('/api/crm/people',{firstName:'Sales',lastName:'Test',displayName:'Sales Test',status:'active'},201);
 async function deal(expectedCloseDate,expectedValueCents,currency='USD',ownerIdentityId=a.staff.identityId,currencyScale){
  const leadId=randomUUID(),opportunityId=randomUUID();
  const scale=currencyScale===undefined?{}:{currencyScale};
  const terms={leadId,partyId:party.partyId,pipelineId,stageId:stages[0].stageId,
   source:'Referral',ownerIdentityId,expectedValueCents,currency,probability:50,expectedCloseDate};
  const conversion={opportunityId,expectedVersion:1,name:'Renewal',probability:50,expectedCloseDate};
  const convert='/api/crm/leads/'+leadId+'/convert';
  if(currencyScale!==undefined){
   await staff('/api/crm/leads',terms,400);
   await staff('/api/crm/leads',{...terms,currencyScale:3-currencyScale},400);
  }
  const {lead}=await staff('/api/crm/leads',{...terms,...scale},201);
  assert.equal(lead.currencyScale,currencyScale);
  if(currencyScale!==undefined){
   await staff(convert,conversion,400);
   await staff(convert,{...conversion,currencyScale:3-currencyScale},400);
  }
  const {opportunity}=await staff(convert,{...conversion,...scale},201);
  assert.equal(opportunity.currencyScale,currencyScale);
  assert.equal(opportunity.amountCents,expectedValueCents);
  return opportunityId;
 }
 const won=await deal('2099-05-23',12075);
 const move=(id,index,expectedVersion)=>staff('/api/crm/opportunities/'+id+'/stage',{stageId:stages[index].stageId,expectedVersion});
 await move(won,1,1);
 await move(won,0,2);
 await move(won,1,3);
 const [{month}]=await rows(`SELECT to_char(max(at) AT TIME ZONE 'UTC','YYYY-MM') AS month FROM opportunity_stage_events
  WHERE tenant_id=$1 AND opportunity_id=$2 AND to_stage_id=$3`,won,stages[1].stageId);
 const query=path+'?month='+month+'&currency=USD';
 const read=()=>owner(query);
 const directory=(await read()).teams;
 const token=id=>directory.find(team=>team.teamId===id).rosterToken;
 assert.match(token(teamId),/^[a-f0-9]{64}$/);
 const create={rosterToken:token(teamId),month,currency:'USD',teamId,teamVersion:1,expectedVersion:0,targetCents:50000,requestId:randomUUID()};
 const command=extra=>{
  const body={...create,requestId:randomUUID(),...extra};
  if(body.expectedVersion)delete body.rosterToken;
  else body.rosterToken=token(body.teamId);
  return body;
 };
 const at=async id=>(await read()).targets.find(target=>target.teamId===id);

 await t.test('invalid terms, staff, viewer, foreign and stale team writes leave no targets',async()=>{
  for(const actor of [staff,viewer]){
   await actor(query,undefined,403);
   await actor(path,create,403);
  }
  assert.deepEqual((await other(query)).teams,[]);
  await other(path,create,409);
  for(const bad of [{targetCents:0},{targetCents:1.5},{month:'2027-13'},{tenantId:b.tenantId},{currency:'ZZZ'}]){
   await owner(path,command(bad),400);
  }
  await owner(path,command({teamVersion:2}),409);
  await owner(path,{...create,rosterToken:'0'.repeat(64)},409);
  assert.deepEqual((await read()).targets,[]);
  assert.deepEqual(await audit(create.requestId),[]);
 });

 await t.test('exact actor retries write one revision and a single tenant audit',async()=>{
  const receipt=await owner(path,create,201);
  assert.deepEqual(receipt,{teamId,month,currency:'USD',version:1,targetCents:create.targetCents,requestId:create.requestId});
  assert.deepEqual(await owner(path,create),receipt);
  await admin(path,create,409);
  await owner(path,{...create,targetCents:1},409);
  assert.deepEqual(await audit(create.requestId),[{actor_identity_id:a.owner.identityId,action:'sales.target.created',target_type:'sales_team_target',details:{version:1}}]);
  assert.deepEqual((await other(query)).targets,[]);
  assert.deepEqual(await tenantPool.withTenantSession(b.tenantId,async db=>(await db.query('SELECT team_id FROM sales_team_targets')).rows),[]);
  assert.deepEqual((await admin(query)).targets,(await read()).targets);
 });

 await t.test('the tenant role cannot alter a prior revision, substitute an owner or skip a revision',async()=>{
  const insert=(actor,member,version,context=actor)=>tenantPool.withTransaction(tenantId,async db=>{
   if(context)await db.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[context]);
   return db.query(`INSERT INTO sales_team_targets
   (tenant_id,team_id,team_name,team_version,member_ids,month,currency,target_cents,version,request_id,actor_identity_id)
   SELECT tenant_id,team_id,team_name,team_version,ARRAY[$3::uuid],month,currency,target_cents+1,$4,$5,$6
   FROM sales_team_targets WHERE tenant_id=$1 AND team_id=$2 AND version=1`,[tenantId,teamId,member,version,randomUUID(),actor]);
  });
  const refused=code=>error=>error.detail?.pgCode===code;
  await assert.rejects(()=>rows('UPDATE sales_team_targets SET target_cents=1 WHERE tenant_id=$1'),refused('42501'));
  await assert.rejects(()=>insert(a.staff.identityId,a.staff.identityId,2),refused('42501'));
  await assert.rejects(()=>insert(a.owner.identityId,a.viewer.identityId,2),refused('23514'));
  await assert.rejects(()=>insert(a.owner.identityId,a.staff.identityId,3),refused('23514'));
  await assert.rejects(()=>insert(a.owner.identityId,a.staff.identityId,2,null),refused('42501'));
  await assert.rejects(()=>insert(a.owner.identityId,a.staff.identityId,2,b.viewer.identityId),refused('42501'));
  assert.equal((await at(teamId)).version,1);
 });

 await t.test('open deals use expected month, wins use actual UTC month once per deal, and overlapping teams remain independent',async()=>{
  const date=month+'-15';
  await deal(date,10001);
  await deal(date,10001);
  await deal(date,99999,'EUR');
  await deal(date,99999,'USD',null);
  await deal('2099-05-23',99999);
  await move(await deal(date,99999),2,1);
  await admin(path,command({teamId:second.teamId,targetCents:65000}),201);
  const report=await read();
  assert.equal(report.targets.length,2);
  for(const target of report.targets){
   assert.equal(target.memberCount,1);
   assert.equal(target.wonCents,'12075');
   assert.equal(target.wonCount,1);
   assert.equal(target.openCents,'20002');
   assert.equal(target.openCount,2);
   assert.equal(target.weightedCents,'10001');
   assert.equal('memberIds' in target,false);
  }
  assert.deepEqual((await owner(path+'?month='+month+'&currency=EUR')).targets,[]);
  assert.deepEqual((await owner(path+'?month=2099-05&currency=USD')).targets,[]);
 });

 await t.test('JPY and KWD quotas preserve minor units through conversion, monthly forecasts and report previews',async()=>{
  const fixtures=[
   {currency:'JPY',currencyScale:0,amount:123,weighted:'62',targetCents:2345,text:'JPY 123'},
   {currency:'KWD',currencyScale:3,amount:1234,weighted:'617',targetCents:45678,text:'KWD 1.234'}
  ];
  for(const {currency,currencyScale,amount,targetCents} of fixtures){
   const filter=path+'?month='+month+'&currency='+currency;
   await owner(filter,undefined,400);
   await owner(filter+'&currencyScale='+(3-currencyScale),undefined,400);
   const body=command({teamId:second.teamId,currency,targetCents});
   await owner(path,body,400);
   await owner(path,{...body,currencyScale:3-currencyScale},400);
   const request={...body,currencyScale};
   const saved=await owner(path,request,201);
   assert.equal(saved.currencyScale,currencyScale);
   assert.equal(saved.targetCents,targetCents);
   assert.deepEqual(await owner(path,request),saved);
   const dealId=await deal(month+'-15',amount,currency,a.staff.identityId,currencyScale);
   if(currency==='KWD'){
    const immutable=error=>error.detail?.pgCode==='23514';
    await assert.rejects(()=>rows('UPDATE opportunities SET currency_scale=NULL WHERE tenant_id=$1 AND opportunity_id=$2',dealId),immutable);
    // BHD also uses three places, so a scale check alone cannot prevent this mutation.
    await assert.rejects(()=>rows(`UPDATE leads SET currency='BHD' WHERE tenant_id=$1 AND lead_id=(
     SELECT lead_id FROM opportunities WHERE tenant_id=$1 AND opportunity_id=$2)`,dealId),immutable);
   }
  }
  for(const {currency,currencyScale,amount,weighted,targetCents,text} of fixtures){
   const report=await owner(path+'?month='+month+'&currency='+currency+'&currencyScale='+currencyScale);
   assert.equal(report.currencyScale,currencyScale);
   assert.equal(report.targets.length,1);
   const [target]=report.targets;
   assert.equal(target.teamId,second.teamId);
   assert.equal(target.targetCents,targetCents);
   assert.equal(target.openCount,1);
   assert.equal(target.openCents,String(amount));
   assert.equal(target.weightedCents,weighted);
   assert.equal(target.wonCents,'0');
   for(const [dataset,formatted,legacy] of [['opportunities','amountText','amountCents'],['leads','expectedValueText','expectedValueCents']]){
    const definition={dataset,columns:[formatted,legacy,'currency'],filters:[{field:'currency',operator:'eq',value:currency}]};
    const preview=await owner('/api/crm/reports/execute',{definition});
    assert.deepEqual(preview.rows,[{[formatted]:text,[legacy]:null,currency}]);
   }
  }
  assert.equal((await at(second.teamId)).targetCents,65000);
 });

 await t.test('roster edits preserve the first snapshot while ownership changes affect current attribution',async()=>{
  await owner(teams+'/'+teamId,{name:'Renamed',identityIds:[b.viewer.identityId],archived:false,expectedVersion:1});
  const revised=command({targetCents:55000,expectedVersion:1});
  await owner(path,revised,201);
  const saved=await at(teamId);
  assert.equal(saved.teamVersion,1);
  assert.equal(saved.teamName,'Coastal');
  assert.equal(saved.wonCents,'12075');
  assert.equal(saved.version,2);
  assert.deepEqual(await audit(revised.requestId),[{actor_identity_id:a.owner.identityId,action:'sales.target.updated',target_type:'sales_team_target',details:{version:2}}]);
  await staff('/api/crm/subjects/'+won+'/owner',{newOwnerIdentityId:b.viewer.identityId,expectedVersion:1},200,'PATCH');
  assert.equal((await at(teamId)).wonCents,'0');
  assert.equal((await at(second.teamId)).wonCount,0);
  assert.equal((await owner(path,create)).version,1);
  assert.equal((await at(teamId)).version,2);
 });

 await t.test('competing writers cannot overwrite a target or mutate its earlier rows',async()=>{
  const writes=[56000,57000].map(targetCents=>command({targetCents,expectedVersion:2}));
  const results=await Promise.all(writes.map(body=>owner(path,body,null)));
  assert.deepEqual(results.map(r=>r.status).sort(),[201,409]);
  const winner=results.findIndex(r=>r.status===201);
  assert.equal((await at(teamId)).targetCents,writes[winner].targetCents);
  assert.deepEqual(await audit(writes[1-winner].requestId),[]);
  assert.deepEqual(await rows('SELECT version FROM sales_team_targets WHERE tenant_id=$1 AND team_id=$2 ORDER BY version',teamId),[{version:1},{version:2},{version:3}]);
  const [rights]=await rows(`SELECT has_table_privilege('sales_team_targets','UPDATE') AS edit,
   has_table_privilege('sales_team_targets','DELETE') AS remove,has_table_privilege('sales_team_targets','TRUNCATE') AS clear
   FROM sales_team_targets WHERE tenant_id=$1 LIMIT 1`);
  assert.deepEqual(rights,{edit:false,remove:false,clear:false});
 });

 await t.test('a failed audit rolls back the target update',async()=>{
  const url=localDatabaseUrl();
  url.pathname='/'+database;
  const db=createPostgresPool({connectionString:url.toString(),max:1,acquireAttempts:1});
  try{
   await db.withAdminSession(async session=>{
    await session.query(`CREATE FUNCTION reject_target_audit() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN IF NEW.action LIKE 'sales.target.%' THEN RAISE EXCEPTION 'Synthetic target audit failure'; END IF; RETURN NEW; END $$`);
    await session.query('CREATE TRIGGER reject_target_audit BEFORE INSERT ON wimblo_platform.sensitive_audit FOR EACH ROW EXECUTE FUNCTION reject_target_audit()');
   });
   const before=await read();
   const failed=command({targetCents:60000,expectedVersion:3});
   const result=await owner(path,failed,null);
   assert.ok([500,503].includes(result.status));
   assert.deepEqual(await read(),before);
   assert.deepEqual(await audit(failed.requestId),[]);
  }finally{
   try{await db.withAdminSession(async session=>{
    await session.query('DROP TRIGGER IF EXISTS reject_target_audit ON wimblo_platform.sensitive_audit');
    await session.query('DROP FUNCTION IF EXISTS reject_target_audit()');
   });}finally{await db.end();}
  }
 });

 await t.test('archival preserves history, suspension blocks writes and disabled Sales denies reports',async()=>{
  await owner(teams+'/'+teamId,{name:'Renamed',identityIds:[],archived:true,expectedVersion:2});
  await owner(path,command({expectedVersion:3,targetCents:60000}),409);
  assert.equal((await at(teamId)).version,3);
  const scope={tenantId,code:'sales',reason:'Local target lifecycle'};
  const paused=await modules.suspend({...scope,expectedVersion:enabled.version});
  assert.equal((await read()).targets.length,2);
  await owner(path,command({teamId:second.teamId,expectedVersion:1,targetCents:70000}),403);
  const retiring=await modules.beginRetirement({...scope,expectedVersion:paused.version,dependencyReview:true,exportReview:true});
  await modules.disable({...scope,expectedVersion:retiring.version});
  await owner(query,undefined,403);
 });
});
