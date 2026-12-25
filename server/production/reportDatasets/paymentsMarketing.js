// Payment, settlement and marketing campaign report datasets (design section 1.3, slice R4). Each source follows the
// rule of the module screen it reports on, and every column is chosen: no names of people, emails, provider references,
// digests or typed text about a person. All need a recent sign-in, so none is scheduled; none is savable until
// crm_saved_reports' dataset CHECK is widened (slice R6).
const EXPORT_ROLES=['owner','admin'];
const dataset=(module,table,id,date,source,fields,readRoles=EXPORT_ROLES)=>({
 table,id,date,module,source:`(${source}) AS ${table}`,
 readRoles,exportRoles:EXPORT_ROLES,recentAuth:true,savable:false,schedulable:false,
 fields:Object.fromEntries(Object.entries(fields).map(([name,[column,type]])=>[name,{column,type}]))
});
// Exact text from whole minor units: numeric multiplication keeps trailing zeros and large integers.
const money=column=>`CASE x.currency_scale WHEN 0 THEN x.currency||' '||x.${column}::text
  WHEN 2 THEN x.currency||' '||(x.${column}*0.01)::text WHEN 3 THEN x.currency||' '||(x.${column}*0.001)::text END`;
// The module screens show a record's latest version, dated by its first one.
const latest=(table,id)=>`(SELECT DISTINCT ON (${id}) * FROM ${table} WHERE tenant_id=$1 ORDER BY ${id},version DESC) x
  JOIN ${table} o ON o.tenant_id=x.tenant_id AND o.${id}=x.${id} AND o.version=1`;

export const PAYMENT_MARKETING_DATASETS=Object.freeze({
 // A refund is a later version of a simulated intent, so the intent still appears once.
 payment_records:dataset('payments','payment_records','intent_id','created_at',
  `SELECT x.tenant_id,x.intent_id,CASE x.status WHEN 'simulated' THEN 'Test only, no money moved' ELSE x.status END AS status,
    x.party_id,${money('amount_minor')} AS amount_text,x.amount_minor,x.currency,x.currency_scale::bigint AS currency_scale,o.at AS created_at
   FROM ${latest('payment_intents','intent_id')}`,
  {status:['status','text'],partyId:['party_id','id'],amountText:['amount_text','text'],amountMinor:['amount_minor','integer'],
   currency:['currency','text'],currencyScale:['currency_scale','integer'],createdAt:['created_at','date']}),
 // Entered by staff, not received from a provider. Posting is final, so a posted version's time is the posting time.
 settlements:dataset('payments','settlements','settlement_id','created_at',
  `SELECT x.tenant_id,x.settlement_id,x.status,${['gross','fee','refund','loss','net'].map(part=>`${money(part+'_minor')} AS ${part}_text`).join(',')},
    x.currency,o.at AS created_at,CASE WHEN x.status='posted' THEN x.at END AS posted_at
   FROM ${latest('payment_settlements','settlement_id')}`,
  {status:['status','text'],grossText:['gross_text','text'],feeText:['fee_text','text'],refundText:['refund_text','text'],
   lossText:['loss_text','text'],netText:['net_text','text'],currency:['currency','text'],createdAt:['created_at','date'],postedAt:['posted_at','date']}),
 // A test run belongs to one version of a campaign: editing the campaign leaves it behind, as on the campaign screen.
 marketing_campaigns:dataset('marketing','marketing_campaigns','campaign_id','changed_at',
  `SELECT c.tenant_id,c.campaign_id,c.name,c.status,c.recipient_count::bigint AS recipient_count,
    CASE WHEN c.status='approved' THEN c.at END AS approved_at,r.at AS test_run_at,c.at AS changed_at
   FROM (SELECT DISTINCT ON (campaign_id) * FROM marketing_campaigns WHERE tenant_id=$1 ORDER BY campaign_id,version DESC) c
   LEFT JOIN marketing_test_runs r ON r.tenant_id=c.tenant_id AND r.campaign_id=c.campaign_id AND r.campaign_version=c.version`,
  {name:['name','text'],status:['status','text'],recipientCount:['recipient_count','integer'],approvedAt:['approved_at','date'],testRunAt:['test_run_at','date']},
  ['owner','admin','staff'])
});
