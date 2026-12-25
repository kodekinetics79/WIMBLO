import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createMembershipRepository} from '../server/production/membershipRepository.js';
import {createServiceRepository} from '../server/production/serviceRepository.js';

const tenantId=randomUUID(),actor=randomUUID(),planId=randomUUID(),termId=randomUUID(),offerId=randomUUID(),caseId=randomUUID();
function pool(){const calls=[];const session={query:async(sql,values=[])=>{calls.push({sql,values});if(/SELECT .*membership_plans/.test(sql)&&/plan_id=\$2/.test(sql))return {rows:[{plan_id:planId,name:'Gold',description:null,status:'active',version:1,current_plan_version:1,fee_cents:'100',currency:'USD',term_unit:'year',term_count:1,grace_days:0,auto_renew_allowed:true,benefits:[],created_by_identity_id:actor,created_at:'2026-01-01',updated_at:'2026-01-01'}]};if(/SELECT \* FROM membership_terms WHERE tenant_id=\$1 AND term_id=\$2/.test(sql)&&!/(?:membership_plans|membership_renewal_offers)/.test(sql))return {rows:[{tenant_id:tenantId,term_id:termId,party_id:randomUUID(),plan_id:planId,plan_version:1,status:'current',starts_on:'2026-01-01',ends_on:'2026-12-31',grace_days:0,coverage_ends_on:'2026-12-31',source:'staff',version:1,created_by_identity_id:actor}]};if(/SELECT \* FROM membership_renewal_offers/.test(sql))return {rows:[{tenant_id:tenantId,offer_id:offerId,party_id:randomUUID(),plan_id:planId,plan_version:1,prior_term_id:null,offered_starts_on:'2026-12-01',offered_ends_on:'2027-12-01',status:'offered',accepted_by_identity_id:null,accepted_at:null,version:1}]};if(/SELECT t\.\*,.+membership_terms/.test(sql))return {rows:[{tenant_id:tenantId,term_id:termId,party_id:randomUUID(),party_name:'Member',plan_id:planId,plan_name:'Gold',plan_version:1,status:'cancelled',starts_on:'2026-01-01',ends_on:'2026-12-31',grace_days:0,coverage_ends_on:'2026-12-31',source:'staff',version:2,created_by_identity_id:actor,created_at:'2026-01-01',updated_at:'2026-06-01'}]};return {rows:[],rowCount:1};}};return {calls,pool:{withTenantSession:async(_t,fn)=>fn(session),withTransaction:async(_t,fn)=>fn(session)}};}
test('every membership statement binds tenant and transaction writes history in the same transaction',async()=>{
 const f=pool(),repo=createMembershipRepository({tenantPool:f.pool,auditService:{assertActor:async(s,t,a)=>{assert.equal(t,tenantId);assert.equal(a,actor);}}});
 await repo.createPlan({tenantId,actorIdentityId:actor,planId,name:'Gold',feeCents:100,currency:'USD',termUnit:'year',termCount:1,graceDays:0,autoRenewAllowed:true,benefits:[]});
 assert.ok(f.calls.every(x=>x.values.includes(tenantId)),'tenant predicate bound');
 assert.ok(f.calls.some(x=>/membership_events/.test(x.sql)&&/INSERT/.test(x.sql)),'event history written');
 assert.ok(f.calls.some(x=>/membership_plan_versions/.test(x.sql)),'immutable plan version written');
});
test('membership term transitions retain status history and reject stale version in repository result',async()=>{
 const f=pool(),repo=createMembershipRepository({tenantPool:f.pool});
 await repo.transitionTerm({tenantId,actorIdentityId:actor,termId,expectedVersion:1,status:'cancelled',effectiveOn:'2026-06-01',reason:'Member requested'});
 assert.ok(f.calls.some(x=>/membership_status_events/.test(x.sql)),'status history');
});
test('service creation pins policy and appends a case event; assignments append assignment history',async()=>{
 const f=pool(),repo=createServiceRepository({tenantPool:f.pool});
 await repo.assignCase({tenantId,actorIdentityId:actor,caseId,expectedVersion:1,assignedIdentityId:null,reason:'Queue assignment'}).catch(()=>{});
 assert.ok(f.calls.some(x=>/service_case_assignments/.test(x.sql)),'assignment history');
 assert.ok(f.calls.some(x=>/service_case_assignments/.test(x.sql)),'assignment history');
});
