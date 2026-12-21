import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';

const maxTeams=100,maxMembers=500,maxRoles=100;
const uuid=z.string().uuid().toLowerCase();
const label=max=>z.string().transform(value=>value.trim().normalize('NFC')).refine(
 value=>value.isWellFormed()&&value.length>0&&value.length<=max&&!/\p{Cc}/u.test(value)
);
const expectedVersion=z.number().int().positive().max(2147483647);
const create=z.object({
 name:label(80),identityIds:z.array(uuid).max(maxMembers).refine(ids=>new Set(ids).size===ids.length)
}).strict();
const update=create.extend({expectedVersion,archived:z.boolean()});
const createRole=z.object({name:label(60),coreExport:z.boolean(),coreBulk:z.boolean()}).strict();
const updateRole=createRole.extend({expectedVersion,archived:z.boolean()});
const assignment=z.object({expectedVersion,roleId:uuid,roleVersion:expectedVersion}).strict();
const personal=z.object({
 expectedVersion,coreProfile:z.enum(['member','manager']),coreExport:z.boolean(),coreBulk:z.boolean(),coreTitle:label(60).nullable()
}).strict().refine(value=>value.coreProfile==='manager'||(!value.coreExport&&!value.coreBulk&&value.coreTitle===null));

const access=z.union([personal,assignment]);

function parse(schema,input){
 const result=schema.safeParse(input);
 if(!result.success)persistenceFail(C.INVALID,'Invalid team or access request.');
 return result.data;
}
function conflict(){persistenceFail(C.CONFLICT,'Team, role or member changed, or the role is in use. Reload before retrying.');}
function checkLimits(members,teams,roles=0){
 if(members>maxMembers)persistenceFail(C.CONFLICT,'More than 500 active members.',{limit:'CORE_MEMBER_LIMIT'});
 if(roles>maxRoles)persistenceFail(C.CONFLICT,'Role limit reached.',{limit:'CORE_ROLE_LIMIT'});
 if(teams>maxTeams)persistenceFail(C.CONFLICT,'Team limit reached.',{limit:'CORE_TEAM_LIMIT'});
}

export function corePermissions(row){
 const manager=row.status==='active'&&row.role==='staff'&&row.core_profile==='manager';
 return {
  coreProfile:manager?'manager':'member',coreExport:manager&&row.core_export===true,
  coreBulk:manager&&row.core_bulk===true,coreTitle:manager?row.core_title??null:null
 };
}
const member=row=>({
 identityId:row.identity_id,displayName:row.display_name,role:row.role,status:row.status,version:Number(row.version),...corePermissions(row),
 ...(row.core_role_id?{coreRoleId:row.core_role_id}:{})
});
const roleColumns='role_id,name,core_export,core_bulk,archived,version';
const role=row=>({
 roleId:row.role_id,name:row.name,coreExport:row.core_export,coreBulk:row.core_bulk,archived:row.archived,
 version:Number(row.version),assignedCount:Number(row.assigned_count??0)
});
const team=(row,identityIds=row.identity_ids)=>({
 teamId:row.team_id,name:row.name,version:Number(row.version),archived:row.archived,identityIds
});

const activeMembers=`FROM wimblo_platform.memberships m
 JOIN wimblo_platform.global_identities i ON i.identity_id=m.identity_id
 WHERE m.tenant_id=$1 AND m.status='active' AND i.status='active' AND m.role IN ('staff','viewer','admin')`;
const activeTenant="EXISTS(SELECT 1 FROM wimblo_platform.tenant_state($1) WHERE status='active')";

