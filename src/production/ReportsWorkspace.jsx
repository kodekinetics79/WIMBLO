import React,{useEffect,useRef,useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import ReportSchedules from './ReportSchedules.jsx';
import CrossReports from './CrossReports.jsx';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';
import {formatMoney} from './fundraisingMoney.js';
import {zonedTime} from './workspaceTime.js';
import {isSalesCurrency} from '../../shared/salesMoney.js';
import {IMPORT_LIMITS,DEFAULT_PEOPLE_MAPPING,PEOPLE_IMPORT_FIELDS,readPeopleCsv,normalizePeopleMapping} from '../../shared/peopleCsvMapping.js';
import './WorkspaceSystem.css';

const today=()=>new Date().toISOString().slice(0,10);
const yearStart=()=>`${new Date().getUTCFullYear()}-01-01`;
export const createImportReview=(fileName,source,idempotencyKey=crypto.randomUUID())=>({fileName,source,idempotencyKey});
const allows=(module,action)=>Array.isArray(module?.capabilities)?module.capabilities.includes(action):module?.capabilities?.[action]===true;

// What the report builder may offer. This mirrors DATASETS in server/production/crmReportingService.js (a test pins the names, types and packs).
// Every field is [label, type]; an 'integer' ending in Cents is money. The server stays the authority: it re-validates everything.
const fields=list=>Object.freeze(Object.fromEntries(list.map(([name,label,type,choices])=>[name,Object.freeze({label,type,...(choices?{choices}:{})})])));
export const REPORT_DATASETS=Object.freeze({
  parties:Object.freeze({label:'People and organizations',pack:'core',pulse:'Relationship pulse',dateBasis:'Created date (UTC)',defaultColumns:['displayName','status'],
    fields:fields([['displayName','Name','text'],['status','Status','text'],['createdAt','Created','date']])}),
  tasks:Object.freeze({label:'Tasks',pack:'core',pulse:'Task pulse',dateBasis:'Created date (UTC)',defaultColumns:['title','status','dueAt'],
    fields:fields([['title','Title','text'],['status','Status','text'],['dueAt','Due','date'],['completedAt','Completed','date'],['createdAt','Created','date']])}),
  activities:Object.freeze({label:'Activities',pack:'core',pulse:'Activity pulse',dateBasis:'Activity date (UTC)',defaultColumns:['activityType','summary','occurredAt'],
    fields:fields([['activityType','Activity type','text'],['summary','Summary','text'],['occurredAt','Activity date','date'],['createdAt','Created','date']])}),
  leads:Object.freeze({label:'Leads',pack:'sales',pulse:'Lead pulse',dateBasis:'Created date (UTC)',defaultColumns:['source','status','expectedValueText','currency'],
    fields:fields([['source','Source','text'],['status','Status','text'],['expectedValueCents','Expected value','integer'],['expectedValueText','Expected value with currency (text)','text'],['currency','Currency','text'],
      ['probability','Probability','integer'],['expectedCloseDate','Expected close date','date'],['createdAt','Created','date']])}),
  opportunities:Object.freeze({label:'Opportunities',pack:'sales',pulse:'Pipeline pulse',dateBasis:'Created date (UTC)',defaultColumns:['name','status','amountText','currency'],
    fields:fields([['name','Name','text'],['status','Status','text'],['amountCents','Amount','integer'],['amountText','Amount with currency (text)','text'],['currency','Currency','text'],['probability','Probability','integer'],
      ['expectedCloseDate','Expected close date','date'],['createdAt','Created','date']])}),
  gifts:Object.freeze({label:'Gifts',pack:'fundraising',pulse:'Giving pulse',dateBasis:'Gift date',defaultColumns:['giftDate','amountCents','currency','status','giftType','paymentMethod'],
    fields:fields([['giftType','Gift type','text'],['paymentMethod','Payment method','text'],['giftKind','Gift kind','text'],['status','Status','text'],['currency','Currency','text'],
      ['externalRef','External reference','text'],['amountCents','Amount','integer'],['giftDate','Gift date','date'],['acknowledgedOn','Acknowledged on','date'],['partyId','Donor ID','id'],
      ['campaignId','Campaign ID','id'],['pledgeId','Pledge ID','id'],['createdAt','Created','date']])}),
  pledges:Object.freeze({label:'Pledges',pack:'fundraising',pulse:'Pledge pulse',dateBasis:'Start date',defaultColumns:['name','startDate','amountCents','currency','status','frequency'],
    fields:fields([['name','Name','text'],['status','Status','text'],['frequency','Frequency','text'],['amountCents','Amount','integer'],['installments','Installments','integer'],
      ['currency','Currency','text'],['startDate','Start date','date'],['partyId','Donor ID','id'],['campaignId','Campaign ID','id'],
      ['designationId','Designation ID','id'],['createdAt','Created','date']])}),
  grants:Object.freeze({label:'Grants',pack:'grants',pulse:'Grants pulse',dateBasis:'Application deadline',defaultColumns:['name','stage','currency','requestedCents','awardedCents','applicationDeadline'],
    fields:fields([['name','Name','text'],['stage','Stage','text'],['currency','Currency','text'],['externalRef','Funder reference','text'],['requestedCents','Requested amount','integer'],
      ['awardedCents','Awarded amount','integer'],['applicationDeadline','Application deadline','date'],['submittedOn','Submitted on','date'],['decisionDate','Decision date','date'],
      ['awardPeriodStart','Award period start','date'],['awardPeriodEnd','Award period end','date'],['funderPartyId','Funder ID','id'],['createdAt','Created','date']])}),
  grant_milestones:Object.freeze({label:'Grant milestones',pack:'grants',pulse:'Milestone pulse',dateBasis:'Due date',defaultColumns:['name','kind','status','dueDate','completedOn'],
    fields:fields([['name','Name','text'],['kind','Kind','text'],['status','Status','text'],['dueDate','Due date','date'],['completedOn','Completed on','date'],
      ['grantId','Grant ID','id'],['ownerIdentityId','Owner ID','id'],['createdAt','Created','date']])}),
  // Events and volunteering: date ranges count UTC days, and nothing can be saved until the database accepts these names.
  events:Object.freeze({label:'Events',pack:'events',pulse:'Events pulse',noun:'events',utc:true,savable:false,dateBasis:'Event start date (UTC)',defaultColumns:['name','startsAt','status','confirmed','checkedIn'],
    fields:fields([['name','Name','text'],['startsAt','Starts','date'],['endsAt','Ends','date'],['status','Status','text'],['capacity','Capacity','integer'],['confirmed','Confirmed','integer'],
      ['waitlisted','Waitlisted','integer'],['checkedIn','Checked in','integer'],['cancelled','Cancelled','integer']])}),
  event_registrations:Object.freeze({label:'Event registrations',pack:'events',pulse:'Registration pulse',noun:'event registrations',utc:true,savable:false,dateBasis:'Registration date (UTC)',defaultColumns:['eventName','ticketName','status','createdAt'],
    fields:fields([['eventId','Event ID','id'],['eventName','Event','text'],['eventStartsAt','Event starts','date'],['ticketName','Ticket type','text'],['status','Status','text'],['partyId','Person ID','id'],
      ['createdAt','Registered','date'],['checkedInAt','Checked in','date'],['priceText','Ticket price (text)','text'],['priceMinor','Ticket price (smallest currency unit)','integer'],
      ['creditText','Credits (text)','text'],['creditMinor','Credits (smallest currency unit)','integer'],['dueText','Price after credits (text)','text'],['dueMinor','Price after credits (smallest currency unit)','integer'],
      ['currency','Currency','text'],['currencyScale','Currency decimal places','integer']])}),
  volunteer_signups:Object.freeze({label:'Volunteer shift sign-ups',pack:'volunteer',pulse:'Sign-up pulse',noun:'volunteer shift sign-ups',utc:true,savable:false,dateBasis:'Shift start date (UTC)',defaultColumns:['opportunityName','shiftName','shiftStartsAt','status'],
    fields:fields([['opportunityName','Opportunity','text'],['shiftName','Shift','text'],['shiftStartsAt','Shift starts','date'],['status','Status','text'],['partyId','Person ID','id'],['createdAt','Signed up','date']])}),
  // The volunteer screens keep hours from viewers and need the module switched on, so the report does too.
  volunteer_hours:Object.freeze({label:'Volunteer hours',pack:'volunteer',pulse:'Hours pulse',noun:'volunteer hour entries',utc:true,savable:false,roles:['owner','admin','staff'],requiresEnabled:true,dateBasis:'Service start date (UTC)',
    defaultColumns:['opportunityName','shiftName','status','minutes','startsAt'],
    fields:fields([['opportunityName','Opportunity','text'],['shiftName','Shift','text'],['partyId','Person ID','id'],['status','Status','text'],['minutes','Minutes','integer'],['startsAt','Service starts','date'],['decidedAt','Decided','date']])}),
  // Payments, settlements and campaigns: a recent sign-in is needed, the words never claim money moved or email left.
  // Each has one column, fixed on screen and by the server, that says the record was only a test or that no email went.
  payment_records:Object.freeze({label:'Payment records',pack:'payments',pulse:'Payment record pulse',noun:'payment records',utc:true,savable:false,roles:['owner','admin'],dateBasis:'Record created date (UTC)',
    fixedColumns:['recordType'],defaultColumns:['recordType','status','originalAmountText','createdAt'],
    fields:fields([['recordType','Record type','text'],['status','Status','text',['prepared','cancelled','Test only, no money moved']],['partyId','Person ID','id'],
      ['originalAmountText','Original amount with currency (text)','text'],['originalAmountMinor','Original amount (smallest currency unit)','integer'],['currency','Currency','text'],
      ['currencyScale','Currency decimal places','integer'],['createdAt','Created','date']])}),
  settlements:Object.freeze({label:'Settlements entered by staff',pack:'payments',pulse:'Settlement pulse',noun:'settlements entered by staff',utc:true,savable:false,roles:['owner','admin'],dateBasis:'Settlement entry date (UTC)',
    note:'Amounts are as entered. Refunds, losses and disputes recorded after posting are not shown.',
    fixedColumns:['recordType'],defaultColumns:['recordType','status','grossText','netText','createdAt'],
    fields:fields([['recordType','Record type','text'],['status','Status','text',['Unmatched','Matched','Posted'].map(word=>`${word}, test only, no money moved`)],
      ['grossText','Gross (text)','text'],['feeText','Fee (text)','text'],['refundText','Refund (text)','text'],['lossText','Loss (text)','text'],['netText','Net as entered (text)','text'],
      ['grossMinor','Gross (smallest currency unit)','integer'],['netMinor','Net as entered (smallest currency unit)','integer'],['currency','Currency','text'],['currencyScale','Currency decimal places','integer'],
      ['createdAt','Entered','date'],['postedAt','Posted','date']])}),
  // Real money that staff took and recorded. It is never called a test.
  offline_payments:Object.freeze({label:'Payments recorded by hand',pack:'payments',pulse:'Hand payment pulse',noun:'payments recorded by hand',utc:true,savable:false,roles:['owner','admin'],dateBasis:'First recorded date (UTC)',
    note:'Net is what is still held: money returned is taken off, and a void payment has a net of zero.',
    fixedColumns:['recordType'],defaultColumns:['recordType','status','method','receivedOn','netText'],
    fields:fields([['recordType','Record type','text'],['status','Status','text',['Received','Void']],['paidFor','Payment for','text',['Membership dues','Event ticket']],['partyId','Person ID','id'],['eventName','Event','text'],['termVersion','Membership term number','integer'],
      ['method','Method','text',['Cash','Cheque','Bank transfer']],['reference','Cheque or transfer reference','text'],['amountText','Amount received (text)','text'],
      ['amountMinor','Amount received (smallest currency unit)','integer'],['returnedText','Returned (text)','text'],['returnedMinor','Returned (smallest currency unit)','integer'],
      ['netText','Net held (text)','text'],['netMinor','Net held (smallest currency unit)','integer'],['currency','Currency','text'],['currencyScale','Currency decimal places','integer'],
      ['receivedOn','Received on','date'],['returnedOn','Returned on','date'],['recordedAt','First recorded','date']])}),
  marketing_campaigns:Object.freeze({label:'Marketing campaigns',pack:'marketing',pulse:'Campaign pulse',noun:'marketing campaigns',utc:true,savable:false,roles:['owner','admin','staff'],dateBasis:'Latest change date (UTC)',
    fixedColumns:['emailDelivery'],defaultColumns:['emailDelivery','name','status','recipientCount','testRunAt'],
    fields:fields([['emailDelivery','Email sending','text'],['name','Name','text'],['status','Status','text',['draft','approved']],['recipientCount','Recipients','integer'],['approvedAt','Approved','date'],
      ['testRunAt','Test run, no email sent','date'],['changedAt','Latest change','date']])}),
  memberships:Object.freeze({label:'Program memberships',pack:'membership',pulse:'Membership pulse',noun:'program memberships',utc:true,savable:false,roles:['owner','admin','staff'],dateBasis:'Start date (UTC)',defaultColumns:['planName','status','startsOn','endsOn'],
    fields:fields([['planName','Plan','text'],['status','Status','text'],['partyId','Person ID','id'],['startsOn','Starts on','date'],['endsOn','Ends on','date'],['cancelledOn','Cancelled on','date']])}),
  membership_dues:Object.freeze({label:'Membership dues',pack:'membership',pulse:'Dues pulse',noun:'membership dues assessments',utc:true,savable:false,roles:['owner','admin'],dateBasis:'Assessment date (UTC)',defaultColumns:['status','amountText','assessedAt'],
    fields:fields([['enrollmentId','Enrollment ID','id'],['status','Status','text'],['amountText','Amount with currency (text)','text'],['amountMinor','Amount (smallest currency unit)','integer'],['currency','Currency','text'],
      ['currencyScale','Currency decimal places','integer'],['assessedAt','Assessed','date']])}),
  service_cases:Object.freeze({label:'Service cases',pack:'service',pulse:'Case pulse',noun:'service cases',utc:true,savable:false,roles:['owner','admin','staff'],dateBasis:'Opened date (UTC)',defaultColumns:['queueName','status','openedAt','closedAt'],
    fields:fields([['queueName','Queue','text'],['status','Status','text'],['openedAt','Opened','date'],['lastChangedAt','Last changed','date'],['closedAt','Closed','date'],['reopenedCount','Times reopened','integer'],['dueAt','Deadline','date'],['escalated','Escalated','text']])})
});
// The same datasets with the workspace's words in their labels. Keys, types and packs never change.
export function reportDatasets({person,organization,donor,gift,opportunity,volunteer,case:cases}){
  const worded=(spec,changes,labels={})=>({...spec,...changes,fields:Object.fromEntries(Object.entries(spec.fields)
    .map(([name,field])=>[name,labels[name]?{...field,label:labels[name]}:field]))});
  const base=REPORT_DATASETS,donorId=`${donor.singular} ID`,giftDate=`${gift.singular} date`;
  // A renamed dataset carries its own mid-sentence form, so a saved word such as NGOs keeps its capitals.
  const named=(spec,label,caption)=>label===spec.label?{label}:{label,caption};
  const personId={partyId:`${person.singular} ID`};
  const steward=volunteer.singular==='Volunteer'?null:lower(volunteer.singular),matters=cases.singular==='Case'&&cases.plural==='Cases'?null:`service ${lower(cases.plural)}`;
  const signups=steward&&`${steward} shift sign-ups`,hours=steward&&`${steward} hour entries`;
  return {...base,
    event_registrations:worded(base.event_registrations,{},personId),memberships:worded(base.memberships,{},personId),payment_records:worded(base.payment_records,{},personId),
    offline_payments:worded(base.offline_payments,{},personId),
    volunteer_signups:worded(base.volunteer_signups,steward?{label:`${volunteer.singular} shift sign-ups`,noun:signups,caption:signups}:{},personId),
    volunteer_hours:worded(base.volunteer_hours,steward?{label:`${volunteer.singular} hours`,noun:hours,caption:`${steward} hours`}:{},personId),
    service_cases:worded(base.service_cases,matters?{label:`Service ${lower(cases.plural)}`,noun:matters,caption:matters,pulse:`${cases.singular} pulse`}:{}),
    parties:worded(base.parties,named(base.parties,`${person.plural} and ${lower(organization.plural)}`,`${lower(person.plural)} and ${lower(organization.plural)}`)),
    opportunities:worded(base.opportunities,named(base.opportunities,opportunity.plural,lower(opportunity.plural))),
    gifts:worded(base.gifts,{...named(base.gifts,gift.plural,lower(gift.plural)),pulse:gift.singular==='Gift'?base.gifts.pulse:`${gift.singular} pulse`,dateBasis:giftDate},
      {giftType:`${gift.singular} type`,giftKind:`${gift.singular} kind`,giftDate,partyId:donorId}),
    pledges:worded(base.pledges,{},{partyId:donorId})};
}
const MAX_FILTERS=10,MAX_TEXT=500,MAX_COLUMNS=20;
const OPERATORS=Object.freeze({text:['eq','neq','contains'],integer:['eq','neq','gte','lte'],id:['eq','neq'],date:['eq','neq','gte','lte']});
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const importCountKeys=['rowCount','validCount','invalidCount','insertedCount','updatedCount','unchangedCount'];
const confirmedPeopleBatch=(batch,expected)=>Boolean(batch&&batch.status==='committed'&&UUID.test(batch.batchId)&&
  /^[a-f0-9]{64}$/.test(batch.sourceSha256)&&Number.isSafeInteger(batch.version)&&batch.version>=2&&
  importCountKeys.every(key=>Number.isSafeInteger(batch[key])&&batch[key]>=0)&&batch.rowCount>0&&batch.rowCount<=IMPORT_LIMITS.maxRows&&
  batch.validCount===batch.rowCount&&batch.invalidCount===0&&batch.insertedCount+batch.updatedCount+batch.unchangedCount===batch.validCount&&
  (batch.entityType===undefined||batch.entityType==='people')&&(batch.sourceSystem===undefined||batch.sourceSystem==='wimblo-ui')&&
  (!expected||(batch.batchId===expected.batchId&&batch.sourceSha256===expected.sourceSha256&&batch.version===expected.version+1&&
    importCountKeys.every(key=>batch[key]===expected[key])))&&
  (batch.reversal===undefined||(batch.reversal?.batchId===batch.batchId&&batch.reversal.entityType==='people'&&
    batch.updatedCount===0&&batch.unchangedCount===0&&batch.reversal.reversedCount===batch.insertedCount&&batch.insertedCount>0&&
    typeof batch.reversal.reversedAt==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(batch.reversal.reversedAt)&&
    Number.isFinite(Date.parse(batch.reversal.reversedAt)))));
export const operatorsForType=type=>OPERATORS[type]?[...OPERATORS[type]]:[];
const isoDate=value=>typeof value==='string'&&!value.startsWith('0000-')&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&!Number.isNaN(Date.parse(`${value}T00:00:00Z`))&&new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);
const isMoney=(spec,name)=>spec.fields[name]?.type==='integer'&&/Cents$/.test(name);

