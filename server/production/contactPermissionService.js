// May we email, phone or write? One answer per contact point, kept in the marketing history, and a hold on the whole
// person that covers every merged record. Core owns it, so it works without the Marketing module.
import {HELD_REFUSAL} from './marketingService.js';
import {PERSISTENCE_CODES as C,persistenceFail,recordChecksum} from '../persistence/contract.js';
import {createMarketingAccess,marketingOnce,recordMarketingDecision} from './marketingRepository.js';
import {requireUnmerged,resolveParty} from './partyGroup.js';

const stale=()=>persistenceFail(C.CONFLICT,'Someone changed this. Reload and check the new answer.');
const missing=()=>persistenceFail(C.NOT_FOUND,'The requested contact record was not found.');
const iso=value=>value?new Date(value).toISOString():null;

// One row per contact with its latest answer. `earlier_at` is migration 85's rule, one contact type at a time: a yes
// on the current record does not stand when an earlier record of the same person said no at or after it.
const contactSql=`SELECT c.contact_id,c.party_id,c.type,c.display_value,c.is_primary,c.version AS contact_version,
 (c.status='active' AND c.import_retired_at IS NULL) AS contact_active,p.version AS party_version,p.status='merged' AS retained,
 d.version,d.consent,d.suppressed,d.contact_version AS decision_contact_version,d.party_id AS decision_party_id,d.at,
 CASE WHEN d.consent='granted' AND p.status<>'merged' THEN (
  SELECT max(w.at) FROM contact_points other
  JOIN LATERAL (SELECT e.action,e.at FROM marketing_contact_events e WHERE e.tenant_id=other.tenant_id
    AND e.contact_id=other.contact_id AND e.action IN ('grant','withdraw','suppress') ORDER BY e.version DESC LIMIT 1) w ON true
  WHERE other.tenant_id=c.tenant_id AND other.type=c.type AND other.party_id<>c.party_id
   AND other.party_id=ANY(public.wimblo_crm_party_group(c.party_id)) AND w.action<>'grant' AND w.at>=d.at
 ) END AS earlier_at
 FROM contact_points c JOIN parties p ON p.tenant_id=c.tenant_id AND p.party_id=c.party_id
 LEFT JOIN LATERAL (SELECT version,consent,suppressed,contact_version,party_id,at FROM marketing_contact_events
   WHERE tenant_id=c.tenant_id AND contact_id=c.contact_id ORDER BY version DESC LIMIT 1) d ON true
 WHERE c.tenant_id=$1 AND c.type IN ('email','phone','address')`;

// Whether the person as a whole can be contacted at all, read from their current record.
async function personActive({db,tenantId},survivorId){
 const {rows:[row]}=await db.query(`/*permission:person*/ SELECT (p.status='active' AND p.import_retired_at IS NULL
   AND coalesce(person.is_deceased,false)=false) AS active FROM parties p
  LEFT JOIN people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id
  WHERE p.tenant_id=$1 AND p.party_id=$2`,[tenantId,survivorId]);
 return row?.active===true;
}

export async function holdState({db,tenantId},ids){
 const {rows}=await db.query(`/*permission:holds*/ SELECT DISTINCT ON (party_id) party_id,version,held,reason,actor_identity_id,at
  FROM party_contact_holds WHERE tenant_id=$1 AND party_id=ANY($2::uuid[]) ORDER BY party_id,version DESC`,[tenantId,ids]);
 const held=rows.filter(row=>row.held).sort((a,b)=>b.at-a.at);
 // The version a change must name: it moves whenever any record of the person gains a row.
 return {rows,held,version:rows.reduce((sum,row)=>sum+row.version,0)};
}

