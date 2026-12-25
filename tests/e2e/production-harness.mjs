import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:https';
import {once} from 'node:events';
import {build} from 'vite';
import react from '@vitejs/plugin-react';
import {applyMigrations,applicationRoleGrants,controlPlaneRoleGrants,createPostgresPool,SCHEMA_VERSION} from '../../server/persistence/index.js';
import {createControlRepository} from '../../server/production/controlRepository.js';
import {createGlobalMfaService} from '../../server/production/mfaService.js';
import {createSessionService} from '../../server/production/sessionService.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createProductionApp} from '../../server/production/app.js';
import {hashPassword} from '../../server/production/passwordHash.js';
import {totp} from '../../server/mfa.js';

const run=promisify(execFile);
const identifier=value=>{
 assert.match(value,/^[a-z_][a-z0-9_]{0,62}$/);
 return `"${value}"`;
};

export function localDatabaseUrl(value=process.env.WIMBLO_FOUNDATION_VERIFY_PG_URL||'postgres://wimblo_admin:wimblo-foundation@127.0.0.1:57733/wimblo_foundation'){
 const url=new URL(value);
 assert.ok(['postgres:','postgresql:'].includes(url.protocol),'Product E2E requires PostgreSQL');
 assert.equal(url.hostname,'127.0.0.1','Product E2E refuses a nonlocal PostgreSQL host');
 assert.equal(url.port,'57733','Product E2E requires disposable PostgreSQL at port 57733');
 // Connection query options can override the host/user in pg. Do not permit that escape hatch.
 assert.equal(url.search,'','Product E2E refuses PostgreSQL connection query overrides');
 return url;
}

