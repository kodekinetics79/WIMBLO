import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {createIdentityService} from '../server/production/identityService.js';

const SECRET='a-synthetic-invitation-secret-of-at-least-32-bytes';
const ACTOR_ID='00000000-0000-4000-8000-0000000000a1';
const EXISTING_IDENTITY_ID='00000000-0000-4000-8000-0000000000b1';
const NOW=new Date('2026-12-01T10:00:00.000Z');
const PROVISIONING_ACTION='tenant.provisioned';

const validInput=(overrides={})=>({
 tenantName:'Riverside Food Bank',slug:'riverside-food-bank',ownerEmail:'Director@Riverside.example',
 databaseRegion:'us-east-1',storageRegion:'us-east-1',...overrides
});

function ids(){let n=0;return ()=>`00000000-0000-4000-8000-${String(++n).padStart(12,'0')}`;}

// A scripted in-memory stand-in for the admin pool. It answers by statement marker or table name and keeps just enough
// state (provisioning audit rows, module rows) for an idempotent second call to behave like the real database.
function fakeAdminPool({identities=[],failOn=null,closedLog=[]}={}){
 const calls=[],db={audit:[],tenants:[],modules:new Map()};
 const session={async query(sql,values=[]){
  calls.push({sql,values});
  if(failOn&&sql.includes(failOn))throw new Error('synthetic failure');
  if(sql==='BEGIN'||sql==='COMMIT'||sql==='ROLLBACK')return {rows:[],rowCount:0};
  if(sql.includes('pg_advisory_xact_lock'))return {rows:[{}],rowCount:1};
  if(sql.includes('/*tenant-provision:lookup*/')){
   const rows=db.audit.filter(row=>row.action===PROVISIONING_ACTION&&(row.details.slug===values[0]||row.details.idempotencyKey===values[1]))
    .map(row=>({tenant_id:row.tenant_id,name:db.tenants.find(t=>t.tenant_id===row.tenant_id).name,details:row.details}));
   return {rows,rowCount:rows.length};
  }
  if(sql.includes('INSERT INTO tenants')){db.tenants.push({tenant_id:values[0],name:values[1]});return {rows:[],rowCount:1};}
  if(sql.includes('/*tenant-provision:owner-identity*/')){
   const found=identities.filter(item=>item.normalized_email===values[0]);return {rows:found,rowCount:found.length};
  }
  if(sql.includes('/*tenant-provision:actor*/')){return {rows:values[0]===ACTOR_ID?[{identity_id:ACTOR_ID}]:[],rowCount:values[0]===ACTOR_ID?1:0};}
  if(sql.includes('INSERT INTO wimblo_platform.invitations'))return {rows:[{invitation_id:values[0],tenant_id:values[1],normalized_email:values[3],role:values[4],status:'pending',created_by:values[5],consumed_by:null,expires_at:values[6],consumed_at:null,revoked_at:null,version:1,created_at:values[7]}],rowCount:1};
  if(sql.includes('INSERT INTO wimblo_platform.memberships'))return {rows:[{membership_id:values[0],tenant_id:values[1],identity_id:values[2],role:values[3],status:values[4],version:1,created_at:values[5],updated_at:values[5]}],rowCount:1};
  if(sql.includes('INSERT INTO wimblo_platform.control_audit')){
   const row={tenant_id:values[0],identity_id:values[1],actor_identity_id:values[2],action:values[3],target_type:values[4],target_id:values[5],details:JSON.parse(values[6]),at:values[7]};
   db.audit.push(row);return {rows:[{audit_id:db.audit.length,...row}],rowCount:1};
  }
  if(sql.includes('/*module:lifecycle-lock*/'))return {rows:[{}],rowCount:1};
  if(sql.includes('/*module:list*/')||sql.includes('/*module:get*/')){
   const rows=[...db.modules.values()].filter(row=>row.tenant_id===values[0]);return {rows,rowCount:rows.length};
  }
  if(sql.includes('/*module:upsert*/')){
   const row={tenant_id:values[0],module_key:values[1],state:values[2],config:JSON.parse(values[3]),version:1,enabled_at:values[4],updated_at:values[4]};
   db.modules.set(`${values[0]}:${values[1]}`,row);return {rows:[row],rowCount:1};
  }
  if(sql.includes('/*module:event*/'))return {rows:[],rowCount:1};
  if(sql.includes('/*tenant-provision:module-settings*/')){
   const row=[...db.modules.values()].find(item=>item.tenant_id===values[0]&&item.module_key===values[1]);row.config={...row.config,...JSON.parse(values[2])};return {rows:[],rowCount:1};
  }
  if(sql.includes('/*pipeline:default*/'))return {rows:[],rowCount:0};
  if(sql.includes('/*pipeline:insert*/'))return {rows:[{tenant_id:values[0],pipeline_id:values[1],name:values[2],is_default:true,status:'active',version:1,created_at:values[3],updated_at:values[3]}],rowCount:1};
  if(sql.includes('/*pipeline-stage:insert*/'))return {rows:[{tenant_id:values[0],stage_id:values[1],pipeline_id:values[2],name:values[3],kind:values[4],position:values[5],probability:values[6],version:1,created_at:values[7],updated_at:values[7]}],rowCount:1};
  throw new Error(`Unexpected SQL: ${sql}`);
 }};
 const adminPool={withAdminSession:async fn=>fn(session),end:async()=>closedLog.push('end')};
 return {adminPool,calls,db};
}

