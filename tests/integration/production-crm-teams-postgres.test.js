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
const manager=(coreExport=false,coreBulk=false)=>({coreProfile:'manager',coreExport,coreBulk,coreTitle:'Operations lead'});
const credentials=result=>({Cookie:result.cookie,'X-CSRF-Token':result.data.csrfToken});
const result=async(request,status=200)=>{
 const reply=await request;
 assert.equal(reply.status,status);
 return reply.data;
};

async function fixture(t){
 const inbox=[];
 const {origin,accounts,grantMembership,database,tenantPool}=await createProductionHarness(root,cleanup=>t.after(cleanup),{
  deliverInvitation:async message=>{inbox.push(message);}
 });
 const {desktop,mobile}=accounts;
 const {tenantId}=desktop;
 const {call,login}=client(origin);
 const owner=await login(desktop.owner);
 const roster=(headers=owner)=>call('GET',path,headers);
 const create=(body,headers=owner)=>call('POST',path,headers,body);
 const update=(id,body,headers=owner)=>call('POST',path+'/'+id,headers,body);
 const access=(id,body,headers=owner)=>call('POST',path+'/access/'+id,headers,body);
 const me=headers=>call('GET','/api/auth/me',headers);
 const url=localDatabaseUrl();url.pathname='/'+database;
 const db=createPostgresPool({connectionString:url.toString(),max:1,acquireAttempts:1});
 t.after(()=>db.end());
 const rows=async(sql,args=[])=>(await db.withAdminSession(s=>s.query(sql,args))).rows;
 const history=()=>rows(`SELECT actor_identity_id,target_type,target_id,action FROM wimblo_platform.control_audit
  WHERE tenant_id=$1 AND action IN ('core.team.created','core.team.updated','core.access.changed') ORDER BY audit_id`,[tenantId]);
 return {desktop,mobile,owner,roster,me,create,update,access,tenantId,login,call,rows,history,grantMembership,inbox,tenantPool};
}

