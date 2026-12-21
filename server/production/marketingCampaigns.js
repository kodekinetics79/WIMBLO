import {randomUUID} from 'node:crypto';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {createMarketingAccess,marketingOnce} from './marketingRepository.js';
import {currentAudience,currentMarketingTemplate,reviewMarketingAudience} from './marketingDefinitions.js';

const size=25;
const stale=()=>persistenceFail(C.CONFLICT,'The campaign or its source changed. Review the current preview before continuing.');
const missing=()=>persistenceFail(C.NOT_FOUND,'The requested campaign revision was not found.');
const campaignView=c=>({
 campaignId:c.campaign_id,version:c.version,name:c.name,audienceId:c.audience_id,audienceVersion:c.audience_version,
 audienceName:c.audience_name,templateId:c.template_id,templateVersion:c.template_version,templateName:c.template_name,
 status:c.status,recipientCount:c.recipient_count,sourceDigest:c.source_digest
});
const recipientView=r=>({
 partyId:r.party_id,partyName:r.party_name,partyVersion:r.party_version,contactId:r.contact_id,email:r.email,
 contactVersion:r.contact_version,consentVersion:r.consent_version
});
const definitions=`JOIN marketing_audiences a ON a.tenant_id=c.tenant_id AND a.audience_id=c.audience_id AND a.version=c.audience_version
 JOIN marketing_templates t ON t.tenant_id=c.tenant_id AND t.template_id=c.template_id AND t.version=c.template_version`;

async function listCampaigns({db,tenantId},page){
 const {rows}=await db.query(`/*marketing:campaigns*/ SELECT c.*,a.name AS audience_name,t.name AS template_name
  FROM (SELECT DISTINCT ON (campaign_id) * FROM marketing_campaigns
   WHERE tenant_id=$1 ORDER BY campaign_id,version DESC) c ${definitions}
  ORDER BY c.at DESC,c.campaign_id LIMIT 26 OFFSET $2`,[tenantId,(page-1)*size]);
 return {campaigns:rows.slice(0,size).map(campaignView),page,hasMore:rows.length>size};
}

async function getCampaign({db,tenantId},campaignId,version,page){
 const scope=[tenantId,campaignId,version];
 const {rows:[row]}=await db.query(`/*marketing:campaign*/ SELECT c.*,a.name AS audience_name,t.name AS template_name,t.subject,t.body,
  NOT EXISTS (SELECT 1 FROM marketing_campaigns newer WHERE newer.tenant_id=c.tenant_id
   AND newer.campaign_id=c.campaign_id AND newer.version>c.version) AS is_current
  FROM marketing_campaigns c ${definitions}
  WHERE c.tenant_id=$1 AND c.campaign_id=$2 AND c.version=$3`,scope);
 if(!row)missing();
 // Retained facts only. Subsequent CRM or consent changes cannot alter an
 // approved snapshot, and the snapshot itself never authorizes delivery.
 const {rows}=row.status==='approved'?await db.query(`/*marketing:recipients*/ SELECT party_id,party_name,party_version,
  contact_id,email,contact_version,consent_version FROM marketing_recipients
  WHERE tenant_id=$1 AND campaign_id=$2 AND campaign_version=$3 ORDER BY position LIMIT 26 OFFSET $4`,
 [...scope,(page-1)*size]):{rows:[]};
 return {campaign:campaignView(row),template:{subject:row.subject,body:row.body},current:row.is_current,
  recipients:rows.slice(0,size).map(recipientView),page,hasMore:rows.length>size};
}

export async function latestMarketingCampaign({db,tenantId},campaignId,expectedVersion){
 const {rows:[current]}=await db.query(`/*marketing:latest-campaign*/ SELECT campaign_id,version,name,audience_id,
  audience_version,template_id,template_version,status,recipient_count,source_digest FROM marketing_campaigns
  WHERE tenant_id=$1 AND campaign_id=$2 ORDER BY version DESC LIMIT 1`,[tenantId,campaignId]);
 if(!current)missing();
 if(current.version!==expectedVersion)stale();
 return current;
}

