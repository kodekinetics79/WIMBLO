import React,{useEffect,useRef,useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import FundraisingDialog from './FundraisingDialog.jsx';
import {accessFor,formatMoney} from './PaymentsApi.js';
import {sourceApi,sourceCommand,verifySourceResult} from './PaymentsSourcesApi.js';
import {stillHeld} from './PaymentsSettlementApi.js';
import {useWording} from './wording.jsx';
import {isBuiltIn,lower,withArticle as an} from '../../shared/organizationWording.js';
import {signInAgain,notSent} from '../../shared/signInAgain.js';


function Reference({item}){
 const {terms}=useWording(),gift=terms.gift.singular;
 return <div className="pay-identity">
  <strong>{item.label||(item.kind==='gift'?gift:'Membership dues')}</strong>
  <small>{item.kind==='gift'?gift+' ID':'Enrollment ID'} <code>{item.sourceId}</code></small>
  <small>{item.kind==='gift'?gift+' version '+item.sourceVersion:'Term '+item.termVersion+' · Assessment version '+item.sourceVersion}</small>
 </div>;
}
function message(status,cause){
 if(status===401||status===403||signInAgain(cause))return signInAgain(cause)||'Check your access to Membership or Fundraising, then sign in again before retrying.';
 if(status===409||status===404)return 'The record or comparison changed. Refresh before reviewing again.';
 return 'Unable to check this comparison. Refresh the payout to try again.';
}

const untouched={refundedMinor:0,lostMinor:0,disputedMinor:0};

export default function PaymentsSources({client,access,provider,sources={},row,after=untouched,partyName,recordedName,recoveryRef,onGuard}){
 const [view,setView]=useState({loading:true}),[review,setReview]=useState(null),[busy,setBusy]=useState(false),[unsent,setUnsent]=useState('');
 const [pending,setPending]=useState(()=>{
  const recovery=recoveryRef?.current;
  return recovery?.kind==='source'&&recovery.command.settlementId===row.settlementId?recovery.command:null;
 });
 const flight=useRef(null),focus=useRef(null);
 const hold=useLoadFocus();
 const {terms}=useWording(),giftWord=lower(terms.gift.singular),giftsWord=lower(terms.gift.plural),changed=isBuiltIn(terms.gift.singular)?an(giftWord):giftsWord;
 const {state,results,kind}=view,link=state?.link;
 const gift=sources.gift===true&&row.currencyScale===2,dues=sources.dues===true;
 const canRecover=accessFor(access).write;
 const writable=canRecover&&provider==='test';
 const posted=row.status==='posted';
 const held=stillHeld(row,after),changedSince=after.refundedMinor||after.lostMinor||after.disputedMinor;
 const money=amountMinor=>formatMoney({...row,amountMinor});
 const api=sourceApi(client,row,sources,after);
 async function read(filter,page=1,saved=null){
  flight.current?.abort();hold.start(!saved);
  const controller=new AbortController(),{signal}=controller;
  flight.current=controller;setReview(null);setView({loading:true});
  try{
   if(filter){
    const data=await api.candidates(filter,page,signal);
    if(signal.aborted)return;
    hold.settle();setView({kind:filter,state,results:data,focus:true});
   }else{
    const current=await api.get(signal);if(signal.aborted)return;
    hold.settle();
    const notice=saved?verifySourceResult(current,saved.command,saved.result):'';
    setView({state:current,notice,focus:Boolean(saved)});
   }
  }catch(err){
   if(signal.aborted)return;
   hold.settle();setView({error:(saved?'Change accepted. ':'')+message(err?.status,err)});
  }finally{if(!signal.aborted)flight.current=null;}
 }
 useEffect(()=>{
  if(posted&&accessFor(access).read)read();
  return ()=>flight.current?.abort();
 },[client,row.settlementId,gift,dues,posted]);
 useEffect(()=>{const free=hold.claim();if(free&&(view.focus||view.error||pending))focus.current?.focus();},[view,pending]);
 function select(item,linked){
  if(!writable||flight.current)return;
  const command=sourceCommand(row,sources,state,item,linked,after);
  setReview({item,command});setUnsent('');onGuard(true);
 }
 function close(){
  if(flight.current)return;
  setReview(null);onGuard(false);
 }
 async function save(event){
  event?.preventDefault();
  if(flight.current||!canRecover||(!pending&&!writable))return;
  const command=pending||review.command;
  if(command.body.linked&&!sources[command.body.kind])return;
  const controller=new AbortController(),{signal}=controller;
  flight.current=controller;setBusy(true);onGuard(true);
  if(recoveryRef)recoveryRef.current={kind:'source',command};
  let result,denied,refused='';
  try{result=await api.save(command,signal);}
  catch(err){refused=notSent(err,pending);if(!refused&&[400,401,403,404,409].includes(err?.status))denied=err;}
  if(signal.aborted)return;
  flight.current=null;setBusy(false);setUnsent(refused);
  // A first request refused for an old sign-in was not sent: the review stays, ready to send again.
  if(refused&&!pending){if(recoveryRef?.current?.command===command)recoveryRef.current=null;return;}
  setReview(null);
  if(!result&&!denied){setPending(command);return;}
  if(recoveryRef?.current?.command===command)recoveryRef.current=null;
  onGuard(false);setPending(null);
  if(denied){setView({error:message(denied.status,denied)});return;}
  await read(null,1,{command,result});
 }
 if(!accessFor(access).read||row.status!=='posted')return null;
 const unread=link&&!sources[link.kind];
 const allow=state?.eligible&&writable&&!link&&(gift||dues);
 return <section className="pay-panel pay-stack" aria-label="Compare with your records">
  <div className="pay-line">
   <h3>Compare with your records</h3>
   {(gift||dues||link||view.error)&&!review&&!busy&&(!pending||view.error)?
    <button type="button" className="prod-secondary" onClick={()=>read()}>Refresh comparison</button>:null}
  </div>
  <p>This practice record does not confirm payment{giftWord==='payment'?' or settle a debt':`, settle a debt or change ${changed}`}. Compare the amount still held, before fees: the gross amount less any refunds and losses.</p>
  {changedSince?<div className="pay-stack">
   <div className="pay-line"><span>Refunded after it was final</span><strong>{money(after.refundedMinor)}</strong></div>
   <div className="pay-line"><span>Lost after it was final</span><strong>{money(after.lostMinor)}</strong></div>
   {after.disputedMinor?<div className="pay-line"><span>In an open dispute</span><strong>{money(after.disputedMinor)}</strong></div>:null}
   <div className="pay-line"><span>Still held</span><strong>{money(held)}</strong></div>
  </div>:null}
  {!gift&&!dues&&!link&&!pending&&!view.error&&!view.notice?<p>{sources.gift?terms.gift.singular+' comparison requires a two-decimal currency.':'Membership or Fundraising access is required to compare records.'}</p>:
   view.loading?<p role="status">Checking the comparison…</p>:
   view.error?<p role="alert" ref={focus} tabIndex={-1}>{view.error}</p>:
   pending?<div role="alert" ref={focus} tabIndex={-1} className="pay-stack">
    <p>Save unconfirmed. Verify the original {pending.body.linked?'comparison':'removal'} before making another change.</p>
    {unsent?<p>{unsent}</p>:null}
    {canRecover&&(!pending.body.linked||sources[pending.body.kind])?<div><button type="button" disabled={busy} onClick={save}>{busy?'Checking…':'Retry save'}</button></div>:
     <p>Check your access to Membership or Fundraising before retrying.</p>}
   </div>:<>
    {view.notice?<p className="pay-saved" role="status" tabIndex={-1} ref={focus}>{view.notice}</p>:null}
    {link?<>
      <strong>{unread?'Record not checked':link.current?'Record matches':'Record changed'}</strong>
      {unread?<p>The linked record’s details are unavailable while its module is off or paused. You can still remove the comparison.</p>:
       !link.current?<p>The original record changed or is no longer eligible. Check the saved details before removing the comparison.</p>:null}
      <Reference item={link}/>
      {writable?<div><button type="button" className="prod-secondary" onClick={()=>select(link,false)}>Remove comparison</button></div>:null}
     </>:<>
      <strong>No comparison</strong>
      {!state.eligible?<p>{after.disputedMinor?'A dispute is open. Records can be compared once it is released or recorded as lost.':
       held<=0?'Nothing is still held from this payment, so there is no record to compare.':
       'Check that the payer record has not been merged or removed, and that Membership or Fundraising is turned on.'}</p>:null}
      {allow?<div className="fr-actions">
       {dues?<button type="button" className="prod-secondary" onClick={()=>read('dues')}>Find dues</button>:null}
       {gift?<button type="button" className="prod-secondary" onClick={()=>read('gift')}>{`Find ${giftsWord}`}</button>:null}
      </div>:null}
     </>}
    {!writable?<p>Comparisons can only be viewed without edit access and practice payments turned on.</p>:null}
    {results&&allow?<div className="pay-stack">
     <small role="status" tabIndex={-1} ref={focus}>Page {results.page} · {results.candidates.length} eligible {kind==='gift'?giftsWord:'dues assessments'}</small>
     {results.candidates.length?<ul className="pay-list pay-directory" aria-label="Matching records">
      {results.candidates.map(item=><li key={item.sourceId+'/'+item.termVersion}>
       <div id={'pay-source-'+item.sourceId+'-'+item.termVersion}>
        <Reference item={item}/><div className="pay-line"><span>Record amount</span><strong>{formatMoney(item)}</strong></div>
       </div>
       <div><button type="button" className="prod-secondary" aria-describedby={'pay-source-'+item.sourceId+'-'+item.termVersion}
        onClick={()=>select(item,true)}>Review comparison</button></div>
      </li>)}
     </ul>:<p>No eligible records on this page. Check the payer, currency and amount still held, and whether the record is already linked.</p>}
     <div className="fr-actions">
      {results.page>1?<button type="button" className="prod-secondary" onClick={()=>read(kind,results.page-1)}>Previous records</button>:null}
      {results.hasMore?<button type="button" className="prod-secondary" onClick={()=>read(kind,results.page+1)}>Next records</button>:null}
     </div>
    </div>:null}
   </>}
  {review?<FundraisingDialog title={review.command.body.linked?'Review comparison':'Remove comparison'} idPrefix="pay-source-dialog" onClose={close}>
   <form className="pay-form" onSubmit={save}>
    <p>Practice only. This does not confirm payment{giftWord==='payment'?' or settle a debt':`, settle a debt or change ${changed}`}.</p>
    <div className="pay-identity">
     <strong>{partyName}</strong>
     {recordedName?<div>Recorded under {recordedName}</div>:null}
     <small>Final record ID <code>{row.postingId}</code></small>
     <small>Payout ID <code>{row.settlementId}</code></small>
    </div>
    <div className="pay-line"><span>Practice gross amount</span><strong>{money(row.grossMinor)}</strong></div>
    {held!==row.grossMinor?<div className="pay-line"><span>Still held</span><strong>{money(held)}</strong></div>:null}
    <Reference item={review.item}/>
    {review.command.body.linked?<div className="pay-line"><span>Record amount</span><strong>{formatMoney(review.item)}</strong></div>:
     <p>Remove only this comparison. The original record and the final payout stay the same.</p>}
    {unsent?<p className="prod-inline-error" role="alert">{unsent}</p>:null}
    <div className="fr-actions"><button disabled={busy} type="submit">{busy?'Saving…':review.command.body.linked?'Confirm comparison':'Confirm removal'}</button>
     <button type="button" className="prod-secondary" disabled={busy} onClick={close}>Go back</button>
    </div>
   </form>
  </FundraisingDialog>:null}
 </section>;
}
