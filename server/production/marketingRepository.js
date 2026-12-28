import {PERSISTENCE_CODES as C,persistenceFail,recordChecksum} from '../persistence/contract.js';
import {UNSUBSCRIBE_REASON} from '../persistence/campaignSendMigrations.js';
import {DONOR_REASON} from '../persistence/donorPortalMigrations.js';
import {currentName,recordedColumns,recordedFields} from './partyGroup.js';

const denied=()=>persistenceFail(C.ISOLATION,'Marketing access is unavailable.');
const conflict=()=>persistenceFail(C.CONFLICT,'The marketing request was already used.');
const pageSize=25;

export const activeMarketingParty=`p.status='active' AND p.import_retired_at IS NULL
 AND ((p.party_type='organization' AND org.party_id IS NOT NULL) OR (p.party_type='person' AND person.is_deceased=false))`;

// After a merge the survivor's grant does not stand when an earlier record of the same person withdrew or was suppressed
// at or after it. A release does not count: it lifts the block but leaves consent withdrawn. The
// campaign and run guards (migration 85) apply the same rule. Preview, snapshot, run check and contact view read it here.
// It starts from the merge group, fenced with OFFSET 0, so old table statistics cannot make it scan every address per contact.
const earlierWithdrawal=`CASE WHEN d.consent='granted' AND p.status<>'merged' THEN EXISTS(
  SELECT 1 FROM unnest(public.wimblo_crm_party_group(p.party_id)) AS member(party_id)
  JOIN LATERAL (SELECT o.tenant_id,o.contact_id FROM contact_points o WHERE o.tenant_id=p.tenant_id AND o.type='email'
    AND o.party_id=member.party_id AND member.party_id<>p.party_id OFFSET 0) other ON true
  JOIN LATERAL (SELECT e.action,e.at FROM marketing_contact_events e WHERE e.tenant_id=other.tenant_id
    AND e.contact_id=other.contact_id AND e.action IN ('grant','withdraw','suppress') ORDER BY e.version DESC LIMIT 1) w ON true
  WHERE w.action<>'grant' AND w.at>=d.at
 ) ELSE false END`;

// One current CRM source and one latest decision per contact. Do not filter
// on action before choosing the latest revision, even for future audience reads.
export const marketingContactColumns=`c.contact_id,c.party_id,p.display_name AS party_name,c.normalized_value,
 c.version AS contact_version,p.version AS party_version,c.is_primary,
 (${activeMarketingParty} AND c.status='active' AND c.import_retired_at IS NULL
  AND c.normalized_value !~ U&'[[:cntrl:]\\0080-\\009F\\00AD\\061C\\180E\\200B-\\200F\\2028-\\202E\\2060-\\206F\\FEFF]'
  AND c.normalized_value ~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$') IS TRUE AS active,
 d.version,d.consent,d.suppressed,d.contact_version AS decision_contact_version,d.party_id AS decision_party_id,
 ${earlierWithdrawal} AS earlier_withdrawal,
 CASE WHEN p.status='merged' THEN (public.wimblo_crm_party_group(p.party_id))[1] ELSE p.party_id END
  IN (SELECT public.wimblo_crm_held_parties()) AS held`;

export const marketingDecisionJoin=`LEFT JOIN LATERAL (
  SELECT version,consent,suppressed,contact_version,party_id,at FROM marketing_contact_events
  WHERE tenant_id=c.tenant_id AND contact_id=c.contact_id ORDER BY version DESC LIMIT 1
 ) d ON true`;

// A merged record's address is listed so it can still be withdrawn or suppressed; it is never a recipient.
export const marketingContactSource=`SELECT ${marketingContactColumns},
 ${recordedColumns('c')},${currentName('c.party_id','current_name')}
 FROM contact_points c JOIN parties p ON p.tenant_id=c.tenant_id AND p.party_id=c.party_id
 LEFT JOIN organizations org ON org.tenant_id=p.tenant_id AND org.party_id=p.party_id
 LEFT JOIN people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id
 ${marketingDecisionJoin}
 WHERE c.tenant_id=$1 AND c.type='email'`;

const visible=`AND (d.version IS NOT NULL OR (c.import_retired_at IS NULL AND p.import_retired_at IS NULL))`;

export function marketingContact(row){
 // Source edits can invalidate a grant but cannot revive consent by erasing
 // a withdrawal or suppression. A party rename alone is not a new address.
 const current=row.decision_contact_version===row.contact_version&&row.decision_party_id===row.party_id;
 const consent=row.consent==='withdrawn'?'withdrawn':current&&row.consent==='granted'?'granted':'unknown';
 const suppressed=row.suppressed===true;
 return {
  contactId:row.contact_id,partyId:row.party_id,partyName:row.recorded_name?row.current_name:row.party_name,email:row.normalized_value,
  contactVersion:row.contact_version,partyVersion:row.party_version,primary:row.is_primary,active:row.active,
  version:row.version??0,consent,suppressed,eligible:row.active&&row.is_primary&&!suppressed&&consent==='granted'&&!row.earlier_withdrawal&&!row.held,
  ...(row.earlier_withdrawal?{earlierWithdrawal:true}:{}),...(row.held?{held:true}:{}),...recordedFields(row)
 };
}

export async function marketingDirectory({db,tenantId},q,page){
 const {rows}=await db.query(`/*marketing:contacts*/ ${marketingContactSource} ${visible}
  AND (strpos(lower(p.display_name),lower($2::text))>0 OR strpos(lower(c.normalized_value),lower($2::text))>0
   OR (p.status='merged' AND EXISTS(SELECT 1 FROM parties now_record WHERE now_record.tenant_id=$1
    AND now_record.party_id=(public.wimblo_crm_party_group(c.party_id))[1] AND strpos(lower(now_record.display_name),lower($2::text))>0)))
  ORDER BY lower(p.display_name),lower(c.normalized_value),c.contact_id LIMIT 26 OFFSET $3`,[tenantId,q,(page-1)*pageSize]);
 return {contacts:rows.slice(0,pageSize).map(marketingContact),page,hasMore:rows.length>pageSize};
}

