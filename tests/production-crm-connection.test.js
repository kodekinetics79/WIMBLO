import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createHash,randomUUID} from 'node:crypto';
import express from 'express';
import {classifyError} from '../server/persistence/pool.js';
import {createCrmConnectionService} from '../server/production/crmConnectionService.js';
import {installCrmConnectionRoutes} from '../server/production/crmConnectionRoutes.js';

async function fixture(t,{receiver=async()=>{}}={}){
 const tenantId=randomUUID(),identityId=randomUUID(),start='2027-01-01T00:00:00.000Z';
 const owner={tenantId,identityId,mfaVerifiedAt:start,recentAuthenticatedAt:start,
  membershipVersion:1,identity:{identityId,status:'active'},membership:{role:'owner',identityId,tenantId,version:1,status:'active'},tenant:{tenantId,status:'active'}};
 const f={tenantId,owner,now:Date.parse(start),dbRole:'owner',active:true,audits:[],queries:[],requests:0,cancelled:[],parties:[]};
 const db={query:async(sql,args=[])=>{
  f.queries.push({sql,args});
  if(sql.includes('wimblo_crm_customization_role'))return {rows:[{role:f.dbRole}]};
  if(sql.includes('wimblo_crm_connection_enabled'))return {rows:[{enabled:f.active}]};
  assert.equal(args[0],tenantId);
  if(sql.includes('/*connection:read*/'))return {rows:f.row?[{...f.row}]:[]};
  if(sql.includes('/*connection:save*/')){
   const [tenant_id,credential_id,key_hash,enabled,notices_enabled,updated_at,expires_at,expected,donations_enabled]=args;
   if(expected!==(f.row?.version??0))return {rows:[]};
   f.row={tenant_id,credential_id,key_hash,enabled,notices_enabled,donations_enabled,updated_at,expires_at,version:expected+1};
   return {rows:[{...f.row}]};
  }
  if(sql.includes('UPDATE public.crm_notices')){
   assert.match(sql,/status IN \('pending','failed'\)/);
   f.cancelled.push(args[1]);return {rows:[]};
  }
  if(sql.includes('/*connection:relationships*/')){
   assert.match(sql,/status='active'/);assert.match(sql,/tenant_id=\$1/);
   assert.equal(sql.includes('email'),false);
   return {rows:f.parties.filter(row=>!args[1]||row.party_id>args[1]).slice(0,args[2])};
  }
  throw Error('Unexpected SQL '+sql);
 }};
 const tenantPool={withTransaction:async(id,fn)=>{assert.equal(id,tenantId);return fn(db).catch(error=>{throw classifyError(error);});}};
 const auditService={
  assertActor:async(session,id,actor,context)=>{assert.equal(session,db);assert.equal(id,tenantId);assert.equal(actor,identityId);assert.equal(context,owner);},
  recordInTransaction:async(session,event)=>{assert.equal(session,db);f.audits.push(event);}
 };
 const service=createCrmConnectionService({tenantPool,clock:()=>f.now,secret:'x'.repeat(48),auditService,receiver});
 const app=express();app.use(express.json());
 installCrmConnectionRoutes(app,{
  connectionService:service,
  requireTenantSession:(req,res,next)=>{req.productionSession=owner;next();},
  requireCsrf:(req,res,next)=>req.get('X-CSRF-Token')==='yes'?next():res.sendStatus(403),
  requireRecentAuthentication:(req,res,next)=>f.stale?res.sendStatus(403):next(),
  machineRateLimit:(req,res,next)=>{f.requests++;next();}
 });
 app.use((err,req,res,next)=>res.sendStatus(err.status||500));
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close());
 const base='http://127.0.0.1:'+server.address().port;
 f.get=(query='')=>fetch(base+'/api/crm/connection'+query);
 f.change=(action,expectedVersion,extra={},csrf='yes')=>fetch(base+'/api/crm/connection',{
  method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},body:JSON.stringify({action,expectedVersion,...extra})});
 f.machine=(credential,query='',headers={})=>fetch(base+'/api/v1/relationships'+query,{
  headers:{...(credential?{Authorization:'Bearer '+credential}:{}),...headers}});
 return f;
}

