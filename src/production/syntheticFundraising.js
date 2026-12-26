// Deterministic, read-only Fundraising data for the offline synthetic evaluation. Nothing here reads a clock, a random source
// or the network. Every figure is derived from the gift list below so the register, summary, donor panel and pledge agree.
const U=index=>`a0000000-0000-4000-8000-${String(index).padStart(12,'0')}`;
const ATLAS='20000000-0000-4000-8000-000000000001',MORGAN='20000000-0000-4000-8000-000000000002',IDENTITY='10000000-0000-4000-8000-000000000002';
const AS_OF='2026-11-30',START_MONTH=7;

const designations=[
  {designationId:U(1),name:'General operations',department:null,parentDesignationId:null,accountCode:'4000',description:null,status:'active',version:1},
  {designationId:U(2),name:'Scholarships',department:null,parentDesignationId:null,accountCode:'4100',description:null,status:'active',version:1},
  {designationId:U(3),name:'Named scholarship (Synthetic)',department:null,parentDesignationId:U(2),accountCode:null,description:null,status:'active',version:1}
];
const campaigns=[{campaignId:U(10),name:'Annual Fund (Synthetic)',campaignType:'annual',goalCents:5000000,currency:'USD',startDate:'2026-07-01',endDate:null,status:'active',description:'Synthetic sample campaign.',version:1}];
const gift=(n,fields,allocations)=>({
  giftId:U(20+n),giftKind:'one_time',statusReason:null,refundDate:null,campaignId:null,pledgeId:null,externalRef:null,notes:null,acknowledgement:null,activeReceipt:null,status:'posted',currency:'USD',
  giftType:'cash',recordedByIdentityId:IDENTITY,version:1,createdAt:`${fields.giftDate}T15:00:00.000Z`,updatedAt:`${fields.giftDate}T15:00:00.000Z`,...fields,
  allocations:allocations.map(([designationId,amountCents])=>({designationId,amountCents,currency:'USD'}))
});
const gifts=[
  gift(1,{partyId:ATLAS,giftDate:'2026-08-14',amountCents:250000,paymentMethod:'check',campaignId:U(10),
    externalRef:'CHK-1001',
    acknowledgement:{acknowledgedOn:'2026-08-16',channel:'email',notes:null},
    activeReceipt:{receiptId:U(50),receiptNumber:'SYN-00000001'},version:3},[[U(1),150000],[U(2),100000]]),
  gift(2,{partyId:MORGAN,giftDate:'2026-10-03',amountCents:12500,paymentMethod:'credit_card',campaignId:U(10)},[[U(1),12500]]),
  gift(3,{partyId:MORGAN,giftDate:'2026-11-02',amountCents:50000,paymentMethod:'ach',giftKind:'pledge_payment',pledgeId:U(40)},[[U(3),50000]]),
  gift(4,{partyId:ATLAS,giftDate:'2025-12-10',amountCents:100000,paymentMethod:'check'},[[U(1),100000]]),
  gift(5,{partyId:ATLAS,giftDate:'2026-09-01',amountCents:7500,paymentMethod:'cash',status:'voided',statusReason:'Duplicate entry',version:2},[[U(1),7500]]),
  // Payroll giving by one synthetic employee (a person), the basis of the two annual employee receipts below.
  gift(6,{partyId:MORGAN,giftDate:'2025-03-31',amountCents:20000,giftType:'employee_giving',paymentMethod:'payroll'},[[U(1),20000]]),
  gift(7,{partyId:MORGAN,giftDate:'2025-09-30',amountCents:20050,giftType:'employee_giving',paymentMethod:'payroll'},[[U(1),20050]]),
  gift(8,{partyId:MORGAN,giftDate:'2026-03-31',amountCents:25000,giftType:'employee_giving',paymentMethod:'payroll'},[[U(1),25000]]),
  gift(9,{partyId:MORGAN,giftDate:'2026-09-30',amountCents:25025,giftType:'employee_giving',paymentMethod:'payroll'},[[U(1),25025]])
];
const schedule=[['2026-10-01',30000,30000,'Received'],['2026-11-01',30000,20000,'Overdue'],['2026-12-01',30000,0,'Scheduled'],['2027-01-01',30000,0,'Scheduled']]
  .map(([dueDate,amountCents,receivedCents,status])=>({dueDate,amountCents,receivedCents,balanceCents:amountCents-receivedCents,status}));
