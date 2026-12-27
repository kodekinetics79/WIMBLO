// Payment, settlement and marketing campaign report datasets (design section 1.3, slice R4). Each source follows the
// rule of the module screen it reports on, except that offline_payments follows Payments alone, so that an owner or admin
// can still trace the money when Membership is off. Every column is chosen: no names of people, emails, provider references,
// digests or typed text about a person. The two typed values are the campaign's own name and, on a payment recorded by
// hand, its cheque or transfer reference, which is there to match against the bank. All need a recent sign-in, so
// none is scheduled; none is savable until crm_saved_reports' dataset CHECK is widened (slice R6).
// By decision they stay readable while Core or their module is paused, as paused modules do in reports.
// No export may mistake a test for real money or a real send, or the other way round: each dataset has a fixed column,
// added by the server, that says which it is. Payments recorded by hand are real money, so they never say test.
const EXPORT_ROLES=['owner','admin'];
// Filtering by a person finds rows recorded under records merged into theirs; the ID shown stays the recorded one.
const PARTY=['party_id','id',true];
const dataset=(module,table,id,date,source,fixed,fields,readRoles=EXPORT_ROLES)=>({
 table,id,date,module,source:`(${source}) AS ${table}`,
 readRoles,exportRoles:EXPORT_ROLES,recentAuth:true,savable:false,schedulable:false,fixedColumns:[fixed],
 fields:Object.fromEntries(Object.entries(fields).map(([name,[column,type,person,plainDate]])=>
  [name,{column,type,...(person?{person}:{}),...(plainDate?{plainDate}:{})}]))
});
// Exact text from whole minor units: numeric multiplication keeps trailing zeros and large integers.
export const exact=value=>`CASE x.currency_scale WHEN 0 THEN x.currency||' '||${value}::text
  WHEN 2 THEN x.currency||' '||(${value}*0.01)::text WHEN 3 THEN x.currency||' '||(${value}*0.001)::text END`;
const money=column=>exact(`x.${column}`);
// What is still held of a payment recorded by hand. A void one holds nothing.
const HELD=`(CASE WHEN x.status='void' THEN 0 ELSE x.amount_minor-x.returned_minor END)`;
// The module screens show a record's latest version, dated by its first one. Both are read in one sorted pass: joining
// the table to itself for the first version grows with the square of the rows when its statistics are old.
const latest=(table,id)=>`(SELECT DISTINCT ON (${id}) *,last_value(at) OVER (PARTITION BY ${id} ORDER BY version DESC
   ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS first_at
  FROM ${table} WHERE tenant_id=$1 ORDER BY ${id},version DESC) x`;

