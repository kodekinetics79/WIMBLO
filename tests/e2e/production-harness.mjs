import assert from 'node:assert/strict';
import {createHmac,randomBytes,randomUUID} from 'node:crypto';
import {createLocalReceiver} from './core-local-receiver.mjs';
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
import {provisionTenant,deriveInvitationSecret} from '../../server/production/tenantProvisioning.js';
import {createTestPaymentProvider,disabledPaymentProvider} from '../../server/production/providers/paymentProvider.js';
import {createTestMarketingProvider,disabledMarketingProvider} from '../../server/production/providers/marketingProvider.js';
import {createProductionApp} from '../../server/production/app.js';
import {hashPassword} from '../../server/production/passwordHash.js';
import {createMfaSecretProtector,totp} from '../../server/mfa.js';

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

// Only identities, memberships and requested module entitlements are provisioned. All business records start empty.
export async function createProductionHarness(root,onCleanupReady=()=>{},{configureDocuments=null,enrollOwnersInBrowser=false,deliverInvitation=null,deliverCampaign=null,deliverPasswordReset=null,aiModel=null,smsProvider=undefined,invitationDelivery=null,includeStaff=false,noticeReceiver=null,localInbox=false,includeSales=false,includeFundraising=false,includeGrants=false,includeEvents=false,includePayments=false,paymentsTestOnly=false,includeIntelligence=false,includeMembership=false,includeService=false,includeMarketing=false,marketingTestOnly=false,includeVolunteer=false,includeHelper=false,paypalFetch=null,clock=null,ssoNetwork=null,quickbooks=null,quickbooksFetch}={}){
 const base=localDatabaseUrl();
 const stamp=`${process.pid}_${randomBytes(8).toString('hex')}`;
 const database=`wimblo_browser_${stamp}`,tenantRole=`wimblo_browser_t_${stamp}`,controlRole=`wimblo_browser_c_${stamp}`;
 const rolePassword=randomBytes(24).toString('hex'),mfaKey=randomBytes(32).toString('hex');
 const admin=createPostgresPool({connectionString:base.toString(),statementTimeoutMs:120000,acquireAttempts:1,connectionTimeoutMs:3000,max:1});
 const pools=[],createdRoles=[],documentCleanups=[];
 let directory,server,databaseCreated=false,cleanupPromise;
 const cleanup=()=>cleanupPromise??=(async()=>{
  const errors=[];
  const attempt=async action=>{try{await action();}catch(error){errors.push(error);}};
  if(server)await attempt(()=>new Promise((resolve,reject)=>{server.close(error=>error?reject(error):resolve());server.closeAllConnections();}));
  for(const cleanupDocument of documentCleanups.reverse())await attempt(cleanupDocument);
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
   for(const role of ['owner','viewer',...(includeStaff?['staff']:[]),...(includeHelper?['helper']:[])]){
    const identityId=randomUUID(),email=`${role}-${viewport}-${stamp}@example.test`,password=randomBytes(24).toString('base64url');
    const identity=await repository.createIdentity({identityId,email,displayName:`Browser ${role}`,passwordHash:await hashPassword(password)});
    const membership=await repository.createMembership({membershipId:randomUUID(),tenantId,identityId,role});
    if(enrollOwnersInBrowser&&role==='owner'){
     accounts[viewport][role]={identityId,email,password};
     continue;
    }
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
   if(includeSales)await modules.enable({tenantId,code:'sales',expectedVersion:0,reason:'Local Sales workflow only',actorIdentityId:accounts[viewport].owner.identityId});
   if(includeFundraising)await modules.enable({tenantId,code:'fundraising',expectedVersion:0,reason:'Local Fundraising workflow only',actorIdentityId:accounts[viewport].owner.identityId});
   if(includeService)await modules.enable({tenantId,code:'service',expectedVersion:0,reason:'Local case journey',actorIdentityId:accounts[viewport].owner.identityId});
   if(includePayments)await modules.enable({tenantId,code:'payments',expectedVersion:0,reason:'Local payment intent journey',actorIdentityId:accounts[viewport].owner.identityId});
   if(includeIntelligence)await modules.enable({tenantId,code:'intelligence',expectedVersion:0,reason:'Local task priority journey',actorIdentityId:accounts[viewport].owner.identityId});
   if(includeMembership)await modules.enable({tenantId,code:'membership',expectedVersion:0,reason:'Local program membership journey',actorIdentityId:accounts[viewport].owner.identityId});
   if(includeMarketing)await modules.enable({tenantId,code:'marketing',expectedVersion:0,reason:'Local email permissions journey',actorIdentityId:accounts[viewport].owner.identityId});
   if(includeVolunteer)await modules.enable({tenantId,code:'volunteer',expectedVersion:0,reason:'Local volunteer scheduling journey',actorIdentityId:accounts[viewport].owner.identityId});
   if(includeEvents)await modules.enable({tenantId,code:'events',expectedVersion:0,reason:'Local Events registration journey',actorIdentityId:accounts[viewport].owner.identityId});
   if(includeGrants)await modules.enable({tenantId,code:'grants',expectedVersion:0,reason:'Local Grants workflow only',actorIdentityId:accounts[viewport].owner.identityId});
   const enabled=(await modules.list(tenantId)).filter(module=>module.state==='enabled');
   assert.deepEqual(enabled.map(module=>module.code).sort(),['core',...(includeEvents?['events']:[]),...(includeFundraising?['fundraising']:[]),...(includeGrants?['grants']:[]),...(includeIntelligence?['intelligence']:[]),...(includeMarketing?['marketing']:[]),...(includeMembership?['membership']:[]),...(includePayments?['payments']:[]),...(includeSales?['sales']:[]),...(includeService?['service']:[]),...(includeVolunteer?['volunteer']:[])]);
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
  const config={processRole:'web',root:directory,appOrigin:origin,invitationDelivery,cookieName:'wimblo_session',mfaEncryptionKey:mfaKey,
   quickbooks,sessionSecret:randomBytes(48).toString('hex'),...(paypalFetch?{paypalGiving:{monthly:true}}:{}),network:{trustedProxyCidrs:['127.0.0.1/32']},
   limits:{dbPoolMax:4,jobConcurrency:2,jobLeaseMs:30_000},http:{host:'127.0.0.1',port:server.address().port}};
  const securityEvents=[];
  const inbox=localInbox?createLocalReceiver(createHmac('sha256',config.sessionSecret)
   .update('wimblo/crm-notice/v1').digest('base64url')):null;
  const documents=configureDocuments?await configureDocuments({tenantPool,registerCleanup:action=>documentCleanups.push(action)}):{};
  const marketingReceipts=[];
  const paymentReceipts=[];
  let paymentProvider=disabledPaymentProvider;
  if(paymentsTestOnly){
   assert.equal(includePayments,true);
   assert.equal(new URL(origin).hostname,'127.0.0.1');
   const adapter=createTestPaymentProvider();
   paymentProvider=Object.freeze({...adapter,simulate(input){
    const proof=adapter.simulate(input);
    const remember=value=>{paymentReceipts.push(structuredClone(value));return value;};
    return typeof proof?.then==='function'?proof.then(remember):remember(proof);
   }});
  }
  let marketingProvider=disabledMarketingProvider;
  if(marketingTestOnly){
   assert.equal(includeMarketing,true);
   assert.equal(new URL(origin).hostname,'127.0.0.1');
   const adapter=createTestMarketingProvider();
   marketingProvider=Object.freeze({...adapter,simulate(input){
    const proof=adapter.simulate(input);
    marketingReceipts.push({...proof});
    return proof;
   }});
  }
  // Reopen the same loopback origin with newly constructed services and pools.
  // Fixtures retain their own database handles for independent assertions.
  const attach=(target,controlPool,tenantPool,adapter=paymentProvider)=>target.on('request',createProductionApp({...(clock?{clock}:{}),...(paypalFetch?{paypalFetch}:{}),...(quickbooksFetch?{quickbooksFetch}:{}),...(ssoNetwork?{ssoNetwork}:{}),aiModel,paymentProvider:adapter,marketingProvider,smsProvider,config,controlPool,tenantPool,deliverInvitation,deliverPasswordReset,deliverCampaign,noticeReceiver:inbox?.receive??noticeReceiver,objectStoreForTenant:documents.objectStoreForTenant,scanDocument:documents.scanDocument,log:event=>securityEvents.push(event)}));
  attach(server,controlPool,tenantPool);
  async function restartWeb({disablePayments=false}={}){
   assert.equal(typeof disablePayments,'boolean');
   assert.equal(server.listening,true);
   assert.equal(server.address().address,'127.0.0.1');
   await new Promise((resolve,reject)=>{
    server.close(error=>error?reject(error):resolve());
    server.closeAllConnections();
   });
   const fresh=createServer({key:await readFile(join(directory,'key.pem')),cert:await readFile(join(directory,'cert.pem'))});
   attach(fresh,poolFor(controlRole),poolFor(tenantRole),disablePayments?disabledPaymentProvider:paymentProvider);
   fresh.listen(config.http.port,'127.0.0.1');
   await once(fresh,'listening');
   server=fresh;
  }
  // Each accepted authenticator step is single use. Rewind it so a journey need not wait 30 seconds per proof.
  async function rewindAuthenticator(identityId){
   const url=localDatabaseUrl();url.pathname='/'+database;
   const db=createPostgresPool({connectionString:url.toString(),max:1,acquireAttempts:1}),protector=createMfaSecretProtector(mfaKey);
   try{await db.withAdminSession(async session=>{
    const {rows:[row]}=await session.query('SELECT secret_ciphertext FROM wimblo_platform.mfa_settings WHERE identity_id=$1',[identityId]);
    const payload={...JSON.parse(protector.decrypt(row.secret_ciphertext,identityId)),lastStep:-1};
    await session.query('UPDATE wimblo_platform.mfa_settings SET secret_ciphertext=$2 WHERE identity_id=$1',[identityId,protector.encrypt(JSON.stringify(payload),identityId)]);
   });}finally{await db.end();}
  }
  // Make this identity's sign-ins older than the 15 minute step-up window, as waiting would.
  async function ageSignIns(identityId){
   const url=localDatabaseUrl();url.pathname='/'+database;
   const db=createPostgresPool({connectionString:url.toString(),max:1,acquireAttempts:1});
   try{await db.withAdminSession(session=>session.query("UPDATE wimblo_platform.opaque_sessions SET recent_authenticated_at=recent_authenticated_at-interval '16 minutes' WHERE identity_id=$1",[identityId]));}
   finally{await db.end();}
  }
  return {origin,accounts,mfaKey,rewindAuthenticator,ageSignIns,tenantPool,restartWeb,paymentProvider,paymentReceipts,marketingProvider,marketingReceipts,inbox,securityEvents,database,schemaVersion:SCHEMA_VERSION,cleanup,
   provisionOwner:({email,actorIdentityId})=>provisionTenant({
    adminPool:owner,actor:{identityId:actorIdentityId,label:'Disposable setup fixture'},
    invitationSecret:deriveInvitationSecret(config.sessionSecret),
    input:{tenantName:'New owner workspace',slug:'new-'+randomUUID(),ownerEmail:email,
     databaseRegion:'us-east-1',storageRegion:'us-east-1'}
   }),
   // Operator commands run on the server with the control role and the web runtime's secret.
   controlPool,sessionSecret:config.sessionSecret,
   grantMembership:input=>repository.createMembership({...input,membershipId:randomUUID()}),
   revokeSessions:input=>repository.revokeSessions(input)};
 }catch(error){
  try{await cleanup();}catch(cleanupError){throw new AggregateError([error,cleanupError],`${error.message}; ${cleanupError.message}`);}
  throw error;
 }
}
