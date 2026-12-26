import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {createMarketingAccess} from './marketingRepository.js';

const DAY=86_400_000;
// Who may open each figure's own records, copied from the module that owns them. Keep in step with:
// gifts fundraisingRoutes.js READ_ROLES; events eventsRepository.js run(); memberships membershipRoutes.js
// membershipGuards (its recent sign-in is also required by this route); hours volunteerHours.js access().
const EVERYONE=Object.freeze(['owner','admin','staff','viewer']),OFFICE=Object.freeze(['owner','admin','staff']);

// A frozen recipient stands for the person it is now, with every record merged into them. People are counted once;
// each gift, registration, membership and hour record still counts once, on whichever record it was made.
const recipients=`SELECT unnest(public.wimblo_crm_party_group(r.party_id)) FROM marketing_recipients r
 WHERE r.tenant_id=$1 AND r.campaign_id=$2 AND r.campaign_version=$3`;
const people=column=>`count(DISTINCT (public.wimblo_crm_party_group(${column}))[1])::text AS people`;

function exact(value){
 const number=Number(value);
 if(!/^\d+$/.test(String(value))||!Number.isSafeInteger(number))persistenceFail(C.VERIFICATION,'A result amount cannot be shown exactly.');
 return number;
}
const counts=(row,...keys)=>Object.fromEntries(keys.map(key=>[key,exact(row[key])]));

// Posted gifts as the giving summary counts them (fundraisingSummary.js): voided, refunded and fee payments are left out
// and in-kind is kept apart from cash. Fundraising stores every currency in hundredths, hence scale 2.
const GIFTS=`/*marketing:results-gifts*/ SELECT g.currency, count(*)::text AS gifts, ${people('g.party_id')},
 COALESCE(SUM(g.amount_cents) FILTER (WHERE g.gift_type<>'in_kind'),0)::text AS cash_cents,
 COALESCE(SUM(g.amount_cents) FILTER (WHERE g.gift_type='in_kind'),0)::text AS noncash_cents
 FROM fundraising_gifts g WHERE g.tenant_id=$1 AND g.status='posted' AND g.gift_type<>'fee_payment'
  AND g.gift_date>$4::date AND g.gift_date<=$5::date AND g.party_id IN (${recipients})
 GROUP BY GROUPING SETS ((g.currency),()) ORDER BY g.currency NULLS LAST`;
const EVENTS=`/*marketing:results-events*/ SELECT ${people('e.party_id')}, count(*)::text AS registrations
 FROM event_registrations e WHERE e.tenant_id=$1 AND e.status<>'cancelled'
  AND e.created_at>$4::timestamptz AND e.created_at<$5::timestamptz AND e.party_id IN (${recipients})`;
const MEMBERSHIPS=`/*marketing:results-memberships*/ SELECT ${people('t.party_id')}, count(*)::text AS memberships
 FROM membership_terms t WHERE t.tenant_id=$1 AND t.action IN ('enroll','renew')
  AND t.at>$4::timestamptz AND t.at<$5::timestamptz AND t.party_id IN (${recipients})
  AND NOT EXISTS(SELECT 1 FROM membership_terms c WHERE c.tenant_id=$1 AND c.enrollment_id=t.enrollment_id AND c.action='cancel')`;
// The latest record decides: a later reversal or rejection removes the hours.
const HOURS=`/*marketing:results-hours*/ SELECT ${people('s.party_id')}, COALESCE(SUM(h.minutes),0)::text AS minutes
 FROM volunteer_signups s JOIN LATERAL (SELECT action,starts_at,minutes FROM volunteer_hour_events e
   WHERE e.tenant_id=$1 AND e.opportunity_id=s.opportunity_id AND e.shift_id=s.shift_id AND e.signup_id=s.signup_id
   ORDER BY version DESC LIMIT 1) h ON h.action='approved' AND h.starts_at>$4::timestamptz AND h.starts_at<$5::timestamptz
 WHERE s.tenant_id=$1 AND s.party_id IN (${recipients})`;
