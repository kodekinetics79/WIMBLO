import React,{useEffect,useMemo,useRef,useState} from 'react';
import FundraisingDonorPicker from './FundraisingDonorPicker.jsx';
import {areaField,selectField,textField} from './FundraisingFields.jsx';
import {inlineError,useFocusFirstError} from './FundraisingStates.jsx';
import {createFundraisingApi,describeFundraisingError} from './fundraisingApi.js';
import {blankDraft,draftFromGift,draftRemainder,MAX_ALLOCATIONS,validateGiftDraft} from './fundraisingGiftDraft.js';
import {GIFT_KINDS,GIFT_TYPES,PAYMENT_METHODS,designationOptions} from './fundraisingLabels.js';
import {centsToDecimal,formatMoney,parseMoneyToCents} from './fundraisingMoney.js';
import {useWording} from './wording.jsx';
import {isBuiltIn,lower,withArticle as an} from '../../shared/organizationWording.js';


const defaultKey=()=>crypto.randomUUID();
const defaultToday=()=>new Date().toISOString().slice(0,10);
const PREFIX='fr-gift';

// Records a gift (POST /fundraising/gifts) or, when `gift` is passed, corrects one (POST /gifts/:id/corrections).
// Money is typed as decimal text and parsed to integer cents; the currency is the tenant's and cannot be edited.
// The Idempotency-Key is minted once per form instance. A retry of the same body reuses it; if the gift is edited after a
// failed attempt a new key is minted, because the server rejects the same key with a different body.
export default function GiftEntryForm({client,settings,designations=[],campaigns=[],gift=null,refundCap=null,donor=null,onSaved,onCancel,onReload,heading=true,initialDraft=null,newKey=defaultKey,today=defaultToday(),locale}){
  const correcting=Boolean(gift),donorLocked=correcting&&Boolean(gift.acknowledgement),currency=gift?.currency||settings?.baseCurrency,api=useMemo(()=>createFundraisingApi(client),[client]);
  const [draft,setDraft]=useState(()=>({...(correcting?draftFromGift(gift,donor):blankDraft({today})),...(initialDraft||{})}));
  const [errors,setErrors]=useState({}),[failure,setFailure]=useState(null),[phase,setPhase]=useState('idle'),[saved,setSaved]=useState(null),[tick,setTick]=useState(0),[pledges,setPledges]=useState([]);
  const formRef=useRef(null),attempt=useRef(null),busy=useRef(false);
  const {terms}=useWording(),giftTerm=terms.gift.singular,giftWord=lower(giftTerm),donorWord=lower(terms.donor.singular);
  if(!attempt.current)attempt.current={key:newKey(),body:null};
  useFocusFirstError(formRef,tick);
  useEffect(()=>{
    if(correcting||!draft.donor?.partyId)return undefined;
    const controller=new AbortController();
    api.listPledges({partyId:draft.donor.partyId,status:'active',limit:100},{signal:controller.signal}).then(setPledges,()=>setPledges([]));
    return()=>controller.abort();
  },[draft.donor?.partyId,correcting]);

  const money=cents=>formatMoney(cents,currency,locale),remainder=draftRemainder(draft),unbalanced=remainder.remainingCents!==null&&remainder.remainingCents!==0;
  const keep=(gift?.allocations||[]).map(item=>item.designationId),options=designationOptions(designations,keep);
  const set=(name,value)=>setDraft(current=>({...current,[name]:value}));
  const change=event=>{
    const {name,value}=event.target;
    setDraft(current=>{
      const next={...current,[name]:value};
      if(name==='giftType')next.paymentMethod=value==='in_kind'?'in_kind':current.paymentMethod==='in_kind'?'check':current.paymentMethod;
      if(name==='pledgeId')next.giftKind=value?'pledge_payment':current.giftKind==='pledge_payment'?'one_time':current.giftKind;
      return next;
    });
  };
  const changeRow=(index,key,value)=>setDraft(current=>({...current,allocations:current.allocations.map((row,at)=>at===index?{...row,[key]:value}:row)}));
  const fillRemainder=index=>{
    // The row keeps what it already holds and takes whatever is still unallocated.
    const own=parseMoneyToCents(draft.allocations[index].amount),total=(own.ok?own.cents:0)+(remainder.remainingCents??0);
    if(remainder.remainingCents!==null&&total>0)changeRow(index,'amount',centsToDecimal(total));
  };
  const reload=()=>{attempt.current={key:newKey(),body:null};setFailure(null);onReload?.();};

  async function submit(event){
    event?.preventDefault?.();
    if(busy.current||phase==='saved')return;
    const result=validateGiftDraft(draft,{currency,locale,gift,refundCap,terms});
    setErrors(result.errors);setFailure(null);
    if(!result.ok){setTick(count=>count+1);return;}
    if(unbalanced)return;
    const body=JSON.stringify(result.payload);
    if(attempt.current.body!==null&&attempt.current.body!==body)attempt.current={key:newKey(),body:null};
    attempt.current.body=body;
    busy.current=true;setPhase('saving');
    try{
      const result_=correcting?await api.correctGift(gift.giftId,result.payload):await api.createGift(result.payload,attempt.current.key);
      setSaved(result_);setPhase('saved');onSaved?.(result_);
    }catch(error){
      const described=describeFundraisingError(error);
      if(described.kind!=='aborted'){setFailure(described);setPhase('idle');setTick(count=>count+1);}
    }finally{busy.current=false;}
  }
  function another(){
    attempt.current={key:newKey(),body:null};
    setDraft(blankDraft({today}));setErrors({});setFailure(null);setSaved(null);setPhase('idle');setPledges([]);
  }

  const title=correcting?`Correct ${giftWord}`:`Record ${giftWord}`;
  if(phase==='saved')return <section className="fr-form fr-saved" role="status"><h2>{correcting?'Correction saved':`${giftTerm} recorded`}</h2>
    <p>{money(saved?.amountCents)} from {draft.donor?.displayName||`the ${donorWord}`} on {saved?.giftDate}.</p>
    <div className="fr-actions">{correcting?null:<button type="button" onClick={another}>{`Record another ${giftWord}`}</button>}<button type="button" className="prod-secondary" onClick={()=>onCancel?.()}>Done</button></div></section>;

  const remainderText=remainder.amountCents===null?`Enter the ${giftWord} amount, then allocate all of it to designations.`
    :remainder.remainingCents===0?`Fully allocated. Remaining to allocate: ${money(0)}`
    :remainder.remainingCents>0?`Remaining to allocate: ${money(remainder.remainingCents)}`:`Over-allocated by ${money(-remainder.remainingCents)}`;
  const rowCount=draft.allocations.length;
  return <form ref={formRef} className="fr-form fr-gift-form" aria-label={title} noValidate onSubmit={submit}>
    {heading?<h2>{title}</h2>:null}
    {inlineError(failure,{onReload:reload})}
    {errors.form?<div className="prod-inline-error fr-inline-error" role="alert" tabIndex={-1}>{errors.form}</div>:null}
    <FundraisingDonorPicker client={client} value={draft.donor} onChange={value=>set('donor',value)} error={errors.donor}
      errorId={`${PREFIX}-donor-error`} inputId={`${PREFIX}-donor`}
      disabled={donorLocked} describedBy={donorLocked?`${PREFIX}-donor-locked`:undefined}/>
    {donorLocked?<p id={`${PREFIX}-donor-locked`} className="fr-note">The {donorWord} cannot change after acknowledgement.</p>:null}
    <div className="fr-grid">
      {textField({prefix:PREFIX,name:'giftDate',label:`${giftTerm} date`,type:'date',value:draft.giftDate,onChange:change,error:errors.giftDate,required:true})}
      {textField({prefix:PREFIX,name:'amount',label:`${giftTerm} amount`,inputMode:'decimal',value:draft.amount,onChange:change,error:errors.amount,required:true,help:'Digits and a decimal point, up to two decimal places.'})}
      <p className="fr-currency"><span className="fr-label-text">Currency</span> <strong>{currency}</strong> <small>Fixed to your organization’s currency.</small></p>
    </div>
    <div className="fr-grid">
      {selectField({prefix:PREFIX,name:'giftType',label:`${giftTerm} type`,value:draft.giftType,onChange:change,options:GIFT_TYPES,disabled:correcting&&Boolean(gift.acknowledgement),error:errors.giftType,
        help:draft.giftType==='fee_payment'?'For membership dues or event tickets, record the payment on the membership or the registration instead.':undefined})}
      {selectField({prefix:PREFIX,name:'paymentMethod',label:'Payment method',value:draft.paymentMethod,onChange:change,error:errors.paymentMethod,disabled:draft.giftType==='in_kind',
        options:PAYMENT_METHODS.filter(option=>option.value!=='in_kind'||draft.giftType==='in_kind')})}
      {selectField({prefix:PREFIX,name:'giftKind',label:`${giftTerm} kind`,value:draft.giftKind,onChange:change,options:GIFT_KINDS,disabled:Boolean(draft.pledgeId)})}
      {selectField({prefix:PREFIX,name:'campaignId',label:'Campaign',value:draft.campaignId,onChange:change,placeholder:'No campaign',options:campaigns.map(item=>({value:item.campaignId,label:item.name}))})}
      {pledges.length||draft.pledgeId?selectField({prefix:PREFIX,name:'pledgeId',label:'Apply to pledge',value:draft.pledgeId,onChange:change,placeholder:'Not a pledge payment',error:errors.pledgeId,
        options:pledges.map(item=>({value:item.pledgeId,label:`${item.name} · ${money(item.balanceCents)} open`}))}):null}
      {textField({prefix:PREFIX,name:'externalRef',label:'External reference',value:draft.externalRef,onChange:change,error:errors.externalRef,maxLength:200,help:'Check number or processor reference.'})}
    </div>
    {areaField({prefix:PREFIX,name:'notes',label:'Notes',value:draft.notes,onChange:change,error:errors.notes,maxLength:8000})}
    {options.length?null:<p className="fr-note" role="status">No active designations exist yet. Add one on the Designations tab before recording {isBuiltIn(giftTerm)?an(giftWord):`new ${lower(terms.gift.plural)}`}.</p>}
    <fieldset className="fr-allocations" aria-describedby={`${PREFIX}-remaining`}><legend>Allocation</legend>
      {draft.allocations.map((row,index)=><div className="fr-allocation-row" key={index}>
        {selectField({prefix:PREFIX,name:`allocationDesignation-${index}`,label:`Designation ${index+1}`,value:row.designationId,onChange:event=>changeRow(index,'designationId',event.target.value),
          placeholder:'Choose a designation',options,error:errors[`a${index}d`],required:true})}
        {textField({prefix:PREFIX,name:`allocationAmount-${index}`,
          label:`Allocated amount ${index+1}`,inputMode:'decimal',value:row.amount,
          onChange:event=>changeRow(index,'amount',event.target.value),
          error:errors[`a${index}a`],required:true})}
        <div className="fr-row-actions">
          <button type="button" className="prod-secondary" onClick={()=>fillRemainder(index)} disabled={remainder.remainingCents===null||remainder.remainingCents===0}>Fill remainder {index+1}</button>
          {rowCount>1?<button type="button" className="prod-secondary" onClick={()=>setDraft(current=>({...current,allocations:current.allocations.filter((_,at)=>at!==index)}))}>Remove allocation {index+1}</button>:null}
        </div>
      </div>)}
      <button type="button" className="prod-secondary" disabled={rowCount>=MAX_ALLOCATIONS} onClick={()=>setDraft(current=>({...current,allocations:[...current.allocations,{designationId:'',amount:''}]}))}>Add allocation</button>
      <p id={`${PREFIX}-remaining`} className={unbalanced?'fr-remaining is-open':'fr-remaining'} role="status" aria-live="polite" aria-atomic="true">{remainderText}</p>
      {errors.allocations?<small id={`${PREFIX}-allocations-error`} className="fr-error" role="alert">{errors.allocations}</small>:null}
    </fieldset>
    {correcting?areaField({prefix:PREFIX,name:'reason',label:'Reason for correction',value:draft.reason,onChange:change,error:errors.reason,required:true,maxLength:2000,help:`Recorded in the ${giftWord} history.`}):null}
    <div className="fr-actions">
      <button type="submit" disabled={phase==='saving'||unbalanced}>{phase==='saving'?'Saving…':correcting?'Save correction':`Record ${giftWord}`}</button>
      {onCancel?<button type="button" className="prod-secondary" onClick={()=>onCancel()}>Cancel</button>:null}
    </div>
  </form>;
}
