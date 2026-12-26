import React from 'react';
import {allocationRemainder,formatMoney,parseMoneyToCents} from './fundraisingMoney.js';

// The refund form: all of a gift, or part of it with what stays in each designation. In-kind gifts are full only.
export function refundForm({gift,giftWord,today,locale,pathOf,reason,kind='full'}){
  const money=cents=>formatMoney(cents,gift.currency,locale),canPart=gift.giftType!=='in_kind',split=gift.allocations.length>1;
  const isPart=values=>canPart&&values.refundKind==='part',field=row=>`remaining_${row.designationId}`;
  const sumError=clean=>{
    if(!Number.isSafeInteger(clean.amount)||gift.allocations.some(row=>!Number.isSafeInteger(clean[field(row)])))return null;
    const kept=gift.amountCents-clean.amount,{balanced}=allocationRemainder(kept,gift.allocations.map(row=>clean[field(row)]));
    return balanced?null:`What stays in each designation must add up to ${money(kept)}.`;
  };
  const fields=[reason,{name:'refundDate',label:'Refund date',type:'date',required:true,min:gift.giftDate,max:today,help:`On or after the ${giftWord} date and not in the future.`},
    ...(canPart?[
      {name:'refundKind',label:'How much to refund',type:'select',required:true,value:kind,options:[{value:'full',label:'Full refund'},{value:'part',label:'Part of the gift'}]},
      {name:'amount',label:`Amount refunded (${gift.currency})`,type:'money',required:true,when:isPart,help:`Less than ${money(gift.amountCents)}.`,
        validate:value=>value<gift.amountCents?null:`Enter less than ${money(gift.amountCents)}, or choose Full refund.`},
      ...(split?gift.allocations.map((row,index)=>({name:field(row),label:`Remaining in ${pathOf(row.designationId)} (${gift.currency})`,type:'money',allowZero:true,required:true,when:isPart,
        help:`Holds ${money(row.amountCents)} now. Enter 0 if none stays.`,
        validate:(value,clean)=>value>row.amountCents?`Use ${money(row.amountCents)} or less.`:index===0?sumError(clean):null})):[])
    ]:[])];
  function difference(values){
    if(!isPart(values))return `Refunding all ${money(gift.amountCents)}. Nothing stays on the ${giftWord}.`;
    const amount=parseMoneyToCents(values.amount);
    if(!amount.ok||amount.cents>=gift.amountCents)return `Enter the amount refunded. The ${giftWord} is ${money(gift.amountCents)}.`;
    const kept=gift.amountCents-amount.cents,start=`Refunding ${money(amount.cents)}. ${money(kept)} stays on the ${giftWord}.`;
    if(!split)return `${start} It stays in ${pathOf(gift.allocations[0].designationId)}.`;
    const entered=gift.allocations.map(row=>parseMoneyToCents(values[field(row)],{allowZero:true}).cents??0),{remainingCents}=allocationRemainder(kept,entered);
    return `${start} ${remainingCents===0?'Every cent that stays is assigned.':remainingCents>0?`${money(remainingCents)} still to assign.`:`Assigned ${money(-remainingCents)} too much.`}`;
  }
  function body(values){
    const base={expectedVersion:gift.version,reason:values.reason,refundDate:values.refundDate};
    if(!isPart(values))return base;
    const remaining=split?gift.allocations.map(row=>({designationId:row.designationId,amountCents:values[field(row)]})).filter(row=>row.amountCents>0)
      :[{designationId:gift.allocations[0].designationId,amountCents:gift.amountCents-values.amount}];
    return {...base,amountCents:values.amount,allocations:remaining};
  }
  return {fields,body,
    description:`Recording a refund does not send money; pay it back separately. A full refund takes this ${giftWord} out of every total. Part of the gift lowers it in every total. It cannot be undone.`,
    footer:values=><p className="fr-remaining" role="status" aria-live="polite" aria-atomic="true">{difference(values)}</p>};
}