// A manager’s manual CSV grant applies only to enabled Core datasets.
export function reportAccessForDataset(modules,role,dataset,membership){
  const pack=REPORT_DATASETS[dataset]?.pack??'core',core=modules.find(item=>item.code==='core'),owner=pack==='core'?null:modules.find(item=>item.code===pack),
    staff=['owner','admin','staff'].includes(role),admin=['owner','admin'].includes(role),packWrite=owner===null||allows(owner,'write'),packExport=owner===null||allows(owner,'export');
  const managerExport=role==='staff'&&membership?.role===role&&membership.status==='active'&&membership.coreProfile==='manager'&&membership.coreExport===true
    &&REPORT_DATASETS[dataset]?.pack==='core'&&core?.state==='enabled'&&allows(core,'read');
  return {dataset,canImport:admin&&allows(core,'write'),canSave:REPORT_DATASETS[dataset]?.savable!==false&&staff&&allows(core,'write')&&packWrite,canExport:(admin||managerExport)&&allows(core,'export')&&packExport};
}
export function reportAccessForModules(modules,role,membership){
  const sales=modules.find(item=>item.code==='sales');
  return reportAccessForDataset(modules,role,sales?.state!=='disabled'&&allows(sales,'read')?'opportunities':'parties',membership);
}
// Datasets the caller may pick: people with core read, and a pack's datasets only while that pack reads and is not disabled.
export function availableReportDatasets(modules,role,membership){
  const core=modules.find(item=>item.code==='core');
  if(!allows(core,'read'))return [];
  return Object.entries(REPORT_DATASETS).filter(([,spec])=>{
    if(spec.roles&&!spec.roles.includes(role))return false;
    if(spec.pack==='core')return true;
    const owner=modules.find(item=>item.code===spec.pack);
    return allows(owner,'read')&&owner.state!=='disabled'&&(!spec.requiresEnabled||(allows(owner,'write')&&allows(core,'write')));
  }).map(([dataset,spec])=>{const access=reportAccessForDataset(modules,role,dataset,membership);return {dataset,label:spec.label,canSave:access.canSave,canExport:access.canExport};});
}

