import {PERSISTENCE_CODES,persistenceFail,canonicalJson,sha256} from '../persistence/contract.js';
import {isTwoDecimalCurrency,TWO_DECIMAL_CURRENCY} from '../../shared/fundraisingCurrency.js';

// Pure fundraising rules: no I/O, no clock. Every function that needs "today" takes it as an argument.
// Ported from src/phaseTwo.js (pledgeSchedule), src/lib.js (cents, fiscalYear) and server/financialCorrections.js.

export const MAX_MONEY_CENTS=1_000_000_000_000;
export const GIFT_TYPES=Object.freeze(['cash','in_kind','grant','fee_payment','employee_giving','sponsorship']);
export const PAYMENT_METHODS=Object.freeze(['check','cash','credit_card','ach','payroll','in_kind']);
export const GIFT_KINDS=Object.freeze(['one_time','recurring','pledge_payment','matching','planned']);
export const GIFT_STATUSES=Object.freeze(['posted','voided','refunded']);
export const ACKNOWLEDGEMENT_CHANNELS=Object.freeze(['email','phone','meeting','post']);
export const CAMPAIGN_TYPES=Object.freeze(['annual','capital','major_gifts','planned_giving','matching_gifts','peer_to_peer']);
export const CAMPAIGN_STATUSES=Object.freeze(['planned','active','completed']);
export const DESIGNATION_STATUSES=Object.freeze(['active','inactive']);
export const PLEDGE_FREQUENCIES=Object.freeze(['monthly','quarterly','annual']);
export const PLEDGE_STATUSES=Object.freeze(['active','paused','cancelled']);
export const MAX_ALLOCATIONS=100;
export const GIFT_TRANSITIONS=Object.freeze({posted:Object.freeze(['voided','refunded']),voided:Object.freeze([]),refunded:Object.freeze([])});
// A change to any of these alters the financial facts of a gift and therefore needs a recorded reason (legacy financialGiftFields).
export const FINANCIAL_GIFT_FIELDS=Object.freeze(['partyId','giftDate','amountCents','giftType','paymentMethod','giftKind','campaignId','pledgeId','externalRef','allocations']);
export const CORRECTABLE_GIFT_FIELDS=Object.freeze([...FINANCIAL_GIFT_FIELDS,'notes']);

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CURRENCY=/^[A-Z]{3}$/;
const DECIMAL_MONEY=/^\d+(\.\d{1,2})?$/;
const fail=message=>persistenceFail(PERSISTENCE_CODES.INVALID,message);
const conflict=message=>persistenceFail(PERSISTENCE_CODES.CONFLICT,message);
// A business refusal whose message is written for the user; app.js shows it. Never pass driver text or another record's data.
export const refuse=message=>persistenceFail(PERSISTENCE_CODES.CONFLICT,message,{refusal:message});
const oneOf=(value,allowed,label)=>{if(!allowed.includes(value))fail(`${label} is invalid.`);return value;};
const has=(object,key)=>Object.prototype.hasOwnProperty.call(object,key)&&object[key]!==undefined;
const pad=value=>String(value).padStart(2,'0');

export const assertUuid=(value,label)=>{if(typeof value!=='string'||!UUID.test(value))fail(`${label} must be a UUID.`);return value.toLowerCase();};
export const optionalUuid=(value,label)=>value===undefined||value===null?null:assertUuid(value,label);
export function text(value,label,max){
  const out=typeof value==='string'?value.trim():'';
  if(!out||out.length>max)fail(`${label} must contain between 1 and ${max} characters.`);
  return out;
}
export function optionalText(value,label,max){
  if(value===undefined||value===null)return null;
  if(typeof value!=='string')fail(`${label} must be text.`);
  const out=value.trim();
  if(!out)return null;
  if(out.length>max)fail(`${label} must contain at most ${max} characters.`);
  return out;
}
export function currencyCode(value){
  const out=typeof value==='string'?value.trim().toUpperCase():'';
  if(!CURRENCY.test(out))fail('Currency must be an uppercase three-letter ISO code.');
  return out;
}
// For places that choose a currency. Stored records are read with currencyCode so earlier ones still load.
export function twoDecimalCurrency(value){
  const out=currencyCode(value);
  if(!isTwoDecimalCurrency(out))fail(TWO_DECIMAL_CURRENCY);
  return out;
}
export function expectedVersion(value){
  if(!Number.isSafeInteger(value)||value<1)fail('Expected version must be a positive integer.');
  return value;
}

// ---- money and dates --------------------------------------------------------

