import {PERSISTENCE_CODES as C,persistenceFail,recordChecksum} from '../persistence/contract.js';
import {inGroup,recordedColumns} from './partyGroup.js';

const denied=()=>persistenceFail(C.ISOLATION,'Payment access is unavailable.');
const missing=()=>persistenceFail(C.NOT_FOUND,'The payment intent or CRM record was not found.');

export function paymentTestEnabled(provider){
 return provider?.mode==='test'&&typeof provider.simulate==='function'&&typeof provider.verify==='function';
}

export function createPaymentAccess({tenantPool,moduleService,auditService}){
 return async function access(auth,operation,run){
  const role=auth?.membership?.role,mode=operation==='read'?'read':'write';
  if(!auth?.tenantId||!auth.identityId||auth.tenant?.status!=='active'||auth.membership?.status!=='active'||
     !['owner','admin'].includes(role))denied();
  const {tenantId,identityId:actor}=auth;
  return tenantPool.withTransaction(tenantId,async db=>{
   await db.query('SELECT public.wimblo_crm_write_gate()');
   for(const namespace of ['membership','module']){
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('wimblo:' || $2::text || ':' || $1::text,0))",[tenantId,namespace]);
   }
   await auditService.assertActor(db,tenantId,actor,auth);
   // The database guards and service use the same instant, including when
   // a transaction straddles midnight UTC. A client clock is never trusted.
   const {rows:[current]}=await db.query(`/*payments:actor*/ SELECT public.wimblo_crm_customization_role($2::uuid) AS role,
    date_trunc('milliseconds',transaction_timestamp()) AS at
    FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key='payments'
    AND (state='enabled' OR ($3='read' AND state IN ('suspended','retiring'))) FOR SHARE`,[tenantId,actor,mode]);
   if(current?.role!==role)denied();
   if(!(await moduleService.authorize({tenantId,code:'core',action:'write'},db))?.allowed||
      !(await moduleService.authorize({tenantId,code:'payments',action:mode},db))?.allowed)denied();
   const at=new Date(current.at).toISOString();
   const audit=(transactionKey,action,targetType,targetId,details)=>auditService.recordInTransaction(db,{
    tenantId,actorIdentityId:actor,auditSession:auth,transactionKey,action,targetType,targetId,details
   });
   return run({db,tenantId,actor,role,at,audit});
  });
 };
}

export async function insertPayment(db,sql,args){
 if((await db.query(sql,args)).rowCount!==1)persistenceFail(C.UNAVAILABLE,'The payment record could not be saved.');
}

export async function paymentOnce(ctx,input,work){
 const {db,tenantId,actor,at}=ctx,{requestId}=input.body;
 const hash=recordChecksum(input);
 const {rows:[prior]}=await db.query(`/*payments:request*/ SELECT actor_identity_id,request_sha256,result
  FROM payment_requests WHERE tenant_id=$1 AND request_id=$2`,[tenantId,requestId]);
 if(prior){
  if(prior.actor_identity_id!==actor||prior.request_sha256!==hash)persistenceFail(C.CONFLICT,'That request ID was already used.');
  return {...prior.result,replayed:true};
 }
 const result={requestId,...await work(),replayed:false};
 await insertPayment(db,`/*payments:remember*/ INSERT INTO payment_requests
  (tenant_id,request_id,actor_identity_id,request_sha256,result,at) VALUES ($1,$2,$3,$4,$5::jsonb,$6::timestamptz)`,
 [tenantId,requestId,actor,hash,JSON.stringify(result),at]);
 return result;
}


const active=`(p.status='active' AND p.import_retired_at IS NULL AND
 ((p.party_type='person' AND person.is_deceased=false) OR (p.party_type='organization' AND org.party_id IS NOT NULL))) IS TRUE`;
const subtypes=`LEFT JOIN people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id
 LEFT JOIN organizations org ON org.tenant_id=p.tenant_id AND org.party_id=p.party_id`;

export async function requirePaymentParty({db,tenantId},partyId,version){
 const {rows:[row]}=await db.query(`/*payments:party*/ SELECT own.version,${active} AS active FROM parties own
  JOIN parties p ON p.tenant_id=own.tenant_id AND p.party_id=(public.wimblo_crm_party_group(own.party_id))[1]
  ${subtypes} WHERE own.tenant_id=$1 AND own.party_id=$2 FOR SHARE OF p,own`,[tenantId,partyId]);
 if(!row)missing();
 if(!row.active||row.version!==version)persistenceFail(C.CONFLICT,'Check the current CRM record before continuing.');
}