// The first reason that applies wins: hold, inactive or deceased, suppressed, said no, no answer, then yes.
function answer(row,{held,active}){
 const current=row.decision_contact_version===row.contact_version&&row.decision_party_id===row.party_id;
 if(held)return ['held',null];
 if(!active||!row.contact_active)return ['inactive',null];
 if(row.suppressed)return ['suppressed',row.at];
 if(row.consent==='withdrawn')return [row.retained?'withdrawn_earlier':'withdrawn',row.at];
 // A yes given to a record that was merged away does not carry over.
 if(!row.consent||row.retained)return ['unknown',null];
 if(row.earlier_at)return ['withdrawn_earlier',row.earlier_at];
 return current?['allowed',row.at]:['changed',row.at];
}

// A yes recorded for the value as it is now.
const saidYes=row=>row.consent==='granted'&&row.decision_contact_version===row.contact_version;
const refuse=message=>persistenceFail(C.CONFLICT,message,{refusal:message});

export function createContactPermissionService(options){
 const {controlRepository}=options;
 const access=createMarketingAccess({...options,module:'core',staffMay:body=>body?.action==='withdraw'||body?.held===true});

 async function view(ctx,partyId){
  const {db,tenantId}=ctx,party=await resolveParty(db,tenantId,partyId);
  if(!party)missing();
  const hold=await holdState(ctx,party.ids),active=await personActive(ctx,party.survivorId);
  const {rows}=await db.query(`/*permission:contacts*/ ${contactSql} AND c.party_id=ANY($2::uuid[])
   AND (c.import_retired_at IS NULL OR d.version IS NOT NULL)
   ORDER BY c.type,c.is_primary DESC,lower(c.display_value),c.contact_id`,[tenantId,party.ids]);
  const held=hold.held.length>0;
  const contacts=rows.map(row=>{
   const [state,at]=answer(row,{held,active});
   // A second yes is never recorded over a yes, so an earlier record's no needs a no here first.
   const grantable=!held&&active&&row.contact_active&&!row.retained&&!row.suppressed&&(row.type!=='email'||row.is_primary);
   return {contactId:row.contact_id,partyId:row.party_id,type:row.type,value:row.display_value,primary:row.is_primary,
    contactVersion:row.contact_version,partyVersion:row.party_version,version:row.version??0,state,at:iso(at),
    canAllow:grantable&&!saidYes(row),...(grantable&&saidYes(row)&&row.earlier_at?{noThenYes:true}:{}),
    canRefuse:row.consent!=='withdrawn'};
  });
  const {rows:history}=await db.query(`/*permission:history*/ SELECT * FROM (
    SELECT e.at,e.action,e.contact_id,c.display_value AS value,e.reason,e.actor_identity_id
     FROM marketing_contact_events e JOIN contact_points c ON c.tenant_id=e.tenant_id AND c.contact_id=e.contact_id
     WHERE e.tenant_id=$1 AND e.party_id=ANY($2::uuid[])
    UNION ALL (SELECT DISTINCT ON (request_id) at,CASE WHEN held THEN 'hold' ELSE 'hold_removed' END,NULL::uuid,NULL::text,reason,actor_identity_id
     FROM party_contact_holds WHERE tenant_id=$1 AND party_id=ANY($2::uuid[]) ORDER BY request_id,at)
   ) recorded ORDER BY at DESC,contact_id LIMIT 25`,[tenantId,party.ids]);
  return {partyId,...(party.merged&&partyId!==party.survivorId?{survivorPartyId:party.survivorId}:{}),hold,contacts,history};
 }

 async function read({auth,partyId}){
  const result=await access(auth,false,ctx=>view(ctx,partyId));
  // Names live with the sign-in records, which the tenant role cannot read.
  const members=await controlRepository.listAssignmentMembers(auth.tenantId);
  const names=new Map(members.map(member=>[member.identityId,member.displayName]));
  const by=id=>names.get(id)??'A former member';
  const latest=result.hold.held[0];
  return {...result,
   hold:{held:Boolean(latest),version:result.hold.version,...(latest?{reason:latest.reason,setBy:by(latest.actor_identity_id),at:iso(latest.at)}:{})},
   history:result.history.map(row=>({at:iso(row.at),action:row.action,...(row.contact_id?{contactId:row.contact_id,value:row.value}:{}),reason:row.reason,by:by(row.actor_identity_id)}))};
 }

 function decide({auth,contactId,body}){
  return access(auth,true,ctx=>marketingOnce(ctx,{operation:'contact-permission',contactId,body},async()=>{
   const {db,tenantId}=ctx;
   const {rows:[row]}=await db.query(`/*permission:contact*/ ${contactSql} AND c.contact_id=$2 FOR UPDATE OF c,p`,[tenantId,contactId]);
   if(!row)missing();
   const version=row.version??0;
   if(version!==body.expectedVersion||row.contact_version!==body.contactVersion||row.party_version!==body.partyVersion)stale();
   if(body.action==='grant'){
    await requireUnmerged(db,tenantId,row.party_id);
    const party=await resolveParty(db,tenantId,row.party_id);
    const hold=await holdState(ctx,party.ids);
    if(hold.held.length)refuse(HELD_REFUSAL);
    if(!row.contact_active||!await personActive(ctx,party.survivorId))refuse('This record is inactive, so a yes cannot be recorded.');
    if(row.suppressed)refuse('This address is blocked in Marketing.');
    if(row.type==='email'&&!row.is_primary)refuse('Only the primary email address can be agreed.');
    if(saidYes(row)){
     if(row.earlier_at)refuse('Record that they said no first, then record the yes.');
     stale();
    }
   }else if(row.consent==='withdrawn')stale();
   await recordMarketingDecision(ctx,{contactId,partyId:row.party_id,contactVersion:row.contact_version,partyVersion:row.party_version},body,version+1);
   await ctx.audit(body.requestId,body.action==='grant'?'contact.permission_granted':'contact.permission_withdrawn','contact',contactId,
    {version:version+1,contactVersion:row.contact_version,type:row.type});
   return {contactId,version:version+1,action:body.action};
  }),body);
 }

 function setHold({auth,partyId,body}){
  return access(auth,true,async ctx=>{
   const {db,tenantId,actor}=ctx,{requestId,expectedVersion,held,reason}=body;
   const hash=recordChecksum({operation:'contact-hold',partyId,body});
   const answered=(rows,replayed)=>({requestId,partyId,held,version:expectedVersion+rows,replayed});
   const {rows:prior}=await db.query(`/*permission:request*/ SELECT actor_identity_id,request_sha256 FROM party_contact_holds
    WHERE tenant_id=$1 AND request_id=$2`,[tenantId,requestId]);
   if(prior.length){
    if(prior[0].actor_identity_id!==actor||prior[0].request_sha256!==hash)persistenceFail(C.CONFLICT,'The request was already used.');
    return answered(prior.length,true);
   }
   const party=await resolveParty(db,tenantId,partyId);
   if(!party)missing();
   await requireUnmerged(db,tenantId,partyId);
   const hold=await holdState(ctx,party.ids);
   if(hold.version!==expectedVersion||held===hold.held.length>0)stale();
   // A new hold goes on the current record. Removing it answers every record of the person that still holds.
   const own=hold.rows.find(row=>row.party_id===partyId);
   const targets=held?[{party_id:partyId,version:own?.version??0}]:hold.held;
   for(const target of targets)await db.query(`/*permission:hold*/ INSERT INTO party_contact_holds
     (tenant_id,party_id,version,held,reason,actor_identity_id,request_id,request_sha256) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [tenantId,target.party_id,target.version+1,held,reason,actor,requestId,hash]);
   await ctx.audit(requestId,held?'contact.hold_set':'contact.hold_removed','party',partyId,{version:expectedVersion+targets.length,records:targets.length});
   return answered(targets.length,false);
  },body);
 }

 return Object.freeze({read,decide,setHold});
}
