// Pure draft model for the gift form: what the user typed (money as text) in, the exact route payload (integer cents) out.
import {allocationRemainder,formatMoney,parseMoneyToCents} from './fundraisingMoney.js';
import {isBuiltIn,lower,resolveTerms,withArticle} from '../../shared/organizationWording.js';

export const MAX_ALLOCATIONS=100;

const isoDate=value=>{
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value))return false;
  const [year,month,day]=value.split('-').map(Number),check=new Date(Date.UTC(year,month-1,day));
  return check.getUTCFullYear()===year&&check.getUTCMonth()===month-1&&check.getUTCDate()===day;
};

export const blankDraft=({today=''}={})=>({
  donor:null,giftDate:today,amount:'',giftType:'cash',paymentMethod:'check',giftKind:'one_time',campaignId:'',pledgeId:'',
  externalRef:'',notes:'',reason:'',allocations:[{designationId:'',amount:''}]
});

export function draftFromGift(gift,donor=null){
  return {
    ...blankDraft({today:gift.giftDate}),donor:donor||{partyId:gift.partyId,displayName:''},giftDate:gift.giftDate,amount:centsText(gift.amountCents),giftType:gift.giftType,
    paymentMethod:gift.paymentMethod,giftKind:gift.giftKind,campaignId:gift.campaignId||'',pledgeId:gift.pledgeId||'',externalRef:gift.externalRef||'',notes:gift.notes||'',
    allocations:(gift.allocations||[]).map(item=>({designationId:item.designationId,amount:centsText(item.amountCents)}))
  };
}
const centsText=cents=>{const digits=String(cents).padStart(3,'0');return `${digits.slice(0,-2)}.${digits.slice(-2)}`;};

// The live "remaining to allocate" figure: rows that do not parse yet are ignored so the number keeps moving while typing.
export function draftRemainder(draft){
  const amount=parseMoneyToCents(draft.amount),rows=draft.allocations.map(row=>parseMoneyToCents(row.amount));
  const result=allocationRemainder(amount.ok?amount.cents:null,rows.filter(row=>row.ok).map(row=>row.cents));
  return {...result,amountCents:amount.ok?amount.cents:null};
}

const normalizedAllocations=list=>list.map(item=>`${item.designationId}:${item.amountCents}`).sort().join('|');

export function validateGiftDraft(draft,{currency,locale,gift=null,refundCap=null,terms=resolveTerms()}={}){
  const errors={},money=cents=>formatMoney(Math.abs(cents),currency,locale);
  const donorWord=lower(terms.donor.singular),giftWord=lower(terms.gift.singular),giftsWord=lower(terms.gift.plural),aGift=withArticle(giftWord);
  if(!draft.donor?.partyId)errors.donor=`Choose the ${donorWord}.`;
  if(!isoDate(draft.giftDate))errors.giftDate='Enter a real date.';
  const amount=parseMoneyToCents(draft.amount);
  if(!amount.ok)errors.amount=amount.message;
  else if(refundCap!==null&&amount.cents>gift.amountCents&&amount.cents>refundCap)errors.amount=`Part of this ${giftWord} was refunded, so its amount cannot be more than ${money(refundCap)}. Record a new ${giftWord} instead.`;
  const rows=draft.allocations.map(row=>parseMoneyToCents(row.amount)),seen=new Set(),allocations=[];
  draft.allocations.forEach((row,index)=>{
    if(!row.designationId)errors[`a${index}d`]='Choose a designation.';
    else if(seen.has(row.designationId))errors[`a${index}d`]='Each designation can appear once.';
    seen.add(row.designationId);
    if(!rows[index].ok)errors[`a${index}a`]=rows[index].message;
    else if(row.designationId)allocations.push({designationId:row.designationId,amountCents:rows[index].cents});
  });
  if(!draft.allocations.length||draft.allocations.length>MAX_ALLOCATIONS)errors.allocations=isBuiltIn(terms.gift.singular)?`${aGift[0].toUpperCase()+aGift.slice(1)} needs between 1 and ${MAX_ALLOCATIONS} allocations.`
    :`Enter between 1 and ${MAX_ALLOCATIONS} allocations for this ${giftWord}.`;
  const remainder=draftRemainder(draft);
  if(!errors.allocations&&amount.ok&&rows.every(row=>row.ok)&&!remainder.balanced){
    errors.allocations=remainder.remainingCents>0?`Allocate the full amount: ${money(remainder.remainingCents)} remaining.`:`Over-allocated by ${money(remainder.remainingCents)}.`;
  }
  if((draft.giftType==='in_kind')!==(draft.paymentMethod==='in_kind'))errors.paymentMethod=`An in-kind ${giftWord} must use the in-kind method, and only in-kind ${giftsWord} can.`;
  if(draft.pledgeId&&['in_kind','fee_payment'].includes(draft.giftType))errors.pledgeId=`In-kind ${giftsWord} and fee payments cannot be applied to a pledge.`;
  if(draft.giftKind==='pledge_payment'&&!draft.pledgeId)errors.pledgeId=`Choose the pledge this ${giftWord} pays.`;
  if(draft.externalRef.length>200)errors.externalRef='Use 200 characters or fewer.';
  if(draft.notes.length>8000)errors.notes='Use 8000 characters or fewer.';
  const reason=draft.reason.trim();
  if(gift){
    if(!reason)errors.reason=`Say why this ${giftWord} is being corrected.`;
    else if(reason.length>2000)errors.reason='Use 2000 characters or fewer.';
  }
  const full={
    partyId:draft.donor?.partyId,giftDate:draft.giftDate,amountCents:amount.cents,currency,giftType:draft.giftType,paymentMethod:draft.paymentMethod,giftKind:draft.giftKind,
    campaignId:draft.campaignId||null,pledgeId:draft.pledgeId||null,externalRef:draft.externalRef.trim()||null,notes:draft.notes.trim()||null,allocations
  };
  if(Object.keys(errors).length)return {ok:false,errors,remainder,payload:null};
  if(!gift){
    const payload={...full};
    for(const key of ['campaignId','pledgeId','externalRef','notes'])if(payload[key]===null)delete payload[key];
    return {ok:true,errors,remainder,payload};
  }
  const changes={};
  for(const key of ['partyId','giftDate','giftType','paymentMethod','giftKind'])if(full[key]!==gift[key])changes[key]=full[key];
  for(const key of ['campaignId','pledgeId','externalRef','notes'])if(full[key]!==(gift[key]??null))changes[key]=full[key];
  const financial=full.amountCents!==gift.amountCents||normalizedAllocations(allocations)!==normalizedAllocations(gift.allocations||[]);
  if(financial){changes.amountCents=full.amountCents;changes.allocations=allocations;}
  if(!Object.keys(changes).length)return {ok:false,errors:{form:'Change at least one field before saving the correction.'},remainder,payload:null};
  return {ok:true,errors,remainder,payload:{expectedVersion:gift.version,reason,...changes}};
}
