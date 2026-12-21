import test from 'node:test';
import assert from 'node:assert/strict';
import {request as httpsRequest} from 'node:https';
import {fileURLToPath} from 'node:url';
import {randomBytes} from 'node:crypto';
import {totp} from '../../server/mfa.js';
import {createPostgresPool} from '../../server/persistence/index.js';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const path='/api/auth/teams';

function client(origin){
 // Restrict the harness-generated self-signed certificate to its loopback listener.
 assert.equal(new URL(origin).hostname,'127.0.0.1');
 const call=(method,route,headers={},body)=>new Promise((resolve,reject)=>{
  const request=httpsRequest(origin+route,{method,rejectUnauthorized:false,
   headers:{Origin:origin,'Content-Type':'application/json',...headers}},res=>{
   let raw='';
   res.setEncoding('utf8');
   res.on('data',data=>{raw+=data;});
   res.on('end',()=>{
    try{
     const csv=res.headers['content-type']?.startsWith('text/csv');
     resolve({status:res.statusCode,data:csv?raw:JSON.parse(raw),cookie:res.headers['set-cookie']?.[0]?.split(';')[0]});}
    catch{reject(new Error('Expected JSON from '+route+' with HTTP '+res.statusCode));}
   });
  });
  request.on('error',reject);
  request.end(body?JSON.stringify(body):undefined);
 });
 const login=async({email,password,secret,code})=>{
  const challenge=await call('POST','/api/auth/login',{},{email,password});
  assert.equal(challenge.data.mfaRequired,true);
  const result=await call('POST','/api/auth/mfa/verify',{},{challengeToken:challenge.data.challengeToken,code:code??totp(secret)});
  assert.equal(result.status,200);
  return {Cookie:result.cookie,'X-CSRF-Token':result.data.csrfToken};
 };
 return {call,login};
}


const member={coreProfile:'member',coreExport:false,coreBulk:false,coreTitle:null};
const credentials=result=>({Cookie:result.cookie,'X-CSRF-Token':result.data.csrfToken});
const result=async(request,status=200)=>{
 const reply=await request;
 assert.equal(reply.status,status);
 return reply.data;
};

// One-time recovery codes from the synthetic staff account allow immediate
// reauthentication after each revocation without reusing a TOTP or bypassing MFA.
async function enrollStaff({call,inbox,owner,login,roster}){
 const email='team-staff@example.test',password=randomBytes(24).toString('base64url')+'!8a';
 await result(call('POST','/api/auth/invitations',owner,{email,role:'staff'}),201);
 const accepted=await call('POST','/api/auth/invitations/accept',{},{
  email,password,token:inbox[0].token,displayName:'Team staff'
 });
 assert.equal(accepted.status,200);
 const limited=credentials(accepted);
 const enrollment=await result(call('POST','/api/auth/mfa/enroll',limited,{}));
 const confirmation=await result(call('POST','/api/auth/mfa/confirm',limited,{code:totp(enrollment.secret)}));
 await result(call('POST','/api/auth/mfa/recovery/ack',limited,{}));
 const person=(await result(roster())).members.find(m=>m.role==='staff');
 return {person,signIn:()=>login({email,password,code:confirmation.recoveryCodes.shift()})};
}

