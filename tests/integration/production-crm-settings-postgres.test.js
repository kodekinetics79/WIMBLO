import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createProductionHarness} from '../e2e/production-harness.mjs';
import {createCrmSettingsService} from '../../server/production/crmSettingsService.js';
import {createModuleService} from '../../server/production/moduleService.js';

const root=fileURLToPath(new URL('../../',import.meta.url));
const actor=(tenantId,identityId,role='owner')=>({
 tenantId,identityId,tenant:{tenantId,status:'active'},membership:{identityId,tenantId,role,status:'active'}
});

test('Core settings persist only approved values with atomic history, isolation, and lifecycle concurrency',async t=>{
 const {tenantPool,accounts,origin,grantMembership}=await createProductionHarness(root,cleanup=>t.after(cleanup));
 const {desktop,mobile}=accounts;
 const a=actor(desktop.tenantId,desktop.owner.identityId),b=actor(mobile.tenantId,mobile.owner.identityId);
 const service=createCrmSettingsService({tenantPool});
 const modules=createModuleService({tenantPool});
 const readRow=async()=>tenantPool.withTenantSession(a.tenantId,async db=>(await db.query(
  "SELECT version,config FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key='core'",[a.tenantId])).rows[0]);
 const history=async()=>tenantPool.withTenantSession(a.tenantId,async db=>{
  const {rows}=await db.query(`SELECT details FROM wimblo_platform.module_events WHERE tenant_id=$1 AND module_key='core' AND event_type='workspace.settings_updated'`,[a.tenantId]);
  const audit=await db.query(`SELECT details FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1 AND action='access.workspace.settings_updated'`,[a.tenantId]);
  return {events:rows,audit:audit.rows};
 });
 const originalB=await service.read(b);
 await tenantPool.withTransaction(a.tenantId,db=>db.query(
  "UPDATE wimblo_platform.tenant_modules SET config=$2::jsonb WHERE tenant_id=$1 AND module_key='core'",
  [a.tenantId,JSON.stringify({displayTimezone:'America/Toronto',defaultCurrency:'CAD',unrelated:{flag:true}})]));
 const before=await service.read(a);
 assert.equal(before.displayTimezone,'America/Toronto');assert.equal(before.defaultCurrency,'CAD');
 assert.equal(before.locale,'en-US');assert.equal(before.organizationType,'charity');assert.deepEqual(before.wording,{});assert.match(before.brandingName,/^Browser desktop/);
 const payload={expectedVersion:before.version,brandingName:'  Sample label  ',locale:'fr-ca',defaultCurrency:'cad',displayTimezone:'America/Toronto'};
 const normalized={version:before.version+1,brandingName:'Sample label',locale:'fr-CA',defaultCurrency:'CAD',displayTimezone:'America/Toronto',
  organizationType:'charity',wording:{}};

 await t.test('production HTTPS requires a recent owner and CSRF, allows reader GET, and rejects stale writes',async t=>{
  assert.equal(new URL(origin).hostname,'127.0.0.1');
  const path='/api/crm/settings';
  for(const role of ['owner','viewer']){
   const client=await request.newContext({baseURL:origin,ignoreHTTPSErrors:true,extraHTTPHeaders:{Origin:origin}});
   t.after(()=>client.dispose());
   assert.equal((await client.get(path)).status(),401);
   const {email,password,secret}=desktop[role];
   const login=await client.post('/api/auth/login',{data:{email,password}});
   const {challengeToken}=await login.json();
   const mfa=await client.post('/api/auth/mfa/verify',{data:{challengeToken,code:totp(secret)}});
   assert.equal(mfa.status(),200);
   const headers={'X-CSRF-Token':(await mfa.json()).csrfToken};
   assert.deepEqual(await (await client.get(path)).json(),{settings:role==='owner'?before:normalized});
   assert.equal((await client.put(path,{data:payload})).status(),403);
   const response=await client.put(path,{headers,data:payload});
   if(role==='viewer'){assert.equal(response.status(),403);continue;}
   assert.equal(response.status(),200);assert.deepEqual(await response.json(),{settings:normalized});
   assert.equal((await client.put(path,{headers,data:payload})).status(),409);
  }
 });

 assert.deepEqual(await service.read(b),originalB);
 assert.deepEqual((await readRow()).config.unrelated,{flag:true});
 const expectedHistory=[{details:{changedKeys:['brandingName','locale'],version:normalized.version}}];
 assert.deepEqual(await history(),{events:expectedHistory,audit:expectedHistory});
 const next={...payload,expectedVersion:normalized.version};
 assert.deepEqual(await service.update(a,next),normalized);
 assert.deepEqual(await history(),{events:expectedHistory,audit:expectedHistory});
 for(const invalid of [actor(a.tenantId,desktop.viewer.identityId),actor(a.tenantId,b.identityId),actor(a.tenantId,desktop.owner.identityId,'admin')]){
  await assert.rejects(service.update(invalid,next),{status:403});
 }

 const failAudit=createCrmSettingsService({tenantPool,auditService:{async recordInTransaction(){throw new Error('Audit unavailable');}}});
 await assert.rejects(failAudit.update(a,{...next,defaultCurrency:'EUR'}),/Audit unavailable/);
 assert.deepEqual(await service.read(a),normalized);
 assert.deepEqual(await history(),{events:expectedHistory,audit:expectedHistory});

 await grantMembership({tenantId:a.tenantId,identityId:b.identityId,role:'admin'});
 const admin=actor(a.tenantId,b.identityId,'admin');
 const saved=await service.update(admin,{...next,defaultCurrency:'EUR'});
 assert.equal(saved.version,normalized.version+1);assert.equal(saved.defaultCurrency,'EUR');
 const results=await Promise.allSettled(['First','Second'].map(brandingName=>service.update(a,{...next,brandingName,expectedVersion:saved.version})));
 assert.equal(results.filter(item=>item.status==='fulfilled').length,1);
 assert.equal(results.find(item=>item.status==='rejected').reason.status,409);
 const afterRace=await service.read(a);
 assert.equal(afterRace.version,saved.version+1);
 const committed=await history();assert.equal(committed.events.length,3);assert.equal(committed.audit.length,3);

 const lifecycle=await Promise.allSettled([
  modules.suspend({tenantId:a.tenantId,actorIdentityId:a.identityId,code:'core',expectedVersion:afterRace.version,reason:'Synthetic suspension'}),
  service.update(a,{...next,brandingName:'Race with suspension',expectedVersion:afterRace.version})
 ]);
 assert.equal(lifecycle.filter(item=>item.status==='fulfilled').length,1);
 assert.ok([403,409].includes(lifecycle.find(item=>item.status==='rejected').reason.status));
 if(lifecycle[0].status==='rejected')await modules.suspend({tenantId:a.tenantId,actorIdentityId:a.identityId,code:'core',expectedVersion:afterRace.version+1,reason:'Synthetic suspension'});
 const suspended=await service.read(a);
 await assert.rejects(service.update(a,{...next,expectedVersion:suspended.version}),{status:403});
 assert.deepEqual(await service.read(a),suspended);
 const retained=(await readRow()).config;
 assert.deepEqual(retained.unrelated,{flag:true});
 const resumed=await modules.enable({tenantId:a.tenantId,actorIdentityId:a.identityId,code:'core',expectedVersion:suspended.version,reason:'Resume workspace'});
 assert.equal(resumed.version,suspended.version+1);
 assert.deepEqual(await service.read(a),{...suspended,version:resumed.version});
 assert.deepEqual((await readRow()).config,retained);
 assert.deepEqual(await service.read(b),originalB);

 // Type and words round-trip through jsonb, survive an older client, and stay out of both histories.
 const wording={gift:{singular:'Levy',plural:'Levies'},case:{singular:'Matter',plural:'Matters'}};
 const worded=await service.update(a,{...next,expectedVersion:resumed.version,organizationType:'association',wording});
 assert.deepEqual([worded.organizationType,worded.wording],['association',wording]);
 const older=await service.update(a,{...next,brandingName:'Older client',expectedVersion:worded.version});
 assert.deepEqual([older.organizationType,older.wording],['association',wording]);
 assert.deepEqual(await service.read(a),older);
 assert.deepEqual((await readRow()).config.unrelated,{flag:true});
 assert.doesNotMatch(JSON.stringify(await history()),/Levy|Matter|association/);
 assert.deepEqual(await service.read(b),originalB);
});
