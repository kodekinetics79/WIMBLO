// A version 84 workspace with rows in every module migration 85 touches, upgraded and then merged.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createMembershipService} from '../../server/production/membershipService.js';
import {oldSchemaMembership} from './membershipSeed.js';
import {createServiceDesk} from '../../server/production/serviceDesk.js';
import {createPaymentService} from '../../server/production/paymentService.js';
import {createMarketingService} from '../../server/production/marketingService.js';
import {createTestPaymentProvider} from '../../server/production/providers/paymentProvider.js';
import {backup,mergeFixture,reason,restoresEqual} from './partyMergeFixture.js';

const TABLES=['parties','membership_terms','service_cases','payment_intents','marketing_contact_events','crm_party_merges'];
const today=new Date().toISOString().slice(0,10);
const later=new Date(Date.now()+40*86400000).toISOString().slice(0,10);

test('a version 84 workspace upgrades to 85 without rewriting a row and then merges',async t=>{
 const f=await mergeFixture(t,{upTo:84}),w=await f.world();
 const membership=createMembershipService(f.deps),desk=createServiceDesk(f.deps);
 const payments=createPaymentService({...f.deps,provider:createTestPaymentProvider()}),consent=createMarketingService({...f.deps,controlRepository:w.controlRepository});
 const {membership:old,dues}=oldSchemaMembership(w);
 const call=fn=>w.run(fn),body=extra=>({requestId:randomUUID(),...extra});
 const [a,b]=[await w.person('Upgrade old'),await w.person('Upgrade kept')];
 const version=await w.partyVersion(a);
 const {planId}=await call(auth=>old.savePlan({auth,body:body({expectedVersion:0,name:'Plan',description:'Members',active:true})}));
 const {enrollmentId}=await call(auth=>old.mutate({auth,action:'enroll',body:body({planId,planVersion:1,partyId:a,partyVersion:version,startsOn:today,endsOn:later,reason})}));
 // An assessment from before due dates existed: migration 93 has to fill its due date in place.
 await call(auth=>dues.record({auth,enrollmentId,termVersion:1,body:body({expectedVersion:0,action:'assess',amountMinor:5000,currency:'USD',currencyScale:2,reason})}));
 // Written directly, history and receipts together: the current Service desk needs migration 91.
 const queueId=randomUUID(),caseId=randomUUID();
 await w.tx(async db=>{
  await db.query('SELECT public.wimblo_crm_write_gate()');
  const receipt=async result=>db.query('INSERT INTO service_requests(tenant_id,request_id,actor_identity_id,request_sha256,result) VALUES($1,$2,$3,$4,$5::jsonb)',[w.tenantId,result.requestId,w.identityId,'a'.repeat(64),JSON.stringify(result)]);
  const queueRequest=randomUUID(),caseRequest=randomUUID();
  await receipt({requestId:queueRequest,queueId,version:1,active:true,replayed:false});
  await db.query("INSERT INTO service_queues(tenant_id,queue_id,version,name,description,active,actor_identity_id,request_id) VALUES($1,$2,1,'General','Cases',true,$3,$4)",[w.tenantId,queueId,w.identityId,queueRequest]);
  await receipt({requestId:caseRequest,caseId,version:1,action:'create',replayed:false});
  await db.query("INSERT INTO service_cases(tenant_id,case_id,version,action,queue_id,queue_version,party_id,party_version,subject,status,reason,actor_identity_id,request_id) VALUES($1,$2,1,'create',$3,1,$4,$5,'Question','open',$6,$7,$8)",[w.tenantId,caseId,queueId,a,version,reason,w.identityId,caseRequest]);
 });
 await call(auth=>payments.mutate({auth,action:'prepare',body:body({partyId:a,partyVersion:version,amountMinor:5000,currency:'USD',currencyScale:2})}));
 const contactId=randomUUID();
 await w.q("INSERT INTO contact_points(tenant_id,contact_id,party_id,type,normalized_value,display_value,is_primary) VALUES($1,$2,$3,'email',$4,$4,true)",[w.tenantId,contactId,a,`${contactId}@example.invalid`]);
 const contact=()=>call(auth=>consent.get({auth,contactId})).then(r=>r.contact);
 const decide=async action=>{const current=await contact();return call(auth=>consent.decide({auth,contactId,body:body({expectedVersion:current.version,contactVersion:current.contactVersion,partyVersion:current.partyVersion,action,reason})}));};
 // Written directly, event and receipt together: the current Marketing service needs migration 86.
 const requestId=randomUUID();
 await w.tx(async db=>{
  await db.query("INSERT INTO marketing_contact_events(tenant_id,contact_id,party_id,version,contact_version,party_version,action,consent,suppressed,reason,actor_identity_id,request_id) VALUES($1,$2,$3,1,1,$4,'grant','granted',false,$5,$6,$7)",[w.tenantId,contactId,a,version,reason,w.identityId,requestId]);
  await db.query('INSERT INTO marketing_requests(tenant_id,request_id,actor_identity_id,request_sha256,result) VALUES($1,$2,$3,$4,$5::jsonb)',[w.tenantId,requestId,w.identityId,'a'.repeat(64),JSON.stringify({requestId,contactId,version:1,action:'grant',replayed:false})]);
 });

 // A second workspace with its own assessment: the backfill has to reach every tenant.
 const w2=await f.world(),other=oldSchemaMembership(w2);
 const c=await w2.person('Upgrade other'),cVersion=await w2.partyVersion(c);
 const otherPlan=await w2.run(auth=>other.membership.savePlan({auth,body:body({expectedVersion:0,name:'Plan',description:'Members',active:true})}));
 const otherTerm=await w2.run(auth=>other.membership.mutate({auth,action:'enroll',body:body({planId:otherPlan.planId,planVersion:1,partyId:c,partyVersion:cVersion,startsOn:today,endsOn:later,reason})}));
 await w2.run(auth=>other.dues.record({auth,enrollmentId:otherTerm.enrollmentId,termVersion:1,body:body({expectedVersion:0,action:'assess',amountMinor:700,currency:'USD',currencyScale:2,reason})}));

 const rows=async()=>Object.fromEntries(await Promise.all(TABLES.map(async table=>[table,(await w.q(`SELECT to_jsonb(x) r FROM ${table} x ORDER BY to_jsonb(x)::text`)).map(row=>row.r)])));
 const before=await rows();
 // Before the upgrade these modules hold the merge back.
 assert.ok((await w.blockers(a,b)).some(code=>code.startsWith('MODULE_NOT_READY:')));
 assert.deepEqual((await f.migrate()).applied.map(entry=>entry.version),[85,86,87,88,89,90,91,92,93,94,95,96,97,98,99,100,101,102,103,104,105,106,107,108,109,110,111,112,113,114,115]);
 assert.deepEqual((await f.migrate()).applied,[]);
 assert.deepEqual(await rows(),before);
 assert.deepEqual(await w.q('SELECT due_on::text AS due_on,version,amount_minor::int AS amount FROM membership_dues'),[{due_on:today,version:1,amount:5000}]);
 assert.deepEqual(await w2.q('SELECT due_on::text AS due_on,version,amount_minor::int AS amount FROM membership_dues'),[{due_on:today,version:1,amount:700}]);
 assert.equal((await f.owner.withAdminSession(s=>s.query('SELECT public.wimblo_crm_merge_inventory_ok() ok'))).rows[0].ok,true);

 await w.merge(a,b);
 const term=await call(auth=>membership.get({auth,enrollmentId})).then(r=>r.enrollment);
 assert.equal(term.personPartyId,b);
 await call(auth=>membership.mutate({auth,enrollmentId,action:'cancel',body:body({expectedVersion:term.version,reason})}));
 await call(async auth=>desk.mutate({auth,caseId,action:'close',body:body({expectedVersion:(await desk.get({auth,caseId})).case.version,reason})}));
 await decide('withdraw');
 await t.test('the upgraded workspace restores from its backup',async()=>{await restoresEqual(await backup(f,w.tenantId));});
});
