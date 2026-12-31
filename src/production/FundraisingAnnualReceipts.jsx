import React,{useMemo,useRef,useState} from 'react';
import AnnualReceiptPrintView from './AnnualReceiptPrintView.jsx';
import {isSuperseded} from './ReceiptPrintView.jsx';
import {AnnualReceiptIssueDialog,AnnualReceiptPrepareDialog,AnnualReceiptReplaceDialog,AnnualReceiptVoidDialog} from './FundraisingAnnualReceiptDialogs.jsx';
import {selectField,textField} from './FundraisingFields.jsx';
import FundraisingDonorPicker from './FundraisingDonorPicker.jsx';
import {emptyState,inlineError,resourceGate,statusBadge,useFocusFirstError,useFocusOnArrival,useResource} from './FundraisingStates.jsx';
import FundraisingPdfDownload from './FundraisingPdfDownload.jsx';
import FundraisingEmailReceipt from './FundraisingEmailReceipt.jsx';
import {createFundraisingApi,describeFundraisingError} from './fundraisingApi.js';
import {todayIso} from './fundraisingForms.js';
import {RECEIPT_STATUSES} from './fundraisingLabels.js';
import {formatMoney} from './fundraisingMoney.js';
import {zonedTime} from './workspaceTime.js';

// Annual employee receipts: check which payroll gifts an employee gave in a calendar year, prepare one frozen receipt for them,
// then issue (printed and hand-signed), void or replace it. Mirrors the individual receipt screens; nothing is emailed.
export const ANNUAL_CONFLICT='This record changed or conflicts; reload.';
export const describeAnnualError=error=>{const described=describeFundraisingError(error);return described.kind==='conflict'?{...described,message:ANNUAL_CONFLICT}:described;};
const withAnnualError=resource=>resource.error?.kind==='conflict'?{...resource,error:{...resource.error,message:ANNUAL_CONFLICT}}:resource;
const NO_EXTRA={used:false,items:[],nextCursor:null},FIRST_YEAR=1900;

// Pure validation for the check form. The year is a 4 digit calendar year from 1900 up to the current UTC year; the currency is optional.
export function validateAnnualForm({party,calendarYear,currency},currentYear){
  const errors={},yearText=String(calendarYear??'').trim(),currencyText=String(currency??'').trim().toUpperCase();
  if(!party?.partyId)errors.party='Choose the employee.';
  const year=/^\d{4}$/.test(yearText)?Number(yearText):NaN;
  if(!(year>=FIRST_YEAR&&year<=currentYear))errors.calendarYear=`Enter a year from ${FIRST_YEAR} to ${currentYear}.`;
  if(currencyText&&!/^[A-Z]{3}$/.test(currencyText))errors.currency='Use three letters, for example USD, or leave it empty.';
  return {ok:!Object.keys(errors).length,errors,values:{partyId:party?.partyId??null,calendarYear:year,currency:currencyText}};
}