test('only a current Core owner with recent MFA and CSRF can manage the connection',async t=>{
 const f=await fixture(t);
 assert.deepEqual(await (await f.get()).json(),{connection:null,receiverAvailable:true});
 assert.equal((await f.change('issue',0,{},'no')).status,403);
 assert.equal((await f.change('issue',0,{tenantId:randomUUID()})).status,400);
 assert.equal((await f.change('issue','0')).status,400);
 assert.equal((await f.get('?debug=true')).status,400);
 f.owner.membership.role='admin';assert.equal((await f.get()).status,403);
 f.owner.membership.role='owner';f.dbRole='staff';assert.equal((await f.change('issue',0)).status,403);
 f.dbRole='owner';f.stale=true;assert.equal((await f.change('issue',0)).status,403);
 f.stale=false;f.now+=900001;assert.equal((await f.get()).status,403);
 assert.equal(f.row,undefined);assert.equal(f.audits.length,0);
});

test('issue returns the credential once, stores only a digest and requires explicit notice opt-in',async t=>{
 const f=await fixture(t);
 assert.equal((await f.change('rotate',0)).status,409);
 const response=await f.change('issue',0);assert.equal(response.status,200);
 const {connection,credential}=await response.json();
 assert.equal(f.row.key_hash,createHash('sha256').update(credential).digest('hex'));
 assert.deepEqual(connection,{credentialId:f.row.credential_id,version:1,enabled:true,noticesEnabled:false,donationsEnabled:false,
  updatedAt:'2027-01-01T00:00:00.000Z',expiresAt:'2027-04-01T00:00:00.000Z'});
 assert.deepEqual(await (await f.get()).json(),{connection,receiverAvailable:true});
 assert.equal((await f.change('issue',1)).status,409);assert.equal((await f.change('rotate',0)).status,409);
 const enabled=await (await f.change('enableNotices',1)).json();
 assert.deepEqual(enabled,{connection:{...connection,version:2,noticesEnabled:true}});
 assert.equal((await f.change('enableNotices',2)).status,409);
 assert.equal((await f.change('disableNotices',2)).status,200);
 assert.deepEqual(f.cancelled,[connection.credentialId]);
 assert.equal(JSON.stringify([f.queries,f.audits]).includes(credential),false);
 assert.equal(JSON.stringify(f.audits).includes(f.row.key_hash),false);
 assert.deepEqual(f.audits.map(event=>event.action),['crm.connection.issue','crm.connection.enableNotices','crm.connection.disableNotices']);
});

test('rotation and revoke cancel old notices and retire prior credentials without automatic replacement',async t=>{
 const f=await fixture(t),first=await (await f.change('issue',0)).json();
 await f.change('enableNotices',1);
 const second=await (await f.change('rotate',2)).json();
 assert.notEqual(first.credential,second.credential);
 assert.notEqual(first.connection.credentialId,second.connection.credentialId);
 assert.equal(second.connection.noticesEnabled,false);assert.equal(second.connection.version,3);
 assert.equal((await f.machine(first.credential)).status,401);
 assert.equal((await f.machine(second.credential)).status,200);
 const revoked=await (await f.change('revoke',3)).json();
 assert.equal(revoked.connection.enabled,false);assert.equal(revoked.credential,undefined);assert.equal(f.row.key_hash,null);
 assert.deepEqual(f.cancelled,[first.connection.credentialId,second.connection.credentialId]);
 assert.equal((await f.machine(second.credential)).status,401);
 assert.equal((await f.change('rotate',4)).status,409);
 assert.equal((await f.change('issue',4)).status,200);
});

test('sending donations is allowed by an owner for one credential, audited, and never carried to the next one',async t=>{
 const f=await fixture(t,{receiver:null});
 assert.equal((await f.change('enableDonations',0)).status,409,'no credential');
 const {connection,credential}=await (await f.change('issue',0)).json();
 assert.equal(connection.donationsEnabled,false);
 for(const refuse of [()=>f.change('enableDonations',1,{},'no'),async()=>{f.stale=true;const reply=await f.change('enableDonations',1);f.stale=false;return reply;},
  async()=>{f.dbRole='admin';const reply=await f.change('enableDonations',1);f.dbRole='owner';return reply;}])assert.ok((await refuse()).status>=400);
 assert.equal(f.row.donations_enabled,false);
 assert.equal((await f.change('disableDonations',1)).status,409,'already off');
 const on=await (await f.change('enableDonations',1)).json();
 assert.deepEqual(on,{connection:{...connection,version:2,donationsEnabled:true}},'the credential and its expiry stay');
 assert.equal((await f.change('enableDonations',2)).status,409);
 assert.equal((await f.machine(credential)).status,200);
 assert.equal((await (await f.change('disableDonations',2)).json()).connection.donationsEnabled,false);
 await f.change('enableDonations',3);
 const rotated=(await (await f.change('rotate',4)).json()).connection;
 assert.equal(rotated.donationsEnabled,false,'a new credential starts without it');
 await f.change('enableDonations',5);
 assert.equal((await (await f.change('revoke',6)).json()).connection.donationsEnabled,false);
 assert.deepEqual(f.audits.map(event=>[event.action.split('.').at(-1),event.details.donationsEnabled]),
  [['issue',false],['enableDonations',true],['disableDonations',false],['enableDonations',true],['rotate',false],['enableDonations',true],['revoke',false]]);
 assert.equal(f.cancelled.length,2,'only rotate and revoke cancel notices');
});