export function createCoreTeamRepository({withRecentOwnerSession,currentTime,recentlyVerified,appendAuditWith}){
 function checkedTime(verified){
  const at=currentTime();
  if(!recentlyVerified(verified,at))persistenceFail(C.ISOLATION,'Recent owner authentication and MFA are required.');
  return at;
 }

 async function ensureCapacity(session,tenant,adding){
  const {rows:[counts]}=await session.query(
   `/*teams:limits*/ SELECT
    (SELECT count(*)::int FROM (SELECT 1 ${activeMembers} LIMIT ${maxMembers+1}) eligible) AS members,
    (SELECT count(*)::int FROM (SELECT 1 FROM wimblo_platform.core_teams WHERE tenant_id=$1 LIMIT ${maxTeams+1}) roster) AS teams,
    (SELECT count(*)::int FROM (SELECT 1 FROM wimblo_platform.core_roles WHERE tenant_id=$1 LIMIT ${maxRoles+1}) profiles) AS roles`,[tenant]);
  checkLimits(counts.members,Number(counts.teams)+Number(adding==='team'),Number(counts.roles)+Number(adding==='role'));
 }

 async function listCoreTeams(input){
  // Hold the same membership lock as assignment until the roster and role counts are both read.
  return withRecentOwnerSession(input,true,async(session,{tenant})=>{
   const {rows:people}=await session.query(
    `/*teams:members*/ SELECT m.identity_id,i.display_name,m.role,m.status,m.version,
      m.core_profile,m.core_export,m.core_bulk,m.core_title,m.core_role_id
     ${activeMembers} ORDER BY i.display_name,m.identity_id LIMIT ${maxMembers+1}`,[tenant]);
   checkLimits(people.length,0);
   const {rows:teams}=await session.query(
    `/*teams:list*/ SELECT t.team_id,t.name,t.version,t.archived,
      ARRAY(SELECT tm.identity_id FROM wimblo_platform.core_team_members tm
        WHERE tm.tenant_id=t.tenant_id AND tm.team_id=t.team_id AND tm.identity_id=ANY($2::uuid[])
        ORDER BY tm.identity_id) AS identity_ids
     FROM wimblo_platform.core_teams t WHERE t.tenant_id=$1
     ORDER BY t.archived,lower(t.name),t.team_id LIMIT ${maxTeams+1}`,[tenant,people.map(row=>row.identity_id)]);
   const {rows:roles}=await session.query(
    `/*roles:list*/ SELECT ${roleColumns},
      (SELECT count(*)::int FROM wimblo_platform.memberships m
       WHERE m.tenant_id=r.tenant_id AND m.core_role_id=r.role_id) AS assigned_count
     FROM wimblo_platform.core_roles r WHERE r.tenant_id=$1
     ORDER BY r.archived,lower(r.name),r.role_id LIMIT ${maxRoles+1}`,[tenant]);
   checkLimits(people.length,teams.length,roles.length);
   return {teams:teams.map(row=>team(row)),members:people.map(member),roles:roles.map(role)};
  });
 }

 async function saveTeam({body,teamId,...input},creating){
  const id=creating?randomUUID():parse(uuid,teamId);
  const {name,identityIds,archived,expectedVersion}=parse(creating?create:update,body);
  return withRecentOwnerSession(input,true,async(session,{tenant,actor,verified})=>{
   await ensureCapacity(session,tenant,creating?'team':null);
   const {rows:eligible}=await session.query(
    `/*teams:validate*/ SELECT m.identity_id ${activeMembers} AND m.identity_id=ANY($2::uuid[])
     ORDER BY m.identity_id FOR SHARE OF m,i`,[tenant,identityIds]);
   if(eligible.length!==identityIds.length)conflict();
   const at=checkedTime(verified);
   const {rows:[saved]}=creating?await session.query(
    `/*teams:create*/ INSERT INTO wimblo_platform.core_teams(tenant_id,team_id,name)
     SELECT $1,$2,$3 WHERE ${activeTenant} RETURNING team_id,name,archived,version`,[tenant,id,name])
    :await session.query(
     `/*teams:update*/ UPDATE wimblo_platform.core_teams SET name=$3,archived=$4,version=version+1
      WHERE tenant_id=$1 AND team_id=$2 AND version=$5 AND ${activeTenant}
      RETURNING team_id,name,archived,version`,[tenant,id,name,archived,expectedVersion]);
   if(!saved)conflict();
   if(!creating)await session.query(
    'DELETE FROM wimblo_platform.core_team_members WHERE tenant_id=$1 AND team_id=$2',[tenant,id]);
   if(identityIds.length)await session.query(
    `INSERT INTO wimblo_platform.core_team_members(tenant_id,team_id,identity_id)
     SELECT $1,$2,unnest($3::uuid[])`,[tenant,id,identityIds]);
   await appendAuditWith(session,{
    tenantId:tenant,actorIdentityId:actor,action:creating?'core.team.created':'core.team.updated',
    targetType:'team',targetId:id,at,details:{version:Number(saved.version),archived:saved.archived,memberCount:identityIds.length}
   });
   return {team:team(saved,identityIds)};
  });
 }

 async function saveRole({roleId,body,...input},creating){
  const id=creating?randomUUID():parse(uuid,roleId);
  const {name,coreExport,coreBulk,archived,expectedVersion}=parse(creating?createRole:updateRole,body);
  return withRecentOwnerSession(input,true,async(session,{tenant,actor,verified})=>{
   // The tenant membership write lock serializes this count, role changes and assignments.
   await ensureCapacity(session,tenant,creating?'role':null);
   const at=checkedTime(verified);
   const values=[tenant,id,name,coreExport,coreBulk];
   const {rows:[saved]}=creating?await session.query(
    `/*roles:create*/ INSERT INTO wimblo_platform.core_roles(tenant_id,role_id,name,core_export,core_bulk)
     SELECT $1,$2,$3,$4,$5 WHERE ${activeTenant} RETURNING ${roleColumns}`,values)
    :await session.query(
     `/*roles:update*/ UPDATE wimblo_platform.core_roles
      SET name=$3,core_export=$4,core_bulk=$5,archived=$6,version=version+1
      WHERE tenant_id=$1 AND role_id=$2 AND version=$7 AND ${activeTenant}
       AND NOT EXISTS(SELECT 1 FROM wimblo_platform.memberships WHERE tenant_id=$1 AND core_role_id=$2)
      RETURNING ${roleColumns}`,[...values,archived,expectedVersion]);
   if(!saved)conflict();
   await appendAuditWith(session,{
    tenantId:tenant,actorIdentityId:actor,action:creating?'core.role.created':'core.role.updated',
    targetType:'core_role',targetId:id,at,
    details:{version:Number(saved.version),archived:saved.archived,coreExport:saved.core_export,coreBulk:saved.core_bulk}
   });
   return {role:role(saved)};
  });
 }

 async function resolveGrants(session,tenant,request){
  if(!request.roleId)return request;
  const {rows:[selected]}=await session.query(
   `/*roles:assignment*/ SELECT name,core_export,core_bulk FROM wimblo_platform.core_roles
    WHERE tenant_id=$1 AND role_id=$2 AND version=$3 AND NOT archived FOR SHARE`,
   [tenant,request.roleId,request.roleVersion]);
  if(!selected)conflict();
  return {coreProfile:'manager',coreExport:selected.core_export,coreBulk:selected.core_bulk,coreTitle:selected.name};
 }

 async function changeCoreAccess({identityId,body,...input}){
  const target=parse(uuid,identityId);
  const request=parse(access,body);
  const {expectedVersion,roleId=null,roleVersion}=request;
  return withRecentOwnerSession(input,true,async(session,{tenant,actor,verified})=>{
   await ensureCapacity(session,tenant);
   const {rows:[current]}=await session.query(
    `/*teams:staff*/ SELECT m.membership_id,m.identity_id,i.display_name,m.role,m.status,m.version,
      m.core_profile,m.core_export,m.core_bulk,m.core_title,m.core_role_id
     ${activeMembers} AND m.role='staff' AND m.identity_id=$2 FOR UPDATE OF m FOR SHARE OF i`,[tenant,target]);
   if(!current||Number(current.version)!==expectedVersion)conflict();
   const {coreProfile,coreExport,coreBulk,coreTitle}=await resolveGrants(session,tenant,request);
   if((current.core_role_id??null)===roleId&&current.core_profile===coreProfile&&current.core_export===coreExport&&current.core_bulk===coreBulk&&current.core_title===coreTitle)
    persistenceFail(C.INVALID,'Member access has not changed.');
   const at=checkedTime(verified);
   const {rows:[saved]}=await session.query(
    `/*teams:access*/ UPDATE wimblo_platform.memberships
     SET core_profile=$4,core_export=$5,core_bulk=$6,core_title=$7,core_role_id=$9,version=version+1,updated_at=$8::timestamptz
     WHERE tenant_id=$1 AND identity_id=$2 AND version=$3 AND role='staff' AND status='active' AND ${activeTenant}
     RETURNING identity_id,role,status,version,core_profile,core_export,core_bulk,core_title,core_role_id`,
    [tenant,target,expectedVersion,coreProfile,coreExport,coreBulk,coreTitle,at,roleId]);
   if(!saved)conflict();
   await session.query(
    'UPDATE wimblo_platform.opaque_sessions SET revoked_at=$3::timestamptz WHERE tenant_id=$1 AND identity_id=$2 AND revoked_at IS NULL',
    [tenant,target,at]);
   await appendAuditWith(session,{
    tenantId:tenant,identityId:target,actorIdentityId:actor,action:'core.access.changed',targetType:'membership',
    targetId:current.membership_id,at,details:{
     fromVersion:expectedVersion,toVersion:Number(saved.version),coreProfile,coreExport,coreBulk,
     ...(current.core_role_id?{previousRoleId:current.core_role_id}:{}),...(roleId?{roleId,roleVersion}:{})
    }
   });
   return {member:member({...saved,display_name:current.display_name})};
  });
 }

 return {
  listCoreTeams,createCoreTeam:input=>saveTeam(input,true),updateCoreTeam:input=>saveTeam(input,false),
  createCoreRole:input=>saveRole(input,true),updateCoreRole:input=>saveRole(input,false),changeCoreAccess
 };
}