const pledges=[{pledgeId:U(40),partyId:MORGAN,name:'Scholarship pledge (Synthetic)',amountCents:120000,currency:'USD',startDate:'2026-10-01',installments:4,frequency:'monthly',designationId:U(3),campaignId:null,
  status:'active',notes:null,createdByIdentityId:IDENTITY,version:1,receivedCents:50000,balanceCents:70000,overdueCents:10000,schedule}];
const policy={version:1,jurisdictionCode:'US',wording:'Sample receipt wording for this evaluation. It is not legal text.',effectiveFrom:'2025-01-01',approvalReference:'SAMPLE'};
const profile={profileVersion:1,organizationName:'Northstar Synthetic Foundation',address:'100 Example Street, Sample City',taxIdentifier:'00-0000000',signatureLabel:'Treasurer',
  customFooter:'Synthetic sample data for evaluation only.',approvedByIdentityId:IDENTITY,approvedAt:'2026-08-01T12:00:00.000Z'};
const first=gifts[0],snapshot={
  kind:'Individual',profile,recipient:{partyId:ATLAS,displayName:'Atlas Workshop (Synthetic)',partyType:'organization'},
  gift:{giftId:first.giftId,giftDate:first.giftDate,giftType:'cash',paymentMethod:'check',externalRef:first.externalRef,
    amountCents:first.amountCents,
    allocations:first.allocations.map(({designationId,amountCents})=>({designationId,amountCents}))},
  monetaryCents:first.amountCents,currency:'USD',noncashDescription:null,
  benefits:{assessment:'None provided',reviewed:true,classification:'Contribution',
    description:'No goods or services were provided in exchange for this contribution.',valueCents:0},
    request:{},semantics:'cash',taxDeductibility:'Not determined',policy
};
const receipts=[{receiptId:U(50),giftId:first.giftId,partyId:ATLAS,status:'issued',receiptNumber:'SYN-00000001',profileVersion:1,snapshot,snapshotSha256:'0123456789abcdef'.repeat(4),monetaryCents:first.amountCents,
  currency:'USD',issueDate:'2026-08-16',channel:'print',priorReceiptId:null,voidReason:null,version:2,createdAt:'2026-08-15T15:00:00.000Z'}];
const annualSnapshotOf=(giftNumbers,calendarYear,preparedAt)=>{
  const rows=giftNumbers.map(number=>gifts.find(item=>item.giftId===U(20+number))),totalCents=rows.reduce((sum,row)=>sum+row.amountCents,0);
  return {kind:'annual_employee',profile,recipient:{partyId:MORGAN,displayName:'Morgan Rivera (Synthetic)'},calendarYear,currency:'USD',giftCount:rows.length,totalCents,policy,
    gifts:rows.map(({giftId,giftDate,amountCents})=>({giftId,giftDate,amountCents})).sort((a,b)=>a.giftId.localeCompare(b.giftId)),preparedAt};
};
const annualReceipt=(fields,giftNumbers,calendarYear,preparedAt)=>{
  const snapshot=annualSnapshotOf(giftNumbers,calendarYear,preparedAt);
  return {partyId:MORGAN,partyName:'Morgan Rivera (Synthetic)',calendarYear,currency:'USD',receiptNumber:null,profileVersion:1,snapshot,monetaryCents:snapshot.totalCents,giftCount:snapshot.giftCount,
    issueDate:null,priorReceiptId:null,voidReason:null,...fields,gifts:snapshot.gifts.map(row=>({...row,currency:'USD'})),
    events:[{eventId:`${fields.annualReceiptId}-1`,targetType:'receipt',targetId:fields.annualReceiptId,action:'receipt.prepared',actorIdentityId:IDENTITY,details:{receiptKind:'annual'},at:preparedAt},
      ...(fields.status==='issued'?[{eventId:`${fields.annualReceiptId}-2`,targetType:'receipt',targetId:fields.annualReceiptId,action:'receipt.issued',actorIdentityId:IDENTITY,details:{receiptKind:'annual'},at:`${fields.issueDate}T09:00:00.000Z`}]:[])]};
};
const annualReceipts=[
  annualReceipt({annualReceiptId:U(60),status:'issued',receiptNumber:'SYN-00000002',snapshotSha256:'89abcdef01234567'.repeat(4),issueDate:'2026-01-15',version:2,createdAt:'2026-01-10T15:00:00.000Z'},[6,7],2025,'2026-01-10T15:00:00.000Z'),
  annualReceipt({annualReceiptId:U(61),status:'prepared',snapshotSha256:'fedcba9876543210'.repeat(4),version:1,createdAt:'2026-11-20T15:00:00.000Z'},[8,9],2026,'2026-11-20T15:00:00.000Z')
];
const eventsOf=item=>[
  {eventId:`${item.giftId}-1`,targetType:'gift',targetId:item.giftId,action:'gift.created',actorIdentityId:IDENTITY,details:{},at:item.createdAt},
  ...(item.acknowledgement?[{eventId:`${item.giftId}-2`,
    targetType:'gift',targetId:item.giftId,action:'gift.acknowledged',actorIdentityId:IDENTITY,
    details:{acknowledgedOn:item.acknowledgement.acknowledgedOn},at:`${item.acknowledgement.acknowledgedOn}T09:00:00.000Z`}]:[]),
  ...(item.status==='voided'?[{eventId:`${item.giftId}-3`,targetType:'gift',targetId:item.giftId,action:'gift.voided',actorIdentityId:IDENTITY,details:{reason:item.statusReason},at:'2026-09-02T09:00:00.000Z'}]:[])
];