export const reportColumnLabel=(spec,name,columns)=>{
  const label=spec.fields[name]?.label??name;
  return isMoney(spec,name)&&!columns.includes('currency')?`${label} (cents)`:label;
};
const filterFieldLabel=(spec,name)=>isMoney(spec,name)?`${spec.fields[name].label} (cents)`:spec.fields[name].label;
function reportDisplay(locale,displayTimezone,defaultCurrency){
  const text=value=>typeof value==='string'?value.trim():'';
  let language='en-US',zone='UTC';
  const tag=text(locale),requested=text(displayTimezone),currency=text(defaultCurrency);
  if(tag&&tag.length<=64){
    try{language=Intl.DateTimeFormat.supportedLocalesOf(tag)[0]||language;}catch{}
  }
  if(requested&&requested.length<=64&&!/^[+-]/.test(requested)){
    try{zone=new Intl.DateTimeFormat(language,{timeZone:requested}).resolvedOptions().timeZone;}catch{}
  }
  const clock=new Intl.DateTimeFormat(language,{timeZone:zone,dateStyle:'medium',timeStyle:'short'});
  return {locale:language,zone,currency:/^[a-zA-Z]{3}$/.test(currency)?currency.toUpperCase():'USD',clock};
}
// Money shows in the row's own currency only when the currency column was selected; otherwise the integer is shown as it is.
export function formatReportCell(spec,name,row,{columns=[],locale,clock,zone}={}){
  const value=row?.[name];
  if(value===null||value===undefined)return '—';
  if(spec.pack==='sales'&&isMoney(spec,name)&&columns.includes('currency')&&!isSalesCurrency(row.currency))return '—';
  if(isMoney(spec,name)&&columns.includes('currency')&&typeof row.currency==='string'&&row.currency&&Number.isSafeInteger(value))return formatMoney(value,row.currency,locale);
  if(spec.fields[name]?.type==='date'&&clock&&typeof value==='string'&&/T.*(?:Z|[+-]\d\d:\d\d)$/.test(value)&&Number.isFinite(Date.parse(value)))
    return spec.utc?zonedTime(value,zone,locale):clock.format(new Date(value));
  return String(value);
}

