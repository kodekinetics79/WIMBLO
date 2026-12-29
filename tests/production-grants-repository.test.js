import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {PERSISTENCE_CODES} from '../server/persistence/index.js';
import {createGrantsRepository} from '../server/production/grantsRepository.js';
import {decodeCursor,encodeCursor} from '../server/production/grantsRules.js';

const NOW='2026-06-15T12:00:00.000Z',clock=()=>new Date(NOW);
const tenantId=randomUUID(),actorIdentityId=randomUUID(),ownerId=randomUUID(),funderId=randomUUID(),grantId=randomUUID(),milestoneId=randomUUID(),documentId=randomUUID(),linkId=randomUUID(),giftId=randomUUID();
const SHA='a'.repeat(64);
const code=expected=>error=>{assert.equal(error.code,expected,error.message);return true;};
const INVALID=code(PERSISTENCE_CODES.INVALID),CONFLICT=code(PERSISTENCE_CODES.CONFLICT),NOT_FOUND=code(PERSISTENCE_CODES.NOT_FOUND),ISOLATION=code(PERSISTENCE_CODES.ISOLATION);
const BEGIN_END=['BEGIN','COMMIT','ROLLBACK'];

// A scripted pool: every statement carries a /*marker*/, and the test supplies the rows for the markers it expects.
function scripted(handlers={}){
 const calls=[],all={'membership:active':[{active:true}],'job:enqueue':[],...handlers};
 const session={async query(sql,values=[]){
  const text=String(sql).trim();calls.push({sql:text,values});
  if(BEGIN_END.includes(text))return {rows:[],rowCount:0};
  const marker=Object.keys(all).find(key=>text.includes(`/*${key}*/`));
  if(!marker)throw new Error(`Unexpected grants query: ${text.slice(0,160)}`);
  const out=typeof all[marker]==='function'?all[marker](values,text,calls):all[marker];
  return Array.isArray(out)?{rows:out,rowCount:out.length}:out;
 }};
 const pool={
  transactions:0,reads:0,
  async withTenantSession(tenant,fn){assert.equal(tenant,tenantId);pool.reads++;return fn(session);},
  async withTransaction(tenant,fn){
   assert.equal(tenant,tenantId);pool.transactions++;await session.query('BEGIN');
   try{const result=await fn(session);await session.query('COMMIT');return result;}catch(error){await session.query('ROLLBACK');throw error;}
  }
 };
 const names=()=>calls.map(call=>(call.sql.match(/^\/\*([^*]+)\*\//)||[null,call.sql])[1]);
 return {calls,pool,session,names};
}
function jobsFake(log=()=>{}){
 const enqueued=[];
 return {enqueued,async enqueueInTransaction(session,input){log(session,input);enqueued.push({session,input});return {jobId:randomUUID(),...input};}};
}
// Defence in depth: RLS is the second line, so every statement names the tenant itself and binds it first.
const assertScoped=calls=>{for(const call of calls){if(BEGIN_END.includes(call.sql))continue;assert.match(call.sql,/^\/\*(gr-[a-z-]+:[a-z-]+|membership:active|membership:role|job:enqueue)\*\//,`marker: ${call.sql.slice(0,80)}`);assert.match(call.sql,/tenant_id/,call.sql.slice(0,100));assert.equal(call.values[0],tenantId,`first bind of ${call.sql.slice(0,60)}`);}};
const make=(handlers,options={})=>{const s=scripted(handlers),jobs=options.jobs===null?null:options.jobs??jobsFake(session=>session.query('/*job:enqueue*/ SELECT tenant_id',[tenantId]));return {...s,jobs,repo:createGrantsRepository({tenantPool:s.pool,jobRepository:jobs,clock})};};
const ctx={tenantId,actorIdentityId,actorRole:'staff'};
const adminCtx={...ctx,actorRole:'admin'};

const grantRow=(over={})=>({grant_id:grantId,funder_party_id:funderId,name:'Community Fund 2026',currency:'USD',requested_cents:'500000',stage:'prospect',application_deadline:'2026-09-30',
 submitted_on:null,decision_date:null,awarded_cents:null,award_period_start:null,award_period_end:null,external_ref:null,notes:null,created_by_identity_id:actorIdentityId,version:1,created_at:NOW,updated_at:NOW,...over});
const viewRow=(over={})=>grantRow({funder_name:'Acme Foundation',open_milestone_count:2,next_milestone_due:'2026-07-01',...over});
const milestoneRow=(over={})=>({milestone_id:milestoneId,grant_id:grantId,name:'Final report due',kind:'report',due_date:'2026-12-01',owner_identity_id:ownerId,status:'open',reminder_days_before:null,
 completed_on:null,completion_document_id:null,completion_reference:null,completion_sha256:null,completed_by_identity_id:null,completed_at:null,admin_only:false,created_by_identity_id:actorIdentityId,version:1,created_at:NOW,updated_at:NOW,...over});
const documentRow=(over={})=>({document_id:documentId,grant_id:grantId,title:'Final report',category:'report',doc_status:'final',evidence_date:'2026-06-01',visibility:'staff',source:'external',object_id:null,object_revision:null,
 external_location:'https://example.org/r.pdf',file_name:null,content_type:null,size_bytes:null,sha256:SHA,integrity_basis:'staff_supplied',supersedes_document_id:null,added_by_identity_id:actorIdentityId,
 archived_at:null,archived_by_identity_id:null,archive_reason:null,version:1,created_at:NOW,...over});
const linkRow=(over={})=>({link_id:linkId,grant_id:grantId,currency:'USD',gift_id:giftId,amount_cents_at_link:'100000',gift_date_at_link:'2026-06-01',linked_by_identity_id:actorIdentityId,linked_at:NOW,
 unlinked_at:null,unlinked_by_identity_id:null,unlink_reason:null,version:1,...over});

const eventInserts=calls=>calls.filter(call=>call.sql.includes('/*gr-event:insert*/'));

test('constructor requires a tenant pool and a clock function',()=>{
 assert.throws(()=>createGrantsRepository({}),INVALID);
 assert.throws(()=>createGrantsRepository({tenantPool:{}}),INVALID);
 assert.throws(()=>createGrantsRepository({tenantPool:scripted().pool,clock:'now'}),INVALID);
 assert.deepEqual(Object.keys(createGrantsRepository({tenantPool:scripted().pool})).sort(),['acceptResult','amendAward','archiveDocument','completeMilestone','createDocument','createGiftLink','createGrant','createMilestone','createOutcome','getGrantDetail','getMilestone','getMilestoneForJob','getReconciliationState','giftHasActiveGrantLink','listActiveGiftLinks','listGrants','listMilestones','recordExpenditure','rejectResult','reopenMilestone','retireOutcome','reverseExpenditure','reviseOutcome','submitResult','transitionStage','unlinkGift','updateGrant','updateMilestone','withdrawResult']);
 assert.ok(Object.isFrozen(createGrantsRepository({tenantPool:scripted().pool})));
});

test('a grant whose funder was merged carries the funder\'s current name beside the recorded one',async()=>{
 const f=make({'gr-grant:list':[viewRow({funder_status:'merged',funder_person_id:randomUUID(),funder_person_name:'Acme Now'})]});
 const {grants:[grant]}=await f.repo.listGrants(tenantId,{limit:2,includeAdmin:false});
 assert.deepEqual([grant.funderName,grant.funderRecordedName,grant.funderPersonName],['Acme Foundation','Acme Foundation','Acme Now']);
});

// ---- grants: list and detail ----------------------------------------------------------

test('listGrants is a tenant-scoped keyset page with a funder-name join, visibility-filtered counts and a next cursor',async()=>{
 const rows=[viewRow(),viewRow({grant_id:randomUUID(),application_deadline:'2026-10-01'}),viewRow({grant_id:randomUUID(),application_deadline:'2026-10-02'})];
 const f=make({'gr-grant:list':rows});
 const page=await f.repo.listGrants(tenantId,{limit:2,includeAdmin:false});
 assert.equal(page.grants.length,2);
 assert.deepEqual(decodeCursor(page.nextCursor),{d:'2026-10-01',id:page.grants[1].grantId});
 assert.deepEqual(page.grants[0],{grantId,funderPartyId:funderId,funderName:'Acme Foundation',name:'Community Fund 2026',currency:'USD',requestedCents:500000,stage:'prospect',applicationDeadline:'2026-09-30',
  submittedOn:null,decisionDate:null,awardedCents:null,awardPeriodStart:null,awardPeriodEnd:null,externalRef:null,notes:null,openMilestoneCount:2,nextMilestoneDue:'2026-07-01',
  createdByIdentityId:actorIdentityId,version:1,createdAt:NOW,updatedAt:NOW});
 const [call]=f.calls;
 assert.match(call.sql,/FROM grant_applications g JOIN parties p ON p\.tenant_id=\$1 AND p\.party_id=g\.funder_party_id/);
 assert.match(call.sql,/ORDER BY g\.application_deadline,g\.grant_id LIMIT/);
 assert.match(call.sql,/\(\$\d+::boolean OR NOT m\.admin_only\)/,'milestone counts hide admin-only rows for non-admins');
 assert.equal(call.values.at(-1)===3||call.values.includes(3),true,'fetches limit+1 rows');
 assert.ok(call.values.includes(false),'includeAdmin false is bound');
 assertScoped(f.calls);
 assert.equal(f.pool.reads,1);assert.equal(f.pool.transactions,0);
 const last=await make({'gr-grant:list':rows.slice(0,1)}).repo.listGrants(tenantId,{limit:2});
 assert.equal(last.nextCursor,null);
});

test('listGrants validates filters, binds them and resumes from a cursor',async()=>{
 const f=make({'gr-grant:list':[]});
 const cursor=encodeCursor({d:'2026-09-30',id:grantId});
 await f.repo.listGrants(tenantId,{stage:'awarded',funderPartyId:funderId,deadlineFrom:'2026-01-01',deadlineTo:'2026-12-31',limit:10,cursor,includeAdmin:true});
 const values=f.calls[0].values;
 for(const expected of [tenantId,'awarded',funderId,'2026-01-01','2026-12-31','2026-09-30',grantId,11,true])assert.ok(values.includes(expected),String(expected));
 await assert.rejects(()=>f.repo.listGrants(tenantId,{stage:'bogus'}),INVALID);
 await assert.rejects(()=>f.repo.listGrants(tenantId,{limit:0}),INVALID);
 await assert.rejects(()=>f.repo.listGrants(tenantId,{limit:101}),INVALID);
 await assert.rejects(()=>f.repo.listGrants(tenantId,{cursor:'tampered'}),INVALID);
 await assert.rejects(()=>f.repo.listGrants(tenantId,{deadlineFrom:'2026-02-30'}),INVALID);
 await assert.rejects(()=>f.repo.listGrants('nope',{}),INVALID);
 const defaults=make({'gr-grant:list':[]});await defaults.repo.listGrants(tenantId);
 assert.equal(defaults.calls[0].values.at(-1)!==undefined,true);assert.ok(defaults.calls[0].values.includes(51),'default limit 50');assert.ok(defaults.calls[0].values.includes(false),'admin rows hidden by default');
});

test('getGrantDetail assembles grant, milestones, documents, links and the latest 100 events, hiding admin rows from non-admins',async()=>{
 const events=Array.from({length:101},(_,index)=>({event_id:randomUUID(),target_type:'application',target_id:grantId,action:'grant.updated',actor_identity_id:actorIdentityId,details:{n:index},at:NOW}));
 const f=make({'gr-grant:get':[viewRow()],'gr-milestone:for-grant':[milestoneRow()],'gr-document:for-grant':[documentRow()],'gr-spend:for-grant':[],'gr-outcome:for-grant':[],'gr-result:for-grant':[],'gr-link:for-grant':[linkRow()],'gr-event:list':events});
 const detail=await f.repo.getGrantDetail(tenantId,grantId,{includeAdmin:false});
 assert.equal(detail.grant.funderName,'Acme Foundation');
 assert.equal(detail.milestones[0].milestoneId,milestoneId);assert.equal(detail.milestones[0].completion,null);assert.equal(detail.milestones[0].adminOnly,false);
 assert.equal(detail.documents[0].documentId,documentId);assert.equal(detail.documents[0].archived,null);
 assert.deepEqual(detail.giftLinks[0],{linkId,grantId,giftId,amountCentsAtLink:100000,currency:'USD',giftDateAtLink:'2026-06-01',linkedByIdentityId:actorIdentityId,linkedAt:NOW,unlinked:null,version:1});
 assert.equal(detail.events.length,100);assert.equal(detail.eventsTruncated,true);
 assert.deepEqual(Object.keys(detail.events[0]),['eventId','targetType','targetId','action','actorIdentityId','details','at']);
 for(const marker of ['gr-milestone:for-grant','gr-document:for-grant','gr-event:list']){
  const call=f.calls.find(item=>item.sql.includes(`/*${marker}*/`));
  assert.ok(call.values.includes(false),`${marker} binds includeAdmin=false`);
 }
 assert.match(f.calls.find(call=>call.sql.includes('/*gr-milestone:for-grant*/')).sql,/\(\$\d+::boolean OR NOT admin_only\)/);
 assert.match(f.calls.find(call=>call.sql.includes('/*gr-document:for-grant*/')).sql,/\(\$\d+::boolean OR visibility='staff'\)/);
 const eventSql=f.calls.find(call=>call.sql.includes('/*gr-event:list*/')).sql;
 assert.match(eventSql,/m\.admin_only/);assert.match(eventSql,/d\.visibility='admin'/);assert.match(eventSql,/LIMIT 101/);
 assertScoped(f.calls);
 const few=make({'gr-grant:get':[viewRow()],'gr-milestone:for-grant':[],'gr-document:for-grant':[],'gr-spend:for-grant':[],'gr-outcome:for-grant':[],'gr-result:for-grant':[],'gr-link:for-grant':[],'gr-event:list':events.slice(0,3)});
 const small=await few.repo.getGrantDetail(tenantId,grantId,{includeAdmin:true});
 assert.equal(small.eventsTruncated,false);assert.ok(few.calls.find(call=>call.sql.includes('/*gr-event:list*/')).values.includes(true));
 assert.equal(await make({'gr-grant:get':[]}).repo.getGrantDetail(tenantId,grantId),null);
 await assert.rejects(()=>make({}).repo.getGrantDetail(tenantId,'nope'),INVALID);
});

// ---- grants: create and update --------------------------------------------------------------

const createInput=(over={})=>({...ctx,funderPartyId:funderId,name:' Community Fund 2026 ',currency:'usd',requestedCents:500000,applicationDeadline:'2026-09-30',...over});

test('createGrant checks membership and that the funder is an organization, inserts and records an event, in one transaction',async()=>{
 const f=make({'gr-org:exists':[{ok:1}],'gr-grant:insert':[grantRow()],'gr-grant:get':[viewRow()],'gr-event:insert':{rows:[],rowCount:1}});
 const grant=await f.repo.createGrant(createInput({stage:'preparing',notes:'n'}));
 assert.equal(grant.grantId,grantId);assert.equal(grant.funderName,'Acme Foundation');
 assert.deepEqual(f.names(),['BEGIN','membership:active','gr-org:exists','gr-grant:insert','gr-event:insert','gr-grant:get','COMMIT']);
 const insert=f.calls.find(call=>call.sql.includes('/*gr-grant:insert*/'));
 for(const expected of [tenantId,funderId,'Community Fund 2026','USD',500000,'preparing','2026-09-30',actorIdentityId])assert.ok(insert.values.includes(expected),String(expected));
 assert.match(f.calls.find(call=>call.sql.includes('/*gr-org:exists*/')).sql,/FROM organizations WHERE tenant_id=\$1 AND party_id=\$2/);
 const [event]=eventInserts(f.calls);
 assert.ok(event.values.includes('application')&&event.values.includes('grant.created'));
 assertScoped(f.calls);
 assert.equal(f.jobs.enqueued.length,0);
});

test('createGrant refuses a funder that is not an organization, an inactive actor, a viewer and invalid input before any write',async()=>{
 const notOrg=make({'gr-org:exists':[]});
 await assert.rejects(()=>notOrg.repo.createGrant(createInput()),INVALID);
 assert.equal(notOrg.names().includes('gr-grant:insert'),false);assert.ok(notOrg.names().includes('ROLLBACK'));
 const inactive=make({'membership:active':[{active:false}]});
 await assert.rejects(()=>inactive.repo.createGrant(createInput()),ISOLATION);
 const viewer=make({});
 await assert.rejects(()=>viewer.repo.createGrant(createInput({actorRole:'viewer'})),ISOLATION);
 assert.equal(viewer.calls.length,0,'a viewer never reaches the database');
 for(const over of [{name:''},{currency:'usd1'},{requestedCents:-1},{applicationDeadline:'x'},{funderPartyId:'x'},{stage:'awarded'},{tenantId:'x'},{actorIdentityId:undefined}])
  await assert.rejects(()=>make({}).repo.createGrant(createInput(over)),INVALID,JSON.stringify(over));
});

test('a grant write may use the workspace base currency the service supplies, and no other',async()=>{
 const f=make({'gr-org:exists':[{ok:1}],'gr-grant:insert':[grantRow()],'gr-grant:get':[viewRow()],'gr-event:insert':{rows:[],rowCount:1}});
 await f.repo.createGrant(createInput({currency:'jpy',baseCurrency:'JPY'}));
 assert.ok(f.calls.find(call=>call.sql.includes('/*gr-grant:insert*/')).values.includes('JPY'));
 await assert.rejects(()=>make({}).repo.createGrant(createInput({currency:'KWD',baseCurrency:'JPY'})),INVALID);
 const change=make({'gr-grant:lock':[grantRow()],'gr-grant:links-any':[],'gr-grant:update':[grantRow({currency:'JPY',version:2})],'gr-grant:get':[viewRow({currency:'JPY',version:2})],'gr-event:insert':{rows:[],rowCount:1}});
 assert.equal((await change.repo.updateGrant({...ctx,grantId,expectedVersion:1,currency:'JPY',baseCurrency:'JPY'})).currency,'JPY');
});

test('updateGrant locks the grant, checks the version, validates the patch and writes with a version guard',async()=>{
 const f=make({'gr-grant:lock':[grantRow()],'gr-grant:update':[grantRow({name:'Renamed',version:2})],'gr-grant:get':[viewRow({name:'Renamed',version:2})],'gr-event:insert':{rows:[],rowCount:1}});
 const grant=await f.repo.updateGrant({...ctx,grantId,expectedVersion:1,name:'Renamed',notes:'x'});
 assert.equal(grant.name,'Renamed');assert.equal(grant.version,2);
 assert.deepEqual(f.names(),['BEGIN','membership:active','gr-grant:lock','gr-grant:update','gr-event:insert','gr-grant:get','COMMIT']);
 assert.match(f.calls.find(call=>call.sql.includes('/*gr-grant:lock*/')).sql,/FOR UPDATE$/);
 const update=f.calls.find(call=>call.sql.includes('/*gr-grant:update*/'));
 assert.match(update.sql,/WHERE tenant_id=\$1 AND grant_id=\$2 AND version=\$\d+/);assert.match(update.sql,/version=version\+1/);
 const [event]=eventInserts(f.calls);
 const details=event.values.find(value=>typeof value==='string'&&value.startsWith('{'));
 assert.deepEqual(JSON.parse(details).changedFields,['name','notes']);
 assertScoped(f.calls);
});

test('updateGrant refuses a currency change once any gift link row exists (the composite foreign key would refuse it with a misleading error)',async()=>{
 const blocked=make({'gr-grant:lock':[grantRow()],'gr-grant:links-any':[{one:1}]});
 await assert.rejects(()=>blocked.repo.updateGrant({...ctx,grantId,expectedVersion:1,currency:'EUR'}),CONFLICT);
 assert.ok(!blocked.names().includes('gr-grant:update'),'no UPDATE is attempted');
 const probe=blocked.calls.find(call=>call.sql.includes('/*gr-grant:links-any*/'));
 assert.match(probe.sql,/FROM grant_gift_links WHERE tenant_id=\$1 AND grant_id=\$2\)/);assertScoped(blocked.calls);
 const free=make({'gr-grant:lock':[grantRow()],'gr-grant:links-any':[],'gr-grant:update':[grantRow({currency:'EUR',version:2})],'gr-grant:get':[viewRow({currency:'EUR',version:2})],'gr-event:insert':{rows:[],rowCount:1}});
 assert.equal((await free.repo.updateGrant({...ctx,grantId,expectedVersion:1,currency:'EUR'})).currency,'EUR');
 const untouched=make({'gr-grant:lock':[grantRow()],'gr-grant:update':[grantRow({name:'Renamed',version:2})],'gr-grant:get':[viewRow({name:'Renamed',version:2})],'gr-event:insert':{rows:[],rowCount:1}});
 await untouched.repo.updateGrant({...ctx,grantId,expectedVersion:1,name:'Renamed'});
 assert.ok(!untouched.names().includes('gr-grant:links-any'),'the probe runs only when the currency changes');
});

test('updateGrant refuses a stale version, unknown grant, no-op, frozen funder, stage keys and a non-organization new funder',async()=>{
 await assert.rejects(()=>make({'gr-grant:lock':[grantRow({version:3})]}).repo.updateGrant({...ctx,grantId,expectedVersion:1,name:'x'}),CONFLICT);
 await assert.rejects(()=>make({'gr-grant:lock':[]}).repo.updateGrant({...ctx,grantId,expectedVersion:1,name:'x'}),NOT_FOUND);
 await assert.rejects(()=>make({'gr-grant:lock':[grantRow()]}).repo.updateGrant({...ctx,grantId,expectedVersion:1,name:'Community Fund 2026'}),INVALID);
 await assert.rejects(()=>make({'gr-grant:lock':[grantRow({stage:'submitted',submitted_on:'2026-06-01'})]}).repo.updateGrant({...ctx,grantId,expectedVersion:1,funderPartyId:randomUUID()}),INVALID);
 await assert.rejects(()=>make({'gr-grant:lock':[grantRow({stage:'submitted',submitted_on:'2026-06-01'})]}).repo.updateGrant({...ctx,grantId,expectedVersion:1,currency:'CAD'}),INVALID);
 await assert.rejects(()=>make({'gr-grant:lock':[grantRow()]}).repo.updateGrant({...ctx,grantId,expectedVersion:1,stage:'closed'}),INVALID);
 await assert.rejects(()=>make({'gr-grant:lock':[grantRow()]}).repo.updateGrant({...ctx,grantId,expectedVersion:1,awardedCents:5}),INVALID);
 await assert.rejects(()=>make({'gr-grant:lock':[grantRow()],'gr-org:exists':[]}).repo.updateGrant({...ctx,grantId,expectedVersion:1,funderPartyId:randomUUID()}),INVALID);
 await assert.rejects(()=>make({}).repo.updateGrant({...ctx,grantId,expectedVersion:0,name:'x'}),INVALID);
 await assert.rejects(()=>make({}).repo.updateGrant({...ctx,actorRole:'viewer',grantId,expectedVersion:1,name:'x'}),ISOLATION);
 const lost=make({'gr-grant:lock':[grantRow()],'gr-grant:update':[]});
 await assert.rejects(()=>lost.repo.updateGrant({...ctx,grantId,expectedVersion:1,name:'x'}),CONFLICT);
 const ok=make({'gr-grant:lock':[grantRow()],'gr-org:exists':[{ok:1}],'gr-grant:update':[grantRow({funder_party_id:randomUUID(),version:2})],'gr-grant:get':[viewRow()],'gr-event:insert':{rows:[],rowCount:1}});
 await ok.repo.updateGrant({...ctx,grantId,expectedVersion:1,funderPartyId:randomUUID()});
 assert.ok(ok.names().includes('gr-org:exists'),'a changed funder is re-checked as an organization');
});

// ---- grants: stage transitions ----------------------------------------------------------------

const stageHandlers=(row,extra={})=>({'gr-grant:lock':[row],'gr-grant:stage':values=>[grantRow({...row,stage:values[2],version:Number(row.version)+1})],'gr-grant:get':[viewRow()],'gr-event:insert':{rows:[],rowCount:1},...extra});

test('transitionStage locks the grant first, computes the column set in the rules, and records the move',async()=>{
 const f=make(stageHandlers(grantRow({stage:'prospect'})));
 const grant=await f.repo.transitionStage({...ctx,grantId,expectedVersion:1,toStage:'submitted',submittedOn:'2026-06-10',route:'stage'});
 assert.ok(grant.grantId);
 assert.deepEqual(f.names(),['BEGIN','membership:active','gr-grant:lock','gr-grant:stage','gr-event:insert','gr-grant:get','COMMIT']);
 const update=f.calls.find(call=>call.sql.includes('/*gr-grant:stage*/'));
 assert.match(update.sql,/stage=\$3,submitted_on=\$4::date,decision_date=\$5::date,awarded_cents=\$6,award_period_start=\$7::date,award_period_end=\$8::date/);
 assert.deepEqual(update.values.slice(0,9),[tenantId,grantId,'submitted','2026-06-10',null,null,null,null,NOW]);
 const [event]=eventInserts(f.calls);
 const details=JSON.parse(event.values.find(value=>typeof value==='string'&&value.startsWith('{')));
 assert.equal(details.from,'prospect');assert.equal(details.to,'submitted');assert.ok(details.fields.includes('submittedOn'));assert.equal(details.fromVersion,1);assert.equal(details.toVersion,2);
 assert.ok(event.values.includes('grant.stage_changed'));
 assertScoped(f.calls);
});

test('transitionStage enforces stale versions, illegal moves, roles, routes and invalid fields before writing',async()=>{
 const base={...ctx,grantId,expectedVersion:1};
 await assert.rejects(()=>make(stageHandlers(grantRow({version:4}))).repo.transitionStage({...base,toStage:'preparing'}),CONFLICT);
 await assert.rejects(()=>make(stageHandlers(grantRow())).repo.transitionStage({...base,toStage:'awarded'}),CONFLICT);
 await assert.rejects(()=>make(stageHandlers(grantRow())).repo.transitionStage({...base,actorRole:'viewer',toStage:'preparing'}),ISOLATION);
 await assert.rejects(()=>make(stageHandlers(grantRow({stage:'declined',submitted_on:'2026-06-01',decision_date:'2026-06-10'}))).repo.transitionStage({...base,toStage:'submitted',reason:'x'}),ISOLATION,'staff cannot reopen');
 await assert.rejects(()=>make(stageHandlers(grantRow({stage:'declined',submitted_on:'2026-06-01',decision_date:'2026-06-10'}))).repo.transitionStage({...adminCtx,grantId,expectedVersion:1,toStage:'submitted',reason:'x',route:'stage'}),ISOLATION,'reopen is not a stage route');
 await assert.rejects(()=>make(stageHandlers(grantRow())).repo.transitionStage({...base,toStage:'submitted'}),INVALID,'missing submission date');
 await assert.rejects(()=>make(stageHandlers(grantRow())).repo.transitionStage({...base,toStage:'bogus'}),INVALID);
 await assert.rejects(()=>make(stageHandlers(null)).repo.transitionStage({...base,toStage:'preparing'}),NOT_FOUND);
 const lost=make(stageHandlers(grantRow(),{'gr-grant:stage':[]}));
 await assert.rejects(()=>lost.repo.transitionStage({...base,toStage:'preparing'}),CONFLICT);
});

const awardedRow=(over={})=>grantRow({stage:'awarded',submitted_on:'2026-06-01',decision_date:'2026-06-10',awarded_cents:'500000',...over});

test('closing an awarded grant is a 409 while any open milestone exists, counted without the admin filter',async()=>{
 const blocked=make(stageHandlers(awardedRow(),{'gr-milestone:open-exists':[{ok:1}]}));
 await assert.rejects(()=>blocked.repo.transitionStage({...ctx,grantId,expectedVersion:1,toStage:'closed',reason:'Done'}),CONFLICT);
 const check=blocked.calls.find(call=>call.sql.includes('/*gr-milestone:open-exists*/'));
 assert.match(check.sql,/status='open'/);assert.doesNotMatch(check.sql,/admin_only/,'an admin-only open milestone still blocks the close-out');
 assert.deepEqual(check.values.slice(0,2),[tenantId,grantId]);
 assert.equal(blocked.names().includes('gr-grant:stage'),false);
 const clear=make(stageHandlers(awardedRow(),{'gr-milestone:open-exists':[]}));
 await clear.repo.transitionStage({...ctx,grantId,expectedVersion:1,toStage:'closed',reason:'Done'});
 assert.ok(clear.names().indexOf('gr-grant:lock')<clear.names().indexOf('gr-milestone:open-exists'),'the grant lock comes first, so a concurrent milestone create serialises behind it');
 const pre=make(stageHandlers(grantRow({stage:'preparing'})));
 await pre.repo.transitionStage({...ctx,grantId,expectedVersion:1,toStage:'closed',reason:'Abandoned'});
 assert.equal(pre.names().includes('gr-milestone:open-exists'),false,'only a close-out checks milestones');
});

test('rescinding an award is a 409 while any active gift link exists, and clears the award columns otherwise',async()=>{
 const blocked=make(stageHandlers(awardedRow(),{'gr-link:active-exists':[{ok:1}]}));
 await assert.rejects(()=>blocked.repo.transitionStage({...adminCtx,grantId,expectedVersion:1,toStage:'submitted',reason:'Withdrawn by funder',route:'reopen'}),CONFLICT);
 assert.match(blocked.calls.find(call=>call.sql.includes('/*gr-link:active-exists*/')).sql,/unlinked_at IS NULL/);
 const clear=make(stageHandlers(awardedRow({award_period_start:'2026-07-01',award_period_end:'2026-12-31'}),{'gr-link:active-exists':[],'gr-result:accepted-exists':[],'gr-spend:total':[{net:'0'}]}));
 await clear.repo.transitionStage({...adminCtx,grantId,expectedVersion:1,toStage:'submitted',reason:'Withdrawn by funder',route:'reopen'});
 const update=clear.calls.find(call=>call.sql.includes('/*gr-grant:stage*/'));
 assert.deepEqual(update.values.slice(2,8),['submitted','2026-06-01',null,null,null,null]);
});

test('amendAward locks the grant, needs the awarded stage and a reason, and refuses an award below the active linked total',async()=>{
 const handlers=(linked,row=awardedRow())=>({'gr-grant:lock':[row],'gr-spend:total':[{net:'0'}],'gr-spend:outside':[],'gr-link:totals':[{linked_cents:linked,active_links:1}],'gr-grant:award':[awardedRow({awarded_cents:'900000',version:2})],'gr-grant:get':[viewRow({awarded_cents:'900000',version:2})],'gr-event:insert':{rows:[],rowCount:1}});
 const f=make(handlers('300000'));
 const grant=await f.repo.amendAward({...ctx,grantId,expectedVersion:1,awardedCents:900000,reason:'Funder increased the award'});
 assert.equal(grant.awardedCents,900000);
 assert.deepEqual(f.names(),['BEGIN','membership:active','gr-grant:lock','gr-link:totals','gr-spend:total','gr-grant:award','gr-event:insert','gr-grant:get','COMMIT']);
 assert.match(f.calls.find(call=>call.sql.includes('/*gr-link:totals*/')).sql,/unlinked_at IS NULL/);
 const [event]=eventInserts(f.calls);const details=JSON.parse(event.values.find(value=>typeof value==='string'&&value.startsWith('{')));
 assert.equal(details.reason,'Funder increased the award');assert.equal(details.before.awardedCents,500000);assert.equal(details.after.awardedCents,900000);
 assert.ok(event.values.includes('grant.award_amended'));
 assertScoped(f.calls);
 await assert.rejects(()=>make(handlers('300000')).repo.amendAward({...ctx,grantId,expectedVersion:1,awardedCents:299999,reason:'x'}),CONFLICT);
 await assert.rejects(()=>make(handlers('0',grantRow({stage:'submitted',submitted_on:'2026-06-01'}))).repo.amendAward({...ctx,grantId,expectedVersion:1,awardedCents:5,reason:'x'}),CONFLICT);
 await assert.rejects(()=>make(handlers('0')).repo.amendAward({...ctx,grantId,expectedVersion:1,awardedCents:5}),INVALID);
 await assert.rejects(()=>make(handlers('0',awardedRow({version:9}))).repo.amendAward({...ctx,grantId,expectedVersion:1,awardedCents:5,reason:'x'}),CONFLICT);
 await assert.rejects(()=>make(handlers('0')).repo.amendAward({...ctx,actorRole:'viewer',grantId,expectedVersion:1,awardedCents:5,reason:'x'}),ISOLATION);
 const period=make(handlers('0'));
 await period.repo.amendAward({...ctx,grantId,expectedVersion:1,awardedCents:600000,reason:'x',awardPeriodStart:'2026-07-01',awardPeriodEnd:'2026-12-31'});
 const award=period.calls.find(call=>call.sql.includes('/*gr-grant:award*/'));
 assert.ok(award.values.includes('2026-07-01')&&award.values.includes('2026-12-31'));
});

// ---- milestones -------------------------------------------------------------------------------------------

const ROLE_STAFF=[{role:'staff'}];
const mHandlers=(over={})=>({
 'gr-grant:share':[awardedRow({version:4})],'membership:role':ROLE_STAFF,
 'gr-milestone:peek':[{grant_id:grantId,admin_only:false}],'gr-milestone:lock':[milestoneRow()],'gr-milestone:insert':[milestoneRow()],'gr-milestone:update':[milestoneRow({version:2})],
 'gr-event:insert':{rows:[],rowCount:1},...over
});
const milestoneInput=(over={})=>({...ctx,grantId,expectedGrantVersion:4,name:' Final report due ',kind:'report',dueDate:'2026-12-01',ownerIdentityId:ownerId,...over});

test('createMilestone takes a shared grant lock, checks the owner role through membership_role, inserts, logs and enqueues the reminder in the same transaction',async()=>{
 const f=make(mHandlers({'gr-milestone:insert':[milestoneRow({reminder_days_before:14})]}));
 const milestone=await f.repo.createMilestone(milestoneInput({reminderDaysBefore:14}));
 assert.equal(milestone.milestoneId,milestoneId);assert.equal(milestone.reminderDaysBefore,14);
 assert.deepEqual(f.names(),['BEGIN','membership:active','gr-grant:share','membership:role','gr-milestone:insert','gr-event:insert','job:enqueue','COMMIT']);
 assert.match(f.calls.find(call=>call.sql.includes('/*gr-grant:share*/')).sql,/FOR SHARE$/);
 const role=f.calls.find(call=>call.sql.includes('/*membership:role*/'));
 assert.match(role.sql,/SELECT wimblo_platform\.membership_role\(requested\.tenant_id,\$2::uuid\) AS role FROM \(SELECT \$1::uuid AS tenant_id\) AS requested/);
 assert.deepEqual(role.values,[tenantId,ownerId]);
 const [job]=f.jobs.enqueued;
 assert.equal(job.session,f.session,'the enqueue shares the transaction session');
 assert.deepEqual(job.input,{tenantId,kind:'grants.milestone_reminder',idempotencyKey:`grants.milestone-reminder:${milestoneId}:1`,payload:{milestoneId,grantId,milestoneVersion:1},availableAt:'2026-11-17T00:00:00.000Z'});
 const insert=f.calls.find(call=>call.sql.includes('/*gr-milestone:insert*/'));
 for(const expected of [tenantId,grantId,'Final report due','report','2026-12-01',ownerId,14,actorIdentityId])assert.ok(insert.values.includes(expected),String(expected));
 const [event]=eventInserts(f.calls);assert.ok(event.values.includes('milestone.created')&&event.values.includes('milestone'));
 assertScoped(f.calls);
});

test('a milestone without a reminder enqueues nothing, and a failed insert or failed enqueue rolls the transaction back',async()=>{
 const plain=make(mHandlers());
 await plain.repo.createMilestone(milestoneInput());
 assert.equal(plain.jobs.enqueued.length,0);
 const failing=make(mHandlers({'gr-milestone:insert':()=>{throw Object.assign(new Error('boom'),{code:PERSISTENCE_CODES.INVALID});}}));
 await assert.rejects(()=>failing.repo.createMilestone(milestoneInput({reminderDaysBefore:3})),/boom/);
 assert.equal(failing.jobs.enqueued.length,0);assert.ok(failing.names().includes('ROLLBACK'));
 const throwing=make(mHandlers({'gr-milestone:insert':[milestoneRow({reminder_days_before:3})]}),{jobs:{async enqueueInTransaction(){throw Object.assign(new Error('queue down'),{code:PERSISTENCE_CODES.UNAVAILABLE});}}});
 await assert.rejects(()=>throwing.repo.createMilestone(milestoneInput({reminderDaysBefore:3})),/queue down/);
 assert.ok(throwing.names().includes('ROLLBACK'),'a job that cannot be queued rolls the milestone back');
 const noJobs=make(mHandlers({'gr-milestone:insert':[milestoneRow({reminder_days_before:3})]}),{jobs:null});
 await assert.rejects(()=>noJobs.repo.createMilestone(milestoneInput({reminderDaysBefore:3})),INVALID);
 await make(mHandlers(),{jobs:null}).repo.createMilestone(milestoneInput());
});

test('createMilestone refuses a stale grant version, declined or closed grants, ineligible owners, bad input and viewers',async()=>{
 await assert.rejects(()=>make(mHandlers()).repo.createMilestone(milestoneInput({expectedGrantVersion:3})),CONFLICT);
 for(const stage of ['declined','closed'])await assert.rejects(()=>make(mHandlers({'gr-grant:share':[grantRow({stage,submitted_on:'2026-06-01',decision_date:'2026-06-10',version:4})]})).repo.createMilestone(milestoneInput()),CONFLICT,stage);
 for(const role of [null,'viewer','helper'])await assert.rejects(()=>make(mHandlers({'membership:role':[{role}]})).repo.createMilestone(milestoneInput()),INVALID,String(role));
 await assert.rejects(()=>make(mHandlers({'membership:role':[]})).repo.createMilestone(milestoneInput()),INVALID);
 await assert.rejects(()=>make(mHandlers({'gr-grant:share':[]})).repo.createMilestone(milestoneInput()),NOT_FOUND);
 await assert.rejects(()=>make(mHandlers()).repo.createMilestone(milestoneInput({kind:'audit'})),INVALID);
 await assert.rejects(()=>make(mHandlers()).repo.createMilestone(milestoneInput({reminderDaysBefore:0})),INVALID);
 await assert.rejects(()=>make(mHandlers()).repo.createMilestone(milestoneInput({expectedGrantVersion:undefined})),INVALID);
 const viewer=make(mHandlers());
 await assert.rejects(()=>viewer.repo.createMilestone(milestoneInput({actorRole:'viewer'})),ISOLATION);assert.equal(viewer.calls.length,0);
});

test('updateMilestone locks grant then milestone, enqueues a new reminder version, and refuses completed, stale or hidden milestones',async()=>{
 const f=make(mHandlers({'gr-milestone:update':[milestoneRow({version:2,reminder_days_before:7,due_date:'2026-12-15'})]}));
 const milestone=await f.repo.updateMilestone({...ctx,milestoneId,expectedVersion:1,expectedGrantVersion:4,dueDate:'2026-12-15',reminderDaysBefore:7});
 assert.equal(milestone.version,2);
 assert.deepEqual(f.names(),['BEGIN','membership:active','gr-milestone:peek','gr-grant:share','gr-milestone:lock','gr-milestone:update','gr-event:insert','job:enqueue','COMMIT']);
 assert.match(f.calls.find(call=>call.sql.includes('/*gr-milestone:lock*/')).sql,/FOR UPDATE$/);
 assert.equal(f.jobs.enqueued[0].input.idempotencyKey,`grants.milestone-reminder:${milestoneId}:2`);
 assert.equal(f.jobs.enqueued[0].input.payload.milestoneVersion,2);assert.equal(f.jobs.enqueued[0].input.availableAt,'2026-12-08T00:00:00.000Z');
 const update=f.calls.find(call=>call.sql.includes('/*gr-milestone:update*/'));
 assert.match(update.sql,/WHERE tenant_id=\$1 AND milestone_id=\$2 AND version=\$\d+ AND status='open'/);
 assertScoped(f.calls);
 const base={...ctx,milestoneId,expectedVersion:1,expectedGrantVersion:4,name:'Renamed'};
 await assert.rejects(()=>make(mHandlers({'gr-milestone:lock':[milestoneRow({status:'completed',version:3,completed_on:'2026-06-10'})]})).repo.updateMilestone({...base,expectedVersion:3}),CONFLICT);
 await assert.rejects(()=>make(mHandlers({'gr-milestone:lock':[milestoneRow({version:7})]})).repo.updateMilestone(base),CONFLICT);
 await assert.rejects(()=>make(mHandlers()).repo.updateMilestone({...base,expectedGrantVersion:1}),CONFLICT);
 await assert.rejects(()=>make(mHandlers({'gr-milestone:peek':[]})).repo.updateMilestone(base),NOT_FOUND);
 await assert.rejects(()=>make(mHandlers({'gr-milestone:peek':[{grant_id:grantId,admin_only:true}]})).repo.updateMilestone(base),NOT_FOUND,'admin-only is invisible to staff');
 await assert.rejects(()=>make(mHandlers({'gr-grant:share':[awardedRow({stage:'closed',version:4})]})).repo.updateMilestone(base),CONFLICT);
 await assert.rejects(()=>make(mHandlers()).repo.updateMilestone({...base,status:'completed'}),INVALID);
 await assert.rejects(()=>make(mHandlers()).repo.updateMilestone({...base,name:'Final report due'}),INVALID,'no-op');
 await assert.rejects(()=>make(mHandlers({'gr-milestone:update':[]})).repo.updateMilestone(base),CONFLICT);
 const admin=make(mHandlers({'gr-milestone:peek':[{grant_id:grantId,admin_only:true}],'gr-milestone:lock':[milestoneRow({admin_only:true})],'gr-milestone:update':[milestoneRow({admin_only:true,version:2})]}));
 await admin.repo.updateMilestone({...adminCtx,milestoneId,expectedVersion:1,expectedGrantVersion:4,name:'Renamed'});
 const owner=make(mHandlers({'membership:role':[{role:'viewer'}]}));
 await assert.rejects(()=>owner.repo.updateMilestone({...ctx,milestoneId,expectedVersion:1,expectedGrantVersion:4,ownerIdentityId:randomUUID()}),INVALID,'a new owner must be eligible');
 const keep=make(mHandlers());
 await keep.repo.updateMilestone(base);
 assert.equal(keep.names().includes('membership:role'),false,'an unchanged owner is not re-checked');
});

// ---- documents -------------------------------------------------------------------------------------------------

const docHandlers=(over={})=>({'gr-grant:share':[awardedRow()],'gr-document:insert':[documentRow()],'gr-event:insert':{rows:[],rowCount:1},...over});
const externalDoc=(over={})=>({...ctx,grantId,title:' Final report ',category:'report',docStatus:'final',evidenceDate:'2026-06-01',source:'external',externalLocation:'https://example.org/r.pdf',sha256:SHA.toUpperCase(),...over});
const objectRow=(over={})=>({sha256:SHA,state:'active',content_type:'application/pdf',size_bytes:'2048',...over});

test('createDocument registers external evidence with a staff-supplied hash under a shared grant lock',async()=>{
 const f=make(docHandlers());
 const document=await f.repo.createDocument(externalDoc({fileName:'r.pdf'}));
 assert.equal(document.documentId,documentId);
 assert.deepEqual(f.names(),['BEGIN','membership:active','gr-grant:share','gr-document:insert','gr-event:insert','COMMIT']);
 const insert=f.calls.find(call=>call.sql.includes('/*gr-document:insert*/'));
 for(const expected of [tenantId,grantId,'Final report','report','final','2026-06-01','staff','external','https://example.org/r.pdf','r.pdf',SHA,'staff_supplied',actorIdentityId])assert.ok(insert.values.includes(expected),String(expected));
 const [event]=eventInserts(f.calls);assert.ok(event.values.includes('document.registered')&&event.values.includes('document'));
 assertScoped(f.calls);
});

test('createDocument for an object revision locks the catalog row, copies its hash, and refuses missing, inactive or mismatching objects',async()=>{
 const obj={source:'object',externalLocation:undefined,objectId:'obj-1',objectRevision:2};
 const f=make(docHandlers({'gr-object:share':[objectRow()]}));
 await f.repo.createDocument(externalDoc({...obj,sha256:undefined}));
 assert.deepEqual(f.names(),['BEGIN','membership:active','gr-grant:share','gr-object:share','gr-document:insert','gr-event:insert','COMMIT']);
 const lock=f.calls.find(call=>call.sql.includes('/*gr-object:share*/'));
 assert.match(lock.sql,/FROM object_metadata WHERE tenant_id=\$1 AND object_id=\$2 AND revision=\$3 FOR SHARE$/);assert.deepEqual(lock.values,[tenantId,'obj-1',2]);
 const insert=f.calls.find(call=>call.sql.includes('/*gr-document:insert*/'));
 assert.ok(insert.values.includes(SHA)&&insert.values.includes('object_catalog')&&insert.values.includes('application/pdf')&&insert.values.includes(2048),'sha256, basis, content type and size come from the catalog');
 await assert.rejects(()=>make(docHandlers({'gr-object:share':[]})).repo.createDocument(externalDoc({...obj,sha256:undefined})),INVALID);
 for(const state of ['staged','deletion_requested','deleted'])await assert.rejects(()=>make(docHandlers({'gr-object:share':[objectRow({state})]})).repo.createDocument(externalDoc({...obj,sha256:undefined})),CONFLICT,state);
 await assert.rejects(()=>make(docHandlers({'gr-object:share':[objectRow()]})).repo.createDocument(externalDoc({...obj,sha256:'b'.repeat(64)})),INVALID,'a client hash that differs from the catalog');
 await make(docHandlers({'gr-object:share':[objectRow()]})).repo.createDocument(externalDoc({...obj,sha256:SHA}));
});

test('createDocument enforces roles, visibility, supersede ownership and grant presence',async()=>{
 const viewer=make(docHandlers());
 await assert.rejects(()=>viewer.repo.createDocument(externalDoc({actorRole:'viewer'})),ISOLATION);assert.equal(viewer.calls.length,0);
 const staffAdminDoc=make(docHandlers());
 await assert.rejects(()=>staffAdminDoc.repo.createDocument(externalDoc({visibility:'admin'})),ISOLATION);assert.equal(staffAdminDoc.calls.length,0);
 await make(docHandlers()).repo.createDocument(externalDoc({...adminCtx,visibility:'admin'}));
 await assert.rejects(()=>make(docHandlers({'gr-grant:share':[]})).repo.createDocument(externalDoc()),NOT_FOUND);
 const other=randomUUID();
 await assert.rejects(()=>make(docHandlers({'gr-document:supersedes':[]})).repo.createDocument(externalDoc({supersedesDocumentId:other})),INVALID);
 const ok=make(docHandlers({'gr-document:supersedes':[{ok:1}]}));
 await ok.repo.createDocument(externalDoc({supersedesDocumentId:other}));
 const check=ok.calls.find(call=>call.sql.includes('/*gr-document:supersedes*/'));assert.deepEqual(check.values.slice(0,3),[tenantId,grantId,other]);
 await assert.rejects(()=>make(docHandlers()).repo.createDocument(externalDoc({sha256:'xyz'})),INVALID);
});

const archiveHandlers=(over={})=>({'gr-document:peek':[{grant_id:grantId}],'gr-grant:share':[awardedRow()],'gr-document:lock':[documentRow()],
 'gr-milestone:completed-by-doc':[],'gr-spend:evidence':[],'gr-document:archive':[documentRow({archived_at:NOW,archived_by_identity_id:actorIdentityId,archive_reason:'Superseded',version:2})],'gr-event:insert':{rows:[],rowCount:1},...over});

test('archiveDocument is admin only, locks grant then document, and is a 409 while it is the evidence of a completed milestone',async()=>{
 const f=make(archiveHandlers());
 const document=await f.repo.archiveDocument({...adminCtx,documentId,expectedVersion:1,reason:'Superseded'});
 assert.equal(document.archived.reason,'Superseded');
 assert.deepEqual(f.names(),['BEGIN','membership:active','gr-document:peek','gr-grant:share','gr-document:lock','gr-milestone:completed-by-doc','gr-spend:evidence','gr-document:archive','gr-event:insert','COMMIT']);
 assert.match(f.calls.find(call=>call.sql.includes('/*gr-document:lock*/')).sql,/FOR UPDATE$/);
 const used=f.calls.find(call=>call.sql.includes('/*gr-milestone:completed-by-doc*/'));
 assert.match(used.sql,/completion_document_id=\$2 AND status='completed'/);assert.doesNotMatch(used.sql,/admin_only/);
 assert.match(f.calls.find(call=>call.sql.includes('/*gr-document:archive*/')).sql,/archived_at IS NULL/);
 assertScoped(f.calls);
 const args={...adminCtx,documentId,expectedVersion:1,reason:'x'};
 await assert.rejects(()=>make(archiveHandlers({'gr-milestone:completed-by-doc':[{ok:1}]})).repo.archiveDocument(args),CONFLICT);
 await assert.rejects(()=>make(archiveHandlers({'gr-document:lock':[documentRow({archived_at:NOW,archived_by_identity_id:actorIdentityId,archive_reason:'x'})]})).repo.archiveDocument(args),CONFLICT,'archive happens once');
 await assert.rejects(()=>make(archiveHandlers({'gr-document:lock':[documentRow({version:5})]})).repo.archiveDocument(args),CONFLICT);
 await assert.rejects(()=>make(archiveHandlers({'gr-document:peek':[]})).repo.archiveDocument(args),NOT_FOUND);
 await assert.rejects(()=>make(archiveHandlers()).repo.archiveDocument({...args,reason:''}),INVALID);
 await assert.rejects(()=>make(archiveHandlers({'gr-document:archive':[]})).repo.archiveDocument(args),CONFLICT);
 const staff=make(archiveHandlers());
 await assert.rejects(()=>staff.repo.archiveDocument({...ctx,documentId,expectedVersion:1,reason:'x'}),ISOLATION);assert.equal(staff.calls.length,0);
});

// ---- milestone completion and reopen --------------------------------------------------------------------

const completeHandlers=(over={})=>mHandlers({
 'gr-document:share':[documentRow()],'gr-object:share':[objectRow()],
 'gr-milestone:complete':[milestoneRow({status:'completed',completed_on:'2026-06-10',completion_document_id:documentId,completion_reference:'Report v2',completion_sha256:SHA,completed_by_identity_id:actorIdentityId,completed_at:NOW,version:2})],...over
});
const completeInput=(over={})=>({...ctx,milestoneId,expectedVersion:1,expectedGrantVersion:4,completedOn:'2026-06-10',documentId,reference:' Report v2 ',confirmed:true,...over});

test('completeMilestone locks grant, milestone then document in order and copies the document hash onto the milestone',async()=>{
 const f=make(completeHandlers());
 const milestone=await f.repo.completeMilestone(completeInput());
 assert.equal(milestone.status,'completed');assert.equal(milestone.completion.sha256,SHA);assert.equal(milestone.completion.documentId,documentId);
 assert.deepEqual(f.names(),['BEGIN','membership:active','gr-milestone:peek','gr-grant:share','gr-milestone:lock','gr-document:share','gr-milestone:complete','gr-event:insert','COMMIT']);
 assert.match(f.calls.find(call=>call.sql.includes('/*gr-document:share*/')).sql,/FROM grant_documents WHERE tenant_id=\$1 AND grant_id=\$2 AND document_id=\$3 FOR SHARE$/);
 const update=f.calls.find(call=>call.sql.includes('/*gr-milestone:complete*/'));
 assert.match(update.sql,/AND version=\$\d+ AND status='open'/);
 for(const expected of ['2026-06-10',documentId,'Report v2',SHA,actorIdentityId,false])assert.ok(update.values.includes(expected),String(expected));
 const [event]=eventInserts(f.calls);assert.ok(event.values.includes('milestone.completed'));
 assert.equal(f.jobs.enqueued.length,0);
 assertScoped(f.calls);
});

test('completing with object evidence locks the catalog row last and refuses an inactive or changed object',async()=>{
 const objectDoc=documentRow({source:'object',object_id:'obj-1',object_revision:2,integrity_basis:'object_catalog',external_location:null});
 const f=make(completeHandlers({'gr-document:share':[objectDoc]}));
 await f.repo.completeMilestone(completeInput());
 assert.deepEqual(f.names().slice(2,9),['gr-milestone:peek','gr-grant:share','gr-milestone:lock','gr-document:share','gr-object:share','gr-milestone:complete','gr-event:insert']);
 assert.match(f.calls.find(call=>call.sql.includes('/*gr-object:share*/')).sql,/FOR SHARE$/);
 await assert.rejects(()=>make(completeHandlers({'gr-document:share':[objectDoc],'gr-object:share':[objectRow({state:'deletion_requested'})]})).repo.completeMilestone(completeInput()),CONFLICT);
 await assert.rejects(()=>make(completeHandlers({'gr-document:share':[objectDoc],'gr-object:share':[objectRow({sha256:'c'.repeat(64)})]})).repo.completeMilestone(completeInput()),CONFLICT);
 await assert.rejects(()=>make(completeHandlers({'gr-document:share':[objectDoc],'gr-object:share':[]})).repo.completeMilestone(completeInput()),CONFLICT);
});

test('completeMilestone applies the evidence matrix, stale versions, hidden rows and admin evidence propagation',async()=>{
 await assert.rejects(()=>make(completeHandlers({'gr-document:share':[documentRow({category:'proposal'})]})).repo.completeMilestone(completeInput()),INVALID);
 await assert.rejects(()=>make(completeHandlers({'gr-document:share':[documentRow({doc_status:'draft'})]})).repo.completeMilestone(completeInput()),INVALID);
 await assert.rejects(()=>make(completeHandlers({'gr-document:share':[documentRow({archived_at:NOW,archived_by_identity_id:actorIdentityId,archive_reason:'x'})]})).repo.completeMilestone(completeInput()),CONFLICT);
 await assert.rejects(()=>make(completeHandlers({'gr-document:share':[]})).repo.completeMilestone(completeInput()),NOT_FOUND);
 await assert.rejects(()=>make(completeHandlers({'gr-document:share':[documentRow({visibility:'admin'})]})).repo.completeMilestone(completeInput()),NOT_FOUND,'staff cannot see admin evidence');
 await assert.rejects(()=>make(completeHandlers()).repo.completeMilestone(completeInput({confirmed:false})),INVALID);
 await assert.rejects(()=>make(completeHandlers()).repo.completeMilestone(completeInput({completedOn:'2026-06-16'})),INVALID);
 await assert.rejects(()=>make(completeHandlers()).repo.completeMilestone(completeInput({completedOn:'2026-05-31'})),INVALID);
 await assert.rejects(()=>make(completeHandlers({'gr-milestone:lock':[milestoneRow({version:3})]})).repo.completeMilestone(completeInput()),CONFLICT);
 await assert.rejects(()=>make(completeHandlers()).repo.completeMilestone(completeInput({expectedGrantVersion:1})),CONFLICT);
 await assert.rejects(()=>make(completeHandlers({'gr-milestone:lock':[milestoneRow({status:'completed',version:1,completed_on:'2026-06-10'})]})).repo.completeMilestone(completeInput()),CONFLICT);
 await assert.rejects(()=>make(completeHandlers({'gr-grant:share':[awardedRow({stage:'declined',version:4})]})).repo.completeMilestone(completeInput()),CONFLICT);
 await assert.rejects(()=>make(completeHandlers({'gr-milestone:peek':[{grant_id:grantId,admin_only:true}]})).repo.completeMilestone(completeInput()),NOT_FOUND);
 await assert.rejects(()=>make(completeHandlers({'gr-milestone:complete':[]})).repo.completeMilestone(completeInput()),CONFLICT);
 const viewer=make(completeHandlers());
 await assert.rejects(()=>viewer.repo.completeMilestone(completeInput({actorRole:'viewer'})),ISOLATION);assert.equal(viewer.calls.length,0);
 const admin=make(completeHandlers({'gr-document:share':[documentRow({visibility:'admin'})]}));
 await admin.repo.completeMilestone(completeInput({...adminCtx}));
 assert.ok(admin.calls.find(call=>call.sql.includes('/*gr-milestone:complete*/')).values.includes(true),'admin evidence makes the milestone admin-only');
 const sticky=make(completeHandlers({'gr-milestone:peek':[{grant_id:grantId,admin_only:true}],'gr-milestone:lock':[milestoneRow({admin_only:true})]}));
 await sticky.repo.completeMilestone(completeInput({...adminCtx}));
 assert.ok(sticky.calls.find(call=>call.sql.includes('/*gr-milestone:complete*/')).values.includes(true));
});

const completedRow=(over={})=>milestoneRow({status:'completed',completed_on:'2026-06-10',completion_document_id:documentId,completion_reference:'Report v2',completion_sha256:SHA,completed_by_identity_id:actorIdentityId,completed_at:NOW,version:2,...over});
const reopenHandlers=(over={})=>mHandlers({'gr-milestone:lock':[completedRow()],'gr-milestone:reopen':[milestoneRow({version:3,reminder_days_before:5})],...over});

test('reopenMilestone clears the completion columns, keeps the evidence in the event, re-enqueues the reminder and leaves admin_only alone',async()=>{
 const f=make(reopenHandlers());
 const milestone=await f.repo.reopenMilestone({...ctx,milestoneId,expectedVersion:2,reason:'Funder asked for a corrected report'});
 assert.equal(milestone.status,'open');assert.equal(milestone.completion,null);
 assert.deepEqual(f.names(),['BEGIN','membership:active','gr-milestone:peek','gr-grant:share','gr-milestone:lock','gr-milestone:reopen','gr-event:insert','job:enqueue','COMMIT']);
 const update=f.calls.find(call=>call.sql.includes('/*gr-milestone:reopen*/'));
 assert.match(update.sql,/status='open',completed_on=NULL,completion_document_id=NULL,completion_reference=NULL,completion_sha256=NULL,completed_by_identity_id=NULL,completed_at=NULL/);
 assert.doesNotMatch(update.sql.split('RETURNING')[0],/admin_only/);assert.match(update.sql,/status='completed'/);
 const [event]=eventInserts(f.calls);const details=JSON.parse(event.values.find(value=>typeof value==='string'&&value.startsWith('{')));
 assert.equal(details.reason,'Funder asked for a corrected report');assert.equal(details.previous.documentId,documentId);assert.equal(details.previous.sha256,SHA);assert.equal(details.previous.reference,'Report v2');
 assert.equal(f.jobs.enqueued[0].input.idempotencyKey,`grants.milestone-reminder:${milestoneId}:3`);
 assertScoped(f.calls);
 const base={...ctx,milestoneId,expectedVersion:2,reason:'x'};
 await assert.rejects(()=>make(reopenHandlers()).repo.reopenMilestone({...ctx,milestoneId,expectedVersion:2}),INVALID);
 await assert.rejects(()=>make(reopenHandlers()).repo.reopenMilestone({...base,expectedVersion:1}),CONFLICT);
 await assert.rejects(()=>make(reopenHandlers({'gr-milestone:lock':[milestoneRow()]})).repo.reopenMilestone({...base,expectedVersion:1}),CONFLICT,'only a completed milestone reopens');
 await assert.rejects(()=>make(reopenHandlers({'gr-grant:share':[awardedRow({stage:'closed',version:4})]})).repo.reopenMilestone(base),CONFLICT);
 await make(reopenHandlers({'gr-grant:share':[awardedRow({stage:'declined',version:4})]})).repo.reopenMilestone(base);
 await assert.rejects(()=>make(reopenHandlers({'gr-milestone:peek':[{grant_id:grantId,admin_only:true}]})).repo.reopenMilestone(base),NOT_FOUND);
 await assert.rejects(()=>make(reopenHandlers({'gr-milestone:reopen':[]})).repo.reopenMilestone(base),CONFLICT);
 const noReminder=make(reopenHandlers({'gr-milestone:reopen':[milestoneRow({version:3})]}));
 await noReminder.repo.reopenMilestone(base);
 assert.equal(noReminder.jobs.enqueued.length,0);
});

// ---- milestone reads --------------------------------------------------------------------------------------------

test('listMilestones is a tenant-scoped calendar keyset page with grant name, overdue flag, a bounded window and admin filtering',async()=>{
 const rows=[0,1,2].map(index=>({...milestoneRow({milestone_id:randomUUID(),due_date:`2026-06-0${index+1}`}),grant_name:'Community Fund 2026',funder_party_id:funderId,overdue:index===0}));
 const f=make({'gr-milestone:list':rows});
 const page=await f.repo.listMilestones(tenantId,{from:'2026-06-01',to:'2026-06-30',status:'open',kind:'report',ownerIdentityId:ownerId,grantId,limit:2,includeAdmin:false});
 assert.equal(page.milestones.length,2);
 assert.deepEqual(decodeCursor(page.nextCursor),{d:'2026-06-02',id:page.milestones[1].milestoneId});
 assert.equal(page.milestones[0].grantName,'Community Fund 2026');assert.equal(page.milestones[0].funderPartyId,funderId);assert.equal(page.milestones[0].overdue,true);assert.equal(page.milestones[1].overdue,false);
 const [call]=f.calls;
 assert.match(call.sql,/JOIN grant_applications g ON g\.tenant_id=\$1 AND g\.grant_id=m\.grant_id/);
 assert.match(call.sql,/\(\$\d+::boolean OR NOT m\.admin_only\)/);assert.match(call.sql,/ORDER BY m\.due_date,m\.milestone_id LIMIT/);
 for(const expected of [tenantId,'2026-06-01','2026-06-30','open','report',ownerId,grantId,3,false,'2026-06-15'])assert.ok(call.values.includes(expected),String(expected));
 assertScoped(f.calls);
 await assert.rejects(()=>f.repo.listMilestones(tenantId,{from:'2026-01-01',to:'2027-01-02'}),INVALID,'window over 366 days');
 await assert.rejects(()=>f.repo.listMilestones(tenantId,{from:'2026-06-30',to:'2026-06-01'}),INVALID);
 await assert.rejects(()=>f.repo.listMilestones(tenantId,{status:'weird'}),INVALID);
 await assert.rejects(()=>f.repo.listMilestones(tenantId,{kind:'weird'}),INVALID);
 await assert.rejects(()=>f.repo.listMilestones(tenantId,{cursor:'x'}),INVALID);
 await assert.rejects(()=>f.repo.listMilestones(tenantId,{limit:101}),INVALID);
 await f.repo.listMilestones(tenantId,{from:'2026-01-01',to:'2027-01-01'});
 const last=await make({'gr-milestone:list':rows.slice(0,1)}).repo.listMilestones(tenantId,{});
 assert.equal(last.nextCursor,null);
});

test('getMilestone returns the milestone and its events, or null when it does not exist or is hidden from a non-admin',async()=>{
 const events=[{event_id:randomUUID(),target_type:'milestone',target_id:milestoneId,action:'milestone.created',actor_identity_id:actorIdentityId,details:{},at:NOW}];
 const f=make({'gr-milestone:get':[{...milestoneRow(),grant_name:'Community Fund 2026',funder_party_id:funderId,overdue:false}],'gr-event:milestone':events});
 const result=await f.repo.getMilestone(tenantId,milestoneId,{includeAdmin:false});
 assert.equal(result.milestone.milestoneId,milestoneId);assert.equal(result.events[0].action,'milestone.created');
 const get=f.calls.find(call=>call.sql.includes('/*gr-milestone:get*/'));
 assert.match(get.sql,/\(\$\d+::boolean OR NOT m\.admin_only\)/);assert.ok(get.values.includes(false));
 assertScoped(f.calls);
 const hidden=make({'gr-milestone:get':[],'gr-event:milestone':[]});
 assert.equal(await hidden.repo.getMilestone(tenantId,milestoneId,{includeAdmin:false}),null);
 assert.equal(hidden.names().includes('gr-event:milestone'),false,'no event query for a hidden milestone');
 await assert.rejects(()=>make({}).repo.getMilestone(tenantId,'nope'),INVALID);
});

test('getMilestoneForJob returns the section 6 shape with the owner role from membership_role, or null',async()=>{
 const row={grant_stage:'awarded',reminder_days_before:7,milestone_id:milestoneId,grant_id:grantId,grant_name:'Community Fund 2026',funder_party_id:funderId,name:'Final report due',kind:'report',due_date:'2026-12-01',status:'open',owner_identity_id:ownerId,admin_only:false,version:3};
 const f=make({'gr-milestone:job':[row],'membership:role':[{role:'staff'}]});
 assert.deepEqual(await f.repo.getMilestoneForJob(tenantId,milestoneId),{grantStage:'awarded',reminderDaysBefore:7,milestoneId,grantId,grantName:'Community Fund 2026',funderPartyId:funderId,name:'Final report due',kind:'report',dueDate:'2026-12-01',status:'open',ownerIdentityId:ownerId,ownerRole:'staff',adminOnly:false,version:3});
 assertScoped(f.calls);assert.equal(f.pool.reads,1);
 const inactive=make({'gr-milestone:job':[row],'membership:role':[{role:null}]});
 assert.equal((await inactive.repo.getMilestoneForJob(tenantId,milestoneId)).ownerRole,null);
 assert.equal(await make({'gr-milestone:job':[]}).repo.getMilestoneForJob(tenantId,milestoneId),null);
 assert.equal((await make({'gr-milestone:job':[{...row,admin_only:true}],'membership:role':[]}).repo.getMilestoneForJob(tenantId,milestoneId)).ownerRole,null);
 await assert.rejects(()=>make({}).repo.getMilestoneForJob(tenantId,'nope'),INVALID);
});

test('the reminder locks lifecycle, active modules, current owner, grant and milestone on the caller transaction',async()=>{
 const f=make({
  'gr-reminder:lifecycle':[],
  'gr-reminder:modules':[{module_key:'core'},{module_key:'grants'}],
  'gr-reminder:actor':[{role:'viewer'}],
  'gr-reminder:grant':[{grant_id:grantId}],
  'gr-milestone:job':[milestoneRow({reminder_days_before:5,grant_stage:'awarded'})]
 });
 const row=await f.repo.getMilestoneForJob(tenantId,milestoneId,{session:f.session,grantId,ownerIdentityId:ownerId});
 assert.equal(row.ownerRole,'viewer');
 assert.equal(row.reminderDaysBefore,5);
 assert.equal(f.pool.reads+f.pool.transactions,0);
 assertScoped(f.calls);
 assert.deepEqual(f.names(),['gr-reminder:lifecycle','gr-reminder:lifecycle','gr-reminder:modules','gr-reminder:actor','gr-reminder:grant','gr-milestone:job']);
 assert.deepEqual(f.calls.map(c=>c.values[1]),['membership','module',undefined,ownerId,grantId,milestoneId]);
 assert.match(f.calls[2].sql,/state='enabled'.*FOR SHARE/);
 assert.match(f.calls[3].sql,/public.wimblo_crm_customization_role/);
 assert.match(f.calls[4].sql,/FOR SHARE/);
 assert.match(f.calls[5].sql,/FOR SHARE OF m/);
 for(const module_key of ['core','grants']){
  const off=make({'gr-reminder:lifecycle':[],'gr-reminder:modules':[{module_key}]});
  assert.deepEqual(await off.repo.getMilestoneForJob(tenantId,milestoneId,{session:off.session,grantId,ownerIdentityId:ownerId}),{moduleSuspended:true});
 }
});

// ---- gift links --------------------------------------------------------------------------------------------------

const giftSnapshot=(over={})=>({giftId,partyId:funderId,amountCents:100000,currency:'USD',giftType:'grant',status:'posted',giftDate:'2026-06-01',...over});
const linkHandlers=(over={})=>({'gr-grant:lock':[awardedRow({version:3})],'gr-spend:total':[{net:'0'}],'gr-link:totals':[{linked_cents:'0',active_links:0}],'gr-link:insert':[linkRow()],'gr-event:insert':{rows:[],rowCount:1},...over});

test('createGiftLink locks the grant for update, re-checks totals under the lock and inserts the link with the amount snapshot',async()=>{
 const f=make(linkHandlers());
 const link=await f.repo.createGiftLink({...ctx,grantId,expectedGrantVersion:3,gift:giftSnapshot()});
 assert.equal(link.linkId,linkId);assert.equal(link.amountCentsAtLink,100000);
 assert.deepEqual(f.names(),['BEGIN','membership:active','gr-grant:lock','gr-link:totals','gr-link:insert','gr-event:insert','COMMIT']);
 const insert=f.calls.find(call=>call.sql.includes('/*gr-link:insert*/'));
 for(const expected of [tenantId,grantId,'USD',giftId,100000,'2026-06-01',actorIdentityId])assert.ok(insert.values.includes(expected),String(expected));
 const [event]=eventInserts(f.calls);assert.ok(event.values.includes('gift_link.created')&&event.values.includes('gift_link'));
 assertScoped(f.calls);
});

test('linking rechecks the reviewed grant version under the grant lock before totals, insert or audit',async()=>{
 const f=make(linkHandlers());
 await assert.rejects(f.repo.createGiftLink({...ctx,grantId,expectedGrantVersion:2,gift:giftSnapshot()}),CONFLICT);
 assert.deepEqual(f.names(),['BEGIN','membership:active','gr-grant:lock','ROLLBACK']);
 assert.match(f.calls[2].sql,/FOR UPDATE/);
 const bad=make(linkHandlers());
 await assert.rejects(bad.repo.createGiftLink({...ctx,grantId,expectedGrantVersion:null,gift:giftSnapshot()}),INVALID);
 assert.deepEqual(bad.calls,[]);
});

test('createGiftLink refuses over-award, the 120 link cap, wrong stage, funder, currency, gift state and viewers',async()=>{
 const run=(handlers,gift=giftSnapshot())=>make(linkHandlers(handlers)).repo.createGiftLink({...ctx,grantId,gift});
 await assert.rejects(()=>run({'gr-spend:total':[{net:'0'}],'gr-link:totals':[{linked_cents:'450000',active_links:2}]}),CONFLICT);
 await run({'gr-spend:total':[{net:'0'}],'gr-link:totals':[{linked_cents:'400000',active_links:119}]});
 await assert.rejects(()=>run({'gr-spend:total':[{net:'0'}],'gr-link:totals':[{linked_cents:'0',active_links:120}]}),CONFLICT);
 await assert.rejects(()=>run({'gr-grant:lock':[grantRow({stage:'submitted',submitted_on:'2026-06-01'})]}),CONFLICT);
 await assert.rejects(()=>run({},giftSnapshot({partyId:randomUUID()})),CONFLICT);
 await assert.rejects(()=>run({},giftSnapshot({currency:'CAD'})),CONFLICT);
 await assert.rejects(()=>run({},giftSnapshot({status:'voided'})),CONFLICT);
 await assert.rejects(()=>run({},giftSnapshot({giftType:'cash'})),CONFLICT);
 await assert.rejects(()=>run({},giftSnapshot({giftDate:'2026-06-16'})),CONFLICT);
 await assert.rejects(()=>run({'gr-grant:lock':[]}),NOT_FOUND);
 await assert.rejects(()=>run({},null),INVALID);
 await assert.rejects(()=>run({'gr-link:insert':()=>{throw Object.assign(new Error('duplicate'),{code:PERSISTENCE_CODES.CONFLICT});}}),CONFLICT);
 const viewer=make(linkHandlers());
 await assert.rejects(()=>viewer.repo.createGiftLink({...ctx,actorRole:'viewer',grantId,gift:giftSnapshot()}),ISOLATION);assert.equal(viewer.calls.length,0);
});

test('unlinkGift locks grant then link, needs a reason and the current version, and unlinks only once',async()=>{
 const handlers=(over={})=>({'gr-link:peek':[{grant_id:grantId}],'gr-grant:share':[awardedRow()],'gr-link:lock':[linkRow()],'gr-link:unlink':[linkRow({unlinked_at:NOW,unlinked_by_identity_id:actorIdentityId,unlink_reason:'Gift reversed',version:2})],'gr-event:insert':{rows:[],rowCount:1},...over});
 const f=make(handlers());
 const link=await f.repo.unlinkGift({...ctx,linkId,expectedVersion:1,reason:'Gift reversed'});
 assert.equal(link.unlinked.reason,'Gift reversed');
 assert.deepEqual(f.names(),['BEGIN','membership:active','gr-link:peek','gr-grant:share','gr-link:lock','gr-link:unlink','gr-event:insert','COMMIT']);
 assert.match(f.calls.find(call=>call.sql.includes('/*gr-link:unlink*/')).sql,/unlinked_at IS NULL/);
 assertScoped(f.calls);
 await assert.rejects(()=>make(handlers()).repo.unlinkGift({...ctx,linkId,expectedVersion:1}),INVALID);
 await assert.rejects(()=>make(handlers({'gr-link:lock':[linkRow({version:4})]})).repo.unlinkGift({...ctx,linkId,expectedVersion:1,reason:'x'}),CONFLICT);
 await assert.rejects(()=>make(handlers({'gr-link:lock':[linkRow({unlinked_at:NOW,unlinked_by_identity_id:actorIdentityId,unlink_reason:'x'})]})).repo.unlinkGift({...ctx,linkId,expectedVersion:1,reason:'x'}),CONFLICT);
 await assert.rejects(()=>make(handlers({'gr-link:peek':[]})).repo.unlinkGift({...ctx,linkId,expectedVersion:1,reason:'x'}),NOT_FOUND);
 await assert.rejects(()=>make(handlers({'gr-link:unlink':[]})).repo.unlinkGift({...ctx,linkId,expectedVersion:1,reason:'x'}),CONFLICT);
 const viewer=make(handlers());
 await assert.rejects(()=>viewer.repo.unlinkGift({...ctx,actorRole:'viewer',linkId,expectedVersion:1,reason:'x'}),ISOLATION);assert.equal(viewer.calls.length,0);
});

test('reconciliation rechecks the grant version and active link IDs in one tenant-scoped snapshot',async()=>{
 const f=make({'gr-link:state':[{version:4,link_ids:[linkId]}]});
 assert.deepEqual(await f.repo.getReconciliationState(tenantId,grantId),{version:4,linkIds:[linkId]});
 assert.deepEqual(f.names(),['gr-link:state']);
 assertScoped(f.calls);
 assert.deepEqual(f.calls[0].values,[tenantId,grantId]);
 assert.match(f.calls[0].sql,/g\.version/);
 assert.match(f.calls[0].sql,/l\.tenant_id=g\.tenant_id AND l\.grant_id=g\.grant_id AND l\.unlinked_at IS NULL/);
 assert.equal(await make({'gr-link:state':[]}).repo.getReconciliationState(tenantId,grantId),null);
});

test('listActiveGiftLinks returns only active links for the grant, tenant scoped',async()=>{
 const f=make({'gr-link:active':[linkRow()]});
 const links=await f.repo.listActiveGiftLinks(tenantId,grantId);
 assert.equal(links.length,1);assert.equal(links[0].unlinked,null);
 assert.match(f.calls[0].sql,/unlinked_at IS NULL/);assert.deepEqual(f.calls[0].values.slice(0,2),[tenantId,grantId]);
 assertScoped(f.calls);
 await assert.rejects(()=>make({}).repo.listActiveGiftLinks(tenantId,'nope'),INVALID);
});

// ---- whole-surface invariants -------------------------------------------------------------------------------

test('no statement in the repository can delete, empty or touch fundraising tables, and every statement is marked and tenant scoped',()=>{
 const source=readFileSync(new URL('../server/production/grantsRepository.js',import.meta.url),'utf8');
 assert.doesNotMatch(source,new RegExp(`\\bDELETE\\s+FROM\\b|\\b${['TRUNC','ATE'].join('')}\\b`,'i'));
 // Only this role lookup may cross into Core. It locks the identity and membership, without exposing CRM data.
 assert.doesNotMatch(source.replace('public.wimblo_crm_customization_role($2::uuid)',''),/fundraising_|\brecords\b|crm_/);
 const sql=[...source.matchAll(/`(\/\*[a-z:-]+\*\/[^`]*)`/g)].map(match=>match[1]);
 assert.ok(sql.length>25,`found ${sql.length} statements`);
 for(const statement of sql)assert.match(statement,/^\/\*(gr-[a-z-]+:[a-z-]+|membership:active|membership:role)\*\//);
 for(const statement of sql.filter(item=>/\b(INSERT INTO|UPDATE)\b/.test(item)))assert.match(statement,/tenant_id/,statement.slice(0,60));
 assert.match(source,/FOR UPDATE\b/);
});
