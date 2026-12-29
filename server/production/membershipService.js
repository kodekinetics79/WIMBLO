import {createHash,randomUUID} from 'node:crypto';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {
 createMembershipAccess,membershipOnce,insertMembership,membershipPlans,currentMembershipPlan,checkPlanName,
 membershipEnrollments,membershipHistory,currentMembershipTerm,requireMembershipParty,checkMembershipOverlap,
 membershipAttention
} from './membershipRepository.js';
import {requireUnmerged,resolveParty} from './partyGroup.js';
import {holdState} from './contactPermissionService.js';
import {renewalOpen} from '../../shared/membershipStatus.js';

const held='This record is marked do not contact. Allow contact again on it before creating a follow-up.';

const stale=()=>persistenceFail(C.CONFLICT,'The plan or enrollment changed. Reload before continuing.');
const events={enroll:'membership.enrolled',renew:'membership.renewed',cancel:'membership.cancelled'};

async function writePlan(ctx,planId,body){
 const {requestId,expectedVersion,name,description,active,graceDays}=body;
 if(planId){
  const prior=await currentMembershipPlan(ctx,planId);
  if(prior.version!==expectedVersion||(prior.name===name&&prior.description===description&&prior.active===active&&prior.graceDays===graceDays))stale();
 }else if(expectedVersion!==0||!active)stale();
 const id=planId??randomUUID(),version=expectedVersion+1;
 if(active)await checkPlanName(ctx,id,name);
 await insertMembership(ctx.db,`/*membership:save-plan*/ INSERT INTO membership_plans
  (tenant_id,plan_id,version,name,description,active,grace_days,actor_identity_id,request_id,at)
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::timestamptz)`,
 [ctx.tenantId,id,version,name,description,active,graceDays,ctx.actor,requestId,ctx.at]);
 await ctx.audit(requestId,'membership.plan_saved','membership_plan',id,{version,active});
 return {planId:id,version,active};
}

async function nextTerm(ctx,enrollmentId,action,body){
 const current=await currentMembershipTerm(ctx,enrollmentId);
 if(current.version!==body.expectedVersion||current.action==='cancel')stale();
 const planId=current.plan_id,partyId=current.party_id;
 if(action==='cancel'){
  if(current.ends_on<ctx.asOf)stale();
  // Cancellation copies the last reviewed term, including its historical
  // versions. Neither a retired plan nor an inactive member blocks it.
  return {planId,partyId,planVersion:current.plan_version,partyVersion:current.party_version,
   startsOn:current.starts_on,endsOn:current.ends_on};
 }
 const {planVersion,partyVersion,endsOn}=body;
 if(endsOn<=current.ends_on||current.ends_on==='9999-12-31')stale();
 const startsOn=new Date(Date.parse(current.ends_on+'T00:00:00.000Z')+86400000).toISOString().slice(0,10);
 if(!renewalOpen(current.ends_on,current.grace_days,ctx.asOf))persistenceFail(C.CONFLICT,'Start a new enrollment after a gap in coverage.');
 return {planId,partyId,planVersion,partyVersion,startsOn,endsOn};
}

async function writeTerm(ctx,enrollmentId,action,body){
 if(!Object.hasOwn(events,action)||(action==='enroll')!==(enrollmentId===null))persistenceFail(C.INVALID,'Invalid membership action.');
 const term=action==='enroll'?body:await nextTerm(ctx,enrollmentId,action,body);
 const {planId,planVersion,partyId,partyVersion,startsOn,endsOn}=term;
 if(action!=='cancel'){
  const plan=await currentMembershipPlan(ctx,planId);
  if(!plan.active||plan.version!==planVersion)stale();
  if(action==='enroll')await requireUnmerged(ctx.db,ctx.tenantId,partyId);
  await requireMembershipParty(ctx,partyId,partyVersion);
  await checkMembershipOverlap(ctx,planId,partyId,enrollmentId,startsOn,endsOn);
 }
 const id=enrollmentId??randomUUID(),version=action==='enroll'?1:body.expectedVersion+1;
 await insertMembership(ctx.db,`/*membership:record*/ INSERT INTO membership_terms
  (tenant_id,enrollment_id,version,action,plan_id,plan_version,party_id,party_version,starts_on,ends_on,reason,actor_identity_id,request_id,at)
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::date,$10::date,$11,$12,$13,$14::timestamptz)`,
 [ctx.tenantId,id,version,action,planId,planVersion,partyId,partyVersion,startsOn,endsOn,body.reason,ctx.actor,body.requestId,ctx.at]);
 await ctx.audit(body.requestId,events[action],'membership_enrollment',id,{version,planId,planVersion});
 return {enrollmentId:id,version,action};
}