// Turns what was typed into the exact definition the server accepts, or says what is wrong, field by field.
export function buildReportDefinition({dataset,columns,filters=[],dateRange,sort}){
  const spec=REPORT_DATASETS[dataset],errors={columns:'',filters:{},form:''};
  if(!Object.hasOwn(REPORT_DATASETS,dataset))return {ok:false,errors:{...errors,form:'Choose a report dataset.'}};
  if(dateRange!==undefined){
    const {from,to}=dateRange??{};
    if(!from||!to)errors.dateRange='Enter both dates or clear the date range.';
    else if(!isoDate(from)||!isoDate(to))errors.dateRange='Enter real dates for both ends of the range.';
    else if(from>to)errors.dateRange='Through date must be on or after From date.';
    else if(Date.parse(to)-Date.parse(from)>366*86400000)errors.dateRange='Choose dates no more than 366 days apart.';
  }
  if(sort!==undefined&&(!Object.hasOwn(spec.fields,sort?.field)||!['asc','desc'].includes(sort?.direction)))errors.sort='Choose a sort field and direction for this dataset.';
  if(!Array.isArray(columns)||columns.length<1)errors.columns='Choose at least one column.';
  else if(columns.length>MAX_COLUMNS||new Set(columns).size!==columns.length)errors.columns=`Choose up to ${MAX_COLUMNS} different columns.`;
  else if(columns.some(name=>!Object.hasOwn(spec.fields,name)))errors.columns='A selected column is unknown for this dataset.';
  if(filters.length>MAX_FILTERS)errors.form=`Use at most ${MAX_FILTERS} filters.`;
  const typed=filters.slice(0,MAX_FILTERS).map((filter,index)=>{
    const field=Object.hasOwn(spec.fields,filter.field)?spec.fields[filter.field]:null,fail=message=>{errors.filters[index]=message;return null;};
    if(!field)return fail('Choose a column to filter on.');
    if(!operatorsForType(field.type).includes(filter.operator))return fail('That operator does not apply to this type of column.');
    const text=String(filter.value??'');
    if(!text.trim())return fail('Enter a value.');
    if(field.choices&&filter.operator!=='contains'&&!field.choices.includes(text))return fail('Choose one of the listed values.');
    if(field.type==='text')return text.length>MAX_TEXT?fail(`Use ${MAX_TEXT} characters or fewer.`):{field:filter.field,operator:filter.operator,value:text};
    const value=text.trim();
    if(field.type==='integer')return /^-?\d+$/.test(value)&&Number.isSafeInteger(Number(value))?{field:filter.field,operator:filter.operator,value:Number(value)}:fail('Enter a whole number.');
    if(field.type==='id')return UUID.test(value)?{field:filter.field,operator:filter.operator,value}:fail('Enter the full identifier (a UUID).');
    return isoDate(value)?{field:filter.field,operator:filter.operator,value}:fail('Enter a real date.');
  });
  const ok=!errors.columns&&!errors.form&&!errors.dateRange&&!errors.sort&&!Object.keys(errors.filters).length;
  return ok?{ok,errors,definition:{dataset,columns:[...(spec.fixedColumns??[]).filter(name=>!columns.includes(name)),...columns],...(typed.length?{filters:typed}:{}),
    ...(dateRange?{dateRange:{from:dateRange.from,to:dateRange.to}}:{}),...(sort?{sort:{field:sort.field,direction:sort.direction}}:{})}}:{ok,errors};
}


const blankBuilder=(dataset,offline)=>{
  const spec=REPORT_DATASETS[dataset];
  const columns=spec.defaultColumns.map(name=>offline&&name==='amountText'?'amountCents':name);
  return {dataset,columns,filters:[]};
};
const OPERATOR_LABELS={eq:'is',neq:'is not',contains:'contains'};
const operatorLabel=(type,operator)=>operator==='gte'?(type==='date'?'on or after':'at least')
  :operator==='lte'?(type==='date'?'on or before':'at most'):OPERATOR_LABELS[operator];

// Plain functions (not components) so the form's fields stay in the one tree the tests and the tab order see.
function filterRow({spec,filter,index,currency,failure,onChange,onRemove}){
  const type=spec.fields[filter.field].type,id=`report-filter-${index}`,choices=filter.operator==='contains'?undefined:spec.fields[filter.field].choices;
  const control={id:`${id}-value`,name:`filterValue-${index}`,value:filter.value,'aria-invalid':failure?'true':undefined,'aria-describedby':failure?`${id}-error`:undefined,
    onChange:event=>onChange({value:event.target.value})};
  return <div className="report-filter-row" key={index}>
    <div className="report-field"><label htmlFor={`${id}-field`}>Column {index+1}</label>
      <select id={`${id}-field`} name={`filterField-${index}`} value={filter.field} onChange={event=>onChange({field:event.target.value})}>
        {Object.keys(spec.fields).map(name=><option key={name} value={name}>{filterFieldLabel(spec,name)}</option>)}</select></div>
    <div className="report-field"><label htmlFor={`${id}-operator`}>Condition {index+1}</label>
      <select id={`${id}-operator`} name={`filterOperator-${index}`} value={filter.operator} onChange={event=>onChange({operator:event.target.value})}>
        {operatorsForType(type).map(operator=><option key={operator} value={operator}>{operatorLabel(type,operator)}</option>)}</select></div>
    <div className="report-field"><label htmlFor={`${id}-value`}>Value {index+1}</label>
      {choices?<select {...control}><option value="">Choose a value</option>{choices.map(choice=><option key={choice} value={choice}>{choice}</option>)}</select>
        :<input {...control} type={type==='date'?'date':'text'} inputMode={type==='integer'?'numeric':undefined} maxLength={MAX_TEXT} placeholder={filter.field==='currency'?currency:undefined}/>}
      {failure?<small id={`${id}-error`} className="fr-error" role="alert">{failure}</small>:null}</div>
    <button type="button" className="prod-secondary" onClick={onRemove}>Remove filter {index+1}</button>
  </div>;
}

function previewTable({spec,shown,display,prepared=false,fullExport=false}){
  if(shown?.status!=='ready')return null;
  if(!shown.rows.length)return <p role="status">No rows match this definition.</p>;
  return <>
    <div className="report-table-wrap"><table className="report-table"><caption>{prepared?'Prepared report':`Preview of ${spec.caption??spec.label.toLowerCase()}`}</caption>
      <thead><tr>{shown.columns.map(name=><th key={name} scope="col">{reportColumnLabel(spec,name,shown.columns)}</th>)}</tr></thead>
      <tbody>{shown.rows.map((row,index)=><tr key={index}>{shown.columns.map(name=><td key={name} className={isMoney(spec,name)?'report-num':undefined}>
        {formatReportCell(spec,name,row,{columns:shown.columns,locale:display.locale,clock:display.clock,zone:display.zone})}</td>)}</tr>)}</tbody></table></div>
    {shown.truncated?<p role="status">Only the first rows are shown. More rows exist.{fullExport?' Export the complete file to see them all.':null}</p>:null}
  </>;
}

