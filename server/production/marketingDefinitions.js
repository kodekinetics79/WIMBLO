import {createHash,randomUUID} from 'node:crypto';
import {canonicalJson,PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {
 activeMarketingParty,createMarketingAccess,marketingContact,marketingContactColumns,marketingDecisionJoin,marketingOnce
} from './marketingRepository.js';

const stale=()=>persistenceFail(C.CONFLICT,'This definition changed or the requested change is unavailable. Reload before continuing.');
const missing=()=>persistenceFail(C.NOT_FOUND,'The marketing definition was not found.');
const refuse=message=>persistenceFail(C.CONFLICT,message,{refusal:message});
const audienceView=r=>({audienceId:r.audience_id,version:r.version,name:r.name,partyType:r.party_type,tag:r.tag,list:r.list_name,
 ...(r.giving_rule?{giving:{rule:r.giving_rule,since:r.giving_since,minimumCents:Number(r.giving_min_cents)}}:{})});
const givingColumns='giving_rule,giving_since::text AS giving_since,giving_min_cents::text AS giving_min_cents';
const givingArgs=giving=>[giving?.rule??null,giving?.since??null,giving?.minimumCents??null];
// A giving filter tells who gave, so it needs the pack that holds the gifts.
async function requireGiving(ctx,giving){
 if(giving&&!await ctx.allows('fundraising','read'))refuse('A giving filter needs Fundraising to be on.');
}
const templateView=r=>({templateId:r.template_id,version:r.version,name:r.name,subject:r.subject,body:r.body,status:r.status});
const size=25;

async function list(ctx,page,kind){
 const audience=kind==='audiences';
 const {rows}=await ctx.db.query(audience?
  `/*marketing:audiences*/ SELECT * FROM (
    SELECT DISTINCT ON (audience_id) audience_id,version,name,party_type,tag,list_name,${givingColumns},at
    FROM marketing_audiences WHERE tenant_id=$1 ORDER BY audience_id,version DESC
   ) latest ORDER BY at DESC,audience_id LIMIT 26 OFFSET $2`:
  `/*marketing:templates*/ SELECT * FROM (
    SELECT DISTINCT ON (template_id) template_id,version,name,subject,body,status,at
    FROM marketing_templates WHERE tenant_id=$1 ORDER BY template_id,version DESC
   ) latest ORDER BY at DESC,template_id LIMIT 26 OFFSET $2`,
 [ctx.tenantId,(page-1)*size]);
 return {[kind]:rows.slice(0,size).map(audience?audienceView:templateView),page,hasMore:rows.length>size};
}

export async function currentAudience({db,tenantId},id,version){
 const {rows:[row]}=await db.query(`/*marketing:audience*/ SELECT audience_id,version,name,party_type,tag,list_name,${givingColumns}
  FROM marketing_audiences WHERE tenant_id=$1 AND audience_id=$2 ORDER BY version DESC LIMIT 1`,[tenantId,id]);
 if(!row)missing();
 if(row.version!==version)stale();
 return audienceView(row);
}

export async function currentMarketingTemplate({db,tenantId},id,version){
 const {rows:[row]}=await db.query(`/*marketing:template*/ SELECT template_id,version,name,subject,body,status
  FROM marketing_templates WHERE tenant_id=$1 AND template_id=$2 ORDER BY version DESC LIMIT 1`,[tenantId,id]);
 if(!row)missing();
 if(row.version!==version)stale();
 return templateView(row);
}

// The transaction holds the CRM gate throughout the preview or snapshot.
// A single cursor supplies all counts, the digest and a page from the same
// statement snapshot. Active primary email is unique per party. The LEFT
// join keeps matching parties with no email in the exclusion count.
const previewSql=`/*marketing:preview*/ DECLARE marketing_audience_rows NO SCROLL CURSOR FOR
 SELECT ${marketingContactColumns},p.party_id AS matched_party_id,profile.version AS profile_version
 FROM parties p
 LEFT JOIN organizations org ON org.tenant_id=p.tenant_id AND org.party_id=p.party_id
 LEFT JOIN people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id
 LEFT JOIN crm_party_profiles profile ON profile.tenant_id=p.tenant_id AND profile.party_id=p.party_id
 LEFT JOIN contact_points c ON c.tenant_id=p.tenant_id AND c.party_id=p.party_id
  AND c.type='email' AND c.is_primary AND c.status='active'
 ${marketingDecisionJoin}
 WHERE p.tenant_id=$1 AND ${activeMarketingParty}
  AND ($2::text='all' OR p.party_type=$2)
  AND ($3::text IS NULL OR $3=ANY(profile.tags))
  AND ($4::text IS NULL OR $4=ANY(profile.lists))
  AND public.wimblo_crm_giving_match(p.party_id,$5::text,$6::date,$7::bigint)
 ORDER BY p.party_id`;

// Why a matching record gets no email, worst first: the same order as the contact permission check.
function exclusion(row,contact){
 if(!row.contact_id)return 'no_email';
 if(contact.held)return 'held';
 if(!contact.active)return 'inactive';
 if(contact.suppressed)return 'suppressed';
 if(contact.consent==='withdrawn')return 'withdrawn';
 if(contact.earlierWithdrawal)return 'withdrawn_earlier';
 return row.consent==='granted'?'changed':'unknown';
}

// onBatch is internal. A snapshot writer can persist each authorized batch
// in this same transaction and reject a changed digest before committing.
export async function reviewMarketingAudience(ctx,{audienceId,version,page=1,onBatch,onExcluded}){
 const {db,tenantId}=ctx;
 const audience=await currentAudience(ctx,audienceId,version);
 await requireGiving(ctx,audience.giving);
 const scoped=audience.tag!==null||audience.list!==null;
 const recipients=[],offset=(page-1)*size;
 let matchedCount=0,eligibleCount=0;
 const hash=createHash('sha256');
 const append=fact=>hash.update(canonicalJson(fact)).update('\n');
 append({audienceId:audience.audienceId,version});
 await db.query(previewSql,[tenantId,audience.partyType,audience.tag,audience.list,...givingArgs(audience.giving)]);
 for(;;){
  const {rows}=await db.query('FETCH FORWARD 256 FROM marketing_audience_rows');
  matchedCount+=rows.length;
  const batch=[];
  for(const row of rows){
   const contact=marketingContact(row);
   if(!contact.eligible){onExcluded?.({partyId:row.matched_party_id,partyName:contact.partyName,reason:exclusion(row,contact)});continue;}
   const {partyId,partyName,partyVersion,contactId,email,contactVersion}=contact;
   const recipient={partyId,partyName,partyVersion,contactId,email,contactVersion,consentVersion:contact.version};
   const fact={...recipient,consent:contact.consent,profileVersion:scoped?row.profile_version:null};
   append(fact);
   if(onBatch)batch.push(fact);
   if(eligibleCount>=offset&&recipients.length<size)recipients.push(recipient);
   eligibleCount++;
  }
  if(batch.length)await onBatch(batch);
  if(rows.length<256)break;
 }
 // A failed transaction automatically discards its non-holdable cursor.
 await db.query('CLOSE marketing_audience_rows');
 return {audience,matchedCount,eligibleCount,excludedCount:matchedCount-eligibleCount,
  recipients,sourceDigest:hash.digest('hex'),page,hasMore:eligibleCount>offset+size};
}

// Names and reasons only: an address nobody may use stays out of the answer.
async function excluded(ctx,{audienceId,version,page}){
 const counts=new Map(),people=[],offset=(page-1)*size;
 let seen=0;
 await reviewMarketingAudience(ctx,{audienceId,version,onExcluded:person=>{
  counts.set(person.reason,(counts.get(person.reason)??0)+1);
  if(seen>=offset&&people.length<size)people.push(person);
  seen++;
 }});
 return {audienceId,version,page,hasMore:seen>offset+size,excludedCount:seen,
  reasons:[...counts].map(([reason,count])=>({reason,count})).sort((a,b)=>b.count-a.count||a.reason.localeCompare(b.reason)),people};
}

async function writeAudience(ctx,audienceId,body){
 const {db,tenantId,actor,at}=ctx;
 const {requestId,expectedVersion,name,partyType,tag,list}=body,giving=body.giving??null;
 await requireGiving(ctx,giving);
 if(audienceId){
  const prior=await currentAudience(ctx,audienceId,expectedVersion);
  if(prior.name===name&&prior.partyType===partyType&&prior.tag===tag&&prior.list===list&&
    canonicalJson(prior.giving??null)===canonicalJson(giving))stale();
 }else if(expectedVersion!==0)stale();
 const id=audienceId??randomUUID(),version=expectedVersion+1;
 const result=await db.query(`/*marketing:save-audience*/ INSERT INTO marketing_audiences
  (tenant_id,audience_id,version,name,party_type,tag,list_name,actor_identity_id,request_id,at,giving_rule,giving_since,giving_min_cents)
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::timestamptz,$11,$12::date,$13::bigint)`,
 [tenantId,id,version,name,partyType,tag,list,actor,requestId,at,...givingArgs(giving)]);
 if(result.rowCount!==1)stale();
 await ctx.audit(requestId,'marketing.audience_saved','marketing_audience',id,{version});
 return {audienceId:id,version};
}

async function writeTemplate(ctx,templateId,body,approve){
 const {db,tenantId,actor,at}=ctx;
 const {requestId,expectedVersion}=body;
 const prior=templateId?await currentMarketingTemplate(ctx,templateId,expectedVersion):null;
 if(!prior&&expectedVersion!==0)stale();
 if(approve&&prior?.status!=='draft')stale();
 if(!approve&&prior&&prior.name===body.name&&prior.subject===body.subject&&prior.body===body.body)stale();
 // Only an explicit approval can copy a draft to an approved version.
 // Never take approval content or a status from the incoming command.
 const source=approve?prior:body;
 const id=templateId??randomUUID(),version=expectedVersion+1,status=approve?'approved':'draft';
 const result=await db.query(`/*marketing:save-template*/ INSERT INTO marketing_templates
  (tenant_id,template_id,version,name,subject,body,status,actor_identity_id,request_id,at)
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::timestamptz)`,
 [tenantId,id,version,source.name,source.subject,source.body,status,actor,requestId,at]);
 if(result.rowCount!==1)stale();
 await ctx.audit(requestId,approve?'marketing.template_approved':'marketing.template_saved','marketing_template',id,{version,status});
 return {templateId:id,version,status};
}

export function createMarketingDefinitionService(options){
 const access=createMarketingAccess(options);
 return Object.freeze({
  audiences:({auth,page=1})=>access(auth,false,ctx=>list(ctx,page,'audiences')),
  templates:({auth,page=1})=>access(auth,false,ctx=>list(ctx,page,'templates')),
  preview:({auth,audienceId,version,page=1})=>access(auth,false,ctx=>reviewMarketingAudience(ctx,{audienceId,version,page})),
  excluded:({auth,audienceId,version,page=1})=>access(auth,false,ctx=>excluded(ctx,{audienceId,version,page})),
  saveAudience:({auth,audienceId=null,body})=>access(auth,true,ctx=>marketingOnce(ctx,
   {operation:'marketing-audience-save',audienceId,body},()=>writeAudience(ctx,audienceId,body))),
  saveTemplate:({auth,templateId=null,body})=>access(auth,true,ctx=>marketingOnce(ctx,
   {operation:'marketing-template-save',templateId,body},()=>writeTemplate(ctx,templateId,body,false))),
  approve:({auth,templateId,body})=>access(auth,true,ctx=>marketingOnce(ctx,
   {operation:'marketing-template-approve',templateId,body},()=>writeTemplate(ctx,templateId,body,true)))
 });
}