export const SYNTHETIC_FUNDRAISING={
  settings:{configured:true,baseCurrency:'USD',fiscalYearStartMonth:START_MONTH,acknowledgementTaskEnabled:false,version:1,createdAt:'2026-08-01T12:00:00.000Z',updatedAt:'2026-08-01T12:00:00.000Z'},
  designations,campaigns,gifts,pledges,profile,receipts,annualReceipts,asOf:AS_OF
};

const fiscalLabel=(date)=>{const [year,month]=date.split('-').map(Number),start=month>=START_MONTH?year:year-1;return `${start}–${start+1}`;};
const measures=rows=>({
  giftCount:rows.length,donorCount:new Set(rows.map(row=>row.partyId)).size,cashCents:rows.filter(row=>!row.noncash).reduce((sum,row)=>sum+row.amountCents,0),
  noncashCents:rows.filter(row=>row.noncash).reduce((sum,row)=>sum+row.amountCents,0),totalCents:rows.reduce((sum,row)=>sum+row.amountCents,0)
});
const page=(items,query,key)=>{const limit=Math.min(100,Number(query.get('limit')||50)),offset=Number(query.get(key)||0);return items.slice(offset,offset+limit);};

function summarize(data,query){
  const groupBy=query.get('groupBy'),from=query.get('from'),to=query.get('to'),fees=query.get('includeFees')==='true';
  const counted=data.gifts.filter(item=>item.status==='posted'&&(fees||item.giftType!=='fee_payment')&&(!from||item.giftDate>=from)&&(!to||item.giftDate<=to));
  const lines=groupBy==='designation'?counted.flatMap(item=>item.allocations.map(row=>({...item,amountCents:row.amountCents,key:row.designationId,label:data.designations.find(entry=>entry.designationId===row.designationId)?.name})))
    :counted.map(item=>({...item,key:groupBy==='campaign'?item.campaignId||'none':groupBy==='month'?item.giftDate.slice(0,7):fiscalLabel(item.giftDate),
      label:groupBy==='campaign'?data.campaigns.find(entry=>entry.campaignId===item.campaignId)?.name||'No campaign':groupBy==='month'?item.giftDate.slice(0,7):fiscalLabel(item.giftDate)}));
  const keys=[...new Set(lines.map(line=>line.key))].sort();
  const rows=keys.map(key=>{const group=lines.filter(line=>line.key===key).map(line=>({...line,noncash:line.giftType==='in_kind'}));return {key,label:group[0].label,...measures(group)};});
  return {groupBy,from:from||null,to:to||null,currency:'USD',rows,totals:measures(counted.map(item=>({...item,noncash:item.giftType==='in_kind'}))),
    basis:`Posted gifts as of ${data.asOf} in USD; refunded and voided gifts excluded; fee payments ${fees?'included':'excluded'}; in-kind gifts reported separately from cash.`};
}

