import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {isSalesCurrency} from '../../shared/salesMoney.js';
import {createMembershipAccess,currentMembershipTerm,insertMembership,membershipOnce} from './membershipRepository.js';

const size=25;
const stale=()=>persistenceFail(C.CONFLICT,'The enrollment or assessment changed. Reload before continuing.');
const invalid=()=>persistenceFail(C.INVALID,'Check the dues amount and currency.');
const termSource=`SELECT t.version AS term_version,plan.name AS plan_name,
 to_char(t.starts_on,'YYYY-MM-DD') AS starts_on,to_char(t.ends_on,'YYYY-MM-DD') AS ends_on,
 d.version,d.status,d.amount_minor,d.currency,d.currency_scale,d.reason,d.actor_identity_id,d.at,to_char(d.due_on,'YYYY-MM-DD') AS due_on
 FROM membership_terms t JOIN membership_plans plan
  ON plan.tenant_id=t.tenant_id AND plan.plan_id=t.plan_id AND plan.version=t.plan_version
 LEFT JOIN LATERAL (
  SELECT version,status,amount_minor,currency,currency_scale,reason,actor_identity_id,at,due_on
  FROM membership_dues WHERE tenant_id=t.tenant_id AND enrollment_id=t.enrollment_id AND term_version=t.version
  ORDER BY version DESC LIMIT 1
 ) d ON true
 WHERE t.tenant_id=$1 AND t.enrollment_id=$2 AND t.action IN ('enroll','renew')`;

function decision(row){
 return {version:row.version,status:row.status,amountMinor:Number(row.amount_minor),currency:row.currency,
  currencyScale:row.currency_scale,dueOn:row.due_on,reason:row.reason,actorIdentityId:row.actor_identity_id,at:new Date(row.at).toISOString()};
}

async function term(ctx,enrollmentId,termVersion){
 const {rows:[row]}=await ctx.db.query(`/*membership:dues-term*/ ${termSource} AND t.version=$3`,
 [ctx.tenantId,enrollmentId,termVersion]);
 if(!row)persistenceFail(C.NOT_FOUND,'The requested membership term was not found.');
 return row;
}

async function listDues(ctx,enrollmentId,page){
 const current=await currentMembershipTerm(ctx,enrollmentId);
 const {rows}=await ctx.db.query(`/*membership:dues-list*/ ${termSource} ORDER BY t.version DESC LIMIT 26 OFFSET $3`,
 [ctx.tenantId,enrollmentId,(page-1)*size]);
 // Pick each term's latest decision before filtering out voids. The sum
 // covers all pages and stays in PostgreSQL numeric precision until text.
 const {rows:totals}=await ctx.db.query(`/*membership:dues-totals*/ SELECT currency,currency_scale,sum(amount_minor)::text AS assessed_minor
  FROM (SELECT DISTINCT ON (term_version) term_version,status,currency,currency_scale,amount_minor
   FROM membership_dues WHERE tenant_id=$1 AND enrollment_id=$2 ORDER BY term_version,version DESC) latest
  WHERE status='assessed' GROUP BY currency,currency_scale ORDER BY currency,currency_scale`,[ctx.tenantId,enrollmentId]);
 return {
  enrollmentId,enrollmentVersion:current.version,cancelled:current.action==='cancel',
  terms:rows.slice(0,size).map(r=>({termVersion:r.term_version,planName:r.plan_name,startsOn:r.starts_on,endsOn:r.ends_on,
   assessment:r.version==null?null:decision(r)})),
  page,hasMore:rows.length>size,totals:totals.map(r=>({currency:r.currency,currencyScale:r.currency_scale,assessedMinor:r.assessed_minor}))
 };
}

async function history(ctx,enrollmentId,termVersion,page){
 await term(ctx,enrollmentId,termVersion);
 const {rows}=await ctx.db.query(`/*membership:dues-history*/ SELECT version,status,amount_minor,currency,currency_scale,reason,actor_identity_id,at,to_char(due_on,'YYYY-MM-DD') AS due_on
  FROM membership_dues WHERE tenant_id=$1 AND enrollment_id=$2 AND term_version=$3
  ORDER BY version DESC LIMIT 26 OFFSET $4`,[ctx.tenantId,enrollmentId,termVersion,(page-1)*size]);
 return {enrollmentId,termVersion,events:rows.slice(0,size).map(decision),page,hasMore:rows.length>size};
}

async function record(ctx,enrollmentId,termVersion,body){
 const {requestId,action,expectedVersion,expectedTermVersion,amountMinor,currency,currencyScale,reason}=body;
 if(!['assess','void'].includes(action)||!Number.isSafeInteger(amountMinor)||amountMinor<1||
    ![0,2,3].includes(currencyScale)||!isSalesCurrency(currency,currencyScale))invalid();
 const current=await currentMembershipTerm(ctx,enrollmentId);
 const prior=await term(ctx,enrollmentId,termVersion);
 if(current.version!==expectedTermVersion||(prior.version??0)!==expectedVersion)stale();
 if(action==='assess'){
  if(current.action==='cancel'||!current.party_active||(prior.version!=null&&prior.status!=='void'))stale();
 }else if(prior.status!=='assessed'||Number(prior.amount_minor)!==amountMinor||
          prior.currency!==currency||prior.currency_scale!==currencyScale)stale();
 const version=expectedVersion+1,status=action==='assess'?'assessed':'void';
 // A void keeps the date of the assessment it cancels.
 const dueOn=action==='void'?prior.due_on:body.dueOn??prior.starts_on;
 await insertMembership(ctx.db,`/*membership:dues-record*/ INSERT INTO membership_dues
  (tenant_id,enrollment_id,term_version,version,enrollment_version,status,amount_minor,currency,currency_scale,
   reason,actor_identity_id,request_id,at,due_on)
  VALUES ($1,$2,$3,$4,$5,$6,$7::bigint,$8,$9,$10,$11,$12,$13::timestamptz,$14::date)`,
 [ctx.tenantId,enrollmentId,termVersion,version,current.version,status,amountMinor,currency,currencyScale,reason,ctx.actor,requestId,ctx.at,dueOn]);
 await ctx.audit(requestId,action==='assess'?'membership.dues_assessed':'membership.dues_voided','membership_enrollment',
  enrollmentId,{termVersion,version,enrollmentVersion:current.version});
 return {enrollmentId,termVersion,version,status};
}

export function createMembershipDuesService(options){
 const authorize=createMembershipAccess(options);
 function access(auth,operation,work){
  return authorize(auth,operation,ctx=>{
   if(!['owner','admin'].includes(ctx.role))persistenceFail(C.ISOLATION,'Administrator access is required for membership dues.');
   return work(ctx);
  });
 }
 return Object.freeze({
  list:({auth,enrollmentId,page=1})=>access(auth,'read',ctx=>listDues(ctx,enrollmentId,page)),
  history:({auth,enrollmentId,termVersion,page=1})=>access(auth,'read',ctx=>history(ctx,enrollmentId,termVersion,page)),
  record:({auth,enrollmentId,termVersion,body})=>access(auth,'manage',ctx=>membershipOnce(ctx,
   {operation:'membership-dues',enrollmentId,termVersion,body},()=>record(ctx,enrollmentId,termVersion,body)))
 });
}