test('owner-managed teams over authenticated HTTPS and PostgreSQL',async t=>{
 const {desktop,mobile,owner,roster,me,create,update,access,tenantId,login,call,history,grantMembership}=await fixture(t);
 const viewer=await login(desktop.viewer);
 const other=await login(mobile.owner);
 const viewerId=desktop.viewer.identityId;
 await t.test('the owner sees a tenant-only roster and a viewer cannot manage it',async()=>{
  assert.deepEqual(await result(roster()),{teams:[],roles:[],members:[{identityId:viewerId,role:'viewer',displayName:'Browser viewer',status:'active',version:1,...member}]});
  await result(roster(viewer),403);
  await result(roster({}),401);
  await result(create({name:'Unverified',identityIds:[viewerId]},{Cookie:owner.Cookie}),403);
  await result(create({name:'Forged',identityIds:[viewerId],tenantId:mobile.tenantId}),400);
  await result(create({name:'Foreign',identityIds:[mobile.owner.identityId]}),409);
  await result(create({name:'Repeated',identityIds:[viewerId,viewerId]}),400);
  await result(access(viewerId,{...manager(),expectedVersion:1}),409);
  assert.deepEqual(await history(),[]);
 });

 const shared=async(account,session,role)=>{
  const membership=await grantMembership({tenantId,identityId:account.identityId,role});
  const switched=await call('POST','/api/auth/tenant',session,{membershipId:membership.membershipId});
  assert.equal(switched.status,200);
  const headers=credentials(switched);
  assert.equal((await result(me(headers))).membership.role,role);
  return headers;
 };
 const admin=await shared(mobile.viewer,await login(mobile.viewer),'admin');
 const people=[mobile.viewer.identityId,viewerId];
 const teamDraft={name:'Programme team',identityIds:people};
 const {team}=await result(create(teamDraft),201);
 const edit={expectedVersion:1,name:'Updated team',identityIds:[viewerId],archived:false};
 await t.test('team creation, editing and access are tenant-bound and never delegated to administrators',async()=>{
  assert.equal(team.version,1);
  assert.equal(team.archived,false);
  assert.deepEqual([...team.identityIds].sort(),[...people].sort());
  assert.deepEqual((await result(roster())).teams,[{...team,identityIds:[...people].sort()}]);
  assert.deepEqual((await result(roster(other))).teams,[]);
  await result(create({...teamDraft,name:' PROGRAMME TEAM '}),409);
  await result(update(team.teamId,{...edit,identityIds:[mobile.viewer.identityId]},other),409);
  await result(access(viewerId,{expectedVersion:1,...manager()},other),409);
  await result(roster(admin),403);
  await result(create({...teamDraft,name:'Administrator edit'},admin),403);
  await result(update(team.teamId,edit,admin),403);
  await result(access(mobile.viewer.identityId,{expectedVersion:1,...manager()}),409);
  assert.equal((await history()).length,1);
 });
 const staff=await shared(mobile.owner,other,'staff');
 const staffId=mobile.owner.identityId;
 await t.test('a member cannot grant privileges and owner changes must target active staff',async()=>{
  for(const actor of [viewer,admin,staff]){
   await result(access(staffId,{expectedVersion:1,...manager(true,true)},actor),403);
  }
  await result(roster(staff),403);
  await result(call('POST','/api/crm/exports',staff,{definition:{dataset:'parties',columns:['displayName']}}),403);
  await result(call('POST','/api/crm/directory/bulk/preview',staff,{
   operation:'add',field:'tags',value:'Restricted',selection:[{partyId:staffId,version:1,profileVersion:0}]
  }),403);
  await result(access(staffId,{expectedVersion:1,...manager(),coreTitle:'x'.repeat(61)}),400);
  await result(access(staffId,{expectedVersion:1,...member,coreBulk:true}),400);
  await result(access(staffId,{expectedVersion:1,...member,coreExport:true}),400);
  await result(access(staffId,{expectedVersion:1,...member,coreTitle:'Manager'}),400);
  await result(access(staffId,{expectedVersion:1,...member}),400);
  const current=(await result(roster())).members.find(m=>m.identityId===staffId);
  assert.deepEqual(current,{identityId:staffId,displayName:'Browser owner',role:'staff',status:'active',version:1,...member});
  assert.equal((await history()).length,1);
 });

 await t.test('simultaneous roster changes commit once, then the archive retains the winning roster',async()=>{
  const attempts=await Promise.all([update(team.teamId,edit),update(team.teamId,{...edit,name:'Alternate team',identityIds:[staffId]})]);
  assert.deepEqual(attempts.map(r=>r.status).sort(),[200,409]);
  const winner=attempts.find(r=>r.status===200).data.team;
  assert.equal(winner.version,2);
  assert.deepEqual((await result(roster())).teams,[winner]);
  const archive={name:winner.name,identityIds:winner.identityIds,expectedVersion:2,archived:true};
  const archived=await result(update(team.teamId,archive));
  assert.deepEqual(archived.team,{...winner,version:3,archived:true});
  await result(update(team.teamId,archive),409);
  assert.deepEqual((await result(roster())).teams,[archived.team]);
  const restored=await result(update(team.teamId,{...archive,expectedVersion:3,archived:false}));
  assert.deepEqual(restored.team,{...winner,version:4,archived:false});
  const audit=await history();
  assert.deepEqual(audit.map(e=>e.action),['core.team.created','core.team.updated','core.team.updated','core.team.updated']);
  assert.ok(audit.every(e=>e.target_type==='team'&&e.target_id===team.teamId&&e.actor_identity_id===desktop.owner.identityId));
 });

 await t.test('suspension prevents new grants and reactivation never restores obsolete permissions',async()=>{
  await result(access(staffId,{...manager(true,true),expectedVersion:1}));
  await result(me(staff),401);
  const status=(status,expectedVersion)=>call('PATCH','/api/auth/members/'+staffId,owner,{status,expectedVersion});
  await result(status('suspended',2));
  assert.ok(!(await result(roster())).members.some(m=>m.identityId===staffId));
  await result(access(staffId,{...manager(true,true),expectedVersion:3}),409);
  await result(create({name:'Inactive roster',identityIds:[staffId]}),409);
  await result(status('active',3));
  const restored=(await result(roster())).members.find(m=>m.identityId===staffId);
  assert.deepEqual(restored,{identityId:staffId,displayName:'Browser owner',role:'staff',status:'active',version:4,...member});
 });
});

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