function donorSummary(data,partyId){
  const posted=data.gifts.filter(item=>item.partyId===partyId&&item.status==='posted'),dates=posted.map(item=>item.giftDate).sort(),current=fiscalLabel(data.asOf),[start]=current.split('–');
  const previous=`${Number(start)-1}–${start}`,
    total=label=>posted.filter(item=>fiscalLabel(item.giftDate)===label).reduce((sum,item)=>sum+item.amountCents,0),
    open=data.pledges.filter(item=>item.partyId===partyId&&item.status==='active');
  return {partyId,currency:'USD',lifetimeCents:posted.reduce((sum,item)=>sum+item.amountCents,0),giftCount:posted.length,firstGiftDate:dates[0]||null,lastGiftDate:dates.at(-1)||null,
    largestGiftCents:posted.reduce((most,item)=>Math.max(most,item.amountCents),0),currentFiscalYear:{label:current,totalCents:total(current)},previousFiscalYear:{label:previous,totalCents:total(previous)},
    openPledgeBalanceCents:open.reduce((sum,item)=>sum+item.balanceCents,0),overduePledgeCents:open.reduce((sum,item)=>sum+item.overdueCents,0)};
}

// Returns the wrapped body the real route would send, or throws {status} for anything that is not a read.
export function syntheticFundraisingResponse(data,verb,path,query){
  if(verb!=='GET')throw Object.assign(new Error('Fundraising is read-only in this synthetic evaluation.'),{status:403,code:'MODULE_READ_ONLY'});
  if(path==='/settings')return {settings:data.settings};
  if(path==='/campaigns')return {campaigns:page(data.campaigns,query,'offset')};
  if(path==='/designations')return {designations:page(data.designations,query,'offset')};
  if(path==='/gifts'){
    const matching=data.gifts.filter(item=>(!query.get('status')||item.status===query.get('status'))&&(!query.get('campaignId')||item.campaignId===query.get('campaignId'))
      &&(!query.get('from')||item.giftDate>=query.get('from'))&&(!query.get('to')||item.giftDate<=query.get('to'))&&(!query.get('partyId')||item.partyId===query.get('partyId')))
      .sort((a,b)=>b.giftDate.localeCompare(a.giftDate)||a.giftId.localeCompare(b.giftId));
    const limit=Math.min(100,Number(query.get('limit')||25)),offset=Number(query.get('cursor')||0),items=matching.slice(offset,offset+limit);
    return {gifts:items,nextCursor:offset+items.length<matching.length?String(offset+items.length):null,asOf:data.asOf};
  }
  const giftMatch=path.match(/^\/gifts\/([^/]+)$/);
  if(giftMatch){
    const item=data.gifts.find(entry=>entry.giftId===giftMatch[1]);
    if(!item)throw Object.assign(new Error('Gift not found.'),{status:404});
    return {gift:item,events:eventsOf(item),receipts:data.receipts.filter(entry=>entry.giftId===item.giftId)};
  }
  if(path==='/pledges')return {pledges:page(data.pledges.filter(item=>!query.get('status')||item.status===query.get('status')),query,'offset')};
  const pledgeMatch=path.match(/^\/pledges\/([^/]+)$/);
  if(pledgeMatch){const item=data.pledges.find(entry=>entry.pledgeId===pledgeMatch[1]);if(!item)throw Object.assign(new Error('Pledge not found.'),{status:404});return {pledge:item};}
  const donorMatch=path.match(/^\/parties\/([^/]+)\/summary$/);
  if(donorMatch)return {summary:donorSummary(data,donorMatch[1])};
  if(path==='/summary')return {summary:summarize(data,query)};
  if(path==='/receipt-profile')return {profile:data.profile};
  if(path==='/receipt-policy')return {policy:null,history:[]};
  if(path==='/statements')return {statements:[],nextCursor:null};
  if(path==='/receipts')return {receipts:data.receipts.filter(item=>(!query.get('status')||item.status===query.get('status'))&&(!query.get('giftId')||item.giftId===query.get('giftId')))};
  const receiptMatch=path.match(/^\/receipts\/([^/]+)$/);
  if(receiptMatch){const item=data.receipts.find(entry=>entry.receiptId===receiptMatch[1]);if(!item)throw Object.assign(new Error('Receipt not found.'),{status:404});return {receipt:item};}
  if(path==='/annual-receipts/preview')return annualPreview(data,query);
  if(path==='/annual-receipts'){
    const matching=data.annualReceipts.filter(item=>(!query.get('status')||item.status===query.get('status'))&&(!query.get('partyId')||item.partyId===query.get('partyId'))
      &&(!query.get('calendarYear')||item.calendarYear===Number(query.get('calendarYear')))).sort((a,b)=>b.createdAt.localeCompare(a.createdAt)||a.annualReceiptId.localeCompare(b.annualReceiptId));
    const limit=Math.min(100,Number(query.get('limit')||25)),offset=Number(query.get('cursor')||0),items=matching.slice(offset,offset+limit).map(({gifts:_gifts,events:_events,...item})=>item);
    return {annualReceipts:items,nextCursor:offset+items.length<matching.length?String(offset+items.length):null};
  }
  const annualMatch=path.match(/^\/annual-receipts\/([^/]+)$/);
  if(annualMatch){const item=data.annualReceipts.find(entry=>entry.annualReceiptId===annualMatch[1]);if(!item)throw Object.assign(new Error('Annual receipt not found.'),{status:404});return {annualReceipt:item};}
  throw Object.assign(new Error('Synthetic evaluation route is unavailable.'),{status:404,code:'NOT_FOUND'});
}