// Decimal string to integer cents, with no floating point anywhere (src/lib.js cents()).
export function parseMoneyToCents(value){
  if(typeof value!=='string')fail('Enter an amount as a decimal string.');
  const trimmed=value.trim();
  if(!DECIMAL_MONEY.test(trimmed))fail('Enter an amount with no more than two decimal places.');
  const [whole,fraction='']=trimmed.split('.');
  const amount=Number(whole)*100+Number(fraction.padEnd(2,'0'));
  if(!Number.isSafeInteger(amount))fail('This amount is too large.');
  return amount;
}
export function assertCents(value,label,{min=1,max=MAX_MONEY_CENTS}={}){
  if(!Number.isSafeInteger(value)||value<min||value>max)fail(`${label} must be an integer number of cents between ${min} and ${max}.`);
  return value;
}
export function assertIsoDate(value,label){
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value))fail(`${label} must be an ISO calendar date.`);
  const [year,month,day]=value.split('-').map(Number),check=new Date(Date.UTC(year,month-1,day));
  if(check.getUTCFullYear()!==year||check.getUTCMonth()!==month-1||check.getUTCDate()!==day)fail(`${label} must be a real calendar date.`);
  return value;
}
const optionalDate=(value,label)=>value===undefined||value===null?null:assertIsoDate(value,label);
const startMonthOf=value=>{if(!Number.isSafeInteger(value)||value<1||value>12)fail('Fiscal year start month must be an integer between 1 and 12.');return value;};

// ---- fiscal years -----------------------------------------------------------

// src/lib.js fiscalYear: label like "2025–2026", or "2026" when the year starts in January.
export function fiscalYearLabel(date,startMonth=7){
  assertIsoDate(date,'Date');startMonthOf(startMonth);
  const [year,month]=date.split('-').map(Number);
  if(startMonth===1)return String(year);
  const start=month>=startMonth?year:year-1;
  return `${start}–${start+1}`;
}
// Inclusive bounds of the fiscal year containing `date`; the edges carry the same label as fiscalYearLabel.
export function fiscalYearRange(date,startMonth=7){
  const label=fiscalYearLabel(date,startMonth),[year,month]=date.split('-').map(Number);
  if(startMonth===1)return {label,start:`${String(year).padStart(4,'0')}-01-01`,end:`${String(year).padStart(4,'0')}-12-31`};
  const startYear=month>=startMonth?year:year-1,lastDay=new Date(Date.UTC(startYear+1,startMonth-1,0)).getUTCDate();
  return {label,start:`${String(startYear).padStart(4,'0')}-${pad(startMonth)}-01`,end:`${String(startYear+1).padStart(4,'0')}-${pad(startMonth-1)}-${pad(lastDay)}`};
}
export const dayBefore=date=>new Date(Date.parse(`${assertIsoDate(date,'Date')}T00:00:00Z`)-86_400_000).toISOString().slice(0,10);

// ---- allocations ------------------------------------------------------------

const byDesignation=(a,b)=>a.designationId<b.designationId?-1:a.designationId>b.designationId?1:0;

export function validateAllocations(allocations,amountCents){
  if(!Array.isArray(allocations)||allocations.length<1||allocations.length>MAX_ALLOCATIONS)fail(`A gift needs between 1 and ${MAX_ALLOCATIONS} allocations.`);
  const seen=new Set(),out=[];let sum=0;
  for(const item of allocations){
    if(!item||typeof item!=='object'||Array.isArray(item)||Object.keys(item).some(key=>!['designationId','amountCents'].includes(key)))fail('Each allocation needs only a designation and an amount.');
    const designationId=assertUuid(item.designationId,'Allocation designation');
    if(seen.has(designationId))fail('Each designation can appear in a gift only once.');
    seen.add(designationId);
    const part=assertCents(item.amountCents,'Allocation amount');
    sum+=part;out.push({designationId,amountCents:part});
  }
  if(sum!==amountCents)fail('Allocations must add up to the gift amount exactly.');
  return out.sort(byDesignation);
}

// ---- gifts ------------------------------------------------------------------