const load=()=>import('../server/production/tenantProvisioning.js');
const run=async(fake,input=validInput(),extra={})=>(await load()).provisionTenant({adminPool:fake.adminPool,input,clock:()=>NOW,actor:{identityId:ACTOR_ID,label:'ops-test'},idFactory:ids(),invitationSecret:SECRET,...extra});
const writes=calls=>calls.filter(call=>/^\s*(\/\*[^*]*\*\/\s*)?(INSERT|UPDATE|DELETE)/i.test(call.sql));

test('happy path provisions tenant, core module, default pipeline, owner invitation and audit in one transaction',async()=>{
 const fake=fakeAdminPool(),result=await run(fake);
 const sql=fake.calls.map(call=>call.sql);
 assert.equal(sql[0],'BEGIN');assert.equal(sql.at(-1),'COMMIT');assert.equal(sql.filter(item=>item==='BEGIN'||item==='COMMIT').length,2,'exactly one transaction');
 const order=[/lock/,/tenant-provision:lookup/,/INSERT INTO tenants/,/tenant-provision:owner-identity/,/tenant-provision:actor/,/INSERT INTO wimblo_platform\.invitations/,/module:upsert/,/module:event/,/pipeline:insert/,/pipeline-stage:insert/,/INSERT INTO wimblo_platform\.control_audit/];
 let cursor=0;for(const pattern of order){const at=sql.findIndex((item,index)=>index>=cursor&&pattern.test(item));assert.notEqual(at,-1,`missing or out of order: ${pattern}`);cursor=at;}
 const tenant=fake.calls.find(call=>call.sql.includes('INSERT INTO tenants'));
 assert.deepEqual(tenant.values.slice(0,5),[result.tenantId,'Riverside Food Bank','us-east-1','us-east-1','2026-12-01T10:00:00.000Z']);
 assert.equal(result.created,true);assert.equal(result.slug,'riverside-food-bank');assert.deepEqual(result.modules,['core']);
 assert.equal(result.owner.mode,'invitation');assert.equal(result.owner.membershipId,null);
 assert.equal(fake.calls.filter(call=>call.sql.includes('INSERT INTO wimblo_platform.global_identities')).length,0,'no identity, hence no password, is written');
 assert.equal(fake.calls.filter(call=>call.sql.includes('/*pipeline-stage:insert*/')).length>=3,true);
 const event=fake.calls.find(call=>call.sql.includes('/*module:event*/'));
 assert.equal(event.values[0],result.tenantId);assert.equal(event.values[4],ACTOR_ID);
 assert.equal(event.values[2],'core');assert.equal(event.values[3],'enabled');
 const invitation=fake.calls.find(call=>call.sql.includes('INSERT INTO wimblo_platform.invitations'));
 assert.equal(invitation.values[1],result.tenantId);assert.equal(invitation.values[3],'director@riverside.example');assert.equal(invitation.values[4],'owner');assert.equal(invitation.values[5],ACTOR_ID);
 assert.equal(invitation.values[2].length,64,'only a sha256 digest of the token is stored');assert.notEqual(invitation.values[2],result.ownerInvitation.token);
 assert.equal(invitation.values[6],'2026-12-08T10:00:00.000Z');
});