const display=`SELECT i.*,original.at AS created_at,p.display_name AS party_name,own.version AS current_party_version,${active} AS party_active,
 (p.status<>'merged' AND p.import_retired_at IS NULL) AS party_linkable,${recordedColumns('i')}
 FROM latest i JOIN payment_intents original
 ON original.tenant_id=i.tenant_id AND original.intent_id=i.intent_id AND original.version=1
 JOIN parties own ON own.tenant_id=i.tenant_id AND own.party_id=i.party_id
 JOIN parties p ON p.tenant_id=i.tenant_id AND p.party_id=(public.wimblo_crm_party_group(i.party_id))[1] ${subtypes}`;

export async function listPaymentIntents({db,tenantId},q,page){
 const {rows}=await db.query(`/*payments:list*/ WITH latest AS (
  SELECT DISTINCT ON (intent_id) * FROM payment_intents WHERE tenant_id=$1 ORDER BY intent_id,version DESC
 ) ${display} WHERE strpos(lower(p.display_name),lower($2::text))>0
 ORDER BY original.at DESC,i.intent_id DESC LIMIT 26 OFFSET $3`,[tenantId,q,(page-1)*25]);
 return rows;
}

export async function paymentIntent({db,tenantId},intentId){
 const {rows:[row]}=await db.query(`/*payments:intent*/ WITH latest AS (
  SELECT * FROM payment_intents WHERE tenant_id=$1 AND intent_id=$2 ORDER BY version DESC LIMIT 1
 ) ${display}`,[tenantId,intentId]);
 if(!row)missing();
 return row;
}

// PostgreSQL sums bigint inputs as numeric. Keep repeatedly disputed and
// released amounts in SQL until cancellation leaves only outstanding value.
export async function paymentBalances({db,tenantId},intent){
 const {rows:[row]}=await db.query(`/*payments:balances*/ SELECT count(*) AS event_count,
  COALESCE(SUM(amount_minor) FILTER (WHERE type='capture'),0) AS captured_minor,
  COALESCE(SUM(amount_minor) FILTER (WHERE type='refund'),0) AS refunded_minor,
  COALESCE(SUM(amount_minor) FILTER (WHERE type='loss'),0) AS lost_minor,
  COALESCE(SUM(CASE WHEN type='dispute' THEN amount_minor
                    WHEN type IN ('release','loss') THEN -amount_minor ELSE 0 END),0) AS disputed_minor
  FROM payment_events WHERE tenant_id=$1 AND intent_id=$2`,[tenantId,intent.intentId]);
 const capturedMinor=Number(row.captured_minor),refundedMinor=Number(row.refunded_minor);
 const disputedMinor=Number(row.disputed_minor),lostMinor=Number(row.lost_minor);
 const availableMinor=capturedMinor-refundedMinor-disputedMinor-lostMinor;
 const balances={capturedMinor,refundedMinor,disputedMinor,lostMinor,availableMinor};
 const simulated=intent.status==='simulated';
 if(Number(row.event_count)!==(simulated?intent.version-1:0)||capturedMinor!==(simulated?intent.amountMinor:0)||
    !Object.values(balances).every(value=>Number.isSafeInteger(value)&&value>=0)){
  persistenceFail(C.CONFLICT,'The payment intent history could not be reconciled.');
 }
 return balances;
}

export async function paymentEvents({db,tenantId},intentId,page){
 const {rows}=await db.query(`/*payments:events*/ SELECT event_id,type,amount_minor,currency,currency_scale,at
  FROM payment_events WHERE tenant_id=$1 AND intent_id=$2 ORDER BY intent_version DESC LIMIT 26 OFFSET $3`,[tenantId,intentId,(page-1)*25]);
 return rows;
}

export async function savePayment({db,tenantId,actor,at},intent,event){
 const {intentId,version,partyId,partyVersion,amountMinor,currency,currencyScale,status,requestId}=intent;
 await insertPayment(db,`/*payments:record*/ INSERT INTO payment_intents
  (tenant_id,intent_id,version,party_id,party_version,amount_minor,currency,currency_scale,status,actor_identity_id,request_id,at)
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
 [tenantId,intentId,version,partyId,partyVersion,amountMinor,currency,currencyScale,status,actor,requestId,at]);
 if(event)await insertPayment(db,`/*payments:event*/ INSERT INTO payment_events
  (tenant_id,event_id,intent_id,intent_version,type,amount_minor,currency,currency_scale,request_id,at)
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
 [tenantId,event.eventId,intentId,version,event.type,event.amountMinor,currency,currencyScale,requestId,event.at]);
}

