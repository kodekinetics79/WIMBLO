import {randomUUID} from 'node:crypto';
import {refuse} from './fundraisingRules.js';
import {PERSISTENCE_CODES as codes,persistenceFail} from '../persistence/contract.js';

const missing=()=>persistenceFail(codes.NOT_FOUND,'Gift, party or recognition was not found.');
const conflict=message=>persistenceFail(codes.CONFLICT,message);
const maxEvents=100;
// The credited record may have been merged since. `person` is who it is now; the row itself never changes.
const fields=`e.recognition_id,e.party_id,e.kind,e.created_at,person.party_id AS person_id,person.display_name,person.status AS party_status,person.import_retired_at,
 CASE WHEN credited.status='merged' THEN credited.display_name END AS recorded_name,
 g.status AS gift_status,g.gift_type,g.party_id AS donor_id,(public.wimblo_crm_party_group(g.party_id))[1] AS donor_person_id,w.created_at AS withdrawn_at,w.reason,
 EXISTS(SELECT 1 FROM fundraising_recognition_events d WHERE d.tenant_id=e.tenant_id AND d.gift_id=e.gift_id AND d.action='grant'
  AND d.kind=e.kind AND d.recognition_id<>e.recognition_id AND d.party_id=ANY(public.wimblo_crm_party_group(person.party_id))
  AND NOT EXISTS(SELECT 1 FROM fundraising_recognition_events gone WHERE gone.tenant_id=d.tenant_id AND gone.gift_id=d.gift_id
   AND gone.recognition_id=d.recognition_id AND gone.action='withdraw')
  AND (d.party_id<>person.party_id,d.created_at,d.recognition_id)<(e.party_id<>person.party_id,e.created_at,e.recognition_id)) AS counted_elsewhere`;
const people=`LEFT JOIN parties credited ON credited.tenant_id=e.tenant_id AND credited.party_id=e.party_id
 LEFT JOIN parties person ON person.tenant_id=credited.tenant_id AND person.party_id=CASE WHEN credited.status='merged'
  THEN (public.wimblo_crm_party_group(credited.party_id))[1] ELSE credited.party_id END`;
const withdrawal=`LEFT JOIN fundraising_recognition_events w ON w.tenant_id=e.tenant_id
 AND w.gift_id=e.gift_id AND w.recognition_id=e.recognition_id AND w.action='withdraw'`;

function eligible(row){
 return row.gift_status==='posted'&&row.gift_type!=='fee_payment'&&row.party_status==='active'&&!row.import_retired_at&&
  (row.kind!=='soft_credit'||(row.person_id??row.party_id)!==(row.donor_person_id??row.donor_id));
}
// Two records of one person may each hold the same credit on a gift. Both rows stay; one counts.
function entry(row){
 const counts=eligible(row),repeated=!row.withdrawn_at&&counts&&row.counted_elsewhere===true;
 return {recognitionId:row.recognition_id,partyId:row.person_id??row.party_id,displayName:row.display_name,kind:row.kind,
  status:row.withdrawn_at?'withdrawn':counts&&!repeated?'active':'ineligible',
  createdAt:new Date(row.created_at).toISOString(),withdrawnAt:row.withdrawn_at?new Date(row.withdrawn_at).toISOString():null,
  reason:row.reason,...(row.recorded_name?{recordedName:row.recorded_name}:{}),...(repeated?{countedElsewhere:true}:{})};
}

export async function readRecognition(db,{tenantId,giftId}){
 const {rows}=await db.query(`/*recognition:read*/ SELECT g.version AS gift_version,
  max(greatest(e.revision,w.revision,0)) OVER () AS revision,${fields}
  FROM fundraising_gifts g
  LEFT JOIN fundraising_recognition_events e ON e.tenant_id=g.tenant_id AND e.gift_id=g.gift_id AND e.action='grant'
  ${people}
  ${withdrawal}
  WHERE g.tenant_id=$1 AND g.gift_id=$2 ORDER BY e.revision DESC LIMIT 101`,[tenantId,giftId]);
 if(!rows.length)missing();
 return {giftId,giftVersion:rows[0].gift_version,revision:rows[0].revision,entries:rows.filter(r=>r.recognition_id).map(entry)};
}

export async function listRecognition(db,{tenantId,partyId,limit=10,offset=0}){
 // Preserve a row for an existing party even when the requested page is empty.
 const {rows}=await db.query(`/*recognition:list*/ SELECT (public.wimblo_crm_party_group(p.party_id))[1] AS requested_person_id,g.gift_id,g.gift_date::text AS gift_date,g.external_ref,${fields}
  FROM parties p LEFT JOIN LATERAL (
   SELECT tenant_id,gift_id,recognition_id,party_id,kind,created_at FROM fundraising_recognition_events x
   WHERE x.tenant_id=p.tenant_id AND x.party_id=ANY(public.wimblo_crm_party_group(p.party_id)) AND x.action='grant'
   ORDER BY x.created_at DESC,x.recognition_id DESC LIMIT $3 OFFSET $4
  ) e ON true
  LEFT JOIN fundraising_gifts g ON g.tenant_id=e.tenant_id AND g.gift_id=e.gift_id
  ${people}
  ${withdrawal}
  WHERE p.tenant_id=$1 AND p.party_id=$2 ORDER BY e.created_at DESC,e.recognition_id DESC`,[tenantId,partyId,limit+1,offset]);
 if(!rows.length)missing();
 const entries=rows.filter(r=>r.recognition_id).slice(0,limit).map(r=>({
  ...entry(r),giftId:r.gift_id,giftDate:r.gift_date,externalRef:r.external_ref
 }));
 const person=rows[0].requested_person_id;
 return {partyId,...(person&&person!==partyId?{personPartyId:person}:{}),entries,hasMore:rows.length>limit};
}