test('staff managers retain the staff role and get only explicitly assigned Core privileges',async t=>{
 const f=await fixture(t);
 const {desktop,owner,roster,me,access,tenantId,call,rows,history,tenantPool}=f;
 const {person,signIn}=await enrollStaff(f);
 const {identityId}=person;
 const post=(headers,route,body)=>call('POST','/api/crm/'+route,headers,body);
 const csv=(headers,dataset='parties',column='displayName')=>post(headers,'exports',{definition:{dataset,columns:[column]}});
 const preview=(headers,body)=>post(headers,'directory/bulk/preview',body);
 const confirm=(headers,body)=>post(headers,'directory/bulk/confirm',body);
 const grant=(expectedVersion,fields)=>access(identityId,{expectedVersion,...fields});
 const stored=async()=>(await rows(`SELECT membership_id,role,version,core_profile,core_title,core_export,core_bulk
  FROM wimblo_platform.memberships WHERE tenant_id=$1 AND identity_id=$2`,[tenantId,identityId]))[0];
 const signedIn=async(version,fields)=>{
  const session=await signIn();
  const {membership}=await result(me(session));
  assert.equal(membership.version,version);
  assert.equal(membership.role,'staff');
  for(const field of Object.keys(member))assert.equal(membership[field],fields[field],field);
  return session;
 };
 const change=async(previous,version,fields)=>{
  const {member:updated}=await result(grant(version,fields));
  assert.equal(updated.version,version+1);
  assert.equal(updated.role,'staff');
  const sessions=await rows('SELECT revoked_at FROM wimblo_platform.opaque_sessions WHERE tenant_id=$1 AND identity_id=$2 AND revoked_at IS NULL',[tenantId,identityId]);
  assert.equal(sessions.length,0);
  await result(me(previous),401);
  const saved=await stored();
  assert.deepEqual([saved.role,saved.version,saved.core_profile,saved.core_export,saved.core_bulk,saved.core_title],
   ['staff',version+1,fields.coreProfile,fields.coreExport,fields.coreBulk,fields.coreTitle]);
 };
 const events=action=>tenantPool.withTenantSession(tenantId,async s=>(await s.query(
  'SELECT target_id FROM wimblo_platform.sensitive_audit WHERE actor_identity_id=$1 AND action=$2',[identityId,action])).rows);

 await t.test('a stale access edit never overwrites the winner or adds a second audit event',async()=>{
  const first=manager(),second={...first,coreTitle:'Team lead'};
  const replies=await Promise.all([grant(1,first),grant(1,second)]);
  assert.deepEqual(replies.map(r=>r.status).sort(),[200,409]);
  const winner=replies.find(r=>r.status===200).data.member;
  assert.equal(winner.version,2);
  assert.equal(winner.coreProfile,'manager');
  assert.equal(winner.role,'staff');
  assert.equal((await stored()).core_title,winner.coreTitle);
  assert.equal((await history()).length,1);
 });
 const active=await signedIn(2,{...manager(),coreTitle:(await stored()).core_title});
 const personBody={firstName:'Harbour',lastName:'Operations',displayName:'Harbour Operations'};
 const {party}=await result(post(active,'people',personBody),201);
 const action={field:'tags',operation:'add',value:'Summer',selection:[{partyId:party.partyId,version:party.version,profileVersion:0}]};
 await t.test('an operational manager can edit a party but cannot manage permissions, export or bulk edit by default',async()=>{
  const parties=await result(call('GET','/api/crm/parties',active));
  assert.ok(parties.parties.some(p=>p.partyId===party.partyId));
  await result(roster(active),403);
  await result(access(identityId,{expectedVersion:2,...manager(true,true)},active),403);
  await result(csv(active),403);
  await result(preview(active,action),403);
  assert.deepEqual(await events('export.report.generated'),[]);
  assert.deepEqual(await events('crm.directory.bulk_applied'),[]);
 });

 await change(active,2,manager(true,false));
 const exporter=await signedIn(3,manager(true,false));
 await t.test('the Core export grant permits actual CSV and never confers Sales export or directory bulk authority',async()=>{
  const report=await result(csv(exporter));
  assert.equal(report.trim(),'displayName\r\nHarbour Operations');
  await result(call('POST','/api/modules/sales/enable',owner,{version:0,reason:'Verify pack export boundaries'}));
  assert.equal((await result(csv(owner,'leads','status'))).trim(),'status');
  await result(csv(exporter,'leads','status'),403);
  await result(preview(exporter,action),403);
  assert.deepEqual(await events('export.report.generated'),[{target_id:'parties'}]);
 });

 await change(exporter,3,manager(false,true));
 const bulk=await signedIn(4,manager(false,true));
 const removal={...action,operation:'remove',selection:[{...action.selection[0],profileVersion:1}]};
 await t.test('bulk-only managers may confirm selected rows but cannot export CSV',async()=>{
  await result(csv(bulk),403);
  const {preview:review}=await result(preview(bulk,action));
  assert.equal(review.changedCount,1);
  const confirmed=await result(confirm(bulk,{...action,token:review.token}));
  assert.equal(confirmed.changedCount,1);
  const {profile}=await result(call('GET','/api/crm/parties/'+party.partyId+'/profile',owner));
  assert.deepEqual(profile.tags,['Summer']);
  assert.equal(profile.version,1);
  assert.equal((await events('crm.directory.bulk_applied')).length,1);
 });
 const prior=await result(preview(bulk,removal));
 await change(bulk,4,manager(true,true));
 const both=await signedIn(5,manager(true,true));
 await t.test('a new access version invalidates an old review even if bulk permission survives',async()=>{
  await result(confirm(bulk,{...removal,token:prior.preview.token}),401);
  await result(confirm(both,{...removal,token:prior.preview.token}),409);
  assert.equal((await events('crm.directory.bulk_applied')).length,1);
  const {preview:review}=await result(preview(both,removal));
  await result(confirm(both,{...removal,token:review.token}));
  assert.equal((await events('crm.directory.bulk_applied')).length,2);
  assert.equal((await result(csv(both))).trim(),'displayName\r\nHarbour Operations');
  await result(access(identityId,{expectedVersion:5,...member},both),403);
 });

 await t.test('removing manager access revokes the current session and clears title and both grants',async()=>{
  await change(both,5,member);
  await result(csv(both),401);
  await result(preview(both,action),401);
  const saved=await stored();
  const audit=await history();
  assert.equal(audit.length,5);
  assert.ok(audit.every(e=>e.actor_identity_id===desktop.owner.identityId&&e.target_type==='membership'&&
   e.target_id===saved.membership_id&&e.action==='core.access.changed'));
  assert.deepEqual((await result(roster())).members.find(m=>m.identityId===identityId),{...person,...member,version:6});
 });
});
