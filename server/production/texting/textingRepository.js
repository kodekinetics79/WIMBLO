// The SQL for texting. Every function runs inside the caller's tenant transaction.
import {PERSISTENCE_CODES as C,persistenceFail} from '../../persistence/contract.js';
import {toE164} from '../../../shared/sms.js';

export const refuse=message=>persistenceFail(C.CONFLICT,message,{refusal:message});
export const missing=()=>persistenceFail(C.NOT_FOUND,'The requested record was not found.');
export const iso=value=>value?new Date(value).toISOString():null;

export const DEFAULT_SETTINGS=Object.freeze({enabled:false,account_sid:null,token_cipher:null,from_number:null,messaging_service_sid:null,
 country_code:'1',quiet_start:1260,quiet_end:540,daily_limit:200,price_micros:8300,help_reply:null,version:0});
export async function settingsOf({db,tenantId}){
 const {rows:[row]}=await db.query('/*sms:settings*/ SELECT * FROM sms_settings WHERE tenant_id=$1',[tenantId]);
 return row??DEFAULT_SETTINGS;
}
export async function timeZoneOf({db,tenantId}){
 const {rows:[row]}=await db.query("/*sms:zone*/ SELECT config->>'displayTimezone' AS zone FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key='core'",[tenantId]);
 return row?.zone||null;
}
export async function attemptedSince({db,tenantId},at){
 const {rows:[row]}=await db.query(`/*sms:used*/ SELECT count(*)::int AS total FROM sms_messages WHERE tenant_id=$1
  AND attempted_at>$2::timestamptz-interval '24 hours' AND status NOT IN ('queued','skipped','not_sent')`,[tenantId,at]);
 return row.total;
}
export async function blockReason({db},phone,partyId,contactId){
 const {rows:[row]}=await db.query('/*sms:block*/ SELECT public.wimblo_crm_sms_block($1,$2::uuid,$3::uuid) AS reason',[phone,partyId,contactId]);
 return row.reason;
}
// True after the person's own STOP, or the provider's opt-out, until they send START. The database holds the same rule.
export async function stoppedByThem({db,tenantId},phone){
 const {rows:[row]}=await db.query(`/*sms:stopped*/ SELECT EXISTS(SELECT 1 FROM sms_consent_events w
   WHERE w.tenant_id=$1 AND w.phone=$2 AND w.action='withdraw' AND w.source<>'staff'
    AND NOT EXISTS(SELECT 1 FROM sms_consent_events s WHERE s.tenant_id=$1 AND s.phone=$2 AND s.action='grant' AND s.source='keyword' AND s.version>w.version)) AS stopped`,
 [tenantId,phone]);
 return row.stopped===true;
}
export const BLOCKED={moved:'This number is no longer on that person\'s record. Open the record to text them.',held:'Contact with this person is on hold.',inactive:'This person or number is not active.',
 withdrawn:'This number has asked not to be texted.',unknown:'Record that this person agreed to be texted first.'};

export async function recordConsent({db,tenantId},{phone,action,source,reason,partyId=null,contactId=null,actor=null,at}){
 await db.query(`/*sms:consent*/ INSERT INTO sms_consent_events(tenant_id,phone,version,action,source,reason,party_id,contact_id,actor_identity_id,at)
  VALUES($1,$2,(SELECT coalesce(max(version),0)+1 FROM sms_consent_events WHERE tenant_id=$1 AND phone=$2),$3,$4,$5,$6,$7,$8,$9::timestamptz)`,
 [tenantId,phone,action,source,reason,partyId,contactId,actor,at]);
}

// The contacts that hold this number, however it was typed. Retired numbers and merged-away records keep their digits.
export async function contactsWithNumber({db,tenantId},phone,countryCode){
 const digits=phone.slice(1),national=digits.startsWith(countryCode)?digits.slice(countryCode.length):digits;
 const {rows}=await db.query(`/*sms:number*/ SELECT c.contact_id,c.party_id,c.normalized_value,c.status,
   (public.wimblo_crm_party_group(c.party_id))[1] AS survivor_id
  FROM contact_points c WHERE c.tenant_id=$1 AND c.type='phone' AND c.import_retired_at IS NULL
   AND regexp_replace(c.normalized_value,'[^0-9]','','g')=ANY($2::text[])
  ORDER BY c.status='active' DESC,c.is_primary DESC,c.party_id,c.contact_id`,[tenantId,[digits,national,'0'+national,'00'+digits]]);
 return rows.filter(row=>toE164(row.normalized_value,countryCode)===phone);
}

export const messageView=row=>({messageId:row.message_id,direction:row.direction,phone:row.phone,partyId:row.party_id,
 campaignId:row.campaign_id,body:row.body,segments:row.segments,status:row.status,...(row.reason?{reason:row.reason}:{}),
 ...(row.error_code?{errorCode:row.error_code}:{}),at:iso(row.created_at),read:Boolean(row.read_at)});

// Which states a reported state may follow. The database holds the same rule.
export const FOLLOWS=Object.freeze({sent:['attempted','unconfirmed'],delivered:['attempted','unconfirmed','sent'],
 undelivered:['attempted','unconfirmed','sent'],failed:['attempted','unconfirmed','sent']});
