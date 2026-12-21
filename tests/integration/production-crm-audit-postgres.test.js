import test from 'node:test';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {createProductionHarness} from '../e2e/production-harness.mjs';
import {createSensitiveAuditService} from '../../server/production/sensitiveAuditService.js';
import {createCrmAuditService} from '../../server/production/crmAuditService.js';

const root=fileURLToPath(new URL('../../',import.meta.url));
const sessionFor=({tenantId,owner:{identityId}})=>({
 tenantId,identityId,tenant:{tenantId,status:'active'},membership:{identityId,tenantId,role:'owner',status:'active'}
});

test('CRM audit pagination isolates two real PostgreSQL tenants across concurrent appends and role checks',async t=>{
 const {tenantPool,accounts,origin}=await createProductionHarness(root,cleanup=>t.after(cleanup));
 const a=sessionFor(accounts.desktop),b=sessionFor(accounts.mobile);
 const writer=createSensitiveAuditService({tenantPool});
 const reader=createCrmAuditService({tenantPool,auditCursorSecret:randomBytes(32).toString('hex')});
 const record=(actor,action)=>tenantPool.withTransaction(actor.tenantId,session=>writer.recordInTransaction(session,{
  tenantId:actor.tenantId,actorIdentityId:actor.identityId,auditSession:actor,action,targetType:'party',
  targetId:randomUUID(),details:{displayName:'Private sample',reason:'Internal only'}
 }));
 const original=await reader.list(a);
 await record(a,'access.party.created');
 await record(b,'access.contact.created');
 await record(a,'access.party.updated');
 await record(a,'access.party.merged');
 await t.test('production HTTPS enforces the authenticated membership and returns only the viewer projection',async t=>{
  // Only the disposable loopback listener uses a self-signed certificate.
  assert.equal(new URL(origin).hostname,'127.0.0.1');
  const path='/api/crm/audit?limit=2';
  for(const role of ['owner','viewer']){
   const client=await request.newContext({baseURL:origin,ignoreHTTPSErrors:true,extraHTTPHeaders:{Origin:origin}});
   t.after(()=>client.dispose());
   assert.equal((await client.get(path)).status(),401);
   const {email,password,secret}=accounts.desktop[role];
   const login=await client.post('/api/auth/login',{data:{email,password}});
   const {challengeToken,mfaRequired}=await login.json();
   assert.equal(mfaRequired,true);
   const mfa=await client.post('/api/auth/mfa/verify',{data:{challengeToken,code:totp(secret)}});
   assert.equal(mfa.status(),200);
   const response=await client.get(path);
   if(role==='viewer'){assert.equal(response.status(),403);continue;}
   assert.equal(response.status(),200);
   const page=await response.json();
   assert.deepEqual(page.events, (await reader.list(a,{limit:'2'})).events);
   assert.equal(page.hasMore,true);
   const next=await client.get(path+'&cursor='+page.nextCursor);
   assert.equal(next.status(),200);
   assert.equal((await next.json()).events[0].action,'access.party.created');
  }
 });
 const first=await reader.list(a,{limit:'2'});
 assert.deepEqual(first.events.map(event=>event.action),['access.party.merged','access.party.updated']);
 assert.equal(first.hasMore,true);
 assert.ok(first.events.every(event=>typeof event.auditId==='string'&&event.occurredAt.endsWith('Z')));
 assert.doesNotMatch(JSON.stringify(first),/details|targetId|actorIdentityId|transactionKey|tenantId|Private sample|Internal only/);
 assert.equal((await reader.list(b)).events[0].action,'access.contact.created');
 await assert.rejects(reader.list(b,{cursor:first.nextCursor}),{status:400});
 await record(a,'access.relationship.created');
 const rest=await reader.list(a,{cursor:first.nextCursor});
 assert.deepEqual(rest.events.map(event=>event.action),['access.party.created',...original.events.map(event=>event.action)]);
 assert.equal(rest.hasMore,false);assert.equal(rest.nextCursor,null);
 assert.equal((await reader.list(a)).events[0].action,'access.relationship.created');

 // Current membership and Core admission come from the same read-only snapshot as the page.
 for(const identityId of [accounts.desktop.viewer.identityId,b.identityId]){
  const stale={...a,identityId,membership:{...a.membership,identityId}};
  await assert.rejects(reader.list(stale),{status:403});
 }
 await tenantPool.withTransaction(a.tenantId,session=>session.query(
  "UPDATE wimblo_platform.tenant_modules SET state='disabled' WHERE tenant_id=$1 AND module_key='core'",[a.tenantId]));
 await assert.rejects(reader.list(a),{status:403});
 assert.equal((await reader.list(b)).events[0].action,'access.contact.created');
});