export const PAYMENT_MARKETING_DATASETS=Object.freeze({
 // A refund is a later version of a simulated intent, so the intent still appears once, with its original amount.
 payment_records:dataset('payments','payment_records','intent_id','created_at',
  `SELECT x.tenant_id,x.intent_id,'Test only' AS record_type,
    CASE x.status WHEN 'simulated' THEN 'Test only, no money moved' ELSE x.status END AS status,
    x.party_id,${money('amount_minor')} AS amount_text,x.amount_minor,x.currency,x.currency_scale::bigint AS currency_scale,x.first_at AS created_at
   FROM ${latest('payment_intents','intent_id')}`,
  'recordType',
  {recordType:['record_type','text'],status:['status','text'],partyId:PARTY,originalAmountText:['amount_text','text'],
   originalAmountMinor:['amount_minor','integer'],currency:['currency','text'],currencyScale:['currency_scale','integer'],createdAt:['created_at','date']}),
 // Entered by staff, not received from a provider. Posting is final, so a posted version's time is the posting time.
 settlements:Object.freeze({...dataset('payments','settlements','settlement_id','created_at',
  `SELECT x.tenant_id,x.settlement_id,'Test only' AS record_type,initcap(x.status)||', test only, no money moved' AS status,
    ${['gross','fee','refund','loss','net'].map(part=>`${money(part+'_minor')} AS ${part}_text`).join(',')},
    x.gross_minor,x.net_minor,x.currency,x.currency_scale::bigint AS currency_scale,x.first_at AS created_at,
    CASE WHEN x.status='posted' THEN x.at END AS posted_at
   FROM ${latest('payment_settlements','settlement_id')}`,
  'recordType',
  {recordType:['record_type','text'],status:['status','text'],grossText:['gross_text','text'],feeText:['fee_text','text'],
   refundText:['refund_text','text'],lossText:['loss_text','text'],netText:['net_text','text'],grossMinor:['gross_minor','integer'],
   netMinor:['net_minor','integer'],currency:['currency','text'],currencyScale:['currency_scale','integer'],
   createdAt:['created_at','date'],postedAt:['posted_at','date']}),
  // CSV header words for columns that need them; every other column is headed by its key.
  csvHeaders:Object.freeze({netText:'Net as entered (text)',netMinor:'Net as entered (smallest currency unit)'})}),
 // One row per payment, at its latest version, dated by when it was first recorded. The person is the one on the term,
 // or on the registration for a ticket. The dues_settled and tickets_paid cross reports read this source too.
 offline_payments:dataset('payments','offline_payments','payment_id','recorded_at',
  // On old statistics the planner expects one row on each side, so it may find the term by organization alone and loop
  // over every term for every payment. FULL JOIN behind OFFSET 0 can only be hashed or merged.
  `SELECT x.tenant_id,x.payment_id,'Recorded by hand' AS record_type,initcap(x.status) AS status,x.party_id,
    CASE x.kind WHEN 'dues' THEN 'Membership dues' WHEN 'registration' THEN 'Event ticket' END AS paid_for,x.event_name,
    x.enrollment_id,x.event_id,x.registration_id,x.term_version::bigint AS term_version,
    CASE x.method WHEN 'cash' THEN 'Cash' WHEN 'cheque' THEN 'Cheque' WHEN 'transfer' THEN 'Bank transfer' END AS method,x.reference,
    ${money('amount_minor')} AS amount_text,x.amount_minor,${money('returned_minor')} AS returned_text,x.returned_minor,
    ${exact(HELD)} AS net_text,${HELD} AS net_minor,x.currency,x.currency_scale::bigint AS currency_scale,
    x.received_on,x.returned_on,x.first_at AS recorded_at
   FROM (SELECT p.*,COALESCE(t.party_id,r.party_id) AS party_id,r.event_name
     FROM (SELECT x.* FROM ${latest('payment_offline_events','payment_id')}) p
     FULL JOIN (SELECT enrollment_id,version AS term,party_id FROM membership_terms WHERE tenant_id=$1) t
      ON t.enrollment_id=p.enrollment_id AND t.term=p.term_version
     FULL JOIN (SELECT g.event_id,g.registration_id,g.party_id,e.name AS event_name
       FROM (SELECT event_id,registration_id,party_id FROM event_registrations WHERE tenant_id=$1) g
       FULL JOIN (SELECT event_id,name FROM event_sessions WHERE tenant_id=$1) e ON e.event_id=g.event_id OFFSET 0) r
      ON r.event_id=p.event_id AND r.registration_id=p.registration_id OFFSET 0) x
   WHERE x.payment_id IS NOT NULL AND x.party_id IS NOT NULL`,
  'recordType',
  {recordType:['record_type','text'],status:['status','text'],paidFor:['paid_for','text'],partyId:PARTY,eventName:['event_name','text'],
   termVersion:['term_version','integer'],method:['method','text'],
   reference:['reference','text'],amountText:['amount_text','text'],amountMinor:['amount_minor','integer'],returnedText:['returned_text','text'],
   returnedMinor:['returned_minor','integer'],netText:['net_text','text'],netMinor:['net_minor','integer'],currency:['currency','text'],
   currencyScale:['currency_scale','integer'],receivedOn:['received_on','date',false,true],returnedOn:['returned_on','date',false,true],
   recordedAt:['recorded_at','date']}),
 // A test run belongs to one version of a campaign: editing the campaign leaves it behind, as on the campaign screen.
 marketing_campaigns:dataset('marketing','marketing_campaigns','campaign_id','changed_at',
  `SELECT c.tenant_id,c.campaign_id,c.name,c.status,c.recipient_count::bigint AS recipient_count,
    CASE WHEN c.status='approved' THEN c.at END AS approved_at,r.at AS test_run_at,c.at AS changed_at,
    CASE WHEN r.at IS NULL THEN 'No email sent' ELSE 'Test run, no email sent' END AS email_delivery
   FROM (SELECT DISTINCT ON (campaign_id) * FROM marketing_campaigns WHERE tenant_id=$1 ORDER BY campaign_id,version DESC) c
   LEFT JOIN marketing_test_runs r ON r.tenant_id=c.tenant_id AND r.campaign_id=c.campaign_id AND r.campaign_version=c.version`,
  'emailDelivery',
  {emailDelivery:['email_delivery','text'],name:['name','text'],status:['status','text'],recipientCount:['recipient_count','integer'],
   approvedAt:['approved_at','date'],testRunAt:['test_run_at','date'],changedAt:['changed_at','date']},
  ['owner','admin','staff'])
});
