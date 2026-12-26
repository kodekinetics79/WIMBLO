import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac,randomUUID} from 'node:crypto';
import {mergeBlockers} from '../server/production/crmMergeBlockers.js';
import {createCrmMergeService,normalizeDuplicateName} from '../server/production/crmMergeService.js';

function fixture(){
 const tenantId=randomUUID(),actorIdentityId=randomUUID(),sourcePartyId=randomUUID(),targetPartyId=randomUUID();
 let time=new Date('2026-12-18T18:00:00Z'),saved=null,allowed=true,state='enabled';
 const snapshot=id=>({party:{tenant_id:tenantId,party_id:id,party_type:'person',display_name:'Zoë 山田',status:'active',version:1,created_at:time.toISOString(),updated_at:time.toISOString()},subtype:{tenant_id:tenantId,party_id:id,first_name:'Zoë',last_name:'山田',is_deceased:false},subject:{tenant_id:tenantId,subject_id:id,subject_type:'party',party_id:id,owner_identity_id:null,version:1}});
 const auth={membershipVersion:1,moduleVersion:1,role:'owner'},facts={source_snapshot:snapshot(sourcePartyId),target_snapshot:snapshot(targetPartyId),blockers:[],eligible:true,inventory_ok:true,membership_version:1,module_version:1,policy:'history-v2'};
 const words={organization_type:null,wording:null};
 const earlier=[];
 const calls=[],effects={commits:0},session={query:async(sql,args=[])=>{
  calls.push({sql,args});
  if(sql.includes('merge:gate'))return {rows:[]};
  if(sql.includes('merge:authorize'))return {rows:[{authorization:{...auth}}]};
  if(sql.includes('merge:review'))return {rows:[{review:structuredClone(facts)}]};
  if(sql.includes('merge:words'))return {rows:[{...words}]};
  if(sql.includes('merge:replay'))return {rows:saved?[{merge:structuredClone(saved)}]:[]};
  if(sql.includes('merge:commit')){
   effects.commits++;
   const [mergeId,serialized,reason,key,requestHash,reviewHash]=args,review=JSON.parse(serialized);
   saved={tenant_id:tenantId,merge_id:mergeId,source_party_id:sourcePartyId,target_party_id:targetPartyId,actor_identity_id:actorIdentityId,source_snapshot:review.source_snapshot,target_snapshot:review.target_snapshot,source_version:2,target_version:2,source_subject_version:2,target_subject_version:2,reason,idempotency_key:key,request_sha256:requestHash,review_sha256:reviewHash,created_at:time.toISOString()};
   return {rows:[{merge:structuredClone(saved)}]};
  }
  if(sql.includes('merge:party'))return {rows:[{snapshot:args[1]===sourcePartyId?facts.source_snapshot:facts.target_snapshot}]};
  if(sql.includes('merge:candidates'))return {rows:[{party_id:targetPartyId,display_name:facts.target_snapshot.party.display_name,snapshot:facts.target_snapshot}]};
  if(sql.includes('merge:matches'))return {rows:[{snapshot:facts.target_snapshot}]};
  if(sql.includes('merge:lineage'))return {rows:saved?[saved]:[]};
  if(sql.includes('merge:earlier'))return {rows:earlier.slice(0,args[2])};
  throw Error(`Unexpected SQL ${sql}`);
 }};
 const pool={withTransaction:async(_tenant,fn)=>fn(session),withTenantSession:async(_tenant,fn)=>fn(session)};
 const service=createCrmMergeService({tenantPool:pool,moduleService:{authorize:async()=>({allowed,state})},auditService:{assertActor:async()=>{}},reviewSecret:'a'.repeat(48),clock:()=>time});
 const base={tenantId,actorIdentityId,actorRole:'owner',auditSession:{identityId:actorIdentityId,tenantId,membership:{version:1}}},pair={...base,sourcePartyId,targetPartyId,sourceVersion:1,targetVersion:1};
 return {service,base,pair,facts,words,auth,calls,effects,session,pool,earlier,setTime:value=>{time=new Date(value);},deny:()=>{allowed=false;},pause:()=>{state='suspended';}};
}