export default function FundraisingAnnualReceipts({client,access,locale,today,hasProfile,seed=null,onOpen}){
  const api=useMemo(()=>createFundraisingApi(client),[client]),year=Number((today||todayIso()).slice(0,4)),writable=access.canWrite;
  const [values,setValues]=useState(()=>({party:null,calendarYear:String(year),currency:''})),[errors,setErrors]=useState({}),[preview,setPreview]=useState(null),[failure,setFailure]=useState(null);
  const [busy,setBusy]=useState(false),[tick,setTick]=useState(0),[dialog,setDialog]=useState(null),[status,setStatus]=useState(''),[extra,setExtra]=useState(NO_EXTRA),formRef=useRef(null),busyRef=useRef(false);
  useFocusFirstError(formRef,tick);
  const seeded=seed&&seed.annualReceipts!==undefined?{items:seed.annualReceipts,nextCursor:null}:undefined;
  const resource=useResource(async signal=>{const page=await api.listAnnualReceipts({status,limit:100},{signal});return {items:page.annualReceipts,nextCursor:page.nextCursor};},[client,status],seeded);
  const gate=resourceGate(withAnnualError(resource),{loading:'Opening annual receipts…'}),items=[...(resource.data?.items||[]),...extra.items],cursor=extra.used?extra.nextCursor:resource.data?.nextCursor;

  const edit=patch=>{
    setValues(current=>({...current,...patch}));setPreview(null);setFailure(null);
    setErrors(current=>{const next={...current};for(const key of Object.keys(patch))delete next[key];return next;});
  };
  async function check(event){
    event?.preventDefault?.();
    if(busyRef.current)return;
    const result=validateAnnualForm(values,year);
    setErrors(result.errors);setFailure(null);
    if(!result.ok){setTick(count=>count+1);return;}
    busyRef.current=true;setBusy(true);
    try{
      const {partyId,calendarYear,currency}=result.values,answer=await api.previewAnnualReceipt({partyId,calendarYear,currency});
      setPreview({request:{...result.values,partyName:values.party.displayName},eligible:answer.eligible,blockers:answer.blockers});
    }catch(error){
      const described=describeAnnualError(error);
      if(described.kind!=='aborted'){setPreview(null);setFailure(described);setTick(count=>count+1);}
    }finally{busyRef.current=false;setBusy(false);}
  }
  const reloadList=()=>{setExtra(NO_EXTRA);resource.reload();};
  async function loadMore(){
    try{
      const page=await api.listAnnualReceipts({status,limit:100,cursor});
      setExtra(current=>({used:true,items:[...current.items,...page.annualReceipts],nextCursor:page.nextCursor}));
    }catch(error){setFailure(describeAnnualError(error));}
  }
  const done=receipt=>{setDialog(null);setPreview(null);reloadList();if(receipt?.annualReceiptId)onOpen(receipt.annualReceiptId);};

  const rows=preview?.eligible||[],chosen=preview?.request.currency||(rows.length===1?rows[0].currency:''),row=rows.find(item=>item.currency===chosen);
  const needsCurrency=Boolean(preview)&&!chosen&&rows.length>1,ready=Boolean(hasProfile&&preview&&!preview.blockers.length&&row);
  const help=!hasProfile?'An approved receipt profile is needed before an annual receipt can be prepared.':!preview?'Check the eligible gifts first.'
    :preview.blockers.length?'Resolve the problems listed above first.':needsCurrency?'Enter one currency and check again.':!row?'There are no eligible gifts to prepare.':null;
  const money=(cents,currency)=>formatMoney(cents,currency,locale);

  return <section className="fr-annual" aria-labelledby="fr-annual-title">
    <header className="fr-panel-head"><h2 id="fr-annual-title">Annual employee receipts</h2></header>
    {writable?<form ref={formRef} className="fr-form fr-annual-form" aria-label="Check annual receipt gifts" noValidate onSubmit={check}>
      {inlineError(failure,{onReload:check})}
      <FundraisingDonorPicker client={client} value={values.party} onChange={party=>edit({party})} error={errors.party} errorId="fr-annual-party-error" inputId="fr-annual-party" label="Employee" disabled={busy}/>
      {textField({prefix:'fr-annual',name:'calendarYear',label:'Calendar year',required:true,value:values.calendarYear,onChange:event=>edit({calendarYear:event.target.value}),
        inputMode:'numeric',maxLength:4,error:errors.calendarYear,
        help:'Payroll gifts dated from 1 January to 31 December of this year.'})}
      {textField({prefix:'fr-annual',name:'currency',label:'Currency (optional)',autoCapitalize:'characters',value:values.currency,onChange:event=>edit({currency:event.target.value}),maxLength:3,error:errors.currency,
        help:'Three letters, for example USD. Needed only when the employee has gifts in more than one currency.'})}
      <div className="fr-actions"><button type="submit" disabled={busy}>{busy?'Checking…':'Check eligible gifts'}</button></div>
    </form>:<p className="fr-note" role="status">Annual receipts cannot be prepared with read-only access or while fundraising is suspended. Existing ones can still be viewed.</p>}
    {writable?<div id="fr-annual-preview" className="fr-annual-preview" role="status">
      {preview?<>
        {rows.length?<div className="fr-table-wrap"><table className="fr-table"><caption>{`Eligible gifts for ${preview.request.partyName||'this employee'} in ${preview.request.calendarYear}`}</caption>
          <thead><tr><th scope="col">Currency</th><th scope="col">Gifts</th><th scope="col">Total</th></tr></thead>
          <tbody>{rows.map(item=><tr key={item.currency}><th scope="row">{item.currency}</th><td className="fr-num">{item.giftCount}</td>
            <td className="fr-num">{money(item.totalCents,item.currency)}</td></tr>)}</tbody>
        </table></div>:<p>{`No eligible gifts were found for ${preview.request.partyName||'this employee'} in ${preview.request.calendarYear}.`}</p>}
        {preview.blockers.length?<><p><strong>Cannot prepare yet</strong></p><ul className="fr-annual-blockers">
          {preview.blockers.map((item,index)=><li key={`${item.code}-${index}`}>{item.message}</li>)}</ul></>:null}
        {needsCurrency?<p>Several currencies were found. Enter one currency above and check again.</p>:null}
      </>:null}
    </div>:null}
    {writable?<div className="fr-actions"><button type="button" disabled={!ready} aria-describedby="fr-annual-prepare-help" onClick={()=>setDialog('prepare')}>Prepare annual receipt</button>
      {help?<small id="fr-annual-prepare-help" className="fr-help">{help}</small>:null}</div>:null}
    <form className="fr-filters" aria-label="Annual receipt filters" onSubmit={event=>event.preventDefault()}>
      {selectField({prefix:'fr-annual',name:'status',label:'Status',value:status,onChange:event=>{setStatus(event.target.value);setExtra(NO_EXTRA);},placeholder:'Any status',options:RECEIPT_STATUSES})}
    </form>
    {gate||(!items.length?emptyState('No annual receipts yet','Check an employee’s eligible gifts, then prepare an annual receipt.')
      :<div className="fr-table-wrap"><table className="fr-table"><caption>Annual employee receipt register</caption>
        <thead><tr><th scope="col">Receipt</th><th scope="col">Employee</th><th scope="col">Year</th><th scope="col">Gifts</th><th scope="col">Total</th><th scope="col">Status</th><th scope="col">Issued</th>
          <th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
        <tbody>{items.map(item=><tr key={item.annualReceiptId}><td>{item.receiptNumber||'Not issued'}</td><td>{item.partyName||'Employee'}</td><td>{item.calendarYear}</td>
          <td className="fr-num">{item.giftCount}</td>
          <td className="fr-num">{money(item.monetaryCents,item.currency)}</td><td>{statusBadge(item.status,RECEIPT_STATUSES)}</td><td>{item.issueDate||'—'}</td>
          <td><button type="button" className="prod-secondary" aria-label={`View annual receipt for ${item.partyName||'employee'}, ${item.calendarYear}`}
            onClick={()=>onOpen(item.annualReceiptId)}>View annual receipt</button></td></tr>)}</tbody>
      </table></div>)}
    {!gate&&cursor?<div className="fr-actions"><button type="button" className="prod-secondary" onClick={loadMore}>Load more annual receipts</button></div>:null}
    {dialog==='prepare'&&preview&&row?<AnnualReceiptPrepareDialog client={client} locale={locale} onClose={()=>setDialog(null)} onDone={done}
      onReload={()=>{setDialog(null);check();}} request={{...preview.request,currency:row.currency,giftCount:row.giftCount,totalCents:row.totalCents}}/>:null}
  </section>;
}

