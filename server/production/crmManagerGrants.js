import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';

// Delegation applies only to this staff session and these named Core workflows.
// It never changes the actor's role or report row visibility.
const coreDatasets=new Set(['parties','tasks','activities']);
export function hasManagerGrant(session,action,dataset){
 const {identityId,tenantId,identity,tenant,membership,membershipVersion,mfaVerifiedAt}=session??{};
 if(!identityId||!tenantId||!mfaVerifiedAt||identity?.identityId!==identityId||identity.status!=='active'||
    tenant?.tenantId!==tenantId||tenant.status!=='active'||membership?.tenantId!==tenantId||
    membership.identityId!==identityId||membership.status!=='active'||membership.role!=='staff'||
    membership.coreProfile!=='manager'||!Number.isSafeInteger(membershipVersion)||membershipVersion<1||
    membershipVersion!==membership.version)return false;
 if(action==='export')return membership.coreExport===true&&coreDatasets.has(dataset);
 return action==='bulk'&&membership.coreBulk===true;
}

// Called on the same connection as the operation, after auditService.assertActor
// binds wimblo.actor_identity_id. The database holds the grant until commit.
export async function requireCurrentGrant(db,session,action){
 const {rows:[row]}=await db.query(
  '/*core:delegation*/ SELECT public.wimblo_crm_manager_granted($1::uuid,$2::integer,$3::text) AS granted',
  [session.identityId,session.membershipVersion,action]);
 if(row?.granted!==true)persistenceFail(C.ISOLATION,'Core permission is unavailable.');
}
