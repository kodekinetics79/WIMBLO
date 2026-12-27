// Memberships and dues for an upgrade test whose schema is older than the current Membership service (before 92).
// Written as the runtime role with every guard on: each history row and its receipt in one transaction.
import {randomUUID} from 'node:crypto';

const remember=(db,w,body,at,result)=>db.query(`INSERT INTO membership_requests
 (tenant_id,request_id,actor_identity_id,request_sha256,result,at) VALUES($1,$2,$3,$4,$5::jsonb,$6)`,
 [w.tenantId,body.requestId,w.identityId,'a'.repeat(64),JSON.stringify({requestId:body.requestId,...result,replayed:false}),at]);
const write=(w,fn)=>w.tx(async db=>{
 await db.query('SELECT public.wimblo_crm_write_gate()');
 const {rows:[{at}]}=await db.query("SELECT date_trunc('milliseconds',transaction_timestamp()) AS at");
 return fn(db,at);
});
const latest=async(db,w,enrollmentId)=>(await db.query(`SELECT version,plan_id,plan_version,party_id,party_version,
  starts_on::text AS starts_on,ends_on::text AS ends_on FROM membership_terms
  WHERE tenant_id=$1 AND enrollment_id=$2 ORDER BY version DESC LIMIT 1`,[w.tenantId,enrollmentId])).rows[0];

export function oldSchemaMembership(w){
 const membership={
  savePlan:({body})=>write(w,async(db,at)=>{
   const planId=randomUUID();
   await db.query(`INSERT INTO membership_plans(tenant_id,plan_id,version,name,description,active,actor_identity_id,request_id,at)
    VALUES($1,$2,1,$3,$4,$5,$6,$7,$8)`,[w.tenantId,planId,body.name,body.description,body.active,w.identityId,body.requestId,at]);
   await remember(db,w,body,at,{planId,version:1,active:body.active});
   return {planId};
  }),
  // Enroll and cancel only: what these tests need before an upgrade.
  mutate:({action,enrollmentId=null,body})=>write(w,async(db,at)=>{
   const prior=enrollmentId?await latest(db,w,enrollmentId):null;
   const id=enrollmentId??randomUUID(),version=(prior?.version??0)+1;
   const term=prior??{plan_id:body.planId,plan_version:body.planVersion,party_id:body.partyId,party_version:body.partyVersion,
    starts_on:body.startsOn,ends_on:body.endsOn};
   await db.query(`INSERT INTO membership_terms(tenant_id,enrollment_id,version,action,plan_id,plan_version,party_id,party_version,
     starts_on,ends_on,reason,actor_identity_id,request_id,at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [w.tenantId,id,version,action,term.plan_id,term.plan_version,term.party_id,term.party_version,term.starts_on,term.ends_on,
     body.reason,w.identityId,body.requestId,at]);
   await remember(db,w,body,at,{enrollmentId:id,version,action});
   return {enrollmentId:id,version,action};
  }),
  get:({enrollmentId})=>w.tx(async db=>({enrollment:{version:(await latest(db,w,enrollmentId)).version}}))
 };
 const dues={
  record:({enrollmentId,termVersion,body})=>write(w,async(db,at)=>{
   const version=body.expectedVersion+1,status=body.action==='assess'?'assessed':'void';
   const {version:enrollmentVersion}=await latest(db,w,enrollmentId);
   await db.query(`INSERT INTO membership_dues(tenant_id,enrollment_id,term_version,version,enrollment_version,status,
     amount_minor,currency,currency_scale,reason,actor_identity_id,request_id,at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [w.tenantId,enrollmentId,termVersion,version,enrollmentVersion,status,body.amountMinor,body.currency,body.currencyScale,
     body.reason,w.identityId,body.requestId,at]);
   await remember(db,w,body,at,{enrollmentId,termVersion,version,status});
   return {enrollmentId,termVersion,version,status};
  })
 };
 return {membership,dues};
}
