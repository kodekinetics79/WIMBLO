import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {canonicalJson,PERSISTENCE_CODES as C,persistenceFail,sha256} from '../persistence/contract.js';
import {createMarketingAccess,marketingOnce} from './marketingRepository.js';
import {reviewMarketingAudience} from './marketingDefinitions.js';
import {disabledMarketingProvider} from './providers/marketingProvider.js';
import {NO_EMAIL_PROVIDER} from '../../shared/providerNotices.js';

const invalid=()=>persistenceFail(C.ISOLATION,'Unrecognized simulation evidence.');
const conflict=()=>persistenceFail(C.CONFLICT,'This campaign cannot run a simulation. Review the current approval and eligibility.');
const iso=value=>new Date(value).toISOString();
const id=z.string().uuid();
const count=z.number().int().positive().max(2147483647);
const eventShape=z.object({
 tenantId:id,campaignId:id,version:count,runId:id,simulatedCount:count,eventId:id,
 kind:z.literal('simulation_completed'),at:z.iso.datetime({precision:3})
}).strict();

function verified(provider,envelope){
 if(provider.mode!=='test_only'||!envelope||typeof envelope.payload!=='string'||typeof envelope.signature!=='string'||
    Object.keys(envelope).length!==2)invalid();
 let proof;
 try{proof=provider.verify(envelope);}catch{invalid();}
 const parsed=eventShape.safeParse(proof);
 if(!parsed.success||canonicalJson(parsed.data)!==envelope.payload)invalid();
 return {event:parsed.data,digest:sha256(envelope.payload)};
}

async function campaign({db,tenantId},campaignId,version){
 const {rows:[row]}=await db.query(`/*marketing:run-campaign*/ SELECT c.campaign_id,c.version,c.status,c.audience_id,c.audience_version,
  c.source_digest,c.recipient_count,
  NOT EXISTS(SELECT 1 FROM marketing_campaigns n WHERE n.tenant_id=c.tenant_id AND n.campaign_id=c.campaign_id AND n.version>c.version) AS is_current,
  (c.audience_version=(SELECT max(a.version) FROM marketing_audiences a
    WHERE a.tenant_id=c.tenant_id AND a.audience_id=c.audience_id)
   AND c.template_version=(SELECT max(t.version) FROM marketing_templates t
    WHERE t.tenant_id=c.tenant_id AND t.template_id=c.template_id)
   AND EXISTS(SELECT 1 FROM marketing_templates t WHERE t.tenant_id=c.tenant_id AND t.template_id=c.template_id
    AND t.version=c.template_version AND t.status='approved')) AS sources_current,
  (SELECT count(*) FROM marketing_recipients r WHERE r.tenant_id=c.tenant_id AND r.campaign_id=c.campaign_id
    AND r.campaign_version=c.version) AS frozen_count
  FROM marketing_campaigns c WHERE c.tenant_id=$1 AND c.campaign_id=$2 AND c.version=$3`,[tenantId,campaignId,version]);
 if(!row)persistenceFail(C.NOT_FOUND,'The requested campaign revision was not found.');
 if(row.status!=='approved')conflict();
 return row;
}

function matches(row,fact,position){
 return row.position===position&&row.party_id===fact.partyId&&row.party_name===fact.partyName&&
  row.party_version===fact.partyVersion&&row.contact_id===fact.contactId&&row.email===fact.email&&
  row.contact_version===fact.contactVersion&&row.consent_version===fact.consentVersion&&row.profile_version===fact.profileVersion;
}

// Use the same live cursor as approval. Compare every retained fact, including
// profile versions when filters apply, without passing any of them to the adapter.
async function eligible(ctx,row){
 if(!row.is_current||!row.sources_current||row.recipient_count<1||Number(row.frozen_count)!==row.recipient_count)return false;
 let reviewed=0,exact=true;
 const live=await reviewMarketingAudience(ctx,{
  audienceId:row.audience_id,version:row.audience_version,
  async onBatch(batch){
   const {rows}=await ctx.db.query(`/*marketing:run-facts*/ SELECT position,party_id,party_name,party_version,contact_id,
    email,contact_version,consent_version,profile_version FROM marketing_recipients
    WHERE tenant_id=$1 AND campaign_id=$2 AND campaign_version=$3 AND position>$4 AND position<=$5 ORDER BY position`,
   [ctx.tenantId,row.campaign_id,row.version,reviewed,reviewed+batch.length]);
   if(rows.length!==batch.length||!rows.every((r,i)=>matches(r,batch[i],reviewed+i+1)))exact=false;
   reviewed+=batch.length;
  }
 });
 return exact&&reviewed===row.recipient_count&&live.eligibleCount===reviewed&&live.sourceDigest===row.source_digest;
}