test('donations and notices are switched separately, and an expired credential cannot be allowed to send',async t=>{
 const f=await fixture(t);await f.change('issue',0);await f.change('enableNotices',1);
 const next=async(action,version)=>{const {connection}=await (await f.change(action,version)).json();return [connection.noticesEnabled,connection.donationsEnabled];};
 assert.deepEqual(await next('enableDonations',2),[true,true]);
 assert.deepEqual(await next('disableNotices',3),[false,true]);
 assert.deepEqual(await next('enableNotices',4),[true,true]);
 assert.deepEqual(await next('disableDonations',5),[true,false]);
 f.now+=91*86400000;f.owner.mfaVerifiedAt=f.owner.recentAuthenticatedAt=new Date(f.now).toISOString();
 assert.equal((await f.change('enableDonations',6)).status,409);
});

test('machine reads require a live isolated bearer, disallow cookies, expire at 90 days and page only active public projections',async t=>{
 const f=await fixture(t,{receiver:null}),{credential}=await (await f.change('issue',0)).json();
 assert.equal((await (await f.get()).json()).receiverAvailable,false);
 assert.equal((await f.change('enableNotices',1)).status,503);
 f.parties=Array.from({length:2},()=>({party_id:randomUUID(),party_type:'person',display_name:'Avery',status:'active',email:'private'}))
  .sort((a,b)=>a.party_id.localeCompare(b.party_id));
 assert.equal((await f.machine()).status,401);
 assert.equal((await f.machine(credential,'',{Cookie:'session=web'})).status,401);
 assert.equal((await f.machine(credential.replace(f.tenantId,randomUUID()))).status,401);
 for(const query of ['?limit=101','?limit=0','?limit=1&limit=2','?cursor=invalid','?tenantId='+randomUUID()]){
  assert.equal((await f.machine(credential,query)).status,400);
 }
 const response=await f.machine(credential,'?limit=1');assert.equal(response.status,200);
 const first=await response.json();
 assert.deepEqual(first.relationships,[{partyId:f.parties[0].party_id,partyType:'person',displayName:'Avery',status:'active'}]);
 assert.ok(first.nextCursor);
 const query='?cursor='+encodeURIComponent(first.nextCursor);
 const last=await (await f.machine(credential,query)).json();assert.equal(last.nextCursor,null);
 assert.equal(last.relationships[0].partyId,f.parties[1].party_id);
 f.active=false;assert.equal((await f.machine(credential)).status,401);f.active=true;
 const rotated=await (await f.change('rotate',1)).json();
 assert.equal((await f.machine(rotated.credential,query)).status,400);
 f.now+=90*86400000;assert.equal((await f.machine(rotated.credential)).status,401);
 assert.ok(f.requests>=13);
});

test('connection access refuses inconsistent tenant, identity and membership context before issuing',async t=>{
 const f=await fixture(t);
 f.owner.membershipVersion++;
 assert.equal((await f.change('issue',0)).status,403);
 f.owner.membershipVersion--;f.owner.identity.status='suspended';
 assert.equal((await f.get()).status,403);
 f.owner.identity.status='active';f.owner.tenant.tenantId=randomUUID();
 assert.equal((await f.get()).status,403);
 assert.equal(f.queries.length,0);
});

test('a current signed credential also needs its stored digest, and expired credentials can be retired explicitly',async t=>{
 const f=await fixture(t),{credential}=await (await f.change('issue',0)).json();
 const digest=f.row.key_hash;f.row.key_hash='0'.repeat(64);
 assert.equal((await f.machine(credential)).status,401);f.row.key_hash=digest;
 f.now+=90*86400000;
 f.owner.mfaVerifiedAt=f.owner.recentAuthenticatedAt=new Date(f.now).toISOString();
 assert.equal((await f.change('enableNotices',1)).status,409);
 assert.equal((await f.change('issue',1)).status,409);
 assert.equal((await f.change('revoke',1)).status,200);
 assert.equal(f.row.enabled,false);assert.equal(f.row.key_hash,null);
});