test('the invitation token is minted once, never stored or audited in clear, and is accepted by the first-owner flow',async()=>{
 const fake=fakeAdminPool(),result=await run(fake),token=result.ownerInvitation.token;
 assert.equal(typeof token,'string');assert.equal(result.ownerInvitation.invitationId,result.owner.invitationId);
 assert.equal(JSON.stringify(fake.calls).includes(token),false,'token must not reach any SQL parameter');
 assert.equal(JSON.stringify(fake.db.audit).includes(token),false);
 const accepted=[];
 const repository={
  findIdentityByEmail:async()=>null,getIdentity:async()=>null,getMembership:async()=>null,listMemberships:async()=>[],listTenantMemberships:async()=>[],changeMembership:async()=>null,createInvitation:async()=>null,revokeInvitation:async()=>null,changeIdentity:async()=>null,
  getInvitation:async id=>({invitationId:id,tenantId:result.tenantId,normalizedEmail:'director@riverside.example',role:'owner',status:'pending',expiresAt:result.ownerInvitation.expiresAt,version:1}),
  acceptInvitationMembership:async()=>assert.fail('Ordinary invitations cannot bootstrap an owner.'),
  acceptFirstOwner:async input=>{
   accepted.push(input);
   return {identity:{identityId:input.identityId,status:'active',securityVersion:1},membership:{tenantId:result.tenantId,identityId:input.identityId,status:'active',role:'owner'}};
  }
 };
 const service=createIdentityService({repository,passwordHash:async value=>`hash:${value}`,verifyPassword:async()=>false,invitationSecret:SECRET,clock:()=>NOW});
 const outcome=await service.acceptFirstOwner({body:{token,email:'director@riverside.example',password:'a-long-synthetic-password',displayName:'Director'}});
 assert.equal(outcome.membership.role,'owner');assert.equal(accepted[0].token,token);
 const [payload,signature]=token.split('.');assert.equal(signature,createHmac('sha256',SECRET).update(payload,'utf8').digest('base64url'));
});

test('an existing active identity is reused by normalized email and gets an owner membership instead of an invitation',async()=>{
 const fake=fakeAdminPool({identities:[{identity_id:EXISTING_IDENTITY_ID,normalized_email:'director@riverside.example',status:'active'}]});
 const result=await run(fake,validInput(),{actor:null});
 assert.equal(result.owner.mode,'existing_identity');assert.equal(result.owner.identityId,EXISTING_IDENTITY_ID);assert.equal(result.ownerInvitation,null);
 const membership=fake.calls.find(call=>call.sql.includes('INSERT INTO wimblo_platform.memberships'));
 assert.deepEqual([membership.values[1],membership.values[2],membership.values[3],membership.values[4]],[result.tenantId,EXISTING_IDENTITY_ID,'owner','active']);
 assert.equal(fake.calls.some(call=>call.sql.includes('wimblo_platform.invitations')),false);
 assert.equal(fake.calls.some(call=>call.sql.includes('INSERT INTO wimblo_platform.global_identities')),false);
});

test('a suspended or closed owner identity is refused and nothing is committed',async()=>{
 const fake=fakeAdminPool({identities:[{identity_id:EXISTING_IDENTITY_ID,normalized_email:'director@riverside.example',status:'suspended'}]});
 await assert.rejects(()=>run(fake),/not active/i);
 assert.equal(fake.calls.at(-1).sql,'ROLLBACK');assert.equal(fake.calls.some(call=>call.sql==='COMMIT'),false);
});

test('core settings are recorded from optional timezone and currency without bypassing the module events',async()=>{
 const fake=fakeAdminPool();
 await run(fake,validInput({displayTimezone:'America/Toronto',defaultCurrency:'cad'}));
 const settings=fake.calls.find(call=>call.sql.includes('/*tenant-provision:module-settings*/'));
 assert.deepEqual(JSON.parse(settings.values[2]),{displayTimezone:'America/Toronto',defaultCurrency:'CAD'});
 const upsert=fake.calls.findIndex(call=>call.sql.includes('/*module:upsert*/')),update=fake.calls.indexOf(settings);
 assert.equal(upsert<update,true);
 const without=fakeAdminPool();await run(without);
 assert.equal(without.calls.some(call=>call.sql.includes('module-settings')),false);
});