export async function storedPaymentEvent(db,{tenantId,eventId}){
 const {rows:[event]}=await db.query(`/*payments:proof*/ SELECT e.* FROM payment_events e JOIN payment_intents i
  ON i.tenant_id=e.tenant_id AND i.intent_id=e.intent_id AND i.version=e.intent_version AND i.request_id=e.request_id
  AND i.currency=e.currency AND i.currency_scale=e.currency_scale
  WHERE e.tenant_id=$1 AND e.event_id=$2 AND i.status='simulated'
  AND ((e.type='capture' AND i.version=2 AND i.amount_minor=e.amount_minor) OR (e.type<>'capture' AND i.version>2))`,[tenantId,eventId]);
 return event;
}

// Mirror the payment trigger before invoking the test adapter. Before posting,
// an unmatch committed while this transaction waited on the gate can be visible
// now but still too late to authorize this adjustment's timestamp. After posting
// changes are open again, never dated before the posting or before a comparison
// with that posting that did not count them.
export async function paymentAdjustmentLocked({db,tenantId,at},intentId,currentVersion){
 const {rows}=await db.query(`/*payments:adjustment-lock*/ SELECT 1 FROM payment_postings p
  WHERE p.tenant_id=$1 AND p.intent_id=$2 AND p.intent_version<=$3 AND p.at>$4::timestamptz
  UNION ALL SELECT 1 FROM payment_postings p JOIN payment_source_events e
   ON e.tenant_id=p.tenant_id AND e.settlement_id=p.settlement_id
   WHERE p.tenant_id=$1 AND p.intent_id=$2 AND e.linked AND e.intent_version<=$3 AND e.at>$4::timestamptz
  UNION ALL SELECT 1 FROM payment_settlements m
  WHERE m.tenant_id=$1 AND m.intent_id=$2 AND m.action='match' AND m.intent_version<=$3
   AND NOT EXISTS(SELECT 1 FROM payment_postings p WHERE p.tenant_id=$1 AND p.intent_id=$2 AND p.intent_version<=$3)
   AND NOT EXISTS(SELECT 1 FROM payment_settlements u
    WHERE u.tenant_id=m.tenant_id AND u.settlement_id=m.settlement_id
     AND u.version=m.version+1 AND u.action='unmatch' AND u.at<=$4::timestamptz) LIMIT 1`,
 [tenantId,intentId,currentVersion,at]);
 return rows.length>0;
}

// What was refunded, lost or is still disputed since the posting.
export async function paymentAfterPosting({db,tenantId},intentId,intentVersion){
 const {rows:[row]}=await db.query(`/*payments:after-posting*/ SELECT
  COALESCE(SUM(amount_minor) FILTER (WHERE type='refund'),0) AS refunded_minor,
  COALESCE(SUM(amount_minor) FILTER (WHERE type='loss'),0) AS lost_minor,
  COALESCE(SUM(CASE WHEN type='dispute' THEN amount_minor
                    WHEN type IN ('release','loss') THEN -amount_minor ELSE 0 END),0) AS disputed_minor
  FROM payment_events WHERE tenant_id=$1 AND intent_id=$2 AND intent_version>$3`,[tenantId,intentId,intentVersion]);
 return {refundedMinor:Number(row.refunded_minor),lostMinor:Number(row.lost_minor),disputedMinor:Number(row.disputed_minor)};
}

export async function linkedSettlement({db,tenantId},intentId){
 // An unmatch clears the intent ID. Look for later *settlement* revisions
 // without filtering the later rows by intent.
 const {rows:[row]}=await db.query(`/*payments:linked*/ SELECT s.settlement_id,s.version,s.status FROM payment_settlements s
  WHERE s.tenant_id=$1 AND s.intent_id=$2 AND NOT EXISTS(
   SELECT 1 FROM payment_settlements n WHERE n.tenant_id=s.tenant_id AND n.settlement_id=s.settlement_id AND n.version>s.version)`,
 [tenantId,intentId]);
 return row?{settlementId:row.settlement_id,version:row.version,status:row.status}:null;
}

const withCreated=`SELECT s.*,original.at AS created_at FROM latest s
 JOIN payment_settlements original ON original.tenant_id=s.tenant_id AND original.settlement_id=s.settlement_id AND original.version=1`;