test('reusable Core roles over HTTPS with real sessions and PostgreSQL',async t=>{
 const inbox=[];
 const {origin,accounts,database}=await createProductionHarness(root,cleanup=>t.after(cleanup),{
  deliverInvitation:async message=>{inbox.push(message);}
 });
 const url=localDatabaseUrl();url.pathname='/'+database;
 const db=createPostgresPool({connectionString:url.toString(),max:1,acquireAttempts:1});
 t.after(()=>db.end());
 const rows=async(sql,args=[])=>(await db.withAdminSession(s=>s.query(sql,args))).rows;
 const {desktop,mobile}=accounts;
 const {tenantId}=desktop;
 const {call,login}=client(origin);
 const owner=await login(desktop.owner),foreign=await login(mobile.owner);
 const roster=(who=owner)=>call('GET',path,who);
 const {person,signIn}=await enrollStaff({call,inbox,owner,login,roster});
 const {identityId}=person;
 const staff=await signIn();
 const roles=path+'/roles';
 const create=(body,who=owner)=>call('POST',roles,who,body);
 const update=(id,body,who=owner)=>call('POST',roles+'/'+id,who,body);
 const access=(body,id=identityId,who=owner)=>call('POST',path+'/access/'+id,who,body);
 const assignment=(role,expectedVersion)=>({expectedVersion,roleId:role.roleId,roleVersion:role.version});
 const me=who=>call('GET','/api/auth/me',who);
 const draft={name:'Export manager',coreExport:true,coreBulk:false};
 const edit={...draft,name:'Revised export manager',expectedVersion:1,archived:false};
 const history=()=>rows(`SELECT actor_identity_id,target_type,target_id,action,details FROM wimblo_platform.control_audit
  WHERE tenant_id=$1 AND action IN ('core.role.created','core.role.updated','core.access.changed') ORDER BY audit_id`,[tenantId]);
 const revoked=async session=>{
  await result(me(session),401);
  assert.deepEqual(await rows('SELECT identity_id FROM wimblo_platform.opaque_sessions WHERE tenant_id=$1 AND identity_id=$2 AND revoked_at IS NULL',[tenantId,identityId]),[]);
 };
 const rosterMember=async()=>(await result(roster())).members.find(m=>m.identityId===identityId);
 const roleById=async id=>(await result(roster())).roles.find(r=>r.roleId===id);

 await t.test('only an authenticated owner with CSRF can create a tenant-local role',async()=>{
  assert.deepEqual((await result(roster())).roles,[]);
  await result(create(draft,{}),401);
  await result(create(draft,staff),403);
  await result(create(draft,{Cookie:owner.Cookie}),403);
  await result(create({...draft,tenantId:mobile.tenantId}),400);
  await result(create({...draft,coreBulk:'true'}),400);
  await result(create({...draft,name:' '}),400);
  assert.deepEqual(await history(),[]);
 });

 const {role}=await result(create(draft),201);
 assert.ok(role.roleId);
 assert.deepEqual(role,{roleId:role.roleId,...draft,version:1,archived:false,assignedCount:0});
 const {role:other}=await result(create(draft,foreign),201);
 await t.test('role identifiers cannot cross tenant boundaries or target viewers and owners',async()=>{
  assert.notEqual(other.roleId,role.roleId);
  assert.deepEqual((await result(roster())).roles,[role]);
  assert.deepEqual((await result(roster(foreign))).roles,[other]);
  await result(create({...draft,name:' EXPORT MANAGER '}),409);
  await result(update(other.roleId,edit),409);
  await result(update(role.roleId,edit,staff),403);
  await result(access(assignment(other,1)),409);
  await result(access(assignment(role,1),desktop.viewer.identityId),409);
  await result(access(assignment(role,1),desktop.owner.identityId),409);
  await result(access(assignment(role,1),mobile.viewer.identityId),409);
  await result(access(assignment(role,1),identityId,staff),403);
  await result(access({...assignment(role,1),coreBulk:true}),400);
  await result(access({expectedVersion:1,roleId:role.roleId}),400);
  assert.deepEqual(await rosterMember(),person);
  assert.deepEqual((await history()).map(r=>r.action),['core.role.created']);
 });

 const edits=await Promise.all([update(role.roleId,edit),update(role.roleId,{...edit,name:'Other export manager'})]);
 assert.deepEqual(edits.map(reply=>reply.status).sort(),[200,409]);
 const exporter=edits.find(reply=>reply.status===200).data.role;
 assert.equal(exporter.version,2);
 assert.deepEqual(await roleById(role.roleId),exporter);
 await result(update(role.roleId,edit),409);
 await result(access(assignment(role,1)),409);
 await result(me(staff));

 const assigned=assignment(exporter,1);
 const attempts=await Promise.all([access(assigned),access(assigned)]);
 assert.deepEqual(attempts.map(reply=>reply.status).sort(),[200,409]);
 const winner=attempts.find(reply=>reply.status===200).data.member;
 const editCurrent={...edit,expectedVersion:2,name:exporter.name};
 await t.test('racing assignments commit once, revoke open sessions, and freeze the assigned role',async()=>{
  assert.deepEqual(winner,{...person,version:2,coreRoleId:role.roleId,coreProfile:'manager',coreTitle:exporter.name,coreExport:true,coreBulk:false});
  assert.deepEqual(await rosterMember(),winner);
  await revoked(staff);
  await result(access(assigned),409);
  await result(access(assignment(exporter,2)),400);
  await result(update(role.roleId,{...editCurrent,coreBulk:true}),409);
  await result(update(role.roleId,{...editCurrent,archived:true}),409);
  assert.deepEqual(await roleById(role.roleId),{...exporter,assignedCount:1});
  const audit=await history();
  assert.deepEqual(audit.map(row=>row.action),['core.role.created','core.role.updated','core.access.changed']);
  assert.ok(audit.every(row=>row.actor_identity_id===desktop.owner.identityId));
  assert.ok(audit.slice(0,2).every(row=>row.target_id===role.roleId&&row.target_type==='core_role'));
  assert.equal(audit[2].target_type,'membership');
  assert.equal(audit[2].details.roleId,role.roleId);
  assert.equal(audit[2].details.roleVersion,exporter.version);
 });

 const exporting=await signIn();
 const post=(who,route,body)=>call('POST','/api/crm/'+route,who,body);
 const csv=who=>post(who,'exports',{definition:{dataset:'parties',columns:['displayName']}});
 const {party}=await result(post(owner,'people',{firstName:'Role',lastName:'Sample',displayName:'Role Sample'}),201);
 const action={field:'tags',operation:'add',value:'Winter',selection:[{partyId:party.partyId,version:party.version,profileVersion:0}]};
 const preview=who=>post(who,'directory/bulk/preview',action);
 await t.test('the named export role can export another operator’s party but cannot bulk edit or manage permissions',async()=>{
  const {membership}=await result(me(exporting));
  assert.equal(membership.role,'staff');
  assert.equal(membership.coreTitle,exporter.name);
  assert.equal((await result(csv(exporting))).trim(),'displayName\r\nRole Sample');
  await result(preview(exporting),403);
  await result(roster(exporting),403);
  await result(create(draft,exporting),403);
 });

 const {role:bulk}=await result(create({name:'Bulk manager',coreExport:false,coreBulk:true}),201);
 const {member:replaced}=await result(access(assignment(bulk,2)));
 await revoked(exporting);
 const editing=await signIn();
 await t.test('changing roles replaces the grants, keeps staff status and releases the prior role',async()=>{
  assert.deepEqual(replaced,{...person,version:3,coreRoleId:bulk.roleId,coreProfile:'manager',coreTitle:bulk.name,coreExport:false,coreBulk:true});
  assert.deepEqual(await rosterMember(),replaced);
  assert.deepEqual(await roleById(bulk.roleId),{...bulk,assignedCount:1});
  assert.deepEqual(await roleById(role.roleId),exporter);
  await result(csv(editing),403);
  const {preview:review}=await result(preview(editing));
  assert.equal(review.changedCount,1);
  assert.equal((await result(post(editing,'directory/bulk/confirm',{...action,token:review.token}))).changedCount,1);
  const {role:archived}=await result(update(role.roleId,{...editCurrent,archived:true}));
  assert.deepEqual(archived,{...exporter,version:3,archived:true});
  await result(access(assignment(archived,3)),409);
  await result(me(editing));
  assert.deepEqual(await rosterMember(),replaced);
 });

 await t.test('returning to the member profile detaches the role and revokes the manager session',async()=>{
  await result(access({...member,expectedVersion:3}));
  await revoked(editing);
  assert.deepEqual(await rosterMember(),{...person,version:4,...member});
  assert.deepEqual(await roleById(bulk.roleId),bulk);
  const grants=(await history()).filter(row=>row.action==='core.access.changed');
  assert.equal(grants.length,3);
  assert.equal(grants[2].details.previousRoleId,bulk.roleId);
  await result(access(assignment(bulk,3)),409);
 });

 await t.test('suspending and reactivating staff cannot reinstate obsolete assignments',async()=>{
  await result(access(assignment(bulk,4)));
  const status=(status,expectedVersion)=>call('PATCH','/api/auth/members/'+identityId,owner,{status,expectedVersion});
  await result(status('suspended',5));
  await result(access(assignment(bulk,6)),409);
  assert.deepEqual(await roleById(bulk.roleId),bulk);
  await result(status('active',6));
  assert.deepEqual(await rosterMember(),{...person,version:7,...member});
 });

 await t.test('an archive racing a role assignment can only commit one of the two changes',async()=>{
  const before=await history();
  const [archive,grant]=await Promise.all([
   update(bulk.roleId,{expectedVersion:bulk.version,name:bulk.name,coreExport:false,coreBulk:true,archived:true}),
   access(assignment(bulk,7))
  ]);
  assert.deepEqual([archive.status,grant.status].sort(),[200,409]);
  const current=await roleById(bulk.roleId);
  assert.equal(current.archived,archive.status===200);
  assert.equal(current.assignedCount,grant.status===200?1:0);
  const saved=await rosterMember();
  assert.equal(saved.coreRoleId,grant.status===200?bulk.roleId:undefined);
  assert.equal(saved.coreBulk,grant.status===200);
  assert.equal((await history()).length,before.length+1);
 });

 await t.test('the final role slot is claimed once and archived roles count toward the limit',async()=>{
  // Leave a single slot beside the two roles created through the public API.
  await rows(`INSERT INTO wimblo_platform.core_roles(tenant_id,role_id,name)
   SELECT $1,gen_random_uuid(),'Capacity sample '||n FROM generate_series(1,97) AS n`,[tenantId]);
  const before=await history();
  const replies=await Promise.all(['Final slot A','Final slot B'].map(name=>create({...draft,name})));
  assert.deepEqual(replies.map(r=>r.status).sort(),[201,409]);
  assert.equal(replies.find(r=>r.status===409).data.code,'CORE_ROLE_LIMIT');
  assert.equal((await result(roster())).roles.length,100);
  assert.deepEqual((await result(roster(foreign))).roles,[other]);
  assert.equal((await history()).length,before.length+1);
 });
});