test('a second call with the same slug replays the existing tenant and writes nothing',async()=>{
 const fake=fakeAdminPool(),first=await run(fake),before=fake.calls.length;
 const second=await run(fake,validInput({ownerEmail:'someone-else@example.test'}));
 assert.equal(second.created,false);assert.equal(second.tenantId,first.tenantId);assert.equal(second.slug,first.slug);assert.equal(second.ownerInvitation,null);
 assert.equal(second.owner.invitationId,first.owner.invitationId);assert.equal(second.defaultPipelineId,first.defaultPipelineId);
 assert.deepEqual(writes(fake.calls.slice(before)),[]);
 assert.equal(JSON.stringify(second).includes(first.ownerInvitation.token),false);
});

test('the same caller idempotency key replays; the same slug under a different key conflicts',async()=>{
 const fake=fakeAdminPool(),first=await run(fake,validInput({idempotencyKey:'op-request-0001'}));
 const replay=await run(fake,validInput({idempotencyKey:'op-request-0001'}));
 assert.equal(replay.created,false);assert.equal(replay.tenantId,first.tenantId);
 const before=fake.calls.length;
 await assert.rejects(()=>run(fake,validInput({idempotencyKey:'op-request-0002'})),error=>error.code==='PERSISTENCE_CONFLICT'&&/slug/i.test(error.message));
 assert.deepEqual(writes(fake.calls.slice(before)),[]);assert.equal(fake.calls.at(-1).sql,'ROLLBACK');
 await assert.rejects(()=>run(fake,validInput({slug:'another-slug',idempotencyKey:'op-request-0001'})),error=>error.code==='PERSISTENCE_CONFLICT'&&/idempotency/i.test(error.message));
 assert.equal(fake.db.tenants.length,1);
});

test('invalid input is rejected before any SQL is issued',async()=>{
 const cases=[
  {...validInput(),extra:'nope'},validInput({slug:'Bad Slug'}),validInput({slug:'ab'}),validInput({slug:'-leading'}),validInput({tenantName:'  '}),validInput({tenantName:'x'.repeat(201)}),
  validInput({ownerEmail:'not-an-email'}),validInput({defaultCurrency:'DOLLARS'}),validInput({displayTimezone:'Mars/Olympus'}),validInput({databaseRegion:'eu-west-9'}),
  validInput({idempotencyKey:'short'}),validInput({idempotencyKey:'slug:forged-key-value'}),null,'text'
 ];
 for(const input of cases){const fake=fakeAdminPool();await assert.rejects(()=>run(fake,input),error=>error.code==='PERSISTENCE_INVALID',JSON.stringify(input));assert.equal(fake.calls.length,0);}
 const fake=fakeAdminPool();
 await assert.rejects(()=>run(fake,validInput(),{invitationSecret:'too-short'}),error=>error.code==='PERSISTENCE_INVALID');assert.equal(fake.calls.length,0);
});

test('the new-owner path needs an existing active actor identity and a signing secret, and rolls back otherwise',async()=>{
 let fake=fakeAdminPool();
 await assert.rejects(()=>run(fake,validInput(),{actor:{identityId:'00000000-0000-4000-8000-0000000000ff',label:'ops'}}),/operator identity/i);
 assert.equal(fake.calls.at(-1).sql,'ROLLBACK');assert.equal(fake.calls.some(call=>call.sql.includes('wimblo_platform.invitations')),false);
 fake=fakeAdminPool();
 await assert.rejects(()=>run(fake,validInput(),{actor:null}),/operator identity/i);assert.equal(fake.calls.at(-1).sql,'ROLLBACK');
 fake=fakeAdminPool();
 await assert.rejects(()=>run(fake,validInput(),{invitationSecret:null}),/signing secret/i);assert.equal(fake.calls.at(-1).sql,'ROLLBACK');
});