export async function settlementPage({db,tenantId},page){
 const {rows}=await db.query(`/*payments:settlements*/ WITH latest AS (
  SELECT DISTINCT ON (settlement_id) * FROM payment_settlements WHERE tenant_id=$1 ORDER BY settlement_id,version DESC
 ) ${withCreated} ORDER BY original.at DESC,s.settlement_id DESC LIMIT 26 OFFSET $2`,[tenantId,(page-1)*25]);
 return rows;
}

export async function currentSettlement({db,tenantId},settlementId){
 const {rows:[row]}=await db.query(`/*payments:settlement*/ WITH latest AS (
  SELECT * FROM payment_settlements WHERE tenant_id=$1 AND settlement_id=$2 ORDER BY version DESC LIMIT 1
 ) ${withCreated}`,[tenantId,settlementId]);
 if(!row)persistenceFail(C.NOT_FOUND,'The simulated settlement was not found.');
 return row;
}

export async function settlementHistory({db,tenantId},settlementId,page){
 const {rows}=await db.query(`/*payments:settlement-history*/ SELECT action,actor_identity_id,version,at,intent_id,intent_version
  FROM payment_settlements WHERE tenant_id=$1 AND settlement_id=$2 ORDER BY version DESC LIMIT 26 OFFSET $3`,
 [tenantId,settlementId,(page-1)*25]);
 return rows;
}