export function normalizeGiftInput(input){
  if(!input||typeof input!=='object')fail('A gift is required.');
  const giftType=oneOf(input.giftType,GIFT_TYPES,'Gift type'),paymentMethod=oneOf(input.paymentMethod,PAYMENT_METHODS,'Payment method');
  if((giftType==='in_kind')!==(paymentMethod==='in_kind'))fail('An in-kind gift must use the in-kind payment method, and only in-kind gifts can.');
  const amountCents=assertCents(input.amountCents,'Gift amount'),pledgeId=optionalUuid(input.pledgeId,'Pledge ID');
  if(pledgeId&&['in_kind','fee_payment'].includes(giftType))fail('In-kind gifts and fee payments cannot be applied to a pledge.');
  const externalRef=optionalText(input.externalRef,'External reference',200);
  return {
    partyId:assertUuid(input.partyId,'Donor'),giftDate:assertIsoDate(input.giftDate,'Gift date'),amountCents,currency:currencyCode(input.currency),
    giftType,paymentMethod,giftKind:input.giftKind===undefined||input.giftKind===null?'one_time':oneOf(input.giftKind,GIFT_KINDS,'Gift kind'),
    campaignId:optionalUuid(input.campaignId,'Campaign ID'),pledgeId,externalRef,notes:optionalText(input.notes,'Notes',8000),
    allocations:validateAllocations(input.allocations,amountCents)
  };
}
const HASHED_GIFT_FIELDS=['partyId','giftDate','amountCents','currency','giftType','paymentMethod','giftKind','campaignId','pledgeId','externalRef','notes','allocations'];
// Hash of the business request only: the key, the actor and server-assigned ids are never part of it.
export function giftRequestHash(normalized){
  return sha256(canonicalJson({request:'fundraising.gift.create',version:1,gift:Object.fromEntries(HASHED_GIFT_FIELDS.map(key=>[key,normalized[key]??null]))}));
}

export function assertGiftTransition(from,to){
  if(!(GIFT_TRANSITIONS[from]??[]).includes(to))refuse(`A ${from} gift cannot become ${to}.`);
}
export function requireReason(value){
  if(typeof value!=='string')fail('A reason between 1 and 2000 characters is required.');
  const out=value.trim();
  if(!out||out.length>2000)fail('A reason between 1 and 2000 characters is required.');
  return out;
}
export function assertRefundDate(refundDate,giftDate,today){
  assertIsoDate(refundDate,'Refund date');
  if(refundDate<giftDate)fail('Refund date cannot be before the gift date.');
  if(refundDate>today)fail('Refund date cannot be in the future.');
  return refundDate;
}
// Part of a posted gift. `allocations` is what REMAINS: a refund takes money out of designations the gift already has,
// so none may be added or grow. The whole gift amount is a full refund and is not handled here.
export function planPartialRefund(gift,{amountCents,allocations}={}){
  assertCents(amountCents,'Refund amount');
  if(amountCents>gift.amountCents)refuse('A refund cannot be more than the gift amount.');
  if(amountCents===gift.amountCents)fail('A part refund must be less than the gift amount.');
  if(gift.giftType==='in_kind')refuse('An in-kind gift can only be refunded in full.');
  if(allocations===undefined)fail('A part refund requires the allocations that remain.');
  const remainingCents=gift.amountCents-amountCents,remaining=validateAllocations(allocations,remainingCents);
  const held=new Map(gift.allocations.map(item=>[item.designationId,item.amountCents]));
  if(remaining.some(item=>!(item.amountCents<=held.get(item.designationId))))refuse('After a refund, each designation can keep at most what it held. A refund cannot add a designation or raise one.');
  return {refundedCents:amountCents,remainingCents,allocations:remaining};
}
export function assertAcknowledgeable(gift,acknowledgedOn,today){
  if(gift.status!=='posted')refuse('Only posted gifts can be acknowledged.');
  if(gift.giftType==='fee_payment')refuse('Fee payments are not acknowledged.');
  if(gift.acknowledgedOn)refuse('This gift has already been acknowledged.');
  assertIsoDate(acknowledgedOn,'Acknowledgement date');
  if(acknowledgedOn<gift.giftDate)fail('Acknowledgement date cannot be before the gift date.');
  if(acknowledgedOn>today)fail('Acknowledgement date cannot be in the future.');
  return acknowledgedOn;
}

