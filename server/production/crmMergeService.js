import {createHash,createHmac,randomUUID,timingSafeEqual} from 'node:crypto';
import {PERSISTENCE_CODES as C,persistenceFail,canonicalJson} from '../persistence/contract.js';
import {mergeBlockers} from './crmMergeBlockers.js';

// MAX_SCAN caps the page offset. The duplicate scan holds the write gate, so it also has a time budget.
const POLICY='history-v2',MAX_EARLIER=50,MAX_SCAN=1000,SCAN_BATCH=5000,SCAN_BUDGET_MS=2000,UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const readRoles=new Set(['owner','admin','staff','viewer']),writeRoles=new Set(['owner','admin']);
const fail=(code,message)=>persistenceFail(code,message);
// A commit refusal raised after replay has found no saved merge for this key: this request has merged nothing, and the screen may unlock.
const notSaved=message=>persistenceFail(C.CONFLICT,message,{mergeNotSaved:true});
const uuid=value=>{if(typeof value!=='string'||!UUID.test(value))fail(C.INVALID,'A valid party or actor identity is required.');return value.toLowerCase();};
const version=value=>{if(!Number.isSafeInteger(value)||value<1)fail(C.INVALID,'A positive saved version is required.');return value;};
const digest=value=>createHash('sha256').update(canonicalJson(value)).digest('hex');
const iso=value=>value instanceof Date?value.toISOString():value;
// The database raises these when what was reviewed no longer holds at the moment of writing.
const REFUSED_AT_COMMIT=new Set(['crm_merge_stale_review','crm_merge_audit_conflict']);
export const normalizeDuplicateName=value=>String(value??'').normalize('NFC').trim().replace(/\s+/gu,' ').toLowerCase().normalize('NFC');

function party(snapshot,{version:replacementVersion,status,updatedAt}={}){
 if(!snapshot?.party)return null;
 const p=snapshot.party,s=snapshot.subtype??{};
 return {tenantId:p.tenant_id,partyId:p.party_id,partyType:p.party_type,displayName:p.display_name,status:status??p.status,version:replacementVersion??Number(p.version),createdAt:iso(p.created_at),updatedAt:iso(updatedAt??p.updated_at),...(p.party_type==='person'?{person:{firstName:s.first_name,middleName:s.middle_name??null,lastName:s.last_name,preferredName:s.preferred_name??null,birthDate:s.birth_date??null,isDeceased:s.is_deceased===true}}:{organization:{legalName:s.legal_name,domain:s.domain??null,industry:s.industry??null,employeeCount:s.employee_count==null?null:Number(s.employee_count),foundedOn:s.founded_on??null}})};
}
function receipt(row){
 return {mergeId:row.merge_id,sourcePartyId:row.source_party_id,targetPartyId:row.target_party_id,sourceVersion:Number(row.source_version),targetVersion:Number(row.target_version),createdAt:iso(row.created_at)};
}
const committed=(row,replayed)=>({merge:receipt(row),source:party(row.source_snapshot,{version:Number(row.source_version),status:'merged',updatedAt:row.created_at}),target:party(row.target_snapshot,{version:Number(row.target_version),updatedAt:row.created_at}),replayed});
const selectSnapshot="jsonb_build_object('party',to_jsonb(p),'subtype',CASE WHEN p.party_type='person' THEN to_jsonb(pe) ELSE to_jsonb(o) END) AS snapshot";
const joins='FROM parties p LEFT JOIN people pe ON pe.tenant_id=p.tenant_id AND pe.party_id=p.party_id LEFT JOIN organizations o ON o.tenant_id=p.tenant_id AND o.party_id=p.party_id';

