import React,{useEffect,useMemo,useRef,useState} from 'react';
import {textField} from './FundraisingFields.jsx';
import {inlineError,resourceGate,useResource} from './FundraisingStates.jsx';
import {createFundraisingApi,describeFundraisingError} from './fundraisingApi.js';
import {formatMoney} from './fundraisingMoney.js';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';
import {zonedTime} from './workspaceTime.js';
import {clearQuickBooksReturn,quickbooksReturn} from './quickbooksReturn.js';

// QuickBooks Online (sandbox) under the accounting export: connect, choose accounts, preview, send, and see what happened.
// The server decides what is waiting and what each entry did; this screen only asks and shows.
const STATUS={posted:'In QuickBooks',queued:'Waiting',sending:'Waiting',failed:'Failed',manual:'Entered by hand'};
const TYPES={gift:'Gift',reversal:'Reversal',adjustment:'Adjusted gift'};
const TOTALS=[['posted','In QuickBooks'],['waiting','Waiting to be sent'],['failed','Failed'],['manual','Entered by hand'],['sentByFile','Sent in an export file'],['notSent','Not sent yet']];
const entries=number=>`${number} ${number===1?'entry':'entries'}`;
const accountLabel=account=>`${account.number?`${account.number} `:''}${account.name}`;

export default function QuickBooksSync({client,locale,timeZone,seed,onSent,leave=url=>window.location.assign(url)}){
  const api=useMemo(()=>createFundraisingApi(client),[client]);
  const resource=useResource(signal=>api.quickbooks({signal}),[client],seed?.quickbooks);
  const [action,setAction]=useState({busy:false,message:'',error:null}),busyRef=useRef(false);
  const [accounts,setAccounts]=useState(seed?.quickbooksAccounts??null),[choices,setChoices]=useState({}),[confirming,setConfirming]=useState(false);
  // The history entry Wimblo could not check, waiting for a person to say they did.
  const [unchecked,setUnchecked]=useState(null);
  const {terms}=useWording();
  const data=resource.data,gate=resourceGate(resource,{loading:'Checking QuickBooks…'});

  async function run(working,work){
    if(busyRef.current)return;
    busyRef.current=true;setAction({busy:true,message:working,error:null});
    try{
      const message=await work();
      setAction({busy:false,message:message??'',error:null});
    }catch(failure){
      setAction({busy:false,message:'',error:describeFundraisingError(failure)});
    }finally{busyRef.current=false;resource.reload();}
  }
  const finish=()=>run('Finishing the QuickBooks connection…',async()=>{
    const answer=quickbooksReturn();
    if(!answer)return '';
    if(answer.error||!answer.code){clearQuickBooksReturn();return 'QuickBooks was not connected.';}
    try{
      const {companyName}=await api.quickbooksAction('complete',{code:answer.code,state:answer.state,realmId:answer.realmId});
      clearQuickBooksReturn();
      return `Connected to ${companyName}. Choose the accounts below.`;
    }catch(failure){
      // A refusal is final; anything else (such as having to sign in again) can be tried again with the same answer.
      if(failure?.status===409)clearQuickBooksReturn();
      throw failure;
    }
  });
  useEffect(()=>{if(quickbooksReturn())finish();},[client]); // eslint-disable-line react-hooks/exhaustive-deps

  // Sends a few entries at a time until nothing more can move.
  async function drain(){
    let posted=0,failed=0,check=0,result;
    do{
      result=await api.quickbooksAction('send');
      posted+=result.posted;failed+=result.failed;check+=result.check??0;
      setAction({busy:true,message:`Sent ${entries(posted)} to QuickBooks…`,error:null});
    }while(result.more);
    onSent?.();
    return [`${entries(posted)} sent to QuickBooks.`,check?`${entries(check)} reached QuickBooks after being marked as entered by hand: check the history below so nothing is booked twice.`:'',failed?`${entries(failed)} failed: see the history below.`:'',result.stopped??''].filter(Boolean).join(' ');
  }

  const view=()=>{
    const {connection,preview,totals,log,funds,depositAccount,currency}=data;
    const money=cents=>formatMoney(cents,currency,locale);
    const connected=connection.status==='connected',busy=action.busy;
    const connect=()=>run('Opening QuickBooks…',async()=>{const {url}=await api.quickbooksAction('connect');leave(url);return 'Opening QuickBooks…';});
    if(!data.configured)return <p>QuickBooks is not set up on this server. Ask whoever runs your Wimblo server to add the QuickBooks settings.</p>;
    const failed=log.filter(item=>item.status==='failed').length;
    const loadAccounts=()=>run('Reading your QuickBooks accounts…',async()=>{setAccounts(await api.quickbooksAccounts());setChoices({});return '';});
    const chosen=(key,fallback)=>choices[key]??fallback??'';
    const save=event=>{
      event.preventDefault();
      const depositAccountId=chosen('deposit',depositAccount?.id);
      if(!depositAccountId){setAction({busy:false,message:'',error:{message:'Choose the account the money is deposited to.'}});return;}
      run('Saving…',async()=>{
        await api.quickbooksMappings({depositAccountId,fromDate:chosen('from',data.fromDate)||null,
          fundAccounts:funds.map(fund=>({designationId:fund.designationId,accountId:chosen(fund.designationId,fund.accountId??accounts.suggestions[fund.designationId])||null}))});
        setAccounts(null);
        return 'Accounts saved. Check the preview, then send.';
      });
    };
    const select=(id,label,value,options,key,empty)=><label className="fr-field" key={key} htmlFor={id}><span>{label}</span>
      <select id={id} value={value} onChange={event=>setChoices(current=>({...current,[key]:event.target.value}))}>
        <option value="">{empty}</option>{options.map(account=><option key={account.id} value={account.id}>{accountLabel(account)}</option>)}
      </select></label>;
    const blocked=busy||!preview||!preview.entries||preview.unmappedFunds.length>0||!depositAccount;
    const send=()=>{if(blocked)return;run('Recording what will be sent…',async()=>{
      const {byHand}=await api.quickbooksAction('sync',{previewHash:preview.hash});
      return [await drain(),byHand?`${entries(byHand)} to enter by hand: see the history below.`:''].filter(Boolean).join(' ');
    });};
    const byHand=(item,body)=>run('Saving…',async()=>{
      let result;
      try{result=await api.quickbooksManual(item.batchId,item.entryNumber,body);}
      catch(failure){if(item.unconfirmed)setUnchecked(item);throw failure;}
      setUnchecked(null);
      return result.found?`QuickBooks already has ${item.number}, so it is marked as sent. Do not enter it again.`:`${item.number} marked as entered by hand.`;
    });
    return <>
      {connected?<p>Connected to <strong>{connection.companyName}</strong>{connection.homeCurrency?` (${connection.homeCurrency})`:''}.</p>
        :<p>{connection.status==='reauthorize'?'QuickBooks no longer accepts the connection. Connect again to keep sending.':connection.companyName?`Disconnected. Last connected to ${connection.companyName}.`:'Not connected.'}</p>}
      {connection.homeCurrency&&currency&&connection.homeCurrency!==currency?<p className="prod-notice">QuickBooks uses {connection.homeCurrency} and Wimblo uses {currency}. Entries can only be sent when they match.</p>:null}
      <div className="fr-actions">
        {!connected?<button type="button" aria-disabled={busy} onClick={()=>!busy&&connect()}>Connect QuickBooks</button>:
          confirming?<><button type="button" aria-disabled={busy} onClick={()=>{setConfirming(false);run('Disconnecting…',async()=>{await api.quickbooksAction('disconnect');setAccounts(null);return 'Disconnected. Nothing in QuickBooks was changed.';});}}>Yes, disconnect</button>
            <button type="button" className="prod-secondary" onClick={()=>setConfirming(false)}>Keep connected</button></>:
          <button type="button" className="prod-secondary" onClick={()=>setConfirming(true)}>Disconnect</button>}
        {quickbooksReturn()&&!busy?<button type="button" onClick={finish}>Finish connecting</button>:null}
      </div>
      {connected?<>
        <h3>Accounts</h3>
        {!accounts?<><p>{depositAccount?`Money is deposited to account ${depositAccount.name}. ${funds.filter(fund=>fund.accountId).length} of ${funds.length} funds have an income account.`:'No accounts chosen yet.'}</p>
          <div className="fr-actions"><button type="button" className="prod-secondary" aria-disabled={busy} onClick={()=>!busy&&loadAccounts()}>{depositAccount?'Change accounts':'Choose accounts'}</button></div></>:
          <form className="fr-filters" aria-label="QuickBooks accounts" noValidate onSubmit={save}>
            {select('fr-qb-deposit','Deposit account',chosen('deposit',depositAccount?.id),accounts.deposit,'deposit','Choose an account')}
            {funds.map(fund=>select(`fr-qb-fund-${fund.designationId}`,`Income account for ${fund.name}`,chosen(fund.designationId,fund.accountId??accounts.suggestions[fund.designationId]),accounts.fund,fund.designationId,'Not chosen'))}
            {textField({prefix:'fr-qb',name:'from',label:`Send ${lower(terms.gift.plural)} dated from`,type:'date',value:chosen('from',data.fromDate),
              onChange:event=>setChoices(current=>({...current,from:event.target.value})),help:'Set this to the day QuickBooks takes over, so older entries are not booked twice. Blank includes everything never sent.'})}
            <div className="fr-actions"><button type="submit" aria-disabled={busy}>Save accounts</button></div>
          </form>}
        <h3>Preview</h3>
        <p role="status">{preview.entries?`Ready to send: ${entries(preview.entries)}, ${money(preview.totalCents)}.`:'Nothing new to send.'}</p>
        {preview.unmappedFunds.length?<p className="prod-notice">Choose a QuickBooks account for: {preview.unmappedFunds.join(', ')}</p>:null}
        {preview.rows.length?<div className="fr-table-wrap" tabIndex={0} role="region" aria-label="Entries ready to send"><table className="fr-table">
          <caption>{preview.entries>preview.rows.length?`First ${preview.rows.length} of ${preview.entries}`:'What will be sent'}</caption>
          <thead><tr><th scope="col">Date</th><th scope="col">{terms.donor?.singular??'Donor'}</th><th scope="col">Fund</th><th scope="col">Kind</th><th scope="col" className="fr-num">Amount</th></tr></thead>
          <tbody>{preview.rows.map((row,index)=><tr key={index}><td>{row.date}</td><td>{row.donor}</td><td>{row.fund}</td><td>{TYPES[row.type]}{row.byHand?' (to enter by hand)':''}</td><td className="fr-num">{money(row.cents)}</td></tr>)}</tbody>
        </table></div>:null}
        <p className="fr-help">Entries sent here count as exported, so the export file above will not contain them.</p>
        <div className="fr-actions">
          <button type="button" aria-disabled={blocked} onClick={send}>Send to QuickBooks</button>
          {totals.waiting?<button type="button" className="prod-secondary" aria-disabled={busy} onClick={()=>!busy&&run('Sending…',drain)}>Send waiting entries</button>:null}
          {failed?<button type="button" className="prod-secondary" aria-disabled={busy} onClick={()=>!busy&&run('Sending again…',async()=>{await api.quickbooksAction('retry');return drain();})}>Retry failed entries</button>:null}
        </div>
      </>:null}
      {totals?<>
        <h3>Reconciliation</h3>
        <div className="fr-table-wrap" tabIndex={0} role="region" aria-label="Reconciliation totals"><table className="fr-table">
          <caption>Where the money recorded in Wimblo stands</caption>
          <tbody>
            <tr><th scope="row">Recorded in Wimblo</th><td className="fr-num">{money(totals.wimblo)}</td></tr>
            {TOTALS.map(([key,label])=><tr key={key}><th scope="row">{label}</th><td className="fr-num">{money(totals[key])}</td></tr>)}
            <tr><th scope="row">Difference</th><td className="fr-num">{money(totals.difference)}</td></tr>
          </tbody>
        </table></div>
      </>:null}
      {log.length?<>
        <h3>Sync history</h3>
        {unchecked&&log.some(item=>item.batchId===unchecked.batchId&&item.entryNumber===unchecked.entryNumber&&item.unconfirmed)?<div className="prod-notice" role="group" aria-label={`Mark ${unchecked.number} without a check`}>
          <p>Wimblo could not check QuickBooks for {unchecked.number}, and it may already be there. Search the journal entries in QuickBooks for {unchecked.number} first. If it is there and you also enter it by hand, it is booked twice.</p>
          <div className="fr-actions"><button type="button" aria-disabled={busy} onClick={()=>!busy&&byHand(unchecked,{anyway:true})}>I checked QuickBooks, mark it anyway</button>
            <button type="button" className="prod-secondary" onClick={()=>setUnchecked(null)}>Cancel</button></div>
        </div>:null}
        <div className="fr-table-wrap" tabIndex={0} role="region" aria-label="Sync history table"><table className="fr-table">
          <caption>Failed entries first, then ones to check, then newest</caption>
          <thead><tr><th scope="col">Number</th><th scope="col">{terms.donor?.singular??'Donor'}</th><th scope="col">Fund</th><th scope="col" className="fr-num">Amount</th><th scope="col">Result</th><th scope="col">When</th></tr></thead>
          <tbody>{log.map(item=><tr key={`${item.batchId}:${item.entryNumber}`}><th scope="row">{item.number}</th><td>{item.donor}</td><td>{item.fund}</td><td className="fr-num">{money(item.cents)}</td>
            <td>{STATUS[item.status]}{item.error?<span className="fr-help"> {item.error}</span>:null}
              {['failed','queued','sending'].includes(item.status)?<button type="button" className="prod-secondary" aria-disabled={busy} onClick={()=>!busy&&byHand(item)}>I entered it by hand<span className="sr-only"> for {item.number}</span></button>:null}</td>
            <td>{zonedTime(item.updatedAt,timeZone,locale)}</td></tr>)}</tbody>
        </table></div>
      </>:null}
    </>;
  };

  return <section className="fr-overview" aria-labelledby="fr-quickbooks-title">
    <h2 id="fr-quickbooks-title">QuickBooks Online</h2>
    <p className="fr-help">Sends {lower(terms.gift.plural)}, refunds, voids and corrections from Wimblo to a QuickBooks sandbox company as journal entries. Nothing is read back into Wimblo.</p>
    <p role="status">{action.message}</p>
    {inlineError(action.error)}
    {gate||<>{resource.status==='error'?inlineError(resource.error,{onReload:resource.reload}):null}{data?view():null}</>}
  </section>;
}