export default function ReportsWorkspace({client,modules=[],role='viewer',membership,initialDashboard=null,locale,displayTimezone,defaultCurrency,synthetic=false,onOpenImport}){
  // The offline preview has no task, activity or lead report data.
  const offline=synthetic||client?.synthetic;
  const {terms}=useWording(),datasets=reportDatasets(terms);
  const people=lower(terms.person.plural),organizations=lower(terms.organization.plural);
  const defaults=reportAccessForModules(modules,role,membership),[picked,setPicked]=useState(null),
    options=availableReportDatasets(modules,role,membership).filter(item=>!offline||!(['tasks','activities','leads'].includes(item.dataset)||REPORT_DATASETS[item.dataset].utc))
      .map(item=>({...item,label:datasets[item.dataset].label})),
    dataset=picked&&options.some(item=>item.dataset===picked)?picked:defaults.dataset,baseSpec=datasets[dataset],
    spec=offline&&dataset==='opportunities'?{...baseSpec,fields:Object.fromEntries(Object.entries(baseSpec.fields).filter(([key])=>key!=='amountText'))}:baseSpec,
    {canImport:roleCanImport,canSave,canExport}=reportAccessForDataset(modules,role,dataset,membership);
  const core=modules.find(item=>item.code==='core');
  const canImport=roleCanImport&&!synthetic&&!client?.synthetic&&(core?.state===undefined||core.state==='enabled')
    &&(!membership?.status||membership.status==='active');
  const config=core?.config;
  const display=reportDisplay(locale??config?.locale,displayTimezone??config?.displayTimezone,defaultCurrency??config?.defaultCurrency);
  const enabled=code=>modules.some(item=>item.code===code&&(item.state===undefined||item.state==='enabled'));
  const showPipelineScope=!offline&&spec.pack==='sales';
  const owner=spec.utc?modules.find(item=>item.code===spec.pack):null,pausedModule=(spec.utc?[owner,core]:[]).find(item=>item?.state&&item.state!=='enabled')?.name??'';
  const workReport=['tasks','activities'].includes(dataset);
  const managerWorkExport=role==='staff'&&canExport&&workReport;
  // The same work definition can return different rows as Sales access changes.
  const reportScope=workReport&&options.some(item=>item.dataset==='leads')?dataset+'-with-sales':dataset;
  const showSchedules=!offline&&['owner','admin'].includes(role)&&allows(core,'read')&&enabled('core');
  const scheduleWrite=allows(core,'write'),scheduleOptions=options.filter(item=>enabled(REPORT_DATASETS[item.dataset].pack));
  const [builderState,setBuilder]=useState(()=>blankBuilder(dataset,offline)),builder=builderState.dataset===dataset?builderState:blankBuilder(dataset,offline),{columns,filters,dateRange,sort}=builder;
  const reportsRequest=useRef(null),reportsHeading=useRef(null);
  const exportScope=useRef(null),builderHeading=useRef(null),fromInput=useRef(null),throughInput=useRef(null);
  const [dashboard,setDashboard]=useState(initialDashboard),[dashboardFor,setDashboardFor]=useState(initialDashboard?reportScope:null),[dashboardFailed,setDashboardFailed]=useState(''),
    [error,setError]=useState(''),[preview,setPreview]=useState(null),[buildErrors,setBuildErrors]=useState(null),[reconciliation,setReconciliation]=useState(null),
    [reconciliationReason,setReconciliationReason]=useState(''),[importPreview,setImportPreview]=useState(null),[fileName,setFileName]=useState(''),[reportName,setReportName]=useState(''),
    [saved,setSaved]=useState(''),[savedPage,setSavedPage]=useState(null),
    [importSaved,setImportSaved]=useState(null),[importBusy,setImportBusy]=useState(false),[importMapping,setImportMapping]=useState(null),review=useRef(null),fileInput=useRef(null),previewRun=useRef(0),fileRun=useRef(0),previewedReview=useRef(null),reconciliationReview=useRef(null),commitRunning=useRef(false),importClient=useRef(client);
  useEffect(()=>{
    setPreview(null);importClient.current=client;fileRun.current++;review.current=null;commitRunning.current=false;
    setImportBusy(false);setFileName('');setImportMapping(null);clearImportApproval();if(fileInput.current)fileInput.current.value='';
    return()=>{previewRun.current++;importClient.current=null;fileRun.current++;review.current=null;previewedReview.current=null;reconciliationReview.current=null;};
  },[client]);
  async function load(signal){
    setError('');
    try{
      const result=await client.request(`/crm/dashboard?dataset=${dataset}&from=${yearStart()}&to=${today()}`,{signal});
      setDashboard(result.dashboard);setDashboardFor(reportScope);setDashboardFailed('');
    }catch(e){if(e.name!=='AbortError'){setError(e.message);setDashboardFailed(reportScope);}}
  }
  const hold=useLoadFocus();
  const savedReports=savedPage?.client===client?savedPage:{status:'loading',reports:[]};
  async function loadSavedReports(trail){
    if(importClient.current!==client)return;
    const paging=Array.isArray(trail),history=trail??[],before=history.at(-1);
    if(paging)hold.start();
    const controller=new AbortController();
    reportsRequest.current?.abort();
    reportsRequest.current=controller;
    setSavedPage(paging?{...savedReports,paging:true,pageError:false}:null);
    try{
      const url='/crm/reports?limit=100'+(before?'&before='+encodeURIComponent(before):'');
      const {reports,hasMore=false}=await client.request(url,{signal:controller.signal});
      if(controller.signal.aborted||reportsRequest.current!==controller)return;
      if(!Array.isArray(reports)||reports.length>100||typeof hasMore!=='boolean'||(hasMore&&!reports.length)
        ||reports.some(row=>!row||typeof row.reportId!=='string'||!UUID.test(row.reportId)||typeof row.name!=='string')
        ||new Set(reports.map(row=>row.reportId)).size!==reports.length||history.includes(reports.at(-1)?.reportId))throw new Error();
      setSavedPage({client,status:'ready',reports,hasMore,history,focus:paging&&hold.settle()});
    }catch(error){
      if(controller.signal.aborted||reportsRequest.current!==controller)return;
      const retry=paging&&![401,403,404,409].includes(error?.status);
      setSavedPage(retry?{...savedReports,paging:false,pageError:true}:{client,status:'error',reports:[]});
    }
  }
  useEffect(()=>{
    loadSavedReports();
    return()=>{reportsRequest.current?.abort();reportsRequest.current=null;};
  },[client]);
  useEffect(()=>{const free=hold.claim();if(free&&savedReports.focus)reportsHeading.current?.focus();},[savedReports.history]);
  function openSavedReport(report){
    const definition=report.definition;
    if(!options.some(item=>item.dataset===definition?.dataset)||!Array.isArray(definition.filters??[])||definition.filters?.some(filter=>!filter)
      ||!buildReportDefinition({...definition,filters:definition.filters??[]}).ok){
      setError('This saved definition cannot be opened in this report builder.');return;
    }
    previewRun.current++;setPicked(definition.dataset);
    setBuilder({dataset:definition.dataset,columns:[...definition.columns],dateRange:definition.dateRange,sort:definition.sort,
      filters:(definition.filters??[]).map(filter=>({...filter,value:String(filter.value)}))});
    setReportName(report.name);setPreview(null);setBuildErrors(null);setError('');setSaved(`Loaded ${report.name}.`);
    builderHeading.current?.focus();
  }
  // The dashboard belongs to one dataset; a seeded dashboard is only trusted for the dataset it was seeded for.
  useEffect(()=>{if(dashboardFor===reportScope)return undefined;const controller=new AbortController();load(controller.signal);return()=>controller.abort();},[client,reportScope]);
  const pulse=dashboardFor===reportScope?'ready':dashboardFailed===reportScope?'error':'loading',key=JSON.stringify([reportScope,columns,filters,dateRange,sort]);
  function update(next){
    previewRun.current++;
    setPreview(current=>current&&current.status!=='error'?{status:'stale'}:null);
    setBuildErrors(null);setSaved('');setBuilder({...builder,...next});
  }
  function changeDate(endpoint,value){
    const range={...dateRange,[endpoint]:value};
    update({dateRange:range.from||range.to?range:undefined});
  }
  useEffect(()=>{
    if(buildErrors?.dateRange)(isoDate(dateRange?.from)?throughInput:fromInput).current?.focus();
  },[buildErrors]);
  function chooseDataset(event){
    const next=event.target.value;
    if(!options.some(item=>item.dataset===next)||next===dataset)return;
    previewRun.current++;setPicked(next);setBuilder(blankBuilder(next,offline));setPreview(null);setBuildErrors(null);setDashboardFailed('');setError('');setSaved('');
  }
  function toggleColumn(name){
    const has=columns.includes(name);
    if(spec.fixedColumns?.includes(name)||(has&&columns.length===1))return;
    update({columns:has?columns.filter(item=>item!==name):[...columns,name]});
  }
  const addFilter=()=>{if(filters.length<MAX_FILTERS)update({filters:[...filters,{field:Object.keys(spec.fields)[0],operator:'eq',value:''}]});};
  const removeFilter=index=>update({filters:filters.filter((_,at)=>at!==index)});
  const changeFilter=(index,change)=>update({filters:filters.map((filter,at)=>{
    if(at!==index)return filter;
    return change.field&&change.field!==filter.field?{field:change.field,operator:'eq',value:''}:{...filter,...change};
  })});
  function definition(){
    const built=buildReportDefinition(builder);
    setBuildErrors(built.ok?null:built.errors);
    return built.ok?built.definition:null;
  }
  async function runPreview(event){
    event?.preventDefault?.();
    const body=definition();
    if(!body)return;
    const run=++previewRun.current;
    setPreview({key,status:'loading'});
    try{
      const result=await client.request('/crm/reports/execute',{method:'POST',body:{definition:body}});
      if(run===previewRun.current)setPreview({key,status:'ready',columns:body.columns,rows:result.rows||[],truncated:Boolean(result.truncated)});
    }catch(e){if(run===previewRun.current&&e?.name!=='AbortError')setPreview({key,status:'error',message:e.message});}
  }
  function clearImportApproval(){previewedReview.current=null;reconciliationReview.current=null;setImportPreview(null);setReconciliation(null);setReconciliationReason('');setImportSaved(null);setError('');}
  async function selectFile(event){
    if(importClient.current!==client||!canImport||commitRunning.current)return;
    const file=event.target.files?.[0];if(!file)return;
    const run=++fileRun.current;review.current=null;setImportMapping(null);setFileName('');clearImportApproval();
    try{
      if(file.size>IMPORT_LIMITS.maxBytes)throw new Error('CSV byte limit was exceeded. Choose a file no larger than 4 MiB.');
      const source=typeof file.arrayBuffer==='function'?new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(await file.arrayBuffer()):await file.text();
      if(run!==fileRun.current)return;
      const {headers}=readPeopleCsv(source),mapping=Object.fromEntries(Object.entries(DEFAULT_PEOPLE_MAPPING).map(([field,header])=>[field,headers.includes(header)?header:'']));
      review.current={...createImportReview(file.name,source),headers,mapping};setFileName(file.name);setImportMapping(mapping);
    }catch(e){if(run===fileRun.current)setError(e.message);}
  }
  function changeImportMapping(field,header){
    if(importClient.current!==client||!canImport||!review.current||commitRunning.current)return;
    const mapping={...review.current.mapping,[field]:header};
    review.current={...review.current,mapping,idempotencyKey:crypto.randomUUID()};setImportMapping(mapping);clearImportApproval();
  }
  function importPath(path,draft){
    const mapping=normalizePeopleMapping(draft.mapping,draft.headers);
    // A mapped people file never implicitly links an unselected existing_party_id column.
    return !draft.headers.includes('existing_party_id')&&JSON.stringify(mapping)===JSON.stringify(DEFAULT_PEOPLE_MAPPING)?path:`${path}?mapping=${encodeURIComponent(JSON.stringify(mapping))}`;
  }
  async function reviewImportConflict(draft){
    const result=await client.request(importPath('/crm/imports/mappings/review',draft),{method:'POST',body:draft.source,headers:{'Content-Type':'text/csv','X-Source-System':'wimblo-ui'}});
    if(review.current!==draft)return null;
    const conflict=result.conflicts?.[0]||null;setReconciliation(conflict);reconciliationReview.current=conflict?draft:null;return conflict;
  }
  function recordCommittedImport(batch,expected){
    if(!confirmedPeopleBatch(batch,expected)){
      setError('The commit result could not be confirmed. Keep this file and retry the same import.');
      return false;
    }
    review.current=null;previewedReview.current=null;
    setImportMapping(null);setFileName('');setImportPreview(null);
    if(fileInput.current)fileInput.current.value='';
    setImportSaved(batch);
    return true;
  }
  async function previewImport(){
    const draft=review.current;if(importClient.current!==client||!canImport||!draft||commitRunning.current)return;
    clearImportApproval();
    try{
      const result=await client.request(importPath('/crm/imports/preview',draft),{method:'POST',body:draft.source,headers:{'Content-Type':'text/csv','Idempotency-Key':draft.idempotencyKey,'X-Source-System':'wimblo-ui'}});
      if(review.current!==draft)return;
      if(result.batch?.status==='committed'){
        if(recordCommittedImport(result.batch))await load();
        return;
      }
      setImportPreview(result.batch);previewedReview.current=draft;
    }catch(e){
      if(review.current!==draft)return;
      if(e.status===409){try{const conflict=await reviewImportConflict(draft);if(review.current===draft)setError(conflict?'The import target changed after its last mapping. Review the exact saved target before continuing.':'The import preview is stale, but no reviewable mapping conflict was found.');}catch(reviewError){if(review.current===draft)setError(reviewError.message);}}
      else setError(e.message);
    }
  }
  async function reconcileImport(){
    const draft=review.current;if(importClient.current!==client||!canImport||!draft||draft!==reconciliationReview.current||!reconciliation||reconciliationReason.trim().length<10||commitRunning.current)return;
    setError('');commitRunning.current=true;setImportBusy(true);
    try{
      await client.request('/crm/imports/mappings/reconcile',{method:'POST',body:{reviewedToken:reconciliation.reviewedToken,reason:reconciliationReason.trim()}});
      if(review.current===draft){setReconciliation(null);reconciliationReview.current=null;setReconciliationReason('');commitRunning.current=false;await previewImport();}
    }catch(e){if(review.current===draft)setError(e.status===409?'This reconciliation review is stale. Review the import conflict again.':e.message);}
    finally{if(importClient.current===client){commitRunning.current=false;setImportBusy(false);}}
  }
  async function commitImport(){
    const draft=review.current;
    if(importClient.current!==client||!canImport||!importPreview||importPreview.invalidCount||!draft||draft!==previewedReview.current||commitRunning.current)return;
    setError('');setImportSaved(null);setImportBusy(true);commitRunning.current=true;
    try{
      const {batch}=await client.request(importPath(`/crm/imports/${importPreview.batchId}/commit`,draft),{method:'POST',body:draft.source,headers:{'Content-Type':'text/csv','Idempotency-Key':draft.idempotencyKey,'X-Source-System':'wimblo-ui','If-Match':String(importPreview.version),'X-Source-SHA256':importPreview.sourceSha256}});
      if(review.current!==draft)return;
      if(recordCommittedImport(batch,importPreview))await load();
    }catch(e){
      if(review.current===draft){
        if(e.status===409){review.current={...draft,idempotencyKey:crypto.randomUUID()};clearImportApproval();}
        setError(e.status===409?'The import preview is stale. Preview the exact file again.':e.message);
      }
    }
    finally{if(importClient.current===client){commitRunning.current=false;setImportBusy(false);}}
  }
  async function saveReport(event){
    event.preventDefault();setError('');setSaved('');
    const body=definition();
    if(!body)return;
    try{
      await client.request('/crm/reports',{method:'POST',body:{name:reportName,definition:body}});
      if(importClient.current!==client)return;
      setSaved('Report definition saved.');await loadSavedReports();
    }catch(e){if(importClient.current===client)setError(e.message);}
  }
  exportScope.current={client,key,canExport,membershipId:membership?.membershipId};
  function exportAllowed(){
    const live=exportScope.current;
    return canExport&&live.canExport&&importClient.current===client&&live.client===client&&live.key===key&&live.membershipId===membership?.membershipId;
  }
  async function exportCsv(){
    if(!exportAllowed())return;
    const body=definition();
    if(!body)return;
    try{
      const csv=await client.request('/crm/exports',{method:'POST',body:{definition:body},response:'text'});
      if(!exportAllowed())return;
      const blob=new Blob([csv],{type:'text/csv;charset=utf-8'}),url=URL.createObjectURL(blob),anchor=document.createElement('a');
      anchor.href=url;anchor.download=`wimblo-${dataset}.csv`;anchor.click();URL.revokeObjectURL(url);
    }catch(e){if(exportAllowed())setError(e.message);}
  }
  const shown=preview&&preview.key===key?preview:null,stale=preview?.status==='stale';
  let validImportMapping=false;try{if(review.current){normalizePeopleMapping(review.current.mapping,review.current.headers);validImportMapping=true;}}catch{}
  return <section className="reports-workspace" aria-labelledby="reports-title">
    <header className="prod-page-head"><div><span className="prod-eyebrow">Governed insight</span><h1 id="reports-title">Reports &amp; data exchange</h1></div></header>
    {error?<p className="prod-inline-error" role="alert">{error}</p>:null}{saved?<p role="status">{saved}</p>:null}
    <div className="report-layout">
      <article><h2>{spec.pulse}</h2><p className="report-hint">Year to date</p>
        {pulse==='loading'?<p role="status">Calculating the dashboard…</p>:pulse==='error'?<p role="status">Dashboard unavailable.</p>
          :<p className="report-number">{dashboard?.total??0}<small> {spec.noun??(dataset==='gifts'?lower(terms.gift.plural):dataset==='opportunities'?lower(terms.opportunity.plural):dataset)} in range</small></p>}</article>
      <form className="report-builder" aria-label="Report definition" noValidate onSubmit={runPreview}><h2 ref={builderHeading} tabIndex={-1}>Build a report</h2>
        <p id="report-display" className="report-hint">Locale {display.locale} · Time zone {display.zone} · Default currency {display.currency}</p>
        {options.length>1?<div className="report-field"><label htmlFor="report-dataset">Dataset</label>
          <select id="report-dataset" name="dataset" value={dataset} onChange={chooseDataset} aria-describedby={showPipelineScope?'report-pipeline-scope':undefined}>
            {options.map(item=><option key={item.dataset} value={item.dataset}>{item.label}</option>)}</select></div>:null}
        {pausedModule?<p role="status">{pausedModule} is paused. These figures include only what was recorded before the pause.</p>:null}
        {spec.note?<p className="report-hint">{spec.note}</p>:null}
        {showPipelineScope?<p id="report-pipeline-scope" className="report-hint">This report covers all pipelines you can access, regardless of your Sales board selection. Use the text column to show amounts with their currency. Cents columns and filters apply only to two-decimal currencies. Amounts with unknown units stay blank.</p>:null}
        <fieldset className="report-columns" aria-describedby={buildErrors?.columns?'report-columns-error':undefined}><legend>Columns</legend>
          {Object.entries(spec.fields).map(([name,field])=><label key={name} className="report-check">
            <input type="checkbox" name={`column-${name}`} checked={columns.includes(name)||Boolean(spec.fixedColumns?.includes(name))} disabled={spec.fixedColumns?.includes(name)} onChange={()=>toggleColumn(name)}/> {isMoney(spec,name)?filterFieldLabel(spec,name):field.label}{spec.fixedColumns?.includes(name)?' (always included)':null}</label>)}
          {buildErrors?.columns?<small id="report-columns-error" className="fr-error" role="alert">{buildErrors.columns}</small>:null}</fieldset>
        <fieldset><legend>Date range (optional)</legend>
          <p id="report-date-hint" className="report-hint">{spec.dateBasis}. {spec.utc&&display.zone!=='UTC'?`Days are counted in UTC; times are shown in ${display.zone}. `:''}Both dates are included. Choose dates up to 366 days apart.</p>
          <div className="report-filter-row">
            <div className="report-field"><label htmlFor="report-from">From date</label>
              <input ref={fromInput} type="date" id="report-from" name="fromDate" value={dateRange?.from??''} onChange={event=>changeDate('from',event.target.value)}
                aria-invalid={buildErrors?.dateRange?'true':undefined} aria-describedby={buildErrors?.dateRange?'report-date-hint report-date-error':'report-date-hint'}/></div>
            <div className="report-field"><label htmlFor="report-through">Through date</label>
              <input ref={throughInput} type="date" id="report-through" name="throughDate" value={dateRange?.to??''} onChange={event=>changeDate('to',event.target.value)}
                aria-invalid={buildErrors?.dateRange?'true':undefined} aria-describedby={buildErrors?.dateRange?'report-date-hint report-date-error':'report-date-hint'}/></div>
            <button type="button" className="prod-secondary" disabled={!dateRange} onClick={()=>update({dateRange:undefined})}>Clear dates</button>
          </div>
          {buildErrors?.dateRange?<small id="report-date-error" className="fr-error" role="alert">{buildErrors.dateRange}</small>:null}
        </fieldset>
        <fieldset className="report-columns"><legend>Order</legend>
          <div className="report-field"><label htmlFor="report-sort">Sort by</label>
            <select id="report-sort" name="sortField" value={sort?.field??''} onChange={event=>update({sort:event.target.value?{field:event.target.value,direction:sort?.direction??'asc'}:undefined})}>
              <option value="">Default order</option>
              {Object.keys(spec.fields).map(name=><option key={name} value={name}>{filterFieldLabel(spec,name)}</option>)}
            </select></div>
          <div className="report-field"><label htmlFor="report-direction">Sort direction</label>
            <select id="report-direction" name="sortDirection" value={sort?.direction??'asc'} disabled={!sort} onChange={event=>update({sort:{...sort,direction:event.target.value}})}>
              <option value="asc">Ascending</option><option value="desc">Descending</option>
            </select></div>
          {buildErrors?.sort?<small className="fr-error" role="alert">{buildErrors.sort}</small>:null}
        </fieldset>
        <fieldset className="report-filters"><legend>Filters</legend>
          {filters.length?null:<p className="report-hint">No additional filters.</p>}
          {filters.map((filter,index)=>filterRow({spec,filter,index,currency:display.currency,failure:buildErrors?.filters?.[index],onChange:change=>changeFilter(index,change),onRemove:()=>removeFilter(index)}))}
          <button type="button" className="prod-secondary" disabled={filters.length>=MAX_FILTERS} onClick={addFilter}>Add filter</button>
          {buildErrors?.form?<small className="fr-error" role="alert">{buildErrors.form}</small>:null}</fieldset>
        <div className="prod-actions"><button type="submit" disabled={shown?.status==='loading'}>{shown?.status==='loading'?'Running…':'Run preview'}</button></div>
        {shown?.status==='error'?<p className="prod-inline-error" role="alert">{shown.message}</p>:null}
        {stale?<p role="status">The definition changed. Run the preview again to see matching rows.</p>:null}
        {previewTable({spec,shown,display,fullExport:canExport&&!managerWorkExport})}</form>
      <article><h2>{managerWorkExport?'Export Core work':'Complete export or refuse'}</h2>
        {managerWorkExport?<p id="report-export-scope">Your CSV includes only work linked to {people} and {organizations}. The preview may also show Sales work linked to leads and {lower(terms.opportunity.plural)}.</p>:null}
        <p>Exports never silently truncate rows. Wimblo refuses the download when the complete file exceeds its governed limit.</p>
        <button disabled={!canExport} aria-describedby={managerWorkExport?'report-export-scope':undefined} onClick={exportCsv}>{managerWorkExport?'Export Core CSV':'Export complete CSV'}</button></article>
      <form aria-label="Save report definition" onSubmit={saveReport}><h2>Save this report</h2>
        {spec.savable===false?<p className="report-hint">This report cannot be saved yet.</p>:null}
        <label>Report name<input required name="reportName" maxLength="200" disabled={!canSave} value={reportName} onChange={event=>setReportName(event.target.value)}/></label>
        <button disabled={!canSave}>Save report</button></form>
      <article aria-label="Saved reports" aria-busy={savedReports.status==='loading'||!!savedReports.paging}>
        <h2 tabIndex={-1} ref={reportsHeading}>Saved reports</h2>
        {savedReports.status==='loading'?<p role="status">Loading saved reports…</p>:savedReports.status==='error'?<>
          <p role="alert">Saved reports unavailable. Reload the list to try again.</p>
          <button type="button" onClick={()=>loadSavedReports()}>Retry saved reports</button>
        </>:<>
          {savedReports.hasMore||savedReports.history.length>0?<p role="status">Page {savedReports.history.length+1} · Most recently updated first</p>:null}
          {savedReports.reports.length?<ul>{savedReports.reports.map(report=><li key={report.reportId}><button type="button" onClick={()=>openSavedReport(report)}>{report.name}</button></li>)}</ul>
            :<p>{savedReports.history.length?'No older reports available.':'No saved reports yet.'}</p>}
          {savedReports.pageError?<p role="alert">Could not load that page. Try again.</p>:null}
          {savedReports.paging?<p role="status">Loading saved reports…</p>:null}
          {savedReports.hasMore||savedReports.history.length>0?<nav className="prod-actions" aria-label="Saved report pages">
            {savedReports.history.length>0?<button type="button" className="prod-secondary" disabled={savedReports.paging}
              onClick={()=>loadSavedReports(savedReports.history.slice(0,-1))}>Newer reports</button>:null}
            {savedReports.hasMore?<button type="button" className="prod-secondary" disabled={savedReports.paging}
              onClick={()=>loadSavedReports([...savedReports.history,savedReports.reports.at(-1).reportId])}>Older reports</button>:null}
          </nav>:null}
        </>}
      </article>
      {showSchedules?<ReportSchedules key={JSON.stringify([role,scheduleWrite,scheduleOptions.map(({dataset,canSave,canExport})=>[dataset,canSave,canExport])])} client={client} savedReports={savedReports}
        options={scheduleOptions} display={display} canWrite={scheduleWrite} datasets={datasets} refreshReports={loadSavedReports}
        renderResult={result=>previewTable({spec:datasets[result.dataset],shown:{...result,status:'ready'},display,prepared:true})}/>:null}
      {offline?null:<CrossReports key={JSON.stringify([role,membership?.membershipId,modules.map(item=>[item.code,item.state])])} client={client} modules={modules} timeZone={display.zone} locale={display.locale}/>}
      <article className="import-card"><h2>Preview {people} import</h2><p>Choose four source columns for {people}. To import {organizations}, contact details or links, open {terms.person.plural} &amp; {organizations} and select Import CSV.</p>
        <label>CSV file<input ref={fileInput} type="file" accept="text/csv,.csv" disabled={!canImport||importBusy} onChange={selectFile}/></label>{fileName?<p>{fileName}</p>:null}
        {importMapping&&review.current?<fieldset className="report-filters" disabled={!canImport||importBusy}><legend>Map CSV columns</legend>
          <p className="report-hint">Choose a different source column for each {people} field. Unselected columns are not imported.</p>
          {Object.entries(PEOPLE_IMPORT_FIELDS).map(([field,label])=><div className="report-field" key={field}><label htmlFor={`import-mapping-${field}`}>{label}</label>
            <select id={`import-mapping-${field}`} name={`importMapping-${field}`} value={importMapping[field]} onChange={event=>changeImportMapping(field,event.target.value)}>
              <option value="">Choose a source column</option>{review.current.headers.map(header=><option key={header} value={header}>{header}</option>)}</select></div>)}
          {!validImportMapping?<p role="status">Select four distinct source columns before previewing.</p>:null}
        </fieldset>:null}
        <div className="prod-actions"><button disabled={!canImport||!review.current||!validImportMapping||importBusy} onClick={previewImport}>Preview file</button>
          <button disabled={!canImport||!review.current||!importPreview||review.current!==previewedReview.current||Boolean(importPreview.invalidCount)||importBusy} onClick={commitImport}>Commit import</button></div>
        {canImport&&importSaved?<section className="constituent-import-result" aria-label="Confirmed import">
          <div role="status"><h3>{importSaved.reversal?'Historical import':'Import complete'}</h3>
            {importSaved.reversal?<><p>{importSaved.reversal.reversedCount} records retired. The original records were not deleted.</p>
              <p>Confirmed at <time dateTime={importSaved.reversal.reversedAt}>{zonedTime(importSaved.reversal.reversedAt,display.zone,display.locale,'medium')}</time></p></>:
              <p>Import committed: {importSaved.insertedCount} new, {importSaved.updatedCount} updated, {importSaved.unchangedCount} unchanged.</p>}
          </div>
          <p className="constituent-party-id">Batch ID <code>{importSaved.batchId}</code></p>
          {!importSaved.reversal&&importSaved.insertedCount>0&&!importSaved.updatedCount&&!importSaved.unchangedCount&&onOpenImport?
            <button type="button" className="prod-secondary" onClick={()=>onOpenImport(importSaved.batchId)}>Open reversal review</button>:null}
        </section>:null}
        {importPreview?.invalidCount?<div role="alert"><p>Fix the invalid rows ({importPreview.invalidCount}) and select the corrected file before committing.</p>
          <ul>{importPreview.errors?.map((issue,index)=><li key={index}>Row {issue.rowNumber}: {issue.field} — {issue.code}</li>)}</ul></div>:null}
        {importPreview?<dl><div><dt>New</dt><dd>{importPreview.insertedCount??0}</dd></div><div><dt>Updates</dt><dd>{importPreview.updatedCount??0}</dd></div>
          <div><dt>Unchanged</dt><dd>{importPreview.unchangedCount??0}</dd></div></dl>:null}
        {reconciliation?<section aria-label="Review import mapping conflict"><h3>Review current mapped relationship</h3>
          <dl><div><dt>External key</dt><dd>{reconciliation.externalKey}</dd></div><div><dt>Target relationship</dt><dd>{reconciliation.targetSubjectId}</dd></div>
            <div><dt>Mapped version</dt><dd>{reconciliation.mappingTargetVersion}</dd></div><div><dt>Current version</dt><dd>{reconciliation.currentTargetVersion}</dd></div></dl>
          <label>Reconciliation reason<input name="reconciliationReason" minLength="10" maxLength="500" required value={reconciliationReason} onChange={event=>setReconciliationReason(event.target.value)}/></label>
          <button disabled={!canImport||importBusy||reconciliationReason.trim().length<10} onClick={reconcileImport}>Accept reviewed target version</button></section>:null}</article>
    </div>
  </section>;
}