const humanize=action=>{const text=String(action||'').split('.').pop().replace(/_/g,' ');return text.charAt(0).toUpperCase()+text.slice(1);};
const stamp=(at,timeZone,locale)=>typeof at==='string'?zonedTime(at,timeZone,locale):'—';

// One annual receipt: the frozen snapshot as a print view, its history, and the actions its status allows.
export function AnnualReceiptDetail({client,access,locale,today,annualReceiptId,seed,policy:policySeed,onBack,onOpen}){
  const api=useMemo(()=>createFundraisingApi(client),[client]),[dialog,setDialog]=useState(null),writable=access.canWrite;
  const resource=useResource(signal=>api.getAnnualReceipt(annualReceiptId,{signal}),[client,annualReceiptId],seed);
  const policy=useResource(signal=>api.getReceiptPolicy({signal}),[client],policySeed);
  const gate=resourceGate(withAnnualError(resource),{loading:'Opening annual receipt…'}),receipt=resource.data,superseded=isSuperseded(client,receipt,policy);
  const close=()=>setDialog(null),reload=()=>{setDialog(null);resource.reload();policy.reload();};
  const [backRef,expectReceipt]=useFocusOnArrival(receipt?`${receipt.annualReceiptId}:${receipt.status}`:null);
  const done=updated=>{
    setDialog(null);
    if(updated?.annualReceiptId)expectReceipt(`${updated.annualReceiptId}:${updated.status}`);
    if(updated?.annualReceiptId&&updated.annualReceiptId!==annualReceiptId)onOpen(updated.annualReceiptId);else resource.reload();
  };
  return <section className="fr-receipts fr-annual" aria-label="Annual receipt">
    <div className="fr-actions fr-no-print"><button ref={backRef} type="button" className="prod-secondary" onClick={onBack}>Back to annual receipts</button>
      {writable&&receipt?.status==='prepared'&&!superseded?<button type="button" onClick={()=>setDialog('issue')}>Issue annual receipt</button>:null}
      {writable&&(receipt?.status==='prepared'||receipt?.status==='issued')?<button type="button" className="prod-danger" onClick={()=>setDialog('void')}>Void annual receipt</button>:null}
      {writable&&receipt?.status==='voided'?<button type="button" onClick={()=>setDialog('replace')}>Prepare replacement annual receipt</button>:null}</div>
    {receipt?.status==='issued'?<FundraisingPdfDownload client={client} access={access} collection="annual-receipts" documentId={annualReceiptId} fileName={`annual-receipt-${receipt.receiptNumber}.pdf`}/>:null}
    {receipt?.status==='issued'?<FundraisingEmailReceipt key={`email-${annualReceiptId}`} client={client} access={access} collection="annual-receipts" documentId={annualReceiptId}/>:null}
    {gate||<>
      {superseded?<p className="fr-note fr-no-print" role="status">Superseded. This draft was not prepared under the receipt policy now in force, so it cannot be issued.{' '}
        Void this draft, then prepare its replacement.</p>:null}
      {receipt.priorReceiptId?<p className="fr-note fr-no-print">This receipt replaces an earlier voided annual receipt.</p>:null}
      <AnnualReceiptPrintView receipt={receipt} locale={locale}/>
      {receipt.events?.length?<div className="fr-table-wrap fr-no-print"><table className="fr-table"><caption>Receipt history</caption>
        <thead><tr><th scope="col">When</th><th scope="col">Action</th><th scope="col">Reason</th></tr></thead>
        <tbody>{receipt.events.map(event=><tr key={event.eventId}><td>{stamp(event.at,access.timeZone,locale)}</td><td>{humanize(event.action)}</td><td>{event.details?.reason||'—'}</td></tr>)}</tbody></table></div>:null}
    </>}
    {receipt&&dialog==='issue'?<AnnualReceiptIssueDialog client={client} receipt={receipt} today={today} onClose={close} onReload={reload} onDone={done}/>:null}
    {receipt&&dialog==='void'?<AnnualReceiptVoidDialog client={client} receipt={receipt} onClose={close} onReload={reload} onDone={done}/>:null}
    {receipt&&dialog==='replace'?<AnnualReceiptReplaceDialog client={client} receipt={receipt} onClose={close} onReload={reload} onDone={done}/>:null}
  </section>;
}
