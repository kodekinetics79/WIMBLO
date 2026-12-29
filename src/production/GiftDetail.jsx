import React,{useEffect,useMemo,useRef,useState} from 'react';
import {paymentStatusWords} from '../../shared/paymentStatus.js';
import {refundForm} from './FundraisingRefund.jsx';
import {GiftRecognition} from './FundraisingRecognition.jsx';
import FundraisingActionDialog from './FundraisingActionDialog.jsx';
import FundraisingDialog from './FundraisingDialog.jsx';
import {ReceiptPrepareDialog} from './FundraisingReceiptDialogs.jsx';
import GiftEntryForm from './GiftEntryForm.jsx';
import {errorState,resourceGate,statusBadge,useResource} from './FundraisingStates.jsx';
import {createFundraisingApi} from './fundraisingApi.js';
import {todayIn} from './fundraisingForms.js';
import {useDonorNames} from './fundraisingDonors.js';
import {ACK_CHANNELS,GIFT_KINDS,GIFT_STATUSES,GIFT_TYPES,PAYMENT_METHODS,designationPath,labelOf,RECEIPT_STATUSES} from './fundraisingLabels.js';
import {formatMoney} from './fundraisingMoney.js';
import {unconfirmedSignIn} from '../../shared/signInAgain.js';

// What the latest refund left, the most a correction may go back up to. Refunds only lower it, so it is the smallest.
const refundCap=adjustments=>{const left=(adjustments||[]).filter(item=>item.kind==='refund').map(item=>item.afterFacts?.amountCents).filter(Number.isSafeInteger);
  return left.length?Math.min(...left):null;};
import {useWording} from './wording.jsx';
import {isBuiltIn,lower,withArticle as an} from '../../shared/organizationWording.js';
import {zonedTime} from './workspaceTime.js';


const eventLabels=gift=>({'gift.imported':`Historical ${lower(gift)} imported`,'gift.created':`${gift} recorded`,'gift.corrected':`${gift} corrected`,'gift.voided':`${gift} voided`,
  'gift.refunded':`${gift} refunded`,'gift.acknowledged':`${gift} acknowledged`,
  'gift.fiscal_year_reassigned':'Fiscal year reassigned','receipt.prepared':'Receipt prepared','receipt.issued':'Receipt issued','receipt.voided':'Receipt voided','receipt.reissue_prepared':'Replacement receipt prepared'});
const reasonField=gift=>({name:'reason',label:'Reason',type:'textarea',required:true,maxLength:2000,help:`Recorded in the ${gift} history.`});
function fiscalStartYear(gift){const label=gift.fiscalAssignment?.fiscalYearLabel,start=label?.split('–')[0]??gift.giftDate.slice(0,4);return String(Number(start));}

// Loaded apart from the gift, so a paused Payments module or a failed call never hides the record.
export function GiftPayment({client,gift,admin,onConfirm,blocked={},arrive,checked=0}){
  const api=useMemo(()=>createFundraisingApi(client),[client]),line=useRef(null),{terms}=useWording();
  // The line stays on screen; a changed gift or a reload reads the status again, and an answer read before that is not shown.
  const stamp=`${gift.version}:${checked}`,giftWord=lower(terms.gift.singular);
  const resource=useResource(async signal=>({stamp,code:await api.paymentStatus(gift.giftId,{signal})}),[client,gift.giftId,stamp]);
  const failed=resource.status==='error',code=resource.status==='ready'&&resource.data.stamp===stamp?resource.data.code:null;
  useEffect(()=>{if(arrive.current&&(code||failed)){arrive.current=false;line.current?.focus();}},[resource.status,resource.data]);
  const text=failed?`Payment status unavailable${resource.error.kind==='reauth'?`. ${resource.error.message}`:''}`
    :!code?'Checking payment status…'
    // A voided or refunded gift still shows its first amount above, so the money held is not compared with it.
    :code==='refund_due'&&gift.status!=='posted'?`Payments still holds money for this ${giftWord}.${admin?' Record any refund due in Payments.':''}`
    :code==='refund_due'&&admin?`Payments holds more than the ${giftWord} amount. Check the ${giftWord}, then record any refund due in Payments.`
    :paymentStatusWords('gift',code,giftWord);
  // The retry button goes while the status is read again, so focus moves to the line first.
  const retry=()=>{line.current?.focus();return resource.reload();};
  return <div>
    <p ref={line} tabIndex={-1} role="status" className="fr-note">{text}</p>
    {failed||code==='unavailable'?<div className="fr-actions"><button type="button" className="prod-secondary" onClick={retry}>Retry payment status</button></div>
      :code==='review'&&onConfirm?<div className="fr-actions"><button type="button" {...blocked} onClick={()=>blocked['aria-disabled']||onConfirm()}>{`Confirm ${lower(terms.gift.singular)} refund`}</button></div>:null}
  </div>;
}