function replay(row,giftId,identityId,input){
 const sameDetails=input.action==='grant'
  ?row.party_id===input.partyId&&row.kind===input.kind
  :row.recognition_id===input.recognitionId&&row.reason===input.reason;
 if(!sameDetails||row.actor_identity_id!==identityId||row.gift_id!==giftId||row.action!==input.action||
    row.expected_gift_version!==input.expectedGiftVersion||row.revision!==input.expectedRevision+1){
  conflict('Recognition request ID was already used.');
 }
 return {requestId:input.requestId,recognitionId:row.recognition_id,revision:row.revision,replayed:true};
}

// The route holds the tenant recognition lock for the entire transaction.
export async function writeRecognition(db,{tenantId,giftId,identityId,input,stamp}){
 const {requestId,action,expectedGiftVersion,expectedRevision}=input;
 const {rows:[prior]}=await db.query(`/*recognition:request*/ SELECT gift_id,recognition_id,actor_identity_id,
  revision,action,expected_gift_version,party_id,kind,reason FROM fundraising_recognition_events
  WHERE tenant_id=$1 AND request_id=$2`,[tenantId,requestId]);
 if(prior)return replay(prior,giftId,identityId,input);

 const {rows:[gift]}=await db.query(`/*recognition:gift*/ SELECT party_id,public.wimblo_crm_party_group(party_id) AS donor_ids,status,gift_type,version
  FROM fundraising_gifts WHERE tenant_id=$1 AND gift_id=$2 FOR UPDATE`,[tenantId,giftId]);
 if(!gift)missing();
 const {rows:history}=await db.query(`/*recognition:history*/ SELECT recognition_id,action,party_id,kind,revision
  FROM fundraising_recognition_events WHERE tenant_id=$1 AND gift_id=$2 ORDER BY revision DESC LIMIT 101`,[tenantId,giftId]);
 if(gift.version!==expectedGiftVersion||(history[0]?.revision??0)!==expectedRevision){
  conflict('The gift or its recognition changed. Refresh and try again.');
 }
 const revision=expectedRevision+1;
 const withdrawn=new Set(history.filter(e=>e.action==='withdraw').map(e=>e.recognition_id));
 const grants=history.filter(e=>e.action==='grant');
 const grant=action==='grant';
 const original=grant?null:grants.find(e=>e.recognition_id===input.recognitionId);
 if(!grant&&!original)missing();
 if(!grant&&withdrawn.has(original.recognition_id))refuse('This recognition was already withdrawn.');
 const recognitionId=grant?randomUUID():original.recognition_id;
 const partyId=grant?input.partyId:original.party_id;
 const kind=grant?input.kind:original.kind;
 const {rows:[party]}=await db.query(`/*recognition:party*/ SELECT status,import_retired_at,public.wimblo_crm_party_group(party_id) AS member_ids FROM parties
  WHERE tenant_id=$1 AND party_id=$2 FOR SHARE`,[tenantId,partyId]);
 if(!party)missing();
 if(grant){
  if(party.status==='merged')refuse('This record was merged. Credit the surviving record.');
  const ownGift=kind==='soft_credit'&&(gift.donor_ids??[gift.party_id]).includes(partyId);
  if(ownGift||!eligible({gift_status:gift.status,gift_type:gift.gift_type,party_status:party.status,
   import_retired_at:party.import_retired_at})){
   refuse('This gift and party are not eligible for that recognition.');
  }
  const open=grants.filter(e=>!withdrawn.has(e.recognition_id));
  if(open.some(e=>(party.member_ids??[partyId]).includes(e.party_id)&&e.kind===kind))refuse('That recognition already exists.');
  // Reserve one withdrawal per unwithdrawn grant, including ineligible entries.
  if(revision+open.length+1>maxEvents)refuse('This gift has reached its recognition limit.');
 }

 const saved=await db.query(`/*recognition:insert*/ INSERT INTO fundraising_recognition_events
  (tenant_id,gift_id,revision,recognition_id,request_id,actor_identity_id,action,party_id,kind,reason,expected_gift_version,created_at)
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::timestamptz)`,
 [tenantId,giftId,revision,recognitionId,requestId,identityId,action,partyId,kind,grant?null:input.reason,expectedGiftVersion,stamp]);
 if(saved.rowCount!==1)conflict('Recognition could not be saved.');
 // The fundraising event trigger mirrors the action into sensitive audit.
 await db.query("/*recognition:audit*/ SELECT set_config('wimblo.audit_transaction_key',$1,true)",[requestId]);
 const event=await db.query(`/*recognition:event*/ INSERT INTO fundraising_events
  (tenant_id,event_id,target_type,target_id,action,actor_identity_id,details,at)
  VALUES ($1,$2,'gift',$3,$4,$5,$6::jsonb,$7::timestamptz)`,
 [tenantId,randomUUID(),giftId,grant?'gift.recognition_granted':'gift.recognition_withdrawn',identityId,
  JSON.stringify({recognitionId,kind}),stamp]);
 if(event.rowCount!==1)conflict('Recognition history could not be saved.');
 return {requestId,recognitionId,revision,replayed:false};
}