const CONSENT=`/*marketing:results-consent*/ SELECT count(*)::text AS people FROM marketing_recipients r
 WHERE r.tenant_id=$1 AND r.campaign_id=$2 AND r.campaign_version=$3 AND EXISTS(SELECT 1 FROM marketing_contact_events e
  WHERE e.tenant_id=$1 AND e.contact_id=r.contact_id AND e.action IN ('withdraw','suppress')
   AND e.at>$4::timestamptz AND e.at<$5::timestamptz)`;

async function one(db,sql,args,...keys){
 const {rows:[row]}=await db.query(sql,args);
 return counts(row,...keys);
}

export const RESULT_SOURCES=Object.freeze({
 gifts:{module:'fundraising',roles:EVERYONE,async read(db,scope,window){
  const {rows}=await db.query(GIFTS,[...scope,window.startDay,window.endDay]);
  return {people:exact(rows.find(row=>row.currency===null).people),totals:rows.filter(row=>row.currency!==null).map(row=>({
   currency:row.currency,scale:2,gifts:exact(row.gifts),cashMinor:exact(row.cash_cents),inKindMinor:exact(row.noncash_cents)
  }))};
 }},
 events:{module:'events',roles:EVERYONE,read:(db,scope,{after,before})=>one(db,EVENTS,[...scope,after,before],'people','registrations')},
 memberships:{module:'membership',roles:OFFICE,read:(db,scope,{after,before})=>one(db,MEMBERSHIPS,[...scope,after,before],'people','memberships')},
 volunteerHours:{module:'volunteer',roles:OFFICE,read:(db,scope,{after,before})=>one(db,HOURS,[...scope,after,before],'people','minutes')},
 consentWithdrawn:{module:'marketing',roles:OFFICE,read:(db,scope,{after,before})=>one(db,CONSENT,[...scope,after,before],'people')}
});

// A source module that is paused, retiring or disabled is not read. Marketing
// keeps its own paused reads, so consent follows the access already granted.
async function readable({db,tenantId,role,moduleService},{module,roles}){
 if(!roles.includes(role))return false;
 const result=await moduleService.authorize({tenantId,code:module,action:'read'},db);
 return result?.allowed===true&&(module==='marketing'||result.state==='enabled');
}

export async function marketingResults(ctx,{campaignId,version,days}){
 const {db,tenantId}=ctx,scope=[tenantId,campaignId,version];
 const {rows:[campaign]}=await db.query(`/*marketing:results-run*/ SELECT c.recipient_count,r.at AS run_at
  FROM marketing_campaigns c LEFT JOIN marketing_test_runs r
   ON r.tenant_id=c.tenant_id AND r.campaign_id=c.campaign_id AND r.campaign_version=c.version
  WHERE c.tenant_id=$1 AND c.campaign_id=$2 AND c.version=$3`,scope);
 if(!campaign)persistenceFail(C.NOT_FOUND,'The requested campaign revision was not found.');
 // No provider exists, so a test run is the only possible start.
 if(!campaign.run_at)return {campaignId,version,basis:null};
 const after=new Date(campaign.run_at).toISOString(),startDay=after.slice(0,10);
 const last=Date.parse(startDay)+days*DAY,endDay=new Date(last).toISOString().slice(0,10);
 // Gift dates carry no time, so gifts start the next day. Timed records start at the run itself.
 const window={startDay,endDay,after,before:new Date(last+DAY).toISOString()};
 const figures={};
 for(const [key,source] of Object.entries(RESULT_SOURCES)){
  figures[key]=await readable(ctx,source)?{status:'available',...await source.read(db,scope,window)}:{status:'unavailable'};
 }
 return {campaignId,version,basis:'test_run',sent:0,startedAt:after,startDay,endDay,days,
  recipientCount:campaign.recipient_count,...figures};
}

export function createMarketingResultsService(options){
 const access=createMarketingAccess(options),{moduleService}=options;
 return Object.freeze({
  results:({auth,...input})=>access(auth,false,ctx=>marketingResults({...ctx,role:auth.membership.role,moduleService},input))
 });
}