test('Unicode matching preserves scripts and marks and only equates canonical/case/space variants',()=>{
 assert.equal(normalizeDuplicateName('  ZOE\u0308  山田 '),normalizeDuplicateName('zoë 山田'));
 for(const [a,b] of [['Zoë','Zoe'],['山田','李'],['раypal','paypal'],['Ａ','A']])assert.notEqual(normalizeDuplicateName(a),normalizeDuplicateName(b));
});
test('eligible preview is actor bound, versioned, read-only and has the frozen flat response',async()=>{
 const f=fixture(),preview=await f.service.preview(f.pair);
 assert.equal(preview.policy,'history-v2');
 assert.ok(f.calls.some(call=>call.sql.includes('wimblo_crm_merge_review_v2(')));assert.equal(preview.eligible,true);assert.deepEqual(preview.blockers,[]);
 assert.equal(preview.source.partyId,f.pair.sourcePartyId);assert.equal(preview.target.partyId,f.pair.targetPartyId);
 assert.equal(preview.expiresAt,'2026-12-18T18:15:00.000Z');assert.equal(f.effects.commits,0);
 assert.equal(f.calls[0].sql.includes('merge:gate'),true);
 const payload=JSON.parse(Buffer.from(preview.reviewedToken.split('.')[0],'base64url'));
 assert.equal(payload.actorIdentityId,f.base.actorIdentityId);assert.equal(payload.membershipVersion,1);assert.equal(payload.sourceVersion,1);
 assert.equal(JSON.stringify(payload).includes('Zoë'),false);
});
const CODES=['NOT_ACTIVE','TYPE_MISMATCH','RECORD_INCOMPLETE','DECEASED_MISMATCH','RELATIONSHIP_ACTIVE','PROFILE_LIMIT','EVENT_REGISTRATION_CONFLICT','VOLUNTEER_SHIFT_CONFLICT','VOLUNTEER_ACCESS_ACTIVE','MEMBERSHIP_OVERLAP','MEMBER_ACCESS_ACTIVE','MODULE_NOT_READY:membership'];
const GENERAL='This merge is blocked for a reason this version of Wimblo does not recognize. Leave both records as they are and ask Wimblo support.';
const blockedPreview=async(change)=>{
 const f=fixture();Object.assign(f.facts,{eligible:false},change);
 const p=await f.service.preview(f.pair);
 assert.equal(p.eligible,false);assert.equal(p.reviewedToken,null);assert.equal(p.expiresAt,null);assert.equal(p.policy,'history-v2');
 return {f,p};
};
test('every database blocker is listed with its own sentence that says what to do and names nobody',async()=>{
 // The deceased sentence gives way to these two, so they are asked for apart from it.
 const messages=new Set();
 for(const codes of [CODES.filter(code=>!['TYPE_MISMATCH','RECORD_INCOMPLETE'].includes(code)),['TYPE_MISMATCH','RECORD_INCOMPLETE']]){
  const {f,p}=await blockedPreview({blockers:codes,restricted_ids:['secret'],restricted_count:19});
  assert.deepEqual(p.blockers.map(blocker=>blocker.code),codes);
  for(const {code,message} of p.blockers){
   messages.add(message);
   assert.notEqual(message,GENERAL,code);assert.ok(message.split('. ').length>1&&message.endsWith('.')&&message.length<=1000,message);
  }
  const sent=JSON.stringify(p.blockers);
  for(const hidden of ['secret','restricted','Zoë','山田',f.pair.sourcePartyId,f.pair.targetPartyId])assert.equal(sent.includes(hidden),false,hidden);
  assert.match(sent,/people/);
 }
 assert.equal(messages.size,CODES.length);
});
test('blocker sentences use the words this workspace typed for people and organizations',async()=>{
 for(const [type,key] of [['person','person'],['organization','organization']]){
  const f=fixture();Object.assign(f.facts,{eligible:false,blockers:['EVENT_REGISTRATION_CONFLICT']});
  f.facts.source_snapshot.party.party_type=type;f.facts.target_snapshot.party.party_type=type;
  f.words.wording={[key]:{singular:'Neighbor',plural:'Neighbors'}};
  const p=await f.service.preview(f.pair);assert.match(p.blockers[0].message,/Neighbors/,type);assert.doesNotMatch(p.blockers[0].message,/people|organizations/i,type);
 }
 const f=fixture();Object.assign(f.facts,{eligible:false,blockers:['TYPE_MISMATCH']});f.words.organization_type='small_business';
 assert.match((await f.service.preview(f.pair)).blockers[0].message,/people.*companies/);
});
test('the deceased sentence is left out when the records cannot be compared on that mark',async()=>{
 // An organization has no deceased mark, so the database reports a difference that nobody can act on.
 for(const other of ['TYPE_MISMATCH','RECORD_INCOMPLETE']){
  const {p}=await blockedPreview({blockers:[other,'DECEASED_MISMATCH']});assert.deepEqual(p.blockers.map(blocker=>blocker.code),[other]);
 }
});
test('an unknown blocker keeps its code, gets the general sentence and can never make the pair eligible',async()=>{
 for(const change of [{blockers:['SOMETHING_NEW']},{blockers:['SOMETHING_NEW'],eligible:true},{blockers:['constructor'],eligible:true}]){
  const {p}=await blockedPreview(change);assert.deepEqual(p.blockers,[{code:change.blockers[0],message:GENERAL}]);
 }
 const {p}=await blockedPreview({blockers:[]});assert.deepEqual(p.blockers,[{code:'MERGE_UNAVAILABLE',message:GENERAL}]);
});
test('a database whose inventory cannot be confirmed blocks with its own code',async()=>{
 for(const change of [{inventory_ok:false,eligible:true},{inventory_ok:false}]){
  const {p}=await blockedPreview(change);
  assert.deepEqual(p.blockers.map(blocker=>blocker.code),['MERGE_CHECK_INCOMPLETE']);assert.match(p.blockers[0].message,/Wimblo support/);
 }
});
test('a review signed under the old policy is stale; a merge saved under it still replays and shows its lineage',async()=>{
 const f=fixture(),p=await f.service.preview(f.pair),input={...f.base,reviewedToken:p.reviewedToken,reason:'Reviewed both original parties.',idempotencyKey:'old-1'};
 const payload=JSON.parse(Buffer.from(p.reviewedToken.split('.')[0],'base64url'));
 const signed=change=>{const encoded=Buffer.from(JSON.stringify({...payload,...change})).toString('base64url');return `${encoded}.${createHmac('sha256','a'.repeat(48)).update(encoded).digest('base64url')}`;};
 await assert.rejects(()=>f.service.commit({...input,reviewedToken:signed({policy:'unreferenced-v1'})}),error=>error.status===409&&/stale or invalid/.test(error.message)&&error.detail?.mergeNotSaved===true);
 // Another workspace's review is refused without claiming that nothing was saved: only this workspace was looked at.
 await assert.rejects(()=>f.service.commit({...input,reviewedToken:signed({tenantId:'99999999-9999-4999-8999-999999999999'})}),error=>error.status===409&&/stale or invalid/.test(error.message)&&!error.detail?.mergeNotSaved);
 assert.equal(f.effects.commits,0);
 await f.service.commit(input);
 // The saved row is read back as it is, whatever policy made it.
 const replay=await f.service.commit(input);assert.equal(replay.replayed,true);assert.equal(f.effects.commits,1);
 f.facts.source_snapshot.party.status='merged';
 const lineage=await f.service.lineage({...f.base,partyId:f.pair.sourcePartyId});
 assert.equal(lineage.merge.targetPartyId,f.pair.targetPartyId);assert.equal(lineage.target.partyId,f.pair.targetPartyId);assert.equal(lineage.unresolved,false);
});
test('stale reviews and changed authorization are conflicts, including the refusals only the database sees',async()=>{
 const prepare=async()=>{const f=fixture(),p=await f.service.preview(f.pair);return {f,input:{...f.base,reviewedToken:p.reviewedToken,reason:'Reviewed both original parties.',idempotencyKey:'stale-1'}};};
 for(const [change,message] of [[f=>{f.facts.blockers=['RELATIONSHIP_ACTIVE'];f.facts.eligible=false;},/review changed/i],[f=>{f.auth.moduleVersion++;},/Authorization changed/]]){
  const {f,input}=await prepare();change(f);
  await assert.rejects(()=>f.service.commit(input),error=>error.status===409&&message.test(error.message));assert.equal(f.effects.commits,0);
 }
 for(const constraint of ['crm_merge_stale_review','crm_merge_audit_conflict']){
  const {f,input}=await prepare(),query=f.session.query;
  f.session.query=async(sql,args)=>{if(sql.includes('merge:commit'))throw Object.assign(new Error('refused'),{code:'23505',constraint});return query(sql,args);};
  await assert.rejects(()=>f.service.commit(input),error=>error.status===409&&/Review the pair again/.test(error.message),constraint);
 }
});
test('merge reasons need ten Unicode characters and fit the 1000 UTF-16 unit limit',async()=>{
 const f=fixture(),p=await f.service.preview(f.pair),input={...f.base,reviewedToken:p.reviewedToken,idempotencyKey:'unicode'};
 for(const reason of ['  '+'𠮷'.repeat(9)+'  ','𠮷'.repeat(501)])await assert.rejects(()=>f.service.commit({...input,reason}),error=>error.status===400);
 assert.equal(f.effects.commits,0);
 assert.equal((await f.service.commit({...input,reason:'𠮷'.repeat(10)})).replayed,false);
});
test('exact committed replay precedes expiry/version drift while retaining current access checks',async()=>{
 const f=fixture(),p=await f.service.preview(f.pair),input={...f.base,reviewedToken:p.reviewedToken,reason:'Reviewed both original parties.',idempotencyKey:'merge-1'};
 const committed=await f.service.commit(input);assert.equal(committed.source.status,'merged');assert.equal(committed.source.version,2);assert.equal(committed.target.version,2);assert.equal(committed.replayed,false);
 f.setTime('2026-12-19T18:00:00Z');f.facts.target_snapshot.party.version=7;f.auth.membershipVersion=3;
 const replay=await f.service.commit(input);assert.deepEqual({...replay,replayed:false},committed);assert.equal(replay.replayed,true);assert.equal(f.effects.commits,1);
 await assert.rejects(()=>f.service.commit({...input,reason:'A different retained reason.'}),error=>error.status===409);
 f.deny();await assert.rejects(()=>f.service.commit(input),error=>error.status===403);
});
test('fresh commit rejects altered tokens, actor/version drift and expired new-key use',async()=>{
 for(const kind of ['signature','actor','party','subtype','membership','expiry']){
  const f=fixture(),p=await f.service.preview(f.pair),input={...f.base,reviewedToken:p.reviewedToken,reason:'Reviewed original identities.',idempotencyKey:'merge-1'};
  if(kind==='signature')input.reviewedToken=p.reviewedToken.slice(0,-3)+'xxx';
  if(kind==='actor')input.actorIdentityId=randomUUID();
  if(kind==='party')f.facts.target_snapshot.party.version++;
  if(kind==='subtype')f.facts.source_snapshot.subtype.first_name='Changed';
  if(kind==='membership')f.auth.membershipVersion++;
  if(kind==='expiry')f.setTime('2026-12-18T18:16:00Z');
  await assert.rejects(()=>f.service.commit(input),error=>error.status===409,kind);assert.equal(f.effects.commits,0);
 }
});
test('same-party, stale preview versions and unauthorized roles refuse without effects',async()=>{
 const f=fixture();
 await assert.rejects(()=>f.service.preview({...f.pair,targetPartyId:f.pair.sourcePartyId}),error=>error.status===400);
 await assert.rejects(()=>f.service.preview({...f.pair,targetVersion:2}),error=>error.status===409);
 for(const actorRole of ['viewer','staff','helper'])await assert.rejects(()=>f.service.preview({...f.pair,actorRole}),error=>error.status===403);
 assert.equal(f.effects.commits,0);
});
test('duplicate and unresolved lineage responses preserve canonical party identities',async()=>{
 const f=fixture(),result=await f.service.duplicates({...f.base,partyId:f.pair.sourcePartyId});
 assert.equal(result.source.partyId,f.pair.sourcePartyId);assert.equal(result.candidates[0].partyId,f.pair.targetPartyId);assert.equal(result.nextOffset,null);assert.equal(result.truncated,false);
 f.facts.source_snapshot.party.status='merged';
 assert.deepEqual(await f.service.lineage({...f.base,partyId:f.pair.sourcePartyId}),{merge:null,target:null,unresolved:true});
});
test('only confirmed transaction rollback is retried, once; ambiguous failures are never retried',async()=>{
 for(const code of ['40001','40P01']){
  const f=fixture(),original=f.pool.withTransaction;let attempts=0;
  f.pool.withTransaction=async(...args)=>{if(++attempts===1)throw Object.assign(new Error('rolled back'),{detail:{pgCode:code}});return original(...args);};
  assert.equal((await f.service.preview(f.pair)).eligible,true);assert.equal(attempts,2);
  attempts=0;f.pool.withTransaction=async()=>{attempts++;throw Object.assign(new Error('rolled back'),{detail:{pgCode:code}});};
  await assert.rejects(()=>f.service.preview(f.pair),error=>error.status===503);assert.equal(attempts,2);
 }
 for(const code of ['08006','PERSISTENCE_AMBIGUOUS']){
  const f=fixture();let attempts=0;const error=Object.assign(new Error('outcome unknown'),{code});
  f.pool.withTransaction=async()=>{attempts++;throw error;};
  await assert.rejects(()=>f.service.preview(f.pair),value=>value===error);assert.equal(attempts,1);
 }
});