// What the eligibility check would answer: the year's posted payroll gifts per currency, plus a blocker for an active annual receipt.
function annualPreview(data,query){
  const partyId=query.get('partyId'),calendarYear=Number(query.get('calendarYear')),currency=query.get('currency');
  const matching=data.gifts.filter(item=>item.status==='posted'&&item.giftType==='employee_giving'&&item.paymentMethod==='payroll'
    &&item.partyId===partyId&&item.giftDate.startsWith(`${calendarYear}-`)&&(!currency||item.currency===currency));
  const eligible=[...new Set(matching.map(item=>item.currency))].sort().map(code=>{
    const rows=matching.filter(item=>item.currency===code);
    return {currency:code,giftCount:rows.length,totalCents:rows.reduce((sum,row)=>sum+row.amountCents,0)};
  });
  const blockers=[];
  if(!eligible.length)blockers.push({code:'NO_ELIGIBLE_GIFTS',message:'No posted payroll gifts were found for this employee in that year.'});
  for(const item of data.annualReceipts.filter(entry=>entry.partyId===partyId&&entry.calendarYear===calendarYear&&entry.status!=='voided'&&(!currency||entry.currency===currency)))
    blockers.push(item.status==='issued'?{code:'ANNUAL_RECEIPT_ISSUED',message:'An annual receipt is already issued for this year; void it first.'}
      :{code:'ANNUAL_RECEIPT_PREPARED',message:'An annual receipt is already prepared for this year; issue or void it first.'});
  return {partyId,calendarYear,eligible,blockers};
}

// Report builder answers for the offline evaluation: the same dataset and field names as the server, over the synthetic rows.
const reportRows={
  parties:state=>state.parties,opportunities:state=>state.opportunities,
  gifts:state=>state.fundraising.gifts.map(item=>({...item,acknowledgedOn:item.acknowledgement?.acknowledgedOn??null})),pledges:state=>state.fundraising.pledges
};
const reportDate={gifts:'giftDate',pledges:'startDate'};
const isoDay=/^\d{4}-\d{2}-\d{2}$/;
function matches(row,{field,operator,value}){
  const have=row[field];
  if(have===null||have===undefined)return operator==='neq';
  if(operator==='contains')return String(have).toLowerCase().includes(String(value).toLowerCase());
  const left=typeof value==='number'?Number(have):isoDay.test(value)?String(have).slice(0,10):String(have);
  return operator==='eq'?left===value:operator==='neq'?left!==value:operator==='gte'?left>=value:left<=value;
}
export function syntheticDashboardResponse(state,dataset,from,to){
  const rows=(reportRows[dataset]||reportRows.opportunities)(state),column=reportDate[dataset];
  return {dataset,total:rows.filter(row=>!column||((!from||row[column]>=from)&&(!to||row[column]<=to))).length};
}
export function syntheticReportResponse(state,definition){
  const dataset=reportRows[definition?.dataset]?definition.dataset:'parties',columns=definition?.columns||[],filters=definition?.filters||[];
  const rows=reportRows[dataset](state).filter(row=>filters.every(filter=>matches(row,filter)));
  return {dataset,rows:rows.slice(0,100).map(row=>Object.fromEntries(columns.map(name=>[name,row[name]??null]))),truncated:rows.length>100};
}