export async function readMarketingContact({db,tenantId},contactId,lock=false){
 // Retired imports are hidden from discovery until they have history. A
 // negative decision against an exact retired contact is still permitted.
 const {rows:[row]}=await db.query(`/*marketing:contact*/ ${marketingContactSource} AND c.contact_id=$2
  ${lock?'FOR UPDATE OF c,p':visible}`,[tenantId,contactId]);
 if(!row)persistenceFail(C.NOT_FOUND,'The requested email contact was not found.');
 return marketingContact(row);
}

export async function marketingHistory(ctx,contactId,page){
 const contact=await readMarketingContact(ctx,contactId);
 const {rows}=await ctx.db.query(`/*marketing:history*/ SELECT version,contact_version,action,reason,actor_identity_id,at
  FROM marketing_contact_events WHERE tenant_id=$1 AND contact_id=$2 ORDER BY version DESC LIMIT 26 OFFSET $3`,
 [ctx.tenantId,contactId,(page-1)*pageSize]);
 return {contact,page,hasMore:rows.length>pageSize,events:rows.slice(0,pageSize).map(r=>({
  version:r.version,contactVersion:r.contact_version,action:r.action,reason:r.reason,actorIdentityId:r.actor_identity_id,at:new Date(r.at).toISOString(),
  // The person's own answer is filed under a member only because a row needs one.
  ...(r.reason===DONOR_REASON?{chosenBy:'donor'}:r.reason===UNSUBSCRIBE_REASON?{chosenBy:'recipient'}:{})
 }))};
}

async function insert(db,sql,args){
 if((await db.query(sql,args)).rowCount!==1)persistenceFail(C.UNAVAILABLE,'The marketing change could not be saved.');
}

export async function recordMarketingDecision({db,tenantId,actor,at},contact,body,version){
 const {requestId,action,reason}=body;
 await insert(db,`/*marketing:record*/ INSERT INTO marketing_contact_events
  (tenant_id,contact_id,party_id,version,contact_version,party_version,action,consent,suppressed,reason,actor_identity_id,request_id,at)
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::timestamptz)`,
 [tenantId,contact.contactId,contact.partyId,version,contact.contactVersion,contact.partyVersion,action,
  action==='grant'?'granted':'withdrawn',action==='suppress',reason,actor,requestId,at]);
}

export async function marketingOnce(ctx,input,work){
 const {db,tenantId,actor,at}=ctx,{requestId}=input.body;
 const hash=recordChecksum(input);
 const {rows:[prior]}=await db.query(`/*marketing:request*/ SELECT actor_identity_id,request_sha256,result
  FROM marketing_requests WHERE tenant_id=$1 AND request_id=$2`,[tenantId,requestId]);
 if(prior){
  if(prior.actor_identity_id!==actor||prior.request_sha256!==hash)conflict();
  return {...prior.result,replayed:true};
 }
 const result={requestId,...await work(),replayed:false};
 await insert(db,`/*marketing:remember*/ INSERT INTO marketing_requests
  (tenant_id,request_id,actor_identity_id,request_sha256,result,at) VALUES ($1,$2,$3,$4,$5::jsonb,$6::timestamptz)`,
 [tenantId,requestId,actor,hash,JSON.stringify(result),at]);
 return result;
}

// Contact permissions reuse this under core, where staff may also send the commands `staffMay` accepts.
export function createMarketingAccess({tenantPool,moduleService,auditService,clock=()=>new Date(),module='marketing',staffMay=()=>false}){
 return async function access(auth,write,run,command){
  const role=auth?.membership?.role;
  if(!auth?.tenantId||!auth.identityId||auth.tenant?.status!=='active'||auth.membership?.status!=='active'||
    !['owner','admin','staff'].includes(role)||(write&&role==='staff'&&!staffMay(command)))denied();
  const {tenantId,identityId:actor}=auth;
  return tenantPool.withTransaction(tenantId,async db=>{
   // Serialize with contact edits, membership changes and pack lifecycle.
   await db.query('SELECT public.wimblo_crm_write_gate()');
   for(const namespace of ['membership','module']){
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('wimblo:' || $2::text || ':' || $1::text,0))",[tenantId,namespace]);
   }
   await auditService.assertActor(db,tenantId,actor,auth);
   const mode=write?'write':'read';
   const {rows:[current]}=await db.query(`/*marketing:actor*/ SELECT public.wimblo_crm_customization_role($2::uuid) AS role
    FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key=$4
    AND (state='enabled' OR ($3='read' AND state IN ('suspended','retiring'))) FOR SHARE`,[tenantId,actor,mode,module]);
   if(current?.role!==role)denied();
   if(!(await moduleService.authorize({tenantId,code:'core',action:'write'},db))?.allowed||
      !(await moduleService.authorize({tenantId,code:module,action:mode},db))?.allowed)denied();
   const allows=async(code,action)=>Boolean((await moduleService.authorize({tenantId,code,action},db))?.allowed);
   const audit=(transactionKey,action,targetType,targetId,details)=>auditService.recordInTransaction(db,{
    tenantId,actorIdentityId:actor,auditSession:auth,transactionKey,action,targetType,targetId,details
   });
   return run({db,tenantId,actor,audit,allows,at:new Date(clock()).toISOString()});
  });
 };
}