async function snapshot(ctx,result,definition){
 const {campaignId,version,recipientCount,sourceDigest}=result;
 let inserted=0;
 const reviewed=await reviewMarketingAudience(ctx,{
  audienceId:definition.audienceId,version:definition.audienceVersion,
  async onBatch(batch){
   if(inserted+batch.length>recipientCount)stale();
   const saved=await ctx.db.query(`/*marketing:snapshot*/ INSERT INTO marketing_recipients
    (tenant_id,campaign_id,campaign_version,position,party_id,party_name,party_version,contact_id,email,
     contact_version,consent_version,profile_version)
    SELECT $1::uuid,$2::uuid,$3::integer,($4::integer+r.n)::integer,(r.fact->>'partyId')::uuid,
     r.fact->>'partyName',(r.fact->>'partyVersion')::integer,(r.fact->>'contactId')::uuid,r.fact->>'email',
     (r.fact->>'contactVersion')::integer,(r.fact->>'consentVersion')::integer,(r.fact->>'profileVersion')::integer
    FROM jsonb_array_elements($5::jsonb) WITH ORDINALITY AS r(fact,n)`,
   [ctx.tenantId,campaignId,version,inserted,JSON.stringify(batch)]);
   if(saved.rowCount!==batch.length)stale();
   inserted+=saved.rowCount;
  }
 });
 // The header and all batches belong to one transaction. Any difference
 // rolls everything back, including a changed fact beyond the reviewed page.
 if(!inserted||inserted!==recipientCount||reviewed.eligibleCount!==inserted||reviewed.sourceDigest!==sourceDigest)stale();
}

async function revise(ctx,campaignId,body,approve){
 const {db,tenantId,actor,at}=ctx,{requestId,expectedVersion}=body;
 const current=campaignId?await latestMarketingCampaign(ctx,campaignId,expectedVersion):null;
 if(!current&&expectedVersion!==0)stale();
 if(approve&&(current?.status!=='draft'||!Number.isInteger(body.eligibleCount)||body.eligibleCount<1))stale();
 const definition=approve?{
  name:current.name,audienceId:current.audience_id,audienceVersion:current.audience_version,
  templateId:current.template_id,templateVersion:current.template_version
 }:body;
 const {name,audienceId,audienceVersion,templateId,templateVersion}=definition;
 if(!approve&&current?.status==='draft'&&current.name===name&&current.audience_id===audienceId&&
    current.audience_version===audienceVersion&&current.template_id===templateId&&current.template_version===templateVersion)stale();
 await currentAudience(ctx,audienceId,audienceVersion);
 const template=await currentMarketingTemplate(ctx,templateId,templateVersion);
 if(template.status!=='approved')stale();
 const id=campaignId??randomUUID(),version=expectedVersion+1,status=approve?'approved':'draft';
 const recipientCount=approve?body.eligibleCount:null,sourceDigest=approve?body.sourceDigest:null;
 const saved=await db.query(`/*marketing:save-campaign*/ INSERT INTO marketing_campaigns
  (tenant_id,campaign_id,version,name,audience_id,audience_version,template_id,template_version,status,
   recipient_count,source_digest,actor_identity_id,request_id,at)
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::timestamptz)`,
 [tenantId,id,version,name,audienceId,audienceVersion,templateId,templateVersion,status,recipientCount,sourceDigest,actor,requestId,at]);
 if(saved.rowCount!==1)stale();
 const result={campaignId:id,version,status,recipientCount,sourceDigest};
 if(approve)await snapshot(ctx,result,definition);
 await ctx.audit(requestId,approve?'marketing.campaign_approved':'marketing.campaign_saved','marketing_campaign',id,
  {version,status,recipientCount});
 return result;
}

export function createMarketingCampaignService(options){
 const access=createMarketingAccess(options);
 return Object.freeze({
  list:({auth,page=1})=>access(auth,false,ctx=>listCampaigns(ctx,page)),
  get:({auth,campaignId,version,page=1})=>access(auth,false,ctx=>getCampaign(ctx,campaignId,version,page)),
  save:({auth,campaignId=null,body})=>access(auth,true,ctx=>marketingOnce(ctx,
   {operation:'marketing-campaign-save',campaignId,body},()=>revise(ctx,campaignId,body,false))),
  approve:({auth,campaignId,body})=>access(auth,true,ctx=>marketingOnce(ctx,
   {operation:'marketing-campaign-approve',campaignId,body},()=>revise(ctx,campaignId,body,true)))
 });
}