// One follow-up task for each term: the ID comes from the term, so asking again finds the same task.
export function followUpTaskId(tenantId,enrollmentId,version){
 const hex=createHash('sha256').update(['membership-follow-up',tenantId,enrollmentId,version].join(':')).digest('hex');
 return `${hex.slice(0,8)}-${hex.slice(8,12)}-5${hex.slice(13,16)}-8${hex.slice(17,20)}-${hex.slice(20,32)}`;
}

// Creates an internal task only. Nothing is sent, and a person marked "Do not contact" gets no task.
async function followUp(ctx,crmRepository,enrollmentId,{expectedVersion}){
 const {db,tenantId,actor}=ctx;
 const current=await currentMembershipTerm(ctx,enrollmentId);
 if(current.version!==expectedVersion||current.action==='cancel')stale();
 if(!current.party_active)persistenceFail(C.CONFLICT,'The CRM record is unavailable for follow-up.');
 const person=await resolveParty(db,tenantId,current.party_id);
 if(!person||(await holdState(ctx,person.ids)).held.length)persistenceFail(C.CONFLICT,held,{refusal:held});
 const taskId=followUpTaskId(tenantId,enrollmentId,current.version);
 const {rows:[existing]}=await db.query(`/*membership:follow-up-task*/ SELECT task_id FROM crm_tasks
  WHERE tenant_id=$1 AND task_id=$2`,[tenantId,taskId]);
 if(existing)return {enrollmentId,version:current.version,taskId,created:false};
 await crmRepository.createTaskInTransaction(db,{tenantId,actorIdentityId:actor,ownerIdentityId:actor,taskId,
  subjectId:person.survivorId,title:('Membership follow-up: '+current.plan_name).slice(0,300),
  details:`Coverage ends ${current.ends_on} (UTC). Check contact permissions before contacting anyone. Nothing has been sent.`});
 await ctx.audit(taskId,'membership.follow_up_created','membership_enrollment',enrollmentId,{version:current.version,taskId});
 return {enrollmentId,version:current.version,taskId,created:true};
}

export function createMembershipService(options){
 const access=createMembershipAccess(options);
 const {crmRepository}=options;
 return Object.freeze({
  plans:({auth,page=1})=>access(auth,'read',ctx=>membershipPlans(ctx,page)),
  savePlan:({auth,planId=null,body})=>access(auth,'manage',ctx=>membershipOnce(ctx,
   {operation:'membership-plan',planId,body},()=>writePlan(ctx,planId,body))),
  list:({auth,q='',page=1})=>access(auth,'read',ctx=>membershipEnrollments(ctx,q,page)),
  attention:({auth,view,page=1})=>access(auth,'read',ctx=>{
   if(view==='overdue'&&!['owner','admin'].includes(ctx.role))persistenceFail(C.ISOLATION,'Administrator access is required for membership dues.');
   return membershipAttention(ctx,view,page);
  }),
  followUp:({auth,enrollmentId,body})=>access(auth,'write',ctx=>followUp(ctx,crmRepository,enrollmentId,body)),
  get:({auth,enrollmentId,page=1})=>access(auth,'read',ctx=>membershipHistory(ctx,enrollmentId,page)),
  mutate:({auth,enrollmentId=null,action,body})=>access(auth,'write',ctx=>membershipOnce(ctx,
   {operation:'membership-term',action,enrollmentId,body},()=>writeTerm(ctx,enrollmentId,action,body)))
 });
}
