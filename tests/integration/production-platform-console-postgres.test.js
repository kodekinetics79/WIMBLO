import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {request as httpsRequest} from 'node:https';
import {fileURLToPath} from 'node:url';
import {totp} from '../../server/mfa.js';
import {
 applicationRoleGrants,assertControlPlaneRole,assertRowLevelSecurityEffective,createPostgresPool,PERSISTENCE_CODES
} from '../../server/persistence/index.js';
import {assertMigratable} from '../../server/production/migrate.js';
import {createControlRepository} from '../../server/production/controlRepository.js';
import {createGlobalMfaService} from '../../server/production/mfaService.js';
import {grantOperator,revokeOperator} from '../../server/production/platformOperators.js';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));

test('platform operators manage workspaces without reading business data; tenants cannot act as operators',async t=>{
 const harness=await createProductionHarness(root,cleanup=>t.after(cleanup));
 const {origin,accounts,database,mfaKey,rewindAuthenticator,tenantPool}=harness;
 const url=localDatabaseUrl();url.pathname='/'+database;
 const owner=createPostgresPool({connectionString:url.toString(),max:4,acquireAttempts:1});
 t.after(()=>owner.end());
 const rows=async(sql,args=[])=>(await owner.withAdminSession(s=>s.query(sql,args))).rows;

 let cookie='',csrf='';
 const call=(method,route,body,headers={})=>new Promise((resolve,reject)=>{
  const request=httpsRequest(origin+route,{method,rejectUnauthorized:false,headers:{Origin:origin,'Content-Type':'application/json',...(cookie?{Cookie:cookie}:{}),...(csrf?{'X-CSRF-Token':csrf}:{}),...headers}},res=>{
   let raw='';res.setEncoding('utf8');res.on('data',data=>{raw+=data;});
   res.on('end',()=>{try{resolve({status:res.statusCode,data:raw?JSON.parse(raw):null,cookie:res.headers['set-cookie']?.[0]});}catch(error){reject(error);}});
  });
  request.on('error',reject);request.end(body?JSON.stringify(body):undefined);
 });

 const email=`operator-${randomUUID()}@example.test`,password=randomBytes(24).toString('base64url');
 const repository=createControlRepository({pool:owner});
 const mfa=createGlobalMfaService({repository,key:mfaKey,clock:()=>Date.now()-60_000});
 let secret,asked=0;
 const operator=await grantOperator({pool:owner,repository,mfa,email,displayName:'Operator One',password,
  confirmCode:async enrollment=>{secret=enrollment.secret;return ++asked===1?'000000':totp(secret,Date.now()-60_000);}});
 assert.equal(operator.recoveryCodes.length,8);
 assert.equal(asked,2,'a mistyped authenticator code is asked for again');

 // An identity that belongs to a workspace can never be an operator.
 await assert.rejects(grantOperator({pool:owner,repository,mfa,email:accounts.desktop.owner.email,displayName:'Nope',password,confirmCode:async()=>''}),/workspace member/i);

 const signIn=async({mistype=false}={})=>{
  cookie='';csrf='';
  await rewindAuthenticator(operator.identityId);
  const first=await call('POST','/api/platform/login',{email,password});
  assert.equal(first.status,200);
  if(mistype){
   const failures=async()=>(await rows("SELECT count(*)::int AS n FROM wimblo_platform.control_audit WHERE action='platform.sign_in_failed' AND identity_id=$1",[operator.identityId]))[0].n;
   const before=await failures();
   assert.notEqual((await call('POST','/api/platform/verify',{challengeToken:first.data.challengeToken,code:'abc'})).status,200);
   assert.equal(await failures(),before+1,'a wrong code is recorded against the operator');
  }
  const second=await call('POST','/api/platform/verify',{challengeToken:first.data.challengeToken,code:totp(secret)});
  assert.equal(second.status,200);
  assert.match(second.cookie,/^wimblo_platform_session=.+; Path=\/api\/platform; .*HttpOnly; SameSite=Strict/);
  cookie=second.cookie.split(';')[0];csrf=second.data.csrfToken;
 };

 await t.test('the console page is served at its own address and nothing else falls back to it',async()=>{
  const status=path=>new Promise((resolve,reject)=>httpsRequest(origin+path,{rejectUnauthorized:false},res=>{res.resume();resolve(res.statusCode);}).on('error',reject).end());
  assert.equal(await status('/platform'),200);
  assert.equal(await status('/platform-admin'),404);
 });

 await t.test('no session, wrong password and a workspace owner are all refused alike',async()=>{
  assert.equal((await call('GET','/api/platform/workspaces')).status,401);
  const wrong=await call('POST','/api/platform/login',{email,password:password+'x'});
  const tenantOwner=await call('POST','/api/platform/login',{email:accounts.desktop.owner.email,password:accounts.desktop.owner.password});
  assert.deepEqual([wrong.status,tenantOwner.status],[401,401]);
  assert.deepEqual(wrong.data,tenantOwner.data);
  assert.equal((await rows("SELECT count(*)::int AS n FROM wimblo_platform.control_audit WHERE action='platform.sign_in_failed' AND identity_id=$1",[operator.identityId]))[0].n,1);
 });

 const {tenantId}=accounts.desktop;
 let version;

 await t.test('lists workspace metadata only',async()=>{
  await signIn({mistype:true});
  const listed=await call('GET','/api/platform/workspaces');
  assert.equal(listed.status,200);
  const workspace=listed.data.workspaces.find(item=>item.tenantId===tenantId);
  assert.deepEqual(Object.keys(workspace).sort(),['createdAt','lifecycleVersion','members','modules','name','status','tenantId']);
  assert.equal(workspace.status,'active');assert.equal(workspace.members,2);assert.deepEqual(workspace.modules,['core']);
  version=workspace.lifecycleVersion;
 });

 const change=(status,expectedVersion,reason='Requested by the customer',target=tenantId)=>call('POST',`/api/platform/workspaces/${target}/status`,{status,expectedVersion,reason});

 await t.test('a status change needs the CSRF token, a reason, a current version and an allowed transition',async()=>{
  const token=csrf;csrf='';
  assert.equal((await change('suspended',version)).status,403);
  csrf=token;
  assert.equal((await change('suspended',version,'')).status,400);
  assert.equal((await change('closed',version)).status,400);
  assert.equal((await change('suspended',version+5)).status,409);
  assert.equal((await change('active',version)).status,409);
  assert.equal((await change('suspended',1,'Reason text',randomUUID())).status,404);
  assert.equal((await rows('SELECT status FROM tenants WHERE tenant_id=$1',[tenantId]))[0].status,'active');
 });

 await t.test('suspending ends tenant access and is recorded; reactivating restores sign-in',async()=>{
  const user=accounts.desktop.owner,operatorCookie=cookie,operatorCsrf=csrf;
  const tenantSignIn=async()=>{
   cookie='';csrf='';await rewindAuthenticator(user.identityId);
   const first=await call('POST','/api/auth/login',{email:user.email,password:user.password});
   const result=first.status===200?await call('POST','/api/auth/mfa/verify',{challengeToken:first.data.challengeToken,code:totp(user.secret)}):first;
   const session=result.cookie?.split(';')[0]??'';
   cookie=operatorCookie;csrf=operatorCsrf;
   return {status:result.status,session};
  };
  const me=async session=>(await call('GET','/api/auth/me',null,{Cookie:session})).status;
  const tenant=await tenantSignIn();
  assert.equal(await me(tenant.session),200);
  // A tenant session is not an operator session.
  assert.equal((await call('GET','/api/platform/workspaces',null,{Cookie:tenant.session})).status,401);

  const suspended=await change('suspended',version);
  assert.equal(suspended.status,200);assert.equal(suspended.data.lifecycleVersion,version+1);
  assert.notEqual(await me(tenant.session),200);
  assert.notEqual((await tenantSignIn()).status,200);
  assert.equal((await change('active',version+1,'Issue resolved')).status,200);
  assert.equal((await tenantSignIn()).status,200);

  const activity=await call('GET','/api/platform/activity');
  assert.equal(activity.status,200);
  const changes=activity.data.events.filter(event=>event.action==='platform.workspace.status');
  assert.deepEqual(changes.map(event=>[event.from,event.to]),[['suspended','active'],['active','suspended']]);
  assert.equal(changes[1].reason,'Requested by the customer');
  assert.equal(changes[0].actor,'Operator One');
 });

 await t.test('a function switch applies to the workspace at once: read-only, off, then on again',async()=>{
  const user=accounts.desktop.owner,operatorCookie=cookie,operatorCsrf=csrf;
  cookie='';csrf='';await rewindAuthenticator(user.identityId);
  // Another client address: the earlier sign-ins use up this one's allowance.
  const from={'X-Forwarded-For':'203.0.113.20'};
  const first=await call('POST','/api/auth/login',{email:user.email,password:user.password},from);
  const second=await call('POST','/api/auth/mfa/verify',{challengeToken:first.data.challengeToken,code:totp(user.secret)},from);
  assert.equal(second.status,200,JSON.stringify([first.status,first.data,second.data]));
  const member={Cookie:second.cookie.split(';')[0],'X-CSRF-Token':second.data.csrfToken};
  cookie=operatorCookie;csrf=operatorCsrf;
  const asMember=(method,route,body)=>call(method,route,body,member);
  const set=(key,mode,reason='Asked for by the customer',target=tenantId)=>call('POST',`/api/platform/workspaces/${target}/functions/${key}`,{mode,reason});
  const code=async(method,route,body)=>(await asMember(method,route,body)).data?.code;

  const listed=await call('GET',`/api/platform/workspaces/${tenantId}/functions`);
  assert.equal(listed.status,200);
  assert.ok(listed.data.functions.length>40&&listed.data.functions.every(item=>item.mode==='on'));
  assert.equal((await set('core.tasks','off','')).status,400);
  assert.equal((await set('core.tasks','hidden')).status,400);
  assert.equal((await set('core.nothing','off')).status,404);
  assert.equal((await set('core.tasks','off','Reason text',randomUUID())).status,404);
  const token=csrf;csrf='';assert.equal((await set('core.tasks','off')).status,403);csrf=token;
  assert.equal((await call('POST',`/api/platform/workspaces/${tenantId}/functions/core.tasks`,{mode:'off',reason:'Member try'},member)).status,401);

  assert.equal((await asMember('GET','/api/crm/due-tasks?through=2026-12-29')).status,200);
  assert.equal((await set('core.tasks','read_only')).status,200);
  assert.equal((await asMember('GET','/api/crm/due-tasks?through=2026-12-29')).status,200);
  assert.equal(await code('POST','/api/crm/subjects/'+randomUUID()+'/tasks',{}),'FUNCTION_READ_ONLY');
  assert.equal((await set('core.tasks','off')).status,200);
  assert.equal(await code('GET','/api/crm/due-tasks?through=2026-12-29'),'FUNCTION_OFF');
  assert.deepEqual((await asMember('GET','/api/function-controls')).data,{functions:[{key:'core.tasks',module:'core',label:'Tasks and follow-ups',mode:'off'}]});
  assert.equal((await set('core.tasks','on','Restored')).status,200);
  assert.equal((await asMember('GET','/api/crm/due-tasks?through=2026-12-29')).status,200);

  // A connected application signs in with its credential, not a session, and is switched off all the same.
  const enabled=await asMember('POST','/api/crm/connection',{action:'issue',expectedVersion:0});
  assert.equal(enabled.status,200);
  const read=()=>call('GET','/api/v1/relationships',null,{Authorization:'Bearer '+enabled.data.credential});
  cookie='';
  assert.equal((await read()).status,200);
  cookie=operatorCookie;
  assert.equal((await set('core.connections','off')).status,200);
  cookie='';
  assert.notEqual((await read()).status,200);
  cookie=operatorCookie;
  assert.equal((await set('core.connections','read_only')).status,200);
  cookie='';
  assert.equal((await read()).status,200,'read-only still lets a connected application read');
  cookie=operatorCookie;
  assert.equal((await call('GET','/api/platform/workspaces/00000000-0000-4000-8000-000000000000/functions')).status,404);
  assert.equal((await set('core.connections','on','Restored')).status,200);

  const changes=(await call('GET','/api/platform/activity')).data.events.filter(event=>event.action==='platform.function.control');
  assert.equal(changes.length,6);
  assert.deepEqual([changes.at(-1).function,changes.at(-1).from,changes.at(-1).to,changes.at(-1).actor],['core.tasks','on','read_only','Operator One']);
 });

 await t.test('the database itself refuses the tenant role and unlisted writes',async()=>{
  const denied=sql=>assert.rejects(tenantPool.withTenantSession(tenantId,s=>s.query(sql,[])),error=>error.code===PERSISTENCE_CODES.ISOLATION);
  await denied(`SELECT * FROM wimblo_platform.platform_workspaces('${operator.identityId}')`);
  await denied('SELECT * FROM wimblo_platform.platform_operators');
  await denied('SELECT * FROM wimblo_platform.operator_sessions');
  await denied('SELECT * FROM wimblo_platform.tenant_function_controls');
  await denied(`SELECT * FROM wimblo_platform.function_controls('${tenantId}')`);
  await denied(`SELECT wimblo_platform.platform_set_function_control('${operator.identityId}','${tenantId}','core.tasks','off','Tenant role try')`);
  assert.equal((await rows(`SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='wimblo_platform' AND p.proname='mirror_sensitive_event'
      AND EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE')`))[0].n,0,
   'the audit mirror trigger function must not be attachable by any role');
 });

 await t.test('a revoked operator loses access at once',async()=>{
  assert.equal((await call('GET','/api/platform/me')).status,200);
  // Revoked while a status change waits for the workspace row: the change is refused, not applied.
  await owner.withAdminSession(async holder=>{
   await holder.query('BEGIN');
   await holder.query('SELECT 1 FROM public.tenants WHERE tenant_id=$1 FOR UPDATE',[tenantId]);
   const change=rows("SELECT wimblo_platform.platform_set_workspace_status($1,$2,0,'suspended','race') AS result",[operator.identityId,tenantId]);
   while(!(await rows("SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%platform_set_workspace_status%' AND pid<>pg_backend_pid()")).length)
    await new Promise(resolve=>setTimeout(resolve,20));
   await revokeOperator({pool:owner,email});
   await holder.query('COMMIT');
   assert.equal((await change)[0].result,'refused');
  });
  assert.equal((await call('GET','/api/platform/me')).status,401);
  assert.equal((await call('GET','/api/platform/workspaces')).status,401);
  // A second client address: this file alone uses up one address's sign-in allowance.
  const again=await call('POST','/api/platform/login',{email,password},{'X-Forwarded-For':'203.0.113.9'});
  assert.equal(again.status,401);
 });

 await t.test('startup checks refuse a tenant role that can reach an unprotected relation or bypass role',async()=>{
  const [{role}]=(await tenantPool.withAdminSession(s=>s.query('SELECT current_user AS role'))).rows;
  const check=()=>tenantPool.withAdminSession(s=>assertRowLevelSecurityEffective(s));
  const run=sql=>owner.withAdminSession(s=>s.query(sql));
  await check();
  await run('CREATE VIEW public.leaky_tenants AS SELECT * FROM tenants');
  await run(`GRANT SELECT ON public.leaky_tenants TO "${role}"`);
  await assert.rejects(check(),/leaky_tenants/);
  await run('DROP VIEW public.leaky_tenants');
  await run('CREATE TABLE public.unlisted_notes(tenant_id uuid, body text)');
  await run(`GRANT SELECT ON public.unlisted_notes TO "${role}"`);
  await assert.rejects(check(),/unlisted_notes/);
  await run('DROP TABLE public.unlisted_notes');
  await run(`CREATE FUNCTION public.leak() RETURNS bigint LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public AS 'SELECT count(*) FROM public.tenants'`);
  await assert.rejects(check(),/leak\(\)/);
  await run('DROP FUNCTION public.leak()');
  // Forced row-level security alone is not enough: the table must be on the list.
  await run('CREATE TABLE public.open_policy(body text)');
  await run('ALTER TABLE public.open_policy ENABLE ROW LEVEL SECURITY');
  await run('ALTER TABLE public.open_policy FORCE ROW LEVEL SECURITY');
  await run('CREATE POLICY everyone ON public.open_policy USING (true)');
  await run(`GRANT DELETE ON public.open_policy TO "${role}"`);
  await assert.rejects(check(),/open_policy/);
  await run(`REVOKE ALL ON public.open_policy FROM "${role}"`);
  await run('CREATE SCHEMA side_door');
  await run('CREATE TABLE side_door.copies(body text)');
  await run(`GRANT USAGE ON SCHEMA side_door TO "${role}"`);
  await run(`GRANT SELECT ON side_door.copies TO "${role}"`);
  await assert.rejects(check(),/side_door\.copies/);
  await run(`REVOKE ALL ON SCHEMA side_door FROM "${role}"`);
  const bypass=`wimblo_bypass_${process.pid}_${randomBytes(4).toString('hex')}`;
  await run(`CREATE ROLE ${bypass} NOLOGIN BYPASSRLS`);
  t.after(async()=>{const admin=createPostgresPool({connectionString:localDatabaseUrl().toString(),max:1});await admin.withAdminSession(s=>s.query(`DROP ROLE IF EXISTS ${bypass}`));await admin.end();});
  await run(`GRANT ${bypass} TO "${role}"`);
  await assert.rejects(check(),new RegExp(bypass));
  await run(`REVOKE ${bypass} FROM "${role}"`);
  // Any membership is refused, including one that only allows SET ROLE into an ordinary role.
  await run(`ALTER ROLE ${bypass} NOBYPASSRLS`);
  await run(`GRANT ${bypass} TO "${role}" WITH INHERIT FALSE`);
  await assert.rejects(check(),new RegExp(bypass));
  await run(`REVOKE ${bypass} FROM "${role}"`);
  await check();
  // The migration refuses the same things before it moves the schema.
  const control=role.replace('_browser_t_','_browser_c_');
  const preflight=()=>owner.withAdminSession(s=>assertMigratable(s,{tenant:role,control}));
  await preflight();
  await run(`GRANT ${bypass} TO "${role}"`);
  await assert.rejects(preflight(),new RegExp(bypass));
  await run(`REVOKE ${bypass} FROM "${role}"`);
  await run(`GRANT USAGE ON SCHEMA side_door TO "${control}"`);
  await run(`GRANT SELECT ON side_door.copies TO "${control}"`);
  await assert.rejects(preflight(),/side_door\.copies/);
  await run(`REVOKE ALL ON SCHEMA side_door FROM "${control}"`);
  // Rights that row-level security does not cover.
  await run(`GRANT TRUNCATE ON public.parties TO "${role}"`);
  await assert.rejects(check(),/MAINTAIN on public\.parties/);
  await run(`REVOKE TRUNCATE ON public.parties FROM "${role}"`);
  await run(`GRANT CREATE ON SCHEMA public TO "${role}"`);
  await assert.rejects(check(),/CREATE on schema public/);
  await run(`REVOKE CREATE ON SCHEMA public FROM "${role}"`);
  await run(`ALTER ROLE "${role}" CREATEROLE`);
  await assert.rejects(check(),/CREATEROLE/);
  await assert.rejects(preflight(),/CREATEROLE/);
  await run(`ALTER ROLE "${role}" NOCREATEROLE`);
  const [{was}]=(await run("SELECT pg_get_userbyid(relowner) AS was FROM pg_class WHERE oid='public.parties'::regclass")).rows;
  await run(`ALTER TABLE public.parties OWNER TO "${role}"`);
  await assert.rejects(check(),/owns relation public\.parties/);
  await assert.rejects(preflight(),/owns relation public\.parties/);
  await run(`ALTER TABLE public.parties OWNER TO "${was}"`);
  for(const sql of applicationRoleGrants(role))await run(sql);
  await check();
 });

 await t.test('the web control role cannot grant itself an operator',async()=>{
  const [{role}]=(await tenantPool.withAdminSession(s=>s.query('SELECT current_user AS role'))).rows;
  const control=role.replace('_browser_t_','_browser_c_');
  const asControl=fn=>owner.withAdminSession(async s=>{await s.query(`SET ROLE "${control}"`);try{return await fn(s);}finally{await s.query('RESET ROLE');}});
  await asControl(assertControlPlaneRole);
  await owner.withAdminSession(s=>s.query('CREATE TABLE public.control_leak(body text)'));
  await owner.withAdminSession(s=>s.query(`GRANT SELECT ON public.control_leak TO "${control}"`));
  await assert.rejects(asControl(assertControlPlaneRole),/control_leak/);
  await owner.withAdminSession(s=>s.query(`REVOKE ALL ON public.control_leak FROM "${control}"`));
  await owner.withAdminSession(s=>s.query(`GRANT INSERT ON wimblo_platform.platform_operators TO "${control}"`));
  await assert.rejects(asControl(assertControlPlaneRole),/platform_operators/);
  await owner.withAdminSession(s=>s.query(`REVOKE INSERT ON wimblo_platform.platform_operators FROM "${control}"`));
  await owner.withAdminSession(s=>s.query(`GRANT SELECT ON wimblo_platform.tenant_function_controls TO "${control}"`));
  await assert.rejects(asControl(assertControlPlaneRole),/tenant_function_controls/);
  await owner.withAdminSession(s=>s.query(`REVOKE SELECT ON wimblo_platform.tenant_function_controls FROM "${control}"`));
  await owner.withAdminSession(s=>s.query(`GRANT DELETE ON wimblo_platform.control_audit TO "${control}"`));
  await assert.rejects(asControl(assertControlPlaneRole),/control_audit/);
 });
});