// A correction patch can carry only these keys. Currency and status are never correctable.
const PATCH_KEYS=new Set([...CORRECTABLE_GIFT_FIELDS,'reason']);
const same=(a,b)=>canonicalJson(a??null)===canonicalJson(b??null);
// Allocations are compared in canonical order, so the order the database returns them in never looks like a change.
export function giftSnapshot(gift){
  return Object.fromEntries(CORRECTABLE_GIFT_FIELDS.map(key=>[key,key==='allocations'?[...(gift.allocations??[])].sort(byDesignation):gift[key]??null]));
}
// `current` is a normalized gift plus acknowledgedOn. Returns the normalized result and what changed.
export function planCorrection(current,patch,options={}){
  void options;
  if(!patch||typeof patch!=='object'||Array.isArray(patch))fail('A correction is required.');
  for(const key of Object.keys(patch))if(patch[key]!==undefined&&!PATCH_KEYS.has(key))fail(`${key} cannot be corrected.`);
  if(has(patch,'amountCents')&&patch.amountCents!==current.amountCents&&!has(patch,'allocations'))fail('Changing the amount requires allocations that add up to the new amount.');
  const merged={...current};
  for(const key of CORRECTABLE_GIFT_FIELDS)if(has(patch,key))merged[key]=patch[key];
  const after=normalizeGiftInput(merged),before=giftSnapshot(current),afterSnapshot=giftSnapshot(after);
  const changedFields=CORRECTABLE_GIFT_FIELDS.filter(key=>!same(before[key],afterSnapshot[key]));
  if(!changedFields.length)fail('The correction does not change the gift.');
  const financialFields=changedFields.filter(key=>FINANCIAL_GIFT_FIELDS.includes(key));
  // Every correction is recorded as an adjustment, whose reason column is NOT NULL.
  if((patch.reason??null)===null)fail('Every gift correction requires a reason of 1 to 2000 characters.');
  const reason=requireReason(patch.reason);
  if(current.acknowledgedOn){
    if(changedFields.includes('partyId')||changedFields.includes('giftType'))refuse('After acknowledgement the donor and gift type cannot change.');
    if(after.giftDate>current.acknowledgedOn)fail('Gift date cannot be after the acknowledgement date.');
  }
  return {after:{...after},before,afterSnapshot,changedFields,financialFields,reason};
}

// ---- pledges ----------------------------------------------------------------

const INTERVAL={monthly:1,quarterly:3,annual:12};
const isMonetary=gift=>!['in_kind','fee_payment'].includes(gift.giftType);
// Exact port of src/phaseTwo.js pledgeSchedule. Each instalment uses the original day clamped to the month end, so a
// January 31 monthly pledge returns to March 31. Remainder cents go to the earliest instalments. Gifts apply in date order.
export function pledgeSchedule(pledge,gifts=[],asOf){
  assertIsoDate(asOf,'As-of date');assertIsoDate(pledge?.startDate,'Pledge start date');
  oneOf(pledge.frequency,PLEDGE_FREQUENCIES,'Pledge frequency');oneOf(pledge.status,PLEDGE_STATUSES,'Pledge status');
  if(!Number.isSafeInteger(pledge.amountCents)||pledge.amountCents<0)fail('Pledge amount must be integer cents.');
  if(!Number.isSafeInteger(pledge.installments)||pledge.installments<1||pledge.installments>120)fail('Pledge installments must be between 1 and 120.');
  const [year,month,day]=pledge.startDate.split('-').map(Number),interval=INTERVAL[pledge.frequency];
  const base=Math.floor(pledge.amountCents/pledge.installments),remainder=pledge.amountCents%pledge.installments;
  const receipts=gifts.filter(gift=>gift.pledgeId===pledge.pledgeId&&gift.partyId===pledge.partyId&&gift.status==='posted'&&isMonetary(gift)&&gift.giftDate<=asOf)
    .sort((a,b)=>a.giftDate.localeCompare(b.giftDate)||String(a.giftId).localeCompare(String(b.giftId)));
  const received=receipts.reduce((total,gift)=>total+gift.amountCents,0);
  let available=received;
  const schedule=Array.from({length:pledge.installments},(_,index)=>{
    const offset=month-1+index*interval,dueYear=year+Math.floor(offset/12),dueMonth=offset%12;
    const lastDay=new Date(Date.UTC(dueYear,dueMonth+1,0)).getUTCDate();
    const dueDate=`${String(dueYear).padStart(4,'0')}-${pad(dueMonth+1)}-${pad(Math.min(day,lastDay))}`;
    const amountCents=base+(index<remainder?1:0),applied=Math.min(amountCents,available);
    available-=applied;
    const balanceCents=amountCents-applied;
    const status=balanceCents===0?'Received':pledge.status==='cancelled'?'Cancelled':pledge.status==='paused'?'Paused':dueDate<=asOf?'Overdue':applied>0?'Partially received':'Scheduled';
    return {dueDate,amountCents,receivedCents:applied,balanceCents,status};
  });
  return {
    receivedCents:received,balanceCents:Math.max(0,pledge.amountCents-received),
    overdueCents:pledge.status==='active'?schedule.filter(row=>row.dueDate<=asOf).reduce((total,row)=>total+row.balanceCents,0):0,schedule
  };
}

