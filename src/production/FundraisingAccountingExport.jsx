import React,{useMemo,useRef,useState} from 'react';
import {textField} from './FundraisingFields.jsx';
import {emptyState,inlineError,resourceGate,useFocusFirstError,useResource} from './FundraisingStates.jsx';
import {createFundraisingApi,describeFundraisingError} from './fundraisingApi.js';
import {formatMoney} from './fundraisingMoney.js';
import {saveBlob} from './FundraisingPdfDownload.jsx';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';
import {zonedTime} from './workspaceTime.js';
import QuickBooksSync from './QuickBooksSync.jsx';

// Accounting export (/fundraising/accounting-export): the server decides what is waiting and writes the file; this screen
// keeps the two choices, starts an export and hands over files.
const save=({csv,filename})=>saveBlob(new Blob([csv],{type:'text/csv;charset=utf-8'}),filename);
const count=(number,word,many=`${word}s`)=>`${number} ${number===1?word:many}`;

export default function FundraisingAccountingExport({client,locale,timeZone,seed}){
  const api=useMemo(()=>createFundraisingApi(client),[client]);
  // null means "as last time": the server's answer fills the field until the user types.
  const [account,setAccount]=useState(null),[from,setFrom]=useState(null),[error,setError]=useState(''),[tick,setTick]=useState(0);
  const [action,setAction]=useState({busy:false,message:'',error:null}),busyRef=useRef(false),formRef=useRef(null);
  useFocusFirstError(formRef,tick);
  const resource=useResource(signal=>api.accountingExport({fromDate:from===null?undefined:from||'none'},{signal}),[client,from],seed?.accountingExport);
  const {terms}=useWording();
  const data=resource.data,gate=resourceGate(resource,{loading:'Checking what is ready to export…'}),loading=resource.status==='loading';
  const gift=lower(terms.gift.singular),gifts=lower(terms.gift.plural);
  async function run(work,done){
    if(busyRef.current)return;
    busyRef.current=true;setAction({busy:true,message:'Preparing the file…',error:null});
    try{
      const result=await work();
      save(result);
      setAction({busy:false,message:done(result),error:null});
      resource.reload();
    }catch(failure){
      setAction({busy:false,message:'',error:describeFundraisingError(failure)});
    }finally{busyRef.current=false;}
  }
  const view=()=>{
    const cash=account??data.cashAccountCode,date=from??data.fromDate??'',{pending,unmappedFunds,batches}=data;
    const blocked=action.busy||loading||!pending.entries||unmappedFunds.length>0;
    const money=(cents,currency=data.currency)=>formatMoney(cents,currency,locale);
    const create=event=>{
      event.preventDefault();
      if(blocked)return;
      if(!cash.trim()){setError('Enter the account code the money is deposited to.');setTick(value=>value+1);return;}
      setError('');
      run(()=>api.createAccountingExport({cashAccountCode:cash.trim(),fromDate:date||null}),
        ({batch,remaining})=>`Batch ${batch.batchNumber} downloaded.${remaining?.entries?` ${count(remaining.entries,'entry','entries')} are still waiting: create another file.`:''}`);
    };
    return <>
      {unmappedFunds.length?<p className="prod-notice">Add an account code to these funds on the Designations tab, then come back: {unmappedFunds.join(', ')}</p>:null}
      <p role="status">{pending.entries?`Ready to export: ${count(pending.gifts,gift,gifts)} in ${count(pending.entries,'entry','entries')}, ${money(pending.totalCents)}.`:'Nothing new to export.'}</p>
      {data.heldForQuickBooks?<p className="fr-help">Changes to {count(data.heldForQuickBooks,gift,gifts)} sent to QuickBooks are not in this file. Send them from the QuickBooks section below.</p>:null}
      {data.fromQuickBooks?<p className="prod-notice">This file includes changes to {count(data.fromQuickBooks,gift,gifts)} sent to QuickBooks, because QuickBooks is disconnected. Their lines say so in the Description column. Once in a file they are not sent to QuickBooks again, so book them there from this file.</p>:null}
      <form ref={formRef} className="fr-filters" aria-label="Create an export file" noValidate onSubmit={create}>
        {textField({prefix:'fr-accounting',name:'account',label:'Deposit account code',value:cash,onChange:event=>setAccount(event.target.value),maxLength:100,error:error||undefined,
          help:'The bank or clearing account in your accounting package.'})}
        {textField({prefix:'fr-accounting',name:'from',label:`${terms.gift.plural} dated from`,type:'date',value:date,onChange:event=>setFrom(event.target.value),
          help:`Leaves out older ${gifts} never exported. Blank includes them all.`})}
        <div className="fr-actions"><button type="submit" aria-disabled={blocked}>Create export file</button></div>
      </form>
      <h3>Earlier export files</h3>
      {!batches.length?emptyState('No export files yet','Each file you create is kept here and can be downloaded again, unchanged.'):
        <div className="fr-table-wrap" tabIndex={0} role="region" aria-label="Earlier export files table"><table className="fr-table">
          <caption>Newest first</caption>
          <thead><tr><th scope="col">Batch</th><th scope="col">Created</th><th scope="col">By</th><th scope="col" className="fr-num">Entries</th><th scope="col" className="fr-num">Total</th><th scope="col">File</th></tr></thead>
          <tbody>{batches.map(batch=><tr key={batch.batchId}><th scope="row">{batch.batchNumber}</th>
            <td>{zonedTime(batch.createdAt,timeZone,locale)}</td><td>{batch.createdByName}{batch.sentToQuickBooks?' (sent to QuickBooks, do not import)':''}</td>
            <td className="fr-num">{batch.entryCount}</td><td className="fr-num">{money(batch.totalCents,batch.currency)}</td>
            <td><button type="button" className="prod-secondary" aria-disabled={action.busy}
              onClick={()=>run(()=>api.downloadAccountingExport(batch.batchId),()=>`Batch ${batch.batchNumber} downloaded.`)}>Download again<span className="sr-only"> batch {batch.batchNumber}</span></button></td></tr>)}</tbody>
        </table></div>}
    </>;
  };
  return <section className="fr-overview" aria-labelledby="fr-accounting-title">
    <h2 id="fr-accounting-title">Accounting export</h2>
    <p className="fr-help">A CSV of journal entries for your accounting package. Each {gift} is sent once; a later refund, void or correction is sent as new entries. In-kind {gifts} are left out.</p>
    <p role="status">{action.message}</p>
    {inlineError(action.error)}
    {gate||<>{resource.status==='error'?inlineError(resource.error,{onReload:resource.reload}):null}{data?view():null}</>}
    <QuickBooksSync client={client} locale={locale} timeZone={timeZone} seed={seed} onSent={resource.reload}/>
  </section>;
}