const evidence=`SELECT r.tenant_id,r.run_id,r.campaign_id,r.campaign_version,r.simulated_count,r.at AS run_at,
 e.event_id,e.kind,e.at AS event_at,e.payload_sha256
 FROM marketing_test_runs r JOIN marketing_test_events e ON e.tenant_id=r.tenant_id AND e.run_id=r.run_id
 WHERE r.tenant_id=$1 AND r.campaign_id=$2 AND r.campaign_version=$3`;

async function prior({db,tenantId},campaignId,version){
 const {rows:[row]}=await db.query(`/*marketing:run*/ ${evidence}`,[tenantId,campaignId,version]);
 return row?{runId:row.run_id,version:row.campaign_version,simulatedCount:row.simulated_count,at:iso(row.run_at),
  events:[{eventId:row.event_id,kind:row.kind,at:iso(row.event_at)}]}:null;
}

async function record(ctx,input,body,proof){
 const {db,tenantId,actor,at}=ctx;
 const {requestId,sourceDigest}=body;
 const {event,digest}=proof;
 const {campaignId,version,runId,simulatedCount}=input;
 if(event.tenantId!==tenantId||event.campaignId!==campaignId||event.version!==version||
    event.runId!==runId||event.simulatedCount!==simulatedCount)invalid();
 const saved=await db.query(`/*marketing:save-run*/ INSERT INTO marketing_test_runs
  (tenant_id,run_id,campaign_id,campaign_version,simulated_count,source_digest,actor_identity_id,request_id,at)
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz)`,[tenantId,runId,campaignId,version,simulatedCount,sourceDigest,actor,requestId,at]);
 if(saved.rowCount!==1)conflict();
 const logged=await db.query(`/*marketing:save-event*/ INSERT INTO marketing_test_events
  (tenant_id,event_id,run_id,kind,payload_sha256,at) VALUES ($1,$2,$3,$4,$5,$6::timestamptz)`,
 [tenantId,event.eventId,runId,event.kind,digest,event.at]);
 if(logged.rowCount!==1)conflict();
 const details={version,runId,simulatedCount,sent:0};
 await ctx.audit(requestId,'marketing.test_run_recorded','marketing_campaign',campaignId,details);
 return {campaignId,...details};
}

export function createMarketingRunService({provider=disabledMarketingProvider,...options}){
 const access=createMarketingAccess(options);
 const mode=provider?.mode==='test_only'&&typeof provider.simulate==='function'&&typeof provider.verify==='function'?'test_only':'disabled';

 function status({auth,campaignId,version}){
  return access(auth,false,async ctx=>{
   const row=await campaign(ctx,campaignId,version);
   return {mode,sent:0,current:row.is_current,eligible:await eligible(ctx,row),run:await prior(ctx,campaignId,version)};
  });
 }

 function simulate({auth,campaignId,body}){
  return access(auth,true,ctx=>marketingOnce(ctx,{operation:'marketing-test-run',campaignId,body},async()=>{
   const {expectedVersion:version,sourceDigest}=body;
   const row=await campaign(ctx,campaignId,version);
   if(mode!=='test_only')persistenceFail(C.CONFLICT,NO_EMAIL_PROVIDER,{refusal:NO_EMAIL_PROVIDER});
   if(row.source_digest!==sourceDigest||await prior(ctx,campaignId,version)||!await eligible(ctx,row))conflict();
   const input=Object.freeze({tenantId:ctx.tenantId,campaignId,version,runId:randomUUID(),simulatedCount:row.recipient_count});
   const proof=verified(provider,provider.simulate(input));
   return record(ctx,input,body,proof);
  }));
 }

 // In-process adapter replay only. Scope comes exclusively from verified
 // bytes. No new event, receipt, consent change or job can be created here.
 async function ingest(envelope){
  if(mode!=='test_only')invalid();
  const {event,digest}=verified(provider,envelope);
  const {tenantId,campaignId,version,runId,eventId}=event;
  return options.tenantPool.withTransaction(tenantId,async db=>{
   const {rows:[stored]}=await db.query(`/*marketing:proof*/ ${evidence} AND r.run_id=$4 AND e.event_id=$5`,
   [tenantId,campaignId,version,runId,eventId]);
   if(!stored||stored.tenant_id!==tenantId||stored.campaign_id!==campaignId||stored.campaign_version!==version||
      stored.run_id!==runId||stored.event_id!==eventId||stored.kind!==event.kind||stored.simulated_count!==event.simulatedCount||
      iso(stored.event_at)!==event.at||stored.payload_sha256!==digest)invalid();
   return {eventId,runId,replayed:true};
  });
 }

 return Object.freeze({status,simulate,ingest});
}
