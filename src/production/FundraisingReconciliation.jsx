import React,{useMemo,useRef,useState} from 'react';
import {selectField,textField} from './FundraisingFields.jsx';
import {saveBlob} from './FundraisingPdfDownload.jsx';
import {inlineError,useFocusFirstError} from './FundraisingStates.jsx';
import {createFundraisingApi,describeFundraisingError} from './fundraisingApi.js';
import {todayIso} from './fundraisingForms.js';
import {formatMoney} from './fundraisingMoney.js';

// Reconciliation export for owners and admins: posted gifts against their receipts for one period, as a CSV file.
// The server writes the figures and the file; this screen only shows them and hands the file over.
const BASES=[{value:'calendar',label:'Calendar year'},{value:'fiscal',label:'Fiscal year'}];
const MONTHS=['January','February','March','April','May','June','July','August','September','October','November','December'].map((label,index)=>({value:String(index+1),label}));
const EXCEPTIONS={
  receipt_on_unposted_gift:'A receipt is held on a gift that is not posted',
  receipt_amount_differs:'A receipt amount differs from its gift',
  gift_receipted_twice:'A gift has more than one receipt',
  statement_out_of_date:'A giving statement is out of date',
  totals_do_not_match:'The totals do not add up'
};
const TOTALS=[['postedCashCents','Posted money'],['individuallyReceiptedCents','On individual receipts'],['annuallyReceiptedCents','On annual receipts'],['unreceiptedCents','Not yet receipted'],
  ['inKindCents','In kind, not counted as money'],['feeCents','Fee payments, not counted']];
const describe=({code,giftId,statementId})=>`${EXCEPTIONS[code]||code}${giftId?`: gift ${giftId}`:statementId?`: statement ${statementId}`:'.'}`;

export const saveCsv=({csv,filename})=>saveBlob(new Blob([csv],{type:'text/csv;charset=utf-8'}),filename);

export function ReconciliationResult({result,locale}){
  const {manifest,filename}=result,count=manifest.exceptions.length;
  return <>
    <p><strong>{manifest.status==='matched'?'Matched. No exceptions.':`${count} exception${count===1?'':'s'} found.`}</strong>{' '}
      {manifest.totals.giftCount} gift{manifest.totals.giftCount===1?'':'s'} from {manifest.period.start} to {manifest.period.end}.</p>
    <dl className="fr-facts">{TOTALS.map(([key,label])=><div key={key}><dt>{label}</dt><dd className="fr-num">{formatMoney(manifest.totals[key],manifest.currency,locale)}</dd></div>)}</dl>
    {count?<ul className="fr-annual-blockers">{manifest.exceptions.map((item,index)=><li key={index}>{describe(item)}</li>)}</ul>:null}
    <p className="fr-digest">File check (SHA-256): <code>{manifest.csvSha256}</code></p>
    <div className="fr-actions"><button type="button" className="prod-secondary" onClick={()=>saveCsv(result)}>Download {filename}</button></div>
  </>;
}

export default function FundraisingReconciliation({client,locale,today}){
  const api=useMemo(()=>createFundraisingApi(client),[client]),currentYear=Number((today||todayIso()).slice(0,4));
  const [values,setValues]=useState(()=>({basis:'calendar',year:String(currentYear),month:''})),[error,setError]=useState(null),[failure,setFailure]=useState(null);
  const [result,setResult]=useState(null),[busy,setBusy]=useState(false),[tick,setTick]=useState(0);
  const formRef=useRef(null),busyRef=useRef(false);
  useFocusFirstError(formRef,tick);
  const edit=patch=>{setValues(current=>({...current,...patch}));setResult(null);setFailure(null);setError(null);};
  async function prepare(event){
    event?.preventDefault?.();
    if(busyRef.current)return;
    const year=/^\d{4}$/.test(values.year.trim())?Number(values.year):NaN;
    if(!(year>=1900&&year<=currentYear)){setError(`Enter a year from 1900 to ${currentYear}.`);setTick(count=>count+1);return;}
    setError(null);setFailure(null);setResult(null);busyRef.current=true;setBusy(true);
    try{setResult(await api.exportReconciliation({basis:values.basis,year,...(values.month?{month:Number(values.month)}:{})}));}
    catch(caught){const described=describeFundraisingError(caught);if(described.kind!=='aborted'){setFailure(described);setTick(count=>count+1);}}
    finally{busyRef.current=false;setBusy(false);}
  }
  return <section className="fr-receipts" aria-labelledby="fr-reconciliation-title">
    <header className="fr-panel-head"><h2 id="fr-reconciliation-title">Reconciliation</h2></header>
    <p className="fr-help">Compare posted gifts with their receipts for one period and download the result. Each export is recorded in the audit log.</p>
    <form ref={formRef} className="fr-form" aria-label="Prepare a reconciliation export" noValidate onSubmit={prepare}>
      {inlineError(failure)}
      {selectField({prefix:'fr-reconciliation',name:'basis',label:'Year type',value:values.basis,onChange:event=>edit({basis:event.target.value}),options:BASES})}
      {textField({prefix:'fr-reconciliation',name:'year',label:'Year',required:true,value:values.year,onChange:event=>edit({year:event.target.value}),inputMode:'numeric',maxLength:4,error})}
      {selectField({prefix:'fr-reconciliation',name:'month',label:'Month',value:values.month,onChange:event=>edit({month:event.target.value}),placeholder:'Whole year',options:MONTHS})}
      <div className="fr-actions"><button type="submit" disabled={busy}>{busy?'Reading the records…':'Prepare export'}</button></div>
    </form>
    <div role="status">{result?<ReconciliationResult result={result} locale={locale}/>:null}</div>
  </section>;
}