test('duplicate search scans names only and reads full records for the matches alone',async()=>{
 const f=fixture(),query=f.session.query;
 f.session.query=async(sql,args)=>{
  const result=await query(sql,args);
  if(sql.includes('merge:candidates'))result.rows.push({party_id:randomUUID(),display_name:'Somebody Else',snapshot:{party:{display_name:'Somebody Else'}}});
  return result;
 };
 await f.service.duplicates({...f.base,partyId:f.pair.sourcePartyId});
 const scan=f.calls.find(call=>call.sql.includes('merge:candidates')),read=f.calls.filter(call=>call.sql.includes('merge:matches'));
 assert.match(scan.sql,/SELECT p\.party_id,p\.display_name FROM parties p WHERE/);
 assert.equal(read.length,1);assert.deepEqual(read[0].args[1],[f.pair.targetPartyId]);
});

test('duplicate search stops at its time budget and reports that results are incomplete',async()=>{
 // A full page ends the scan normally and can be continued; only the budget makes results incomplete.
 for(const [limit,batches,cut,nextOffset] of [[25,2,true,null],[1,1,false,1]]){
  const f=fixture(),query=f.session.query;let scans=0,time=0;
  f.session.query=async(sql,args)=>{
   if(!sql.includes('merge:candidates'))return query(sql,args);
   time+=1500;
   if(++scans>5)return {rows:[]};
   return {rows:Array.from({length:args[4]},(_,index)=>({party_id:`00000000-0000-4000-8000-${String(scans*100000+index).padStart(12,'0')}`,display_name:index<2?'zoë 山田':'Somebody Else'}))};
  };
  const service=createCrmMergeService({tenantPool:f.pool,moduleService:{authorize:async()=>({allowed:true})},auditService:{assertActor:async()=>{}},elapsed:()=>time});
  const result=await service.duplicates({...f.base,partyId:f.pair.sourcePartyId,limit});
  assert.equal(scans,batches);assert.equal(result.truncated,cut);assert.equal(result.nextOffset,nextOffset);
 }
});
test('the survivor lists the records merged into it, tenant bound, at most 50 and said when there are more',async()=>{
 const f=fixture(),input={...f.base,partyId:f.pair.targetPartyId},row=index=>({party_id:randomUUID(),display_name:`Earlier ${index}`,merged_at:'2026-12-18T17:00:00.000Z'});
 assert.deepEqual(await f.service.earlier(input),{earlier:[],earlierMore:false});
 f.earlier.push(...Array.from({length:50},(_,index)=>row(index)));
 const full=await f.service.earlier({...input,actorRole:'viewer'});
 assert.equal(full.earlier.length,50);assert.equal(full.earlierMore,false);
 assert.deepEqual(full.earlier[0],{partyId:f.earlier[0].party_id,displayName:'Earlier 0',mergedAt:'2026-12-18T17:00:00.000Z'});
 f.earlier.push(row(50));
 const over=await f.service.earlier(input);assert.equal(over.earlier.length,50);assert.equal(over.earlierMore,true);
 const read=f.calls.findLast(call=>call.sql.includes('merge:earlier'));
 assert.deepEqual(read.args,[f.base.tenantId,f.pair.targetPartyId,51]);
 for(const said of [/m\.tenant_id=\$1/,/wimblo_crm_party_group\(\$2\)/,/ORDER BY m\.created_at DESC/])assert.match(read.sql,said);
 // An ordinary read: nothing takes the write gate or locks a row.
 assert.equal(f.calls.some(call=>/merge:(gate|authorize)|FOR (SHARE|UPDATE)/.test(call.sql)),false);
});
test('a record that was itself merged away lists no earlier records',async()=>{
 const f=fixture();f.facts.source_snapshot.party.status='merged';f.earlier.push({party_id:randomUUID(),display_name:'Kept elsewhere',merged_at:'2026-12-18T17:00:00.000Z'});
 assert.deepEqual(await f.service.earlier({...f.base,partyId:f.pair.sourcePartyId}),{earlier:[],earlierMore:false});
 assert.equal(f.calls.some(call=>call.sql.includes('merge:earlier')),false);
});
test('earlier records need a reading role and Core switched on',async()=>{
 const refused=async(f,change={})=>{await assert.rejects(()=>f.service.earlier({...f.base,partyId:f.pair.targetPartyId,...change}),error=>error.status===403);assert.equal(f.calls.length,0);};
 await refused(fixture(),{actorRole:'helper'});
 const off=fixture();off.deny();await refused(off);
 const paused=fixture();paused.pause();await refused(paused);
});

test('blocker sentences match the rules: an open event, the source record, and a deceased mark staff can correct',()=>{
 const said=codes=>mergeBlockers({codes,inventoryOk:true,partyType:'person'}).map(b=>b.message).join(' ');
 assert.match(said(['EVENT_REGISTRATION_CONFLICT']),/same event, which is still open/);
 for(const code of ['VOLUNTEER_ACCESS_ACTIVE','MEMBER_ACCESS_ACTIVE']){assert.match(said([code]),/^The source, the record you merge away, has /);assert.doesNotMatch(said([code]),/earlier/);}
 assert.match(said(['DECEASED_MISMATCH']),/use “Edit details” on the record that is wrong/);assert.doesNotMatch(said(['DECEASED_MISMATCH']),/support/);
});