export async function saveSettlement({db,tenantId,actor,at},row,action,requestId){
 const {settlementId,version,status,intentId,intentVersion,currency,currencyScale,
  grossMinor,feeMinor,refundMinor,lossMinor,netMinor,postingId}=row;
 await insertPayment(db,`/*payments:save-settlement*/ INSERT INTO payment_settlements
  (tenant_id,settlement_id,version,action,status,intent_id,intent_version,currency,currency_scale,
   gross_minor,fee_minor,refund_minor,loss_minor,net_minor,posting_id,actor_identity_id,request_id,at)
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
 [tenantId,settlementId,version,action,status,intentId,intentVersion,currency,currencyScale,
  grossMinor,feeMinor,refundMinor,lossMinor,netMinor,postingId,actor,requestId,at]);
 if(action==='post')await insertPayment(db,`/*payments:posting*/ INSERT INTO payment_postings
  (tenant_id,posting_id,settlement_id,settlement_version,intent_id,intent_version,currency,currency_scale,net_minor,
   actor_identity_id,request_id,at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
 [tenantId,postingId,settlementId,version,intentId,intentVersion,currency,currencyScale,netMinor,actor,requestId,at]);
}

export async function currentPaymentSource({db,tenantId},settlementId){
 const {rows:[row]}=await db.query(`/*payments:source-link*/ SELECT version,kind,COALESCE(gift_id,enrollment_id) AS source_id,
  term_version,source_version,linked,at FROM payment_source_events
  WHERE tenant_id=$1 AND settlement_id=$2 ORDER BY version DESC LIMIT 1`,[tenantId,settlementId]);
 return row;
}

// Ownership is by source, independent of the reviewed revision. A correction
// or reassessment requires releasing the original link before reuse.
const ownedSource=`e.linked AND NOT EXISTS(SELECT 1 FROM payment_source_events n
 WHERE n.tenant_id=e.tenant_id AND n.settlement_id=e.settlement_id AND n.version>e.version)`;
export async function paymentSourceInUse({db,tenantId},{kind,sourceId,termVersion}){
 const {rows}=await db.query(`/*payments:source-in-use*/ SELECT 1 FROM payment_source_events e
  WHERE e.tenant_id=$1 AND e.kind=$2 AND COALESCE(e.gift_id,e.enrollment_id)=$3
   AND e.term_version IS NOT DISTINCT FROM $4::integer AND ${ownedSource} LIMIT 1`,
 [tenantId,kind,sourceId,termVersion]);
 return rows.length>0;
}

// Candidate listing, selected-source review and the database guard all ask
// wimblo_crm_payment_due what a record is owed. Do not project gift references,
// notes or payment data. $1 tenant, $2 payer, $3 currency, $4 scale, $5 held.
const due=(kind,id,part)=>`LATERAL (SELECT * FROM public.wimblo_crm_payment_due('${kind}',${id},${part}) OFFSET 0) due`;
const owes='due.linkable AND due.due_minor=$5::bigint AND due.currency=$3::text AND due.currency_scale=$4::integer';
// Start from the payer's records so the plan holds before statistics catch up.
const members='unnest((SELECT public.wimblo_crm_party_group($2::uuid))) AS member(party_id)';
const giftProjection=`g.gift_id AS source_id,NULL::integer AS term_version,g.version AS source_version,
  'Gift · '||to_char(g.gift_date,'YYYY-MM-DD') AS label,g.amount_cents AS amount_minor,g.currency,2 AS currency_scale`;
const duesProjection=`d.enrollment_id AS source_id,d.term_version,d.version AS source_version,
  'Membership dues · '||to_char(t.starts_on,'YYYY-MM-DD')||' to '||to_char(t.ends_on,'YYYY-MM-DD') AS label,
  d.amount_minor,d.currency,d.currency_scale`;
const facts={
 gift:{
  candidates:`SELECT ${giftProjection} FROM ${members}
   CROSS JOIN LATERAL (SELECT * FROM fundraising_gifts g WHERE g.tenant_id=$1 AND g.party_id=member.party_id
    AND g.status='posted' AND g.amount_cents=$5::bigint OFFSET 0) g
   CROSS JOIN ${due('gift','g.gift_id','NULL')}`,
  item:`SELECT ${giftProjection},(${owes} AND ${inGroup('g.party_id',2)}) IS TRUE AS eligible
   FROM fundraising_gifts g LEFT JOIN ${due('gift','g.gift_id','NULL')} ON true WHERE g.tenant_id=$1 AND g.gift_id=$6`,
  owned:"e.kind='gift' AND e.gift_id=g.gift_id",
  order:'g.gift_date DESC,g.gift_id'
 },
 dues:{
  candidates:`SELECT ${duesProjection} FROM ${members}
   CROSS JOIN LATERAL (SELECT * FROM membership_terms t WHERE t.tenant_id=$1 AND t.party_id=member.party_id
    AND t.action IN ('enroll','renew') OFFSET 0) t
   CROSS JOIN LATERAL (SELECT * FROM membership_dues d WHERE d.tenant_id=$1 AND d.enrollment_id=t.enrollment_id
    AND d.term_version=t.version ORDER BY d.version DESC LIMIT 1) d
   CROSS JOIN ${due('dues','d.enrollment_id','d.term_version::text')}`,
  item:`SELECT ${duesProjection},(${owes} AND ${inGroup('t.party_id',2)}) IS TRUE AS eligible
   FROM membership_dues d JOIN membership_terms t
    ON t.tenant_id=d.tenant_id AND t.enrollment_id=d.enrollment_id AND t.version=d.term_version
   LEFT JOIN ${due('dues','d.enrollment_id','d.term_version::text')} ON true
   WHERE d.tenant_id=$1 AND d.enrollment_id=$6 AND d.term_version=$7 ORDER BY d.version DESC LIMIT 1`,
  owned:"e.kind='dues' AND e.enrollment_id=d.enrollment_id AND e.term_version=d.term_version",
  order:'t.starts_on DESC,d.enrollment_id,d.term_version DESC'
 }
};
const sourceParams=(tenantId,payment)=>[tenantId,payment.partyId,payment.currency,payment.currencyScale,payment.heldMinor];

export async function paymentCandidates({db,tenantId},payment,kind,page){
 const f=facts[kind];
 const {rows}=await db.query(`/*payments:source-candidates*/ ${f.candidates}
  WHERE ${owes} AND NOT EXISTS(SELECT 1 FROM payment_source_events e
   WHERE e.tenant_id=$1 AND ${f.owned} AND ${ownedSource})
  ORDER BY ${f.order} LIMIT 26 OFFSET $6`,[...sourceParams(tenantId,payment),(page-1)*25]);
 return rows;
}

export async function paymentSourceFacts({db,tenantId},payment,{kind,sourceId,termVersion},lock=false){
 const args=[...sourceParams(tenantId,payment),sourceId];
 if(kind==='dues')args.push(termVersion);
 const {rows:[row]}=await db.query(`/*payments:source-item*/ ${facts[kind].item}${lock&&kind==='gift'?' FOR SHARE OF g':''}`,args);
 return row;
}

export async function savePaymentSource({db,tenantId,actor,at},settlementId,version,body,payment){
 const {kind,sourceId,termVersion,sourceVersion,linked,requestId}=body;
 await insertPayment(db,`/*payments:source-save*/ INSERT INTO payment_source_events
  (tenant_id,settlement_id,version,kind,gift_id,enrollment_id,term_version,source_version,linked,actor_identity_id,request_id,at,
   intent_version,held_minor)
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
 [tenantId,settlementId,version,kind,kind==='gift'?sourceId:null,kind==='dues'?sourceId:null,
  termVersion,sourceVersion,linked,actor,requestId,at,linked?payment.intentVersion:null,linked?payment.heldMinor:null]);
}