test('every tenant-owned statement carries the new tenant id and no statement touches another tenant',async()=>{
 const fake=fakeAdminPool(),result=await run(fake);
 const owned=/tenant_modules|module_events|wimblo_platform\.memberships|wimblo_platform\.invitations|pipelines|pipeline_stages|INSERT INTO tenants/;
 const other='00000000-0000-4000-8000-00000000ffff';
 for(const call of fake.calls.filter(item=>owned.test(item.sql))){
  assert.equal(call.values.includes(result.tenantId),true,`tenant id missing from: ${call.sql.slice(0,80)}`);
  assert.equal(call.values.includes(other),false);
  if(/^\s*(\/\*[^*]*\*\/\s*)?(UPDATE|SELECT)/i.test(call.sql)&&!/INSERT/.test(call.sql))assert.match(call.sql,/tenant_id\s*=\s*\$1/,`predicate missing from: ${call.sql.slice(0,80)}`);
 }
 const lookup=fake.calls.find(call=>call.sql.includes('/*tenant-provision:lookup*/'));
 assert.match(lookup.sql,/action\s*=\s*'tenant\.provisioned'/);assert.doesNotMatch(lookup.sql,/UPDATE|DELETE|INSERT/i);
});

test('a control_audit row records the provisioning, the operator and the identifiers but no secret',async()=>{
 const fake=fakeAdminPool(),result=await run(fake);
 const audit=fake.db.audit.find(row=>row.action===PROVISIONING_ACTION);
 assert.equal(audit.tenant_id,result.tenantId);assert.equal(audit.target_type,'tenant');assert.equal(audit.target_id,result.tenantId);assert.equal(audit.actor_identity_id,ACTOR_ID);
 assert.equal(audit.details.slug,'riverside-food-bank');assert.equal(audit.details.idempotencyKey,'slug:riverside-food-bank');assert.equal(audit.details.operator,'ops-test');
 assert.deepEqual(audit.details.modules,['core']);assert.equal(audit.details.invitationId,result.owner.invitationId);assert.equal(audit.details.defaultPipelineId,result.defaultPipelineId);
 assert.equal(JSON.stringify(audit).includes('token'),false);
 assert.equal(fake.db.audit.some(row=>row.action==='invitation.created'),true,'the existing invitation audit is kept');
});

test('a failure part way through rolls back and never commits',async()=>{
 for(const failOn of ['INSERT INTO tenants','/*module:upsert*/','/*pipeline-stage:insert*/','INSERT INTO wimblo_platform.control_audit']){
  const fake=fakeAdminPool({failOn});
  await assert.rejects(()=>run(fake),/synthetic failure/);
  assert.equal(fake.calls.at(-1).sql,'ROLLBACK',failOn);assert.equal(fake.calls.some(call=>call.sql==='COMMIT'),false,failOn);
 }
});

test('provisioning does not close a pool it did not open',async()=>{
 const closed=[],fake=fakeAdminPool({closedLog:closed});await run(fake);assert.deepEqual(closed,[]);
});

test('new invitations refuse addresses the first-owner form cannot redeem, without issuing a code',async()=>{
 for(const ownerEmail of ['owner@local','owner..name@example.test','owner@-example.test']){
  const fake=fakeAdminPool();
  await assert.rejects(()=>run(fake,validInput({ownerEmail})),error=>
   error.code==='PERSISTENCE_INVALID'&&/ownerEmail/.test(error.message)&&!error.message.includes(ownerEmail));
  assert.equal(fake.calls.at(-1).sql,'ROLLBACK');
  assert.ok(!fake.calls.some(call=>call.sql.includes('INSERT INTO wimblo_platform.invitations')));
  assert.equal(fake.db.audit.length,0);
 }
});

test('the invitation address check leaves existing identities and idempotent replays unchanged',async()=>{
 const ownerEmail='owner@local';
 const fake=fakeAdminPool({identities:[{identity_id:EXISTING_IDENTITY_ID,normalized_email:ownerEmail,status:'active'}]});
 const existing=await run(fake,validInput({ownerEmail}),{actor:null,invitationSecret:null});
 assert.equal(existing.owner.identityId,EXISTING_IDENTITY_ID);
 assert.equal(existing.ownerInvitation,null);
 const prior=fakeAdminPool(),initial=await run(prior),before=prior.calls.length;
 const replay=await run(prior,validInput({ownerEmail}));
 assert.equal(replay.tenantId,initial.tenantId);
 assert.equal(replay.ownerInvitation,null);
 assert.equal(replay.created,false);
 assert.deepEqual(writes(prior.calls.slice(before)),[]);
});
