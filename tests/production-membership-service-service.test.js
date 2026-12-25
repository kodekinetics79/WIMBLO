import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createMembershipService} from '../server/production/membershipService.js';
import {createServiceService} from '../server/production/serviceService.js';
import {PERSISTENCE_CODES} from '../server/persistence/index.js';

const tenantId=randomUUID(),identityId=randomUUID();
const modules=(allowed=true)=>{const calls=[];return {calls,authorize:async x=>{calls.push(x);if(!allowed)return {allowed:false,state:'disabled'};return {allowed:true,state:allowed?'enabled':'disabled'};}};};
const repo=(kind)=>{const calls=[];const names=kind==='membership'?['listPlans','createPlan','updatePlan','listTerms','enroll','getTerm','transitionTerm','createOffer','respondOffer','linkPayment','reconcilePayment']:['listQueues','createQueue','updateQueue','listPolicies','createPolicy','updatePolicy','listCases','createCase','getCase','updateCase','assignCase','addNote','transitionCase'];return {calls,repository:Object.fromEntries(names.map(name=>[name,async input=>{calls.push([name,input]);return {name};}]))};};
const input=extra=>({tenantId,actorIdentityId:identityId,actorRole:'staff',...extra});

test('membership service gates both membership and core and exposes exactly the production methods',async()=>{
 const {repository,calls}=repo('membership'),m=modules(),service=createMembershipService({repository,moduleService:m});
 assert.deepEqual(Object.keys(service).sort(),['createPlan','createRenewalOffer','enroll','getTerm','linkPayment','listPlans','listTerms','reconcilePayment','respondRenewal','transitionTerm','updatePlan'].sort());
 await service.listPlans(input());
 assert.deepEqual(m.calls.map(x=>[x.code,x.action]),[['membership','read'],['core','read']]);
 await service.listPlans({...input(),actorRole:'viewer'});assert.equal(calls.at(-1)[0],'listPlans');
 await service.createPlan({...input(),actorRole:'admin'});assert.equal(calls.at(-1)[0],'createPlan');
 await service.reconcilePayment({...input(),actorRole:'staff'}).catch(e=>assert.equal(e.code,PERSISTENCE_CODES.ISOLATION));
});

test('viewer cannot enroll or transition; owner/admin-only plan and payment operations are rejected before repository',async()=>{
 const {repository,calls}=repo('membership'),service=createMembershipService({repository,moduleService:modules()});
 for(const [name,args] of [['enroll',input({actorRole:'viewer'})],['transitionTerm',input({actorRole:'viewer'})],['createPlan',input({actorRole:'staff'})],['updatePlan',input({actorRole:'staff'})]]){
  await assert.rejects(()=>service[name](args),e=>e.code===PERSISTENCE_CODES.ISOLATION,name);
 }
 assert.equal(calls.length,0);
});

test('service service gates module and role before every repository operation',async()=>{
 const {repository,calls}=repo('service'),m=modules(),service=createServiceService({repository,moduleService:m});
 await service.listCases(input());assert.deepEqual(m.calls.map(x=>[x.code,x.action]),[['service','read'],['core','read']]);
 const before=calls.length;
 await service.createCase({...input(),actorRole:'viewer'}).catch(e=>assert.equal(e.code,PERSISTENCE_CODES.ISOLATION));
 assert.equal(calls.length,before);
 await service.getCase(input({actorRole:'viewer',caseId:randomUUID()}));
 assert.equal(calls.at(-1)[0],'getCase');
 assert.equal(calls.at(-1)[1].includeInternal,undefined,'repository receives tenant and ID; service owns visibility');
});

test('disabled core or pack denies without calling the repository',async()=>{
 const {repository,calls}=repo('service'),service=createServiceService({repository,moduleService:{authorize:async({code})=>({allowed:code==='service'})}});
 await assert.rejects(()=>service.listCases(input()),e=>e.code===PERSISTENCE_CODES.ISOLATION);
 assert.equal(calls.length,0);
});