// Only identities, memberships and core entitlement are provisioned. All business records start empty.
export async function createProductionHarness(root,onCleanupReady=()=>{}){
 const base=localDatabaseUrl();
 const stamp=`${process.pid}_${randomBytes(8).toString('hex')}`;
 const database=`wimblo_browser_${stamp}`,tenantRole=`wimblo_browser_t_${stamp}`,controlRole=`wimblo_browser_c_${stamp}`;
 const rolePassword=randomBytes(24).toString('hex'),mfaKey=randomBytes(32).toString('hex');
 const admin=createPostgresPool({connectionString:base.toString(),acquireAttempts:1,connectionTimeoutMs:3000,max:1});
 const pools=[],createdRoles=[];
 let directory,server,databaseCreated=false,cleanupPromise;
 const cleanup=()=>cleanupPromise??=(async()=>{
  const errors=[];
  const attempt=async action=>{try{await action();}catch(error){errors.push(error);}};
  if(server)await attempt(()=>new Promise((resolve,reject)=>{server.close(error=>error?reject(error):resolve());server.closeAllConnections();}));
  for(const pool of pools.reverse())await attempt(()=>pool.end());
  if(databaseCreated)await attempt(()=>admin.withAdminSession(session=>session.query(`DROP DATABASE ${identifier(database)} WITH (FORCE)`)));
  for(const role of createdRoles.reverse())await attempt(()=>admin.withAdminSession(session=>session.query(`DROP ROLE ${identifier(role)}`)));
  await attempt(()=>admin.end());
  if(directory)await attempt(()=>rm(directory,{recursive:true,force:true}));
  if(errors.length)throw new AggregateError(errors,`Disposable E2E cleanup failed (${database}): ${errors.map(error=>error.message).join('; ')}`);
 })();
 onCleanupReady(cleanup);
 try{
  await admin.withAdminSession(async session=>{
   for(const role of [tenantRole,controlRole]){
    await session.query(`CREATE ROLE ${identifier(role)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${rolePassword}'`);
    createdRoles.push(role);
   }
   await session.query(`CREATE DATABASE ${identifier(database)}`);databaseCreated=true;
  });
  const poolFor=role=>{
   const url=new URL(base);url.pathname=`/${database}`;
   if(role){url.username=role;url.password=rolePassword;}
   const pool=createPostgresPool({connectionString:url.toString(),max:4,acquireAttempts:1,connectionTimeoutMs:3000});pools.push(pool);return pool;
  };
  const owner=poolFor(),tenantPool=poolFor(tenantRole),controlPool=poolFor(controlRole);
  await owner.withAdminSession(async session=>{
   await applyMigrations(session);
   for(const sql of applicationRoleGrants(tenantRole))await session.query(sql);
   for(const sql of controlPlaneRoleGrants(controlRole))await session.query(sql);
  });
  const repository=createControlRepository({pool:controlPool});
  const modules=createModuleService({tenantPool});
  const accounts={};
  for(const viewport of ['desktop','mobile']){
   const tenantId=randomUUID();
   await owner.withAdminSession(session=>session.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,$2,'north-america','us-east-1','us-east-1')",[tenantId,`Browser ${viewport} ${stamp}`]));
   accounts[viewport]={tenantId};
   for(const role of ['owner','viewer']){
    const identityId=randomUUID(),email=`${role}-${viewport}-${stamp}@example.test`,password=randomBytes(24).toString('base64url');
    const identity=await repository.createIdentity({identityId,email,displayName:`Browser ${role}`,passwordHash:await hashPassword(password)});
    const membership=await repository.createMembership({membershipId:randomUUID(),tenantId,identityId,role});
    // Enroll using production services, then revoke the setup session. Browser login gets no injected cookie.
    // A prior TOTP step avoids reusing the enrollment code during the actual sign-in.
    const setupTime=Date.now()-60_000;
    const mfa=createGlobalMfaService({repository,key:mfaKey,clock:()=>setupTime});
    const sessions=createSessionService({repository,cookieName:'wimblo_session'});
    const setupSession=await sessions.issue({identity,membership,mfaVerifiedAt:null,recentAuthenticatedAt:new Date()});
    const enrollment=await mfa.beginEnrollment(identityId);
    await mfa.confirmEnrollment(identityId,totp(enrollment.secret,setupTime),{sessionToken:setupSession.token});
    await mfa.acknowledgeRecoveryCodes(identityId,{sessionToken:setupSession.token});
    accounts[viewport][role]={identityId,email,password,secret:enrollment.secret};
   }
   await modules.enable({tenantId,code:'core',expectedVersion:0,reason:'Local browser journey of admitted core',actorIdentityId:accounts[viewport].owner.identityId});
   const enabled=(await modules.list(tenantId)).filter(module=>module.state==='enabled');
   assert.deepEqual(enabled.map(module=>module.code),['core']);
   const initial=await tenantPool.withTenantSession(tenantId,session=>session.query('SELECT count(*)::int AS count FROM parties'));
   assert.equal(initial.rows[0].count,0,'Business records must not be seeded');
  }
  directory=await mkdtemp(join(tmpdir(),'wimblo-browser-'));
  // Use the production entry, real bundled assets and a separate temporary dist; never touch shared dist.
  await build({root,configFile:false,envFile:false,plugins:[react()],logLevel:'error',
   define:{'import.meta.env.VITE_WIMBLO_APP_MODE':JSON.stringify('production')},
   build:{outDir:join(directory,'dist'),emptyOutDir:true,minify:'esbuild'}});
  await run('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',join(directory,'key.pem'),'-out',join(directory,'cert.pem'),'-days','1','-subj','/CN=127.0.0.1'],{timeout:15_000});
  server=createServer({key:await readFile(join(directory,'key.pem')),cert:await readFile(join(directory,'cert.pem'))});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const origin=`https://127.0.0.1:${server.address().port}`;
  const config={processRole:'web',root:directory,appOrigin:origin,cookieName:'wimblo_session',mfaEncryptionKey:mfaKey,
   sessionSecret:randomBytes(48).toString('hex'),network:{trustedProxyCidrs:['127.0.0.1/32']},
   limits:{dbPoolMax:4,jobConcurrency:2,jobLeaseMs:30_000},http:{host:'127.0.0.1',port:server.address().port}};
  const securityEvents=[];
  server.on('request',createProductionApp({config,controlPool,tenantPool,log:event=>securityEvents.push(event)}));
  return {origin,accounts,tenantPool,securityEvents,database,schemaVersion:SCHEMA_VERSION,cleanup};
 }catch(error){
  try{await cleanup();}catch(cleanupError){throw new AggregateError([error,cleanupError],`${error.message}; ${cleanupError.message}`);}
  throw error;
 }
}