// ---- settings, campaigns, designations, pledges -----------------------------

export function normalizeSettingsInput(input){
  const out={
    baseCurrency:currencyCode(input?.baseCurrency),fiscalYearStartMonth:startMonthOf(input?.fiscalYearStartMonth),
    acknowledgementTaskEnabled:input?.acknowledgementTaskEnabled,expectedVersion:input?.expectedVersion===undefined||input?.expectedVersion===null?null:input.expectedVersion
  };
  if(typeof out.acknowledgementTaskEnabled!=='boolean')fail('Acknowledgement task setting must be true or false.');
  if(out.expectedVersion!==null&&(!Number.isSafeInteger(out.expectedVersion)||out.expectedVersion<0))fail('Expected version must be zero or a positive integer.');
  return out;
}

export function normalizeCampaignInput(input){
  const startDate=optionalDate(input.startDate,'Start date'),endDate=optionalDate(input.endDate,'End date');
  if(startDate&&endDate&&endDate<startDate)fail('End date cannot be before the start date.');
  return {
    name:text(input.name,'Campaign name',250),campaignType:oneOf(input.campaignType,CAMPAIGN_TYPES,'Campaign type'),
    goalCents:assertCents(input.goalCents??0,'Campaign goal',{min:0}),currency:input.currency===undefined||input.currency===null?null:currencyCode(input.currency),
    startDate,endDate,status:input.status===undefined?'planned':oneOf(input.status,CAMPAIGN_STATUSES,'Campaign status'),description:optionalText(input.description,'Description',8000)
  };
}

export function normalizeDesignationInput(input){
  return {
    name:text(input.name,'Designation name',250),department:optionalText(input.department,'Department',200),parentDesignationId:optionalUuid(input.parentDesignationId,'Parent designation ID'),
    accountCode:optionalText(input.accountCode,'Account code',100),description:optionalText(input.description,'Description',8000),
    status:input.status===undefined?'active':oneOf(input.status,DESIGNATION_STATUSES,'Designation status')
  };
}

export function normalizePledgeInput(input){
  const installments=input.installments;
  if(!Number.isSafeInteger(installments)||installments<1||installments>120)fail('Installments must be between 1 and 120.');
  return {
    partyId:assertUuid(input.partyId,'Donor'),name:text(input.name,'Pledge name',250),amountCents:assertCents(input.amountCents,'Pledge amount'),
    currency:input.currency===undefined||input.currency===null?null:currencyCode(input.currency),startDate:assertIsoDate(input.startDate,'Start date'),installments,
    frequency:oneOf(input.frequency,PLEDGE_FREQUENCIES,'Pledge frequency'),designationId:optionalUuid(input.designationId,'Designation ID'),campaignId:optionalUuid(input.campaignId,'Campaign ID'),
    status:input.status===undefined?'active':oneOf(input.status,PLEDGE_STATUSES,'Pledge status'),notes:optionalText(input.notes,'Notes',4000)
  };
}

// Historical imports bind an original source reference and digest. These are
// evidence, not editable business properties, so they live outside the
// ordinary create/update pledge contract.
export function normalizeHistoricalPledgeInput(input){
  const pledge=normalizePledgeInput({...input,status:'active'});
  const externalRef=text(input?.externalRef,'Historical pledge reference',200);
  if(!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(externalRef))fail('Historical pledge reference has unsupported characters.');
  const source=typeof input?.importSourceSha256==='string'?input.importSourceSha256.trim().toLowerCase():'';
  if(!/^[a-f0-9]{64}$/.test(source))fail('Historical pledge source digest must be a SHA-256 value.');
  if(pledge.status!=='active')fail('Imported historical pledge commitments must be active.');
  return {...pledge,externalRef,importSourceSha256:source,importIdempotencyKey:'pledge-import:'+externalRef};
}

// Update patches replace only the keys they carry. Keys outside `allowed` (for example party or currency) are refused.
export function mergePatch(existing,patch,allowed){
  const merged={...existing};let changed=false;
  for(const key of Object.keys(patch)){
    if(patch[key]===undefined||key==='expectedVersion')continue;
    if(!allowed.includes(key))fail(`${key} cannot be changed.`);
    if(!same(existing[key],patch[key]))changed=true;
    merged[key]=patch[key];
  }
  if(!changed)fail('The update does not change anything.');
  return merged;
}