export function createCrmMergeService({tenantPool,moduleService,auditService,reviewSecret,clock=()=>new Date(),elapsed=()=>performance.now()}={}){
 if(!tenantPool?.withTransaction||!moduleService?.authorize||!auditService?.assertActor)throw new TypeError('Merge requires tenant transactions, module authorization and trusted audit context.');
 const secret=typeof reviewSecret==='string'&&Buffer.byteLength(reviewSecret)>=32?Buffer.from(reviewSecret):null;
 const now=()=>{const value=new Date(clock());if(Number.isNaN(value.getTime()))fail(C.INVALID,'Merge clock is invalid.');return value;};
 async function transaction(input,write,fn){
  const tenantId=uuid(input.tenantId),actor=uuid(input.actorIdentityId);
  if(!(write?writeRoles:readRoles).has(input.actorRole))fail(C.ISOLATION,'This role cannot perform this merge operation.');
  if(!(await moduleService.authorize({tenantId,code:'core',action:write?'write':'read'}))?.allowed)fail(C.ISOLATION,'Core access is unavailable.');
  for(let attempt=0;;attempt++){
   try{return await tenantPool.withTransaction(tenantId,async session=>{
    await session.query('/*merge:gate*/ SELECT public.wimblo_crm_write_gate()');
    await auditService.assertActor(session,tenantId,actor,input.auditSession);
    const {rows:[row]}=await session.query('/*merge:authorize*/ SELECT public.wimblo_crm_merge_authorize($1,$2) AS authorization',[actor,write]);
    if(!row?.authorization)fail(C.ISOLATION,'Current merge authorization is unavailable.');
    return fn(session,row.authorization,{tenantId,actor});
   });}catch(error){
    const code=error.detail?.pgCode??error.code;
    if(!['40001','40P01'].includes(code))throw error;
    if(attempt)fail(C.UNAVAILABLE,'CONCURRENT_WRITE_RETRY: the transaction was rolled back; retry the same request.');
   }
  }
 }
 async function getParty(session,tenant,id){
  const {rows:[row]}=await session.query(`/*merge:party*/ SELECT ${selectSnapshot} ${joins} WHERE p.tenant_id=$1 AND p.party_id=$2`,[tenant,id]);
  if(!row?.snapshot?.party)fail(C.NOT_FOUND,'Party was not found.');return party(row.snapshot);
 }
 async function facts(session,source,target){
  const {rows:[row]}=await session.query('/*merge:review*/ SELECT public.wimblo_crm_merge_review_v2($1,$2) AS review',[source,target]);
  if(!row?.review?.source_snapshot?.party||!row.review.target_snapshot?.party)fail(C.NOT_FOUND,'Party was not found.');return row.review;
 }
 const sign=payload=>{const encoded=Buffer.from(JSON.stringify(payload)).toString('base64url');return `${encoded}.${createHmac('sha256',secret).update(encoded).digest('base64url')}`;};
 function verify(token,context){
  let foreign=false;
  try{
   if(!secret||typeof token!=='string'||token.length>6000)throw Error();
   const [encoded,signature,...rest]=token.split('.');if(rest.length||!encoded||!signature)throw Error();
   const expected=createHmac('sha256',secret).update(encoded).digest(),actual=Buffer.from(signature,'base64url');
   if(actual.length!==expected.length||actual.toString('base64url')!==signature||!timingSafeEqual(expected,actual))throw Error();
   const p=JSON.parse(Buffer.from(encoded,'base64url').toString('utf8'));
   foreign=p.tenantId!==context.tenantId;
   if(p.kind!=='crm-party-merge'||p.policy!==POLICY||p.tenantId!==context.tenantId||p.actorIdentityId!==context.actor||typeof p.expiresAt!=='string'||!Number.isFinite(Date.parse(p.expiresAt))||Date.parse(p.expiresAt)<=now().getTime()||!UUID.test(p.sourcePartyId)||!UUID.test(p.targetPartyId)||p.sourcePartyId===p.targetPartyId||!/^[a-f0-9]{64}$/.test(p.reviewSha256))throw Error();
   for(const key of ['sourceVersion','targetVersion','membershipVersion','moduleVersion'])version(p[key]);
   return p;
  }catch{
   const message='The merge review is stale or invalid. Review the pair again.';
   // The saved merge was looked up in this workspace only, so nothing is known about another workspace's review.
   if(foreign)fail(C.CONFLICT,message);
   notSaved(message);
  }
 }
 async function preview(input){
  const source=uuid(input.sourcePartyId),target=uuid(input.targetPartyId),sourceVersion=version(input.sourceVersion),targetVersion=version(input.targetVersion);
  if(source===target)fail(C.INVALID,'Choose two different parties.');
  if(!secret)fail(C.UNAVAILABLE,'Merge review signing is not configured.');
  return transaction(input,true,async(session,authorization,context)=>{
   const review=await facts(session,source,target),sourceParty=party(review.source_snapshot),targetParty=party(review.target_snapshot);
   if(sourceParty.version!==sourceVersion||targetParty.version!==targetVersion)fail(C.CONFLICT,'A party changed. Reload and review again.');
   // A listed reason blocks even if the database also said eligible.
   const eligible=review.eligible===true&&review.inventory_ok===true&&Array.isArray(review.blockers)&&!review.blockers.length,expiresAt=eligible?new Date(now().getTime()+15*60_000).toISOString():null;
   const reviewedToken=eligible?sign({kind:'crm-party-merge',policy:POLICY,nonce:randomUUID(),...context,actorIdentityId:context.actor,sourcePartyId:source,targetPartyId:target,sourceVersion,targetVersion,membershipVersion:authorization.membershipVersion,moduleVersion:authorization.moduleVersion,reviewSha256:digest(review),expiresAt}):null;
   let blockers=[];
   if(!eligible){
    const {rows:[words]}=await session.query("/*merge:words*/ SELECT config->'organizationType' AS organization_type,config->'wording' AS wording FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key='core'",[context.tenantId]);
    blockers=mergeBlockers({codes:review.blockers,inventoryOk:review.inventory_ok,partyType:sourceParty.partyType,organizationType:words?.organization_type,wording:words?.wording});
   }
   return {source:sourceParty,target:targetParty,eligible,blockers,reviewedToken,expiresAt,policy:POLICY};
  });
 }
 async function commit(input){
  const reason=typeof input.reason==='string'?input.reason.trim():'',key=typeof input.idempotencyKey==='string'?input.idempotencyKey.trim():'';
  if(reason.length>1000||[...reason].length<10||!key||key.length>200||typeof input.reviewedToken!=='string'||!input.reviewedToken||input.reviewedToken.length>6000)fail(C.INVALID,'Merge requires a reviewed request, reason and idempotency key.');
  const requestSha=digest({reviewedToken:input.reviewedToken,reason});
  return transaction(input,true,async(session,authorization,context)=>{
   const {rows:[replay]}=await session.query('/*merge:replay*/ SELECT to_jsonb(m) AS merge FROM crm_party_merges m WHERE tenant_id=$1 AND idempotency_key=$2',[context.tenantId,key]);
   const saved=replay?.merge;
   if(saved){
    if(saved.actor_identity_id!==context.actor)fail(C.ISOLATION,'This merge receipt is unavailable.');
    if(saved.request_sha256!==requestSha)fail(C.CONFLICT,'The idempotency key belongs to a different reviewed request.');
    return committed(saved,true);
   }
   const token=verify(input.reviewedToken,context);
   if(token.membershipVersion!==authorization.membershipVersion||token.moduleVersion!==authorization.moduleVersion)notSaved('Authorization changed after review. Review the pair again.');
   const review=await facts(session,token.sourcePartyId,token.targetPartyId);
   if(review.eligible!==true||review.inventory_ok!==true||digest(review)!==token.reviewSha256)notSaved('The merge review changed. Review the pair again.');
   const {rows:[row]}=await session.query('/*merge:commit*/ SELECT public.wimblo_crm_merge_commit_v2($1,$2::jsonb,$3,$4,$5,$6) AS merge',[randomUUID(),JSON.stringify(review),reason,key,requestSha,token.reviewSha256])
    .catch(error=>{if(REFUSED_AT_COMMIT.has(error.detail?.constraint??error.constraint))notSaved('The merge review changed. Review the pair again.');throw error;});
   if(!row?.merge)fail(C.UNAVAILABLE,'The database did not confirm the merge. Retry the exact request.');
   return committed(row.merge,false);
  });
 }
 async function duplicates(input){
  const id=uuid(input.partyId),limit=input.limit??25,offset=input.offset??0;
  if(!Number.isSafeInteger(limit)||limit<1||limit>50||!Number.isSafeInteger(offset)||offset<0||offset>MAX_SCAN)fail(C.INVALID,'Duplicate page is invalid.');
  return transaction(input,false,async(session,_auth,context)=>{
   const source=await getParty(session,context.tenantId,id);
   // Active candidates are paged through by name alone, because SQL lower() cannot reproduce normalizeDuplicateName
   // exactly. Full records are read only for the returned page (at most 50). truncated means the results are incomplete:
   // the time budget ran out, or further matches lie beyond the offset limit.
   const wanted=normalizeDuplicateName(source.displayName),matches=[],end=offset+limit,started=elapsed();
   let stopped=false;
   for(let after='00000000-0000-0000-0000-000000000000';matches.length<=end;){
    const {rows}=await session.query(`/*merge:candidates*/ SELECT p.party_id,p.display_name FROM parties p WHERE p.tenant_id=$1 AND p.party_type=$2 AND p.status='active' AND p.party_id<>$3 AND p.party_id>$4 ORDER BY p.party_id LIMIT $5`,[context.tenantId,source.partyType,id,after,SCAN_BATCH]);
    for(const row of rows)if(normalizeDuplicateName(row.display_name)===wanted)matches.push(row.party_id);
    if(rows.length<SCAN_BATCH)break;
    after=rows.at(-1).party_id;
    if(matches.length<=end&&elapsed()-started>=SCAN_BUDGET_MS){stopped=true;break;}
   }
   const page=matches.slice(offset,end),more=matches.length>end;
   const {rows:found}=page.length?await session.query(`/*merge:matches*/ SELECT ${selectSnapshot} ${joins} WHERE p.tenant_id=$1 AND p.party_id=ANY($2::uuid[]) ORDER BY p.party_id`,[context.tenantId,page]):{rows:[]};
   return {source,candidates:found.map(row=>party(row.snapshot)),nextOffset:more&&end<=MAX_SCAN?end:null,truncated:stopped||more&&end>MAX_SCAN};
  });
 }
 async function lineage(input){
  const id=uuid(input.partyId);
  return transaction(input,false,async(session,_auth,context)=>{
   const source=await getParty(session,context.tenantId,id);
   const {rows:[row]}=await session.query('/*merge:lineage*/ SELECT merge_id,source_party_id,target_party_id,source_version,target_version,to_jsonb(created_at) AS created_at FROM crm_party_merges WHERE tenant_id=$1 AND source_party_id=$2',[context.tenantId,id]);
   return {merge:row?receipt(row):null,target:row?await getParty(session,context.tenantId,row.target_party_id):null,unresolved:source.status==='merged'&&!row};
  });
 }
 // Contacts, timeline, tasks, notes and documents stay on the earlier records, so the survivor lists them.
 // Every member of its group except itself has exactly one merge row as the source.
 async function readEarlier(session,tenantId,id){
  const source=await getParty(session,tenantId,id);
  const {rows}=source.status==='merged'?{rows:[]}:await session.query('/*merge:earlier*/ SELECT p.party_id,p.display_name,to_jsonb(m.created_at) AS merged_at FROM crm_party_merges m JOIN parties p ON p.tenant_id=m.tenant_id AND p.party_id=m.source_party_id WHERE m.tenant_id=$1 AND m.source_party_id=ANY(public.wimblo_crm_party_group($2)) ORDER BY m.created_at DESC,m.merge_id LIMIT $3',[tenantId,id,MAX_EARLIER+1]);
  return {earlier:rows.slice(0,MAX_EARLIER).map(item=>({partyId:item.party_id,displayName:item.display_name,mergedAt:iso(item.merged_at)})),earlierMore:rows.length>MAX_EARLIER};
 }
 // Authorized like opening the record: no write gate and no row locks, so a long import never holds up a reader.
 // The session guard has already refused a revoked session or membership. A paused Core is refused here too.
 async function earlier(input){
  const tenantId=uuid(input.tenantId),id=uuid(input.partyId);
  if(!readRoles.has(input.actorRole))fail(C.ISOLATION,'This role cannot perform this merge operation.');
  const access=await moduleService.authorize({tenantId,code:'core',action:'read'});
  if(!access?.allowed||access.state!=='enabled')fail(C.ISOLATION,'Core access is unavailable.');
  return tenantPool.withTenantSession(tenantId,session=>readEarlier(session,tenantId,id));
 }
 return Object.freeze({preview,commit,duplicates,lineage,earlier});
}
