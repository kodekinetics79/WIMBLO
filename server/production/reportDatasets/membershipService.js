import {MEMBERSHIP_STATUS_SQL} from '../membershipRepository.js';

// Membership, dues and service case report datasets (design section 1.3, slice R3). Each follows the rule of the
// module screen it reports on: the same roles, a recent sign-in, the latest version of each record, and no queue or
// team narrowing because neither screen has one. Every column is chosen: nothing typed about a person, and service
// rows carry no person, case or staff identity.
// Recorded decision: these reports stay readable while Core or the module is paused, as in the other report groups,
// although the module screens themselves need Core switched on. A disabled module is refused by the report gate.
const STAFF=['owner','admin','staff'];
// Filtering by a person finds rows recorded under records merged into theirs; the ID shown stays the recorded one.
const PARTY=['party_id','id',false,true];
const dataset=(module,table,id,date,source,fields,extra={})=>({
 table,id,date,module,source:`(${source}) AS ${table}`,
 readRoles:STAFF,exportRoles:['owner','admin'],recentAuth:true,savable:false,schedulable:false,
 fields:Object.fromEntries(Object.entries(fields).map(([name,[column,type,plainDate=false,person]])=>[name,{column,type,plainDate,...(person?{person}:{})}])),...extra
});

export const MEMBERSHIP_SERVICE_DATASETS=Object.freeze({
 // One row per enrollment from its latest term, as the membership list shows it, starting at its first term.
 memberships:dataset('membership','memberships','enrollment_id','starts_on',
  `SELECT t.tenant_id,t.enrollment_id,plan.name AS plan_name,${MEMBERSHIP_STATUS_SQL} AS status,t.party_id,
    first_term.starts_on,t.ends_on,CASE WHEN t.action='cancel' THEN (t.at AT TIME ZONE 'UTC')::date END AS cancelled_on
   FROM (SELECT DISTINCT ON (enrollment_id) * FROM membership_terms WHERE tenant_id=$1 ORDER BY enrollment_id,version DESC) t
   JOIN membership_terms first_term ON first_term.tenant_id=t.tenant_id AND first_term.enrollment_id=t.enrollment_id AND first_term.version=1
   JOIN membership_plans plan ON plan.tenant_id=t.tenant_id AND plan.plan_id=t.plan_id AND plan.version=t.plan_version`,
  {planName:['plan_name','text'],status:['status','text'],partyId:PARTY,startsOn:['starts_on','date',true],
   endsOn:['ends_on','date',true],cancelledOn:['cancelled_on','date',true]},
  {datePlain:true}),
 // One row per assessed term from its latest decision. A voided row keeps the time it was assessed.
 // Reads bind no actor, so requireDataset is what protects dues. Binding one would apply the dues row policy and
 // leave this dataset silently empty while Core is paused.
 membership_dues:dataset('membership','membership_dues','request_id','assessed_at',
  `SELECT tenant_id,request_id,enrollment_id,status,amount_minor,currency,currency_scale::bigint AS currency_scale,assessed_at,
    currency||' '||(CASE currency_scale WHEN 0 THEN amount_minor::numeric WHEN 2 THEN amount_minor*0.01 WHEN 3 THEN amount_minor*0.001 END)::text AS amount_text
   FROM (SELECT DISTINCT ON (enrollment_id,term_version) tenant_id,request_id,enrollment_id,status,amount_minor,currency,currency_scale,
      max(at) FILTER (WHERE status='assessed') OVER (PARTITION BY enrollment_id,term_version) AS assessed_at
     FROM membership_dues WHERE tenant_id=$1 ORDER BY enrollment_id,term_version,version DESC) latest`,
  {enrollmentId:['enrollment_id','id'],status:['status','text'],amountText:['amount_text','text'],amountMinor:['amount_minor','integer'],
   currency:['currency','text'],currencyScale:['currency_scale','integer'],assessedAt:['assessed_at','date']},
  {readRoles:['owner','admin']}),
 // One row per case from its latest version, under its queue's current name. The subject, reasons, person, owner and
 // queue description are never selected.
 service_cases:dataset('service','service_cases','case_id','opened_at',
  `SELECT c.tenant_id,c.case_id,q.name AS queue_name,c.status,h.opened_at,c.at AS last_changed_at,
    CASE WHEN c.status='closed' THEN c.at END AS closed_at,h.reopened_count,
    c.due_at,CASE WHEN c.escalated THEN 'yes' ELSE 'no' END AS escalated
   FROM (SELECT case_id,max(version) AS version,min(at) FILTER (WHERE version=1) AS opened_at,
      count(*) FILTER (WHERE action='reopen') AS reopened_count FROM service_cases WHERE tenant_id=$1 GROUP BY case_id) h
   JOIN service_cases c ON c.tenant_id=$1 AND c.case_id=h.case_id AND c.version=h.version
   JOIN (SELECT DISTINCT ON (queue_id) queue_id,name FROM service_queues WHERE tenant_id=$1 ORDER BY queue_id,version DESC) q
    ON q.queue_id=c.queue_id`,
  {queueName:['queue_name','text'],status:['status','text'],openedAt:['opened_at','date'],lastChangedAt:['last_changed_at','date'],
   closedAt:['closed_at','date'],reopenedCount:['reopened_count','integer'],dueAt:['due_at','date'],escalated:['escalated','text']})
});
