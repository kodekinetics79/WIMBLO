import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';
import {canSeeAdmin} from './grantsRules.js';

// Grants dashboard summary (pack v1, plan section 5). Fixed parameterised SQL only; every table carries tenant_id=$1.
// Dates are SQL dates read and compared as plain dates, so the database session time zone never shifts a figure.
// Totals are always grouped by currency (no FX). Milestone figures hide admin-only rows unless the caller is owner or admin.
const READ_ROLES=new Set(['owner','admin','staff','viewer']);
const STAGES=Object.freeze(['prospect','preparing','submitted','awarded','declined','closed']);
const fail=message=>persistenceFail(PERSISTENCE_CODES.INVALID,message);
const isoDate=value=>{
 if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value))return false;
 const parsed=new Date(`${value}T00:00:00Z`);
 return !Number.isNaN(parsed.getTime())&&parsed.toISOString().slice(0,10)===value;
};

// SQL sums and counts arrive as text (bigint/numeric); anything that is not an exact non-negative safe integer is refused rather than rounded.
function exact(value,label){
 const text=value===null||value===undefined?'':String(value),number=/^\d+$/.test(text)?Number(text):NaN;
 if(!Number.isSafeInteger(number))persistenceFail(PERSISTENCE_CODES.VERIFICATION,`Summary ${label} is not a safe integer amount.`);
 return number;
}

const PIPELINE_SQL=`/*grants:summary:pipeline*/ SELECT currency, stage, COUNT(*)::text AS count, COALESCE(SUM(requested_cents),0)::text AS requested_cents FROM grant_applications WHERE tenant_id=$1 GROUP BY currency, stage ORDER BY currency, stage`;
// Awards count by decision date inside the 365 days ending on the as-of day; a closed grant that kept its award still counts as awarded.
const DECISIONS_SQL=`/*grants:summary:decisions*/ SELECT currency, COUNT(*) FILTER (WHERE awarded_cents IS NOT NULL)::text AS awarded_count, COALESCE(SUM(awarded_cents),0)::text AS awarded_cents, COUNT(*) FILTER (WHERE stage='declined')::text AS declined_count FROM grant_applications WHERE tenant_id=$1 AND decision_date IS NOT NULL AND decision_date>$2::date-365 AND decision_date<=$2::date GROUP BY currency ORDER BY currency`;
const MILESTONES_SQL=`/*grants:summary:milestones*/ SELECT COUNT(*) FILTER (WHERE status='open')::text AS open, COUNT(*) FILTER (WHERE status='open' AND due_date<$2::date)::text AS overdue, COUNT(*) FILTER (WHERE status='open' AND due_date>=$2::date AND due_date<=$2::date+30)::text AS due_next30, COUNT(*) FILTER (WHERE status='completed' AND completed_on>$2::date-30 AND completed_on<=$2::date)::text AS completed_last30 FROM grant_milestones WHERE tenant_id=$1 AND ($3::boolean OR NOT admin_only)`;
// Ten are sent. Those due, or inside their reminder window, come first so that the limit cannot hide them behind earlier ones.
const UPCOMING_SQL=`/*grants:summary:upcoming*/ SELECT m.milestone_id, m.grant_id, g.name AS grant_name, g.funder_party_id, m.name, m.kind, m.due_date::text AS due_date, m.owner_identity_id, m.status, m.reminder_days_before, m.admin_only, m.version::text AS version, m.created_at, m.updated_at, (m.due_date<$2::date) AS overdue FROM grant_milestones m JOIN grant_applications g ON g.tenant_id=$1 AND g.tenant_id=m.tenant_id AND g.grant_id=m.grant_id WHERE m.tenant_id=$1 AND m.status='open' AND ($3::boolean OR NOT m.admin_only) ORDER BY (m.due_date-COALESCE(m.reminder_days_before,0)<=$2::date) DESC, m.due_date, m.milestone_id LIMIT 10`;

const emptyStages=()=>Object.fromEntries(STAGES.map(stage=>[stage,{count:0,requestedCents:0}]));
function pipelineOf(rows){
 const byCurrency=new Map();
 for(const row of rows){
  if(!STAGES.includes(row.stage))persistenceFail(PERSISTENCE_CODES.VERIFICATION,'Summary stage is not a known grant stage.');
  if(!byCurrency.has(row.currency))byCurrency.set(row.currency,emptyStages());
  byCurrency.get(row.currency)[row.stage]={count:exact(row.count,'grant count'),requestedCents:exact(row.requested_cents,'requested cents')};
 }
 return [...byCurrency.entries()].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([currency,stages])=>({currency,stages}));
}
const upcomingItem=row=>({
 milestoneId:row.milestone_id,grantId:row.grant_id,name:row.name,kind:row.kind,dueDate:row.due_date,ownerIdentityId:row.owner_identity_id,status:row.status,
 reminderDaysBefore:row.reminder_days_before===null||row.reminder_days_before===undefined?null:Number(row.reminder_days_before),adminOnly:row.admin_only===true,completion:null,
 version:exact(row.version,'milestone version'),createdAt:row.created_at,updatedAt:row.updated_at,grantName:row.grant_name,funderPartyId:row.funder_party_id,overdue:row.overdue===true
});

export function createGrantsSummary({tenantPool,moduleService,clock=()=>new Date()}={}){
 if(!tenantPool||typeof tenantPool.withTenantSession!=='function'||!moduleService||typeof moduleService.authorize!=='function')fail('Grants summary dependencies are required.');
 async function authorize({tenantId,actorRole}){
  if(!READ_ROLES.has(actorRole))persistenceFail(PERSISTENCE_CODES.ISOLATION,'An authorized reporting role is required.');
  for(const code of ['grants','core']){
   const result=await moduleService.authorize({tenantId,code,action:'read'});
   if(!result?.allowed)persistenceFail(PERSISTENCE_CODES.ISOLATION,'Grants capability is unavailable.');
  }
 }
 async function summary(input){
  const asOf=input.asOf===undefined||input.asOf===null?new Date(clock()).toISOString().slice(0,10):input.asOf;
  if(!isoDate(asOf))fail('Summary as-of date is invalid.');
  await authorize(input);
  const {tenantId}=input,includeAdmin=canSeeAdmin(input.actorRole)===true;
  const {pipeline,decisions,milestones,upcoming}=await tenantPool.withTenantSession(tenantId,async session=>({
   pipeline:(await session.query(PIPELINE_SQL,[tenantId])).rows,
   decisions:(await session.query(DECISIONS_SQL,[tenantId,asOf])).rows,
   milestones:(await session.query(MILESTONES_SQL,[tenantId,asOf,includeAdmin])).rows[0]??{},
   upcoming:(await session.query(UPCOMING_SQL,[tenantId,asOf,includeAdmin])).rows
  }));
  return {
   asOf,
   pipeline:pipelineOf(pipeline),
   decisionsLast365:decisions.map(row=>({currency:row.currency,awardedCount:exact(row.awarded_count,'awarded count'),awardedCents:exact(row.awarded_cents,'awarded cents'),declinedCount:exact(row.declined_count,'declined count')})),
   milestones:{open:exact(milestones.open??'0','open milestones'),overdue:exact(milestones.overdue??'0','overdue milestones'),dueNext30:exact(milestones.due_next30??'0','upcoming milestones'),completedLast30:exact(milestones.completed_last30??'0','completed milestones')},
   upcoming:upcoming.map(upcomingItem)
  };
 }
 return Object.freeze({summary});
}
