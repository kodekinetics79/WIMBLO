// Status codes for up to 100 dues terms, event registrations or gifts. The database function decides who may ask and returns codes only:
// no amounts, payer or settlement.
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';

export function createPaymentStatusService({tenantPool,auditService}){
 async function read({auth,kind,asked}){
  const role=auth?.membership?.role;
  if(!auth?.tenantId||!auth.identityId||auth.tenant?.status!=='active'||auth.membership?.status!=='active'||
     !(kind==='dues'?['owner','admin']:['owner','admin','staff','viewer']).includes(role))
   persistenceFail(C.ISOLATION,'Payment status is unavailable.');
  return tenantPool.withTransaction(auth.tenantId,async db=>{
   await auditService.assertActor(db,auth.tenantId,auth.identityId,auth);
   const {rows}=await db.query(`/*payment-status:read*/ SELECT id,part,status
    FROM public.wimblo_crm_payment_status($1,$2::uuid[],$3::text[])`,[kind,asked.map(row=>row.id),asked.map(row=>row.part)]);
   return rows.map(({id,part,status})=>({id,part,status}));
  });
 }
 return Object.freeze({read});
}
