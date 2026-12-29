import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {createControlRepository} from '../../server/production/controlRepository.js';
import {createGlobalMfaService} from '../../server/production/mfaService.js';
import {createSessionService} from '../../server/production/sessionService.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createProductionApp} from '../../server/production/app.js';
import {totp} from '../../server/mfa.js';
import {applyMigrations,applicationRoleGrants,controlPlaneRoleGrants,createPostgresPool} from '../../server/persistence/index.js';
import {SIGN_IN_AGAIN_MESSAGE} from '../../shared/signInAgain.js';

// The answer to an old sign-in, whole: it is not the answer to a missing role.
const signInAgain={status:403,body:{error:SIGN_IN_AGAIN_MESSAGE,code:'SIGN_IN_AGAIN'}};
const BASE_URL=process.env.WIMBLO_FOUNDATION_VERIFY_PG_URL||'postgres://wimblo_admin:wimblo-foundation@127.0.0.1:57733/wimblo_foundation';
const ident=value=>{assert.match(value,/^[a-z_][a-z0-9_]{0,62}$/);return `"${value}"`;};

test('module settings over HTTP: lifecycle, roles, stale version, dependency, recent sign-in and tenant isolation',async t=>{
 const parsed=new URL(BASE_URL);assert.equal(parsed.hostname,'127.0.0.1');assert.equal(parsed.port,'57733');assert.equal(parsed.search,'');
 const stamp=`${process.pid}_${randomUUID().slice(0,8)}`,database=`wimblo_mod_${stamp}`,tenantRole=`wimblo_mod_t_${stamp}`,controlRole=`wimblo_mod_c_${stamp}`,password='local-module-only';
 const admin=createPostgresPool({connectionString:BASE_URL,acquireAttempts:1,connectionTimeoutMs:3000}),pools=[];let server;
 t.after(async()=>{
  if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  for(const pool of pools.reverse())await pool.end().catch(()=>{});
  try{await admin.withAdminSession(async session=>{
   await session.query(`DROP DATABASE IF EXISTS ${ident(database)} WITH (FORCE)`);
   for(const role of [tenantRole,controlRole])await session.query(`DROP ROLE IF EXISTS ${ident(role)}`);
  });}finally{await admin.end();}
 });
 await admin.withAdminSession(async session=>{
  for(const role of [tenantRole,controlRole])await session.query(`CREATE ROLE ${ident(role)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${password}'`);
  await session.query(`CREATE DATABASE ${ident(database)}`);
 });
 const poolFor=role=>{const url=new URL(BASE_URL);url.pathname='/'+database;if(role){url.username=role;url.password=password;}const pool=createPostgresPool({connectionString:url.toString(),max:4});pools.push(pool);return pool;};
 const owner=poolFor(),tenantPool=poolFor(tenantRole),controlPool=poolFor(controlRole);
 await owner.withAdminSession(async session=>{await applyMigrations(session);for(const sql of applicationRoleGrants(tenantRole))await session.query(sql);for(const sql of controlPlaneRoleGrants(controlRole))await session.query(sql);});
 let time=Date.now();const clock=()=>new Date(time);
 const control=createControlRepository({pool:controlPool,clock}),modules=createModuleService({tenantPool,clock});
 const sessions=createSessionService({repository:control,clock:()=>time,cookieName:'wimblo_session'});
 const tenantA=randomUUID(),tenantB=randomUUID();
 await owner.withAdminSession(session=>session.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Tenant A','north-america','us-east-1','us-east-1'),($2,'Tenant B','north-america','us-east-1','us-east-1')",[tenantA,tenantB]));
 async function signIn(tenantId,role){
  const identityId=randomUUID();
  await control.createIdentity({identityId,email:`${identityId}@example.test`,displayName:role,passwordHash:'synthetic-adaptive-hash'});
  const membership=await control.createMembership({membershipId:randomUUID(),tenantId,identityId,role});
  const mfa=createGlobalMfaService({repository:control,key:'ab'.repeat(32),clock:()=>time}),enrollment=await mfa.beginEnrollment(identityId);
  await mfa.confirmEnrollment(identityId,totp(enrollment.secret,time));
  const issued=await sessions.issue({identity:await control.getIdentity(identityId),membership,mfaVerifiedAt:clock(),recentAuthenticatedAt:clock()});
  return {...issued,identityId};
 }
 const owners={a:await signIn(tenantA,'owner'),b:await signIn(tenantB,'owner')};
 const others={admin:await signIn(tenantA,'admin'),staff:await signIn(tenantA,'staff'),viewer:await signIn(tenantA,'viewer'),helper:await signIn(tenantA,'helper')};
 for(const [tenantId,who] of [[tenantA,owners.a],[tenantB,owners.b]])await modules.enable({tenantId,code:'core',expectedVersion:0,reason:'Module settings core',actorIdentityId:who.identityId});
 const config={processRole:'web',appOrigin:'https://crm.example.test',cookieName:'wimblo_session',mfaEncryptionKey:'ab'.repeat(32),sessionSecret:'session-secret-at-least-thirty-two-bytes-long',network:{trustedProxyCidrs:['127.0.0.1/32']},limits:{dbPoolMax:4,jobConcurrency:2,jobLeaseMs:30_000},http:{host:'127.0.0.1',port:3000}};
 server=createProductionApp({config,controlPool,tenantPool,clock}).listen(0,'127.0.0.1');await once(server,'listening');
 const call=async(who,path,body)=>{
  const response=await fetch(`http://127.0.0.1:${server.address().port}/api${path}`,{method:body?'POST':'GET',headers:{Cookie:`wimblo_session=${who.token}`,'X-Forwarded-Proto':'https',Origin:config.appOrigin,...(body?{'X-CSRF-Token':who.csrfToken,'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
  return {status:response.status,body:await response.json()};
 };
 const change=(who,code,action,version,extra={})=>call(who,`/modules/${code}/${action}`,{version,reason:'Module settings check',...extra});
 const events=async who=>(await call(who,'/modules')).body.modules.find(item=>item.code==='events');

 // Missing dependency: a tenant whose Core is paused is told which module to turn on.
 assert.equal((await change(owners.b,'core','suspend',1)).status,200);
 assert.deepEqual(await change(owners.b,'events','enable',0),{status:409,body:{error:'Turn on CRM Core first.',code:'CONFLICT_REFUSED'}});
 assert.equal((await change(owners.b,'core','enable',2)).status,200);

 assert.equal((await change(owners.a,'events','enable',0,{tenantId:tenantB})).status,200);
 assert.equal((await events(owners.a)).state,'enabled');
 assert.equal((await events(owners.b)).state,'disabled','the session tenant owns the write');
 assert.equal((await events(owners.b)).version,0);
 // Another tenant's version never satisfies this tenant.
 assert.equal((await change(owners.b,'events','suspend',1)).status,409);

 for(const role of ['staff','viewer','helper'])for(const action of ['enable','suspend','retire','disable'])
  assert.equal((await change(others[role],'events',action,1,{dependencyReview:true,exportReview:true})).status,403,`${role} ${action}`);

 assert.equal((await change(others.admin,'events','suspend',1)).status,200);
 const stale=await change(owners.a,'events','enable',1);
 assert.deepEqual(stale,{status:409,body:{error:'This could not be done. Refresh the page, check what you entered and try again. If it still fails, ask your workspace owner.',code:'REQUEST_REFUSED'}});
 const paused=await events(owners.a);
 assert.equal(paused.state,'suspended');assert.equal(paused.version,2);assert.deepEqual(paused.actions,['enable','retire']);

 // Retire, then turn off, one module all the way through the database.
 assert.equal((await change(owners.a,'events','retire',2,{dependencyReview:true,exportReview:true})).status,200);
 assert.equal((await change(owners.a,'events','disable',3)).status,200);
 const off=await events(owners.a);assert.equal(off.state,'disabled');assert.equal(off.version,4);assert.deepEqual(off.actions,['enable']);

 // Core is never retired or turned off, and is not offered either.
 const core=async()=>(await call(owners.a,'/modules')).body.modules.find(item=>item.code==='core');
 const refusal={status:409,body:{error:'CRM Core cannot be retired or turned off. You can pause it instead.',code:'CONFLICT_REFUSED'}};
 assert.deepEqual((await core()).actions,['suspend']);
 assert.deepEqual(await change(owners.a,'core','retire',1,{dependencyReview:true,exportReview:true}),refusal);
 assert.deepEqual(await change(owners.a,'core','disable',1),refusal);
 assert.equal((await core()).state,'enabled');assert.equal((await core()).version,1);

 // Two admins act on the same version at once: exactly one wins.
 assert.equal((await change(owners.a,'events','enable',4)).status,200);
 // Holding the tenant's lifecycle lock makes both requests wait on it, so they really do overlap.
 const race=await owner.withAdminSession(async session=>{
  let requests;
  await session.query('BEGIN');
  try{
   await session.query("SELECT pg_advisory_xact_lock(hashtextextended('wimblo:module:' || $1::text,0))",[tenantA]);
   requests=Promise.all([change(owners.a,'events','suspend',5),change(others.admin,'events','suspend',5)]);
   requests.catch(()=>{});
   const waiting=async()=>(await session.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype='advisory' AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())")).rows[0].n;
   let seen=0;
   for(const deadline=Date.now()+15_000;Date.now()<deadline&&(seen=await waiting())<2;)await new Promise(resolve=>setTimeout(resolve,50));
   assert.equal(seen,2,'both changes wait for the tenant lock');
  }finally{await session.query('ROLLBACK');}
  return requests;
 });
 assert.deepEqual(race.map(result=>result.status).sort(),[200,409]);
 const after=await events(owners.a);assert.equal(after.state,'suspended');assert.equal(after.version,6);

 time+=60*60*1000;
 assert.deepEqual(await change(owners.a,'events','enable',6),signInAgain,'an old sign-in cannot change modules');
 assert.equal((await events(owners.a)).state,'suspended');
});