// One gift: facts, allocations, history and the actions the signed-in role may take. Every change carries the saved version;
// a 409 from the server becomes a Reload prompt rather than a silent overwrite.
export default function GiftDetail({client,access,giftId,reference,donors,locale,seed=null,timeZone,today=todayIn(timeZone),onClose,onChanged,fromRecognition=false}){
  const api=useMemo(()=>createFundraisingApi(client),[client]);
  const {terms}=useWording(),giftTerm=terms.gift.singular,giftWord=lower(giftTerm),donorWord=lower(terms.donor.singular);
  const REASON=reasonField(giftWord),EVENT_LABELS=eventLabels(giftTerm),aGift=an(giftWord);
  const acknowledgedOnce=isBuiltIn(giftTerm)?`${aGift[0].toUpperCase()+aGift.slice(1)} is acknowledged once`:`${terms.gift.plural} are acknowledged once each`;
  const resource=useResource(signal=>api.getGift(giftId,{signal}),[client,giftId],seed?.detail);
  const [dialog,setDialog]=useState(null);
  // One request ID per set of refund details, so an unconfirmed save can be sent again without refunding twice.
  const refunds=useRef({ids:new Map(),unconfirmed:false});
  // `checked` asks for the payment status again after a reload; `arrive` moves focus to it after a confirmed refund.
  const [checked,setChecked]=useState(0),arrive=useRef(false);
  // The gift is still on screen but could not be read again, so what it shows may be old.
  const stale=resource.status==='error'&&resource.data!==null,stalled=useRef(null),behind=useRef(false);
  if(resource.status!=='loading')behind.current=stale;
  const gift=resource.data?.gift,names=useDonorNames(donors,gift?[gift.personPartyId??gift.partyId]:[],terms);
  // An open dialog blocks the page, so the warning takes focus again when the dialog closes.
  useEffect(()=>{if(stale){arrive.current=false;stalled.current?.focus();}},[resource.status,dialog]);
  const gate=resourceGate(resource,{loading:`Opening the ${giftWord}…`});
  const back=onClose?<button type="button" className="prod-secondary" autoFocus={fromRecognition} onClick={onClose}>{fromRecognition?'Back to recognition':`Back to ${lower(terms.gift.plural)}`}</button>:null;
  if(gate)return <section aria-label={giftTerm}>{back}{gate}</section>;
  const {events,receipts,adjustments}=resource.data,money=cents=>formatMoney(cents,gift.currency,locale),campaigns=reference?.campaigns||[],designations=reference?.designations||[];
  const posted=gift.status==='posted',hasReceipt=Boolean(gift.activeReceipt),isFee=gift.giftType==='fee_payment';
  // Receipted gifts keep these buttons focusable (aria-disabled), so keyboard and screen-reader users meet the reason.
  const blocked=hasReceipt?{'aria-disabled':true,'aria-describedby':'fr-receipt-block'}:{};
  const close=()=>setDialog(null),done=updated=>{setDialog(null);resource.reload();onChanged?.(updated);};
  const reload=()=>{setDialog(null);setChecked(count=>count+1);resource.reload();};
  // For a reload that takes away the control last used: focus goes to the payment status.
  const reloadToStatus=()=>{arrive.current=true;reload();};
  const donorName=names(gift.personPartyId??gift.partyId);
  const pathOf=id=>{const found=designations.find(item=>item.designationId===id);return found?designationPath(found,designations):'Unknown designation';};
  const refund=refundForm({gift,giftWord,today,locale,pathOf,reason:REASON});
  // The server does not say how much is missing, so the amount starts empty.
  const part=refundForm({gift,giftWord,today,locale,pathOf,reason:REASON,kind:'part'});
  // Payments shows running totals, so the form asks only for what has not been taken off the gift yet.
  const confirm={...part,description:[`Check Payments first. Enter only what has not yet been taken off this ${giftWord}.`,
    `What stays on the ${giftWord} must equal what Payments still holds. Too large an amount cannot be put back.`,
    `If the ${giftWord} amount was corrected by mistake, correct the ${giftWord} and do not record a refund.`,part.description].join(' ')};
  async function sendRefund(values){
    const body=refund.body(values),key=JSON.stringify(body),{ids}=refunds.current;
    if(!ids.has(key))ids.set(key,crypto.randomUUID());
    let updated;
    try{updated=await api.refundGift(gift.giftId,{...body,requestId:ids.get(key)});}
    catch(error){
      // An old sign-in does not say whether an earlier, unconfirmed save was recorded.
      const still=refunds.current.unconfirmed&&unconfirmedSignIn(error,'The refund is still unconfirmed.','check whether it was recorded');
      if(still)throw Object.assign(new Error(still),{status:0,code:'NETWORK_ERROR'});
      if(error?.name==='AbortError'||(error?.status>=400&&error.status<500))throw error;
      refunds.current.unconfirmed=true;
      throw Object.assign(new Error('The refund was not confirmed. Submit the same details again to check whether it was recorded.'),{status:0,code:'NETWORK_ERROR'});
    }
    refunds.current.unconfirmed=false;arrive.current=dialog==='confirm';done(updated);
  }
  const closeRefund=()=>{if(!refunds.current.unconfirmed)return close();refunds.current.unconfirmed=false;reloadToStatus();};
  const refundDialog=(title,form)=><FundraisingActionDialog title={title} idPrefix="fr-refund" description={form.description}
     submitLabel={`Refund ${giftWord}`} onClose={closeRefund} onReload={reloadToStatus} fields={form.fields} footer={form.footer} onSubmit={sendRefund}/>;
  const dialogs={
    void:<FundraisingActionDialog title={`Void ${giftWord}`} idPrefix="fr-void" description={`Voiding takes this ${giftWord} out of every total. It cannot be undone.`}
       fields={[REASON]} submitLabel={`Void ${giftWord}`} onClose={close} onReload={reload}
      onSubmit={async values=>done(await api.voidGift(gift.giftId,{expectedVersion:gift.version,reason:values.reason}))}/>,
    refund:refundDialog(`Refund ${giftWord}`,refund),
    confirm:refundDialog(`Confirm ${giftWord} refund`,confirm),
    ack:<FundraisingActionDialog title={`Acknowledge ${giftWord}`} idPrefix="fr-ack" description={`Record that the ${donorWord} was thanked. ${acknowledgedOnce}.`}
       submitLabel="Record acknowledgement" onClose={close} onReload={reload}
      fields={[{name:'acknowledgedOn',label:'Acknowledged on',type:'date',required:true,value:today,min:gift.giftDate,max:today},
        {name:'channel',label:'Channel',type:'select',required:true,options:ACK_CHANNELS,placeholder:'Choose a channel'},{name:'notes',label:'Notes',type:'textarea',maxLength:2000}]}
      onSubmit={async values=>done(await api.acknowledgeGift(gift.giftId,{expectedVersion:gift.version,acknowledgedOn:values.acknowledgedOn,channel:values.channel,...(values.notes?{notes:values.notes}:{})}))}/>,
    correct:<FundraisingDialog title={`Correct ${giftWord}`} onClose={close} idPrefix="fr-correct">
      <GiftEntryForm client={client} gift={gift} refundCap={refundCap(adjustments)}
        donor={{partyId:gift.partyId,displayName:donorName}} designations={designations} campaigns={campaigns} locale={locale} today={today} heading={false}
        onSaved={updated=>{resource.reload();onChanged?.(updated);}} onCancel={close} onReload={reload}/></FundraisingDialog>,
    fiscal:<FundraisingActionDialog title="Reassign reporting fiscal year" idPrefix="fr-fiscal"
      description="The transaction date stays unchanged. This changes only the fiscal year used by reports and preserves the previous assignment in history."
      submitLabel="Reassign fiscal year" onClose={close} onReload={reload}
      fields={[
        {name:'fiscalStartYear',label:'Fiscal start year',type:'number',required:true,min:1900,max:9998,value:fiscalStartYear(gift),help:'The year in which the fiscal period starts. The server uses the saved start month.'},
        {...REASON,help:`Recorded with the assignment and retained in ${giftWord} history.`}
      ]}
      onSubmit={async values=>done((await api.assignGiftFiscalYear(gift.giftId,{expectedVersion:gift.version,fiscalStartYear:values.fiscalStartYear,reason:values.reason})).gift)}/>,
    receipt:<ReceiptPrepareDialog client={client} gift={gift} locale={locale} onClose={close} onReload={reload} onDone={done}/>
  };
  return <article className="fr-detail" aria-labelledby="fr-gift-title">
    <header className="fr-panel-head"><div>{back}
      <h2 id="fr-gift-title">{giftTerm} of {money(gift.amountCents)}</h2></div>{statusBadge(gift.status,GIFT_STATUSES)}</header>
    {stale?<div ref={stalled} tabIndex={-1}>{errorState(resource.error,{title:`This ${giftWord} could not be reloaded`,onRetry:reloadToStatus})}
      <p className="fr-note">What is shown below may be out of date.</p></div>:null}
    {gift.status!=='posted'?<p className="fr-note">This {giftWord} is {gift.status}{gift.statusReason?`: ${gift.statusReason}`:''}{gift.refundDate?` (refunded ${gift.refundDate})`:''}. It no longer counts toward totals.</p>:null}
    <dl className="fr-facts">
      <div><dt>{terms.donor.singular}</dt><dd>{donorName}{gift.recordedName?<div>Recorded under {gift.recordedName}, an earlier record of this {donorWord}.</div>:null}</dd></div>
      <div><dt>Transaction date</dt><dd>{gift.giftDate}</dd></div><div><dt>Reporting fiscal year</dt><dd>{gift.fiscalAssignment?.fiscalYearLabel||'From transaction date'}</dd></div>
      <div><dt>Type</dt><dd>{labelOf(GIFT_TYPES,gift.giftType)}</dd></div><div><dt>Payment method</dt><dd>{labelOf(PAYMENT_METHODS,gift.paymentMethod)}</dd></div>
      <div><dt>Kind</dt><dd>{labelOf(GIFT_KINDS,gift.giftKind)}</dd></div><div><dt>Campaign</dt><dd>{campaigns.find(item=>item.campaignId===gift.campaignId)?.name||'No campaign'}</dd></div>
      <div><dt>External reference</dt><dd>{gift.externalRef||'None'}</dd></div><div><dt>Notes</dt><dd>{gift.notes||'None'}</dd></div>
      <div><dt>Acknowledgement</dt><dd>{gift.acknowledgement?`${gift.acknowledgement.acknowledgedOn} by ${labelOf(ACK_CHANNELS,gift.acknowledgement.channel)}`:'Not acknowledged'}</dd></div>
      <div><dt>Receipt</dt><dd>{gift.activeReceipt?.receiptNumber||(hasReceipt?'Issued':'None')}</dd></div>
    </dl>
    {client.synthetic?null:<GiftPayment key={gift.giftId} client={client} gift={gift} admin={access.isAdminRole} arrive={arrive} checked={checked}
      blocked={blocked} onConfirm={access.canAdmin&&posted&&resource.status==='ready'&&gift.giftType!=='in_kind'?()=>setDialog('confirm'):null}/>}
    {!behind.current&&posted&&(access.canWrite||access.canAdmin)?<div className="fr-actions" role="group" aria-label={`${giftTerm} actions`}>
      {access.canWrite&&posted?<button type="button" {...blocked} onClick={()=>hasReceipt||setDialog('correct')}>{`Correct ${giftWord}`}</button>:null}
      {access.canWrite&&posted&&!gift.acknowledgement&&!isFee?<button type="button" onClick={()=>setDialog('ack')}>{`Acknowledge ${giftWord}`}</button>:null}
      {access.canWrite&&posted&&!hasReceipt&&!isFee?<button type="button" onClick={()=>setDialog('receipt')}>Prepare receipt</button>:null}
      {access.canWrite&&posted?<button type="button" className="prod-danger" {...blocked} onClick={()=>hasReceipt||setDialog('void')}>{`Void ${giftWord}`}</button>:null}
      {access.canAdmin&&posted?<button type="button" onClick={()=>setDialog('fiscal')}>Reassign fiscal year</button>:null}
      {access.canAdmin&&posted?<button type="button" className="prod-danger" {...blocked} onClick={()=>hasReceipt||setDialog('refund')}>{`Refund ${giftWord}`}</button>:null}
    </div>:null}
    {(access.canWrite||access.canAdmin)&&posted&&hasReceipt?<p id="fr-receipt-block" className="fr-note">A receipt has been issued for this {giftWord}. Void the receipt before correcting, voiding or refunding it.</p>:null}
    {access.canWrite&&access.canRecognize!==false&&!client.synthetic?<GiftRecognition key={gift.giftId+':'+gift.version} client={client} access={access} gift={gift} onReload={reload}/>:null}
    <h3>Allocations</h3>
    <div className="fr-table-wrap"><table className="fr-table"><thead><tr><th scope="col">Designation</th><th scope="col">Amount</th></tr></thead>
      <tbody>{gift.allocations.map(row=><tr key={row.designationId}><th scope="row">{pathOf(row.designationId)}</th><td className="fr-num">{money(row.amountCents)}</td></tr>)}</tbody>
      <tfoot><tr><th scope="row">Total</th><td className="fr-num">{money(gift.amountCents)}</td></tr></tfoot></table></div>
    <h3>Financial history</h3>
    {adjustments?.length?<div className="fr-table-wrap"><table className="fr-table"><caption>Linked financial adjustments</caption>
      <thead><tr><th scope="col">Kind</th><th scope="col">Effective date</th><th scope="col">Original posted fact</th><th scope="col">Current effective fact</th><th scope="col">Reason</th></tr></thead>
      <tbody>{adjustments.map(item=><tr key={item.adjustmentId}><th scope="row">{item.kind==='correction'?'Correction':item.kind==='void'?'Void':item.afterFacts?.status==='posted'?'Part refund':'Refund'}</th><td>{item.effectiveDate}</td>
        <td>{formatMoney(item.beforeFacts?.amountCents,gift.currency,locale)} on {item.beforeFacts?.giftDate||'unknown date'}</td>
        <td>{item.kind==='refund'?`${money(item.amountCents)} refunded · ${money(item.afterFacts?.status==='refunded'?0:item.afterFacts?.amountCents)} remains`
          :`${money(item.afterFacts?.amountCents)} · ${item.afterFacts?.status||'corrected'}`}</td><td>{item.reason}</td></tr>)}</tbody></table></div>
      :<p>No financial adjustments. The posted {giftWord} remains the current effective fact.</p>}
    <h3>History</h3>
    {events.length?<ol className="fr-history">{events.map(event=><li key={event.eventId}><strong>{EVENT_LABELS[event.action]||event.action}</strong> <time dateTime={event.at}>{zonedTime(event.at,timeZone,locale)}</time>
      {event.action==='gift.imported'&&access.canAdmin&&event.details?.batchId?
        <p>Find this batch under Import {lower(terms.gift.plural)} → Review earlier batches. Batch ID <code style={{overflowWrap:'anywhere'}}>{event.details.batchId}</code></p>:null}
      {event.details?.refundedCents?<p>Refunded {money(event.details.refundedCents)}. {money(event.details.remainingCents)} remained.</p>:null}
      {event.details?.reason?<p>Reason: {event.details.reason}</p>:null}{event.details?.changedFields?.length?<p>Changed: {event.details.changedFields.join(', ')}</p>:null}</li>)}</ol>:<p>No history recorded.</p>}
    <h3>Receipts</h3>
    {receipts.length?<ul className="fr-receipt-list">{receipts.map(item=>
      <li key={item.receiptId}>{item.receiptNumber||'Not issued'} · {labelOf(RECEIPT_STATUSES,item.status)} · {formatMoney(item.monetaryCents,item.currency,locale)}</li>)}</ul>
      :<p>No receipts for this {giftWord}.</p>}
    {dialog?dialogs[dialog]:null}
  </article>;
}
