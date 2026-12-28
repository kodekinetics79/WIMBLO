// Events and volunteering report datasets (design section 1.3, slice R2). Each source follows the rule of the
// module screen it reports on, and every column is chosen: no names of people, emails or free text about a person.
// None is savable until crm_saved_reports' dataset CHECK is widened (slice R6).
import {exact} from './paymentsMarketing.js';
const EVERYONE=['owner','admin','staff','viewer'];
// Filtering by a person finds rows recorded under records merged into theirs; the ID shown stays the recorded one.
const PARTY=['party_id','id',{plainDate:false,person:true}];
const dataset=(module,table,id,date,source,fields,extra={})=>({
 table,id,date,module,source:`(${source}) AS ${table}`,
 readRoles:EVERYONE,exportRoles:['owner','admin'],recentAuth:false,savable:false,schedulable:true,
 fields:Object.fromEntries(Object.entries(fields).map(([name,[column,type,extra]])=>[name,{column,type,...extra}])),...extra
});

export const ENGAGEMENT_DATASETS=Object.freeze({
 // Counts as eventsRepository.summaries: a checked-in registration still holds its confirmed place.
 events:dataset('events','events','event_id','starts_at',
  `SELECT e.tenant_id,e.event_id,e.name,e.starts_at,e.ends_at,e.status,e.capacity::bigint AS capacity,
    count(*) FILTER (WHERE r.status IN ('confirmed','checked_in')) AS confirmed,
    count(*) FILTER (WHERE r.status='waitlisted') AS waitlisted,
    count(*) FILTER (WHERE r.status='checked_in') AS checked_in,
    count(*) FILTER (WHERE r.status='cancelled') AS cancelled
   FROM event_sessions e LEFT JOIN event_registrations r ON r.tenant_id=e.tenant_id AND r.event_id=e.event_id
   WHERE e.tenant_id=$1 GROUP BY e.tenant_id,e.event_id`,
  {name:['name','text'],startsAt:['starts_at','date'],endsAt:['ends_at','date'],status:['status','text'],capacity:['capacity','integer'],
   confirmed:['confirmed','integer'],waitlisted:['waitlisted','integer'],checkedIn:['checked_in','integer'],cancelled:['cancelled','integer']}),
 // One row per registration, cancelled ones included, as the event screen lists them. Registering again is a new row.
 event_registrations:dataset('events','event_registrations','registration_id','created_at',
  // Money as the event screen works it out: a confirmed or checked-in registration owes the price less its credits and
  // what was paid on the public page.
  // Credits are added up once for all registrations, and FULL JOIN behind OFFSET 0 can only be hashed or merged, so
  // old statistics cannot turn this into a loop over every row for every row.
  `SELECT x.tenant_id,x.registration_id,x.event_id,x.event_name,x.event_starts_at,x.ticket_name,x.status,x.party_id,x.created_at,x.checked_in_at,
    ${exact('x.price_minor')} AS price_text,x.price_minor,${exact('x.credit_minor')} AS credit_text,x.credit_minor,
    ${exact('x.due_minor')} AS due_text,x.due_minor,x.currency,x.currency_scale::bigint AS currency_scale
   FROM (SELECT r.*,e.name AS event_name,e.starts_at AS event_starts_at,t.name AS ticket_name,t.price_minor,t.currency,t.currency_scale,
      COALESCE(c.credited,0)::bigint AS credit_minor,
      (CASE WHEN r.status IN ('confirmed','checked_in') THEN greatest(t.price_minor-COALESCE(c.credited,0)-COALESCE(o.paid,0),0) ELSE 0 END)::bigint AS due_minor
     FROM (SELECT tenant_id,registration_id,event_id,ticket_type_id,status,party_id,created_at,checked_in_at
       FROM event_registrations WHERE tenant_id=$1) r
     FULL JOIN (SELECT event_id,name,starts_at FROM event_sessions WHERE tenant_id=$1) e ON e.event_id=r.event_id
     FULL JOIN (SELECT event_id,ticket_type_id,name,price_minor,currency,currency_scale FROM event_ticket_types WHERE tenant_id=$1) t
      ON t.event_id=r.event_id AND t.ticket_type_id=r.ticket_type_id
     FULL JOIN (SELECT event_id,registration_id,sum(CASE action WHEN 'credit' THEN amount_minor ELSE -amount_minor END) AS credited
       FROM event_registration_credits WHERE tenant_id=$1 GROUP BY 1,2) c ON c.event_id=r.event_id AND c.registration_id=r.registration_id
     FULL JOIN (SELECT event_id,registration_id,sum(amount_minor-refunded_minor) AS paid FROM event_online_registrations
       WHERE tenant_id=$1 AND registration_id IS NOT NULL AND status IN ('confirmed','review') AND provider_reference IS NOT NULL GROUP BY 1,2) o
      ON o.event_id=r.event_id AND o.registration_id=r.registration_id
     OFFSET 0) x
   WHERE x.registration_id IS NOT NULL`,
  {eventId:['event_id','id'],eventName:['event_name','text'],eventStartsAt:['event_starts_at','date'],ticketName:['ticket_name','text'],
   status:['status','text'],partyId:PARTY,createdAt:['created_at','date'],checkedInAt:['checked_in_at','date'],
   priceText:['price_text','text'],priceMinor:['price_minor','integer'],creditText:['credit_text','text'],creditMinor:['credit_minor','integer'],
   dueText:['due_text','text'],dueMinor:['due_minor','integer'],currency:['currency','text'],currencyScale:['currency_scale','integer']}),
 // One row per signup, cancelled ones included, as the opportunity screen lists them. The cancellation reason stays out.
 // Reports keep these readable while Core or Volunteers is paused, by design; the screen refuses even reads when Core is.
 volunteer_signups:dataset('volunteer','volunteer_signups','signup_id','shift_starts_at',
  `SELECT v.tenant_id,v.signup_id,o.name AS opportunity_name,s.name AS shift_name,s.starts_at AS shift_starts_at,v.status,v.party_id,v.created_at
   FROM volunteer_signups v
   JOIN volunteer_shifts s ON s.tenant_id=v.tenant_id AND s.opportunity_id=v.opportunity_id AND s.shift_id=v.shift_id
   JOIN volunteer_opportunities o ON o.tenant_id=v.tenant_id AND o.opportunity_id=v.opportunity_id
   WHERE v.tenant_id=$1`,
  {opportunityName:['opportunity_name','text'],shiftName:['shift_name','text'],shiftStartsAt:['shift_starts_at','date'],
   status:['status','text'],partyId:PARTY,createdAt:['created_at','date']}),
 // As volunteerHours: the latest event of a signup is its record, so corrected and reversed hours count once.
 // The hours screen is closed to viewers and needs the module switched on, not merely readable.
 volunteer_hours:dataset('volunteer','volunteer_hours','signup_id','starts_at',
  `SELECT h.tenant_id,h.signup_id,o.name AS opportunity_name,s.name AS shift_name,v.party_id,
    CASE h.action WHEN 'submitted' THEN 'pending' ELSE h.action END AS status,h.minutes::bigint AS minutes,h.starts_at,
    CASE WHEN h.action<>'submitted' THEN h.at END AS decided_at
   FROM (SELECT DISTINCT ON (opportunity_id,shift_id,signup_id) tenant_id,opportunity_id,shift_id,signup_id,action,minutes,starts_at,at
     FROM volunteer_hour_events WHERE tenant_id=$1 ORDER BY opportunity_id,shift_id,signup_id,version DESC) h
   JOIN volunteer_signups v ON v.tenant_id=h.tenant_id AND v.opportunity_id=h.opportunity_id AND v.shift_id=h.shift_id AND v.signup_id=h.signup_id
   JOIN volunteer_shifts s ON s.tenant_id=h.tenant_id AND s.opportunity_id=h.opportunity_id AND s.shift_id=h.shift_id
   JOIN volunteer_opportunities o ON o.tenant_id=h.tenant_id AND o.opportunity_id=h.opportunity_id`,
  {opportunityName:['opportunity_name','text'],shiftName:['shift_name','text'],partyId:PARTY,status:['status','text'],
   minutes:['minutes','integer'],startsAt:['starts_at','date'],decidedAt:['decided_at','date']},
  {readRoles:['owner','admin','staff'],schedulable:false,requiresEnabled:true})
});
