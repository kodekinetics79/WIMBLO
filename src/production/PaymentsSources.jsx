import React,{useEffect,useRef,useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import FundraisingDialog from './FundraisingDialog.jsx';
import {accessFor,formatMoney} from './PaymentsApi.js';
import {sourceApi,sourceCommand,verifySourceResult} from './PaymentsSourcesApi.js';
import {useWording} from './wording.jsx';
import {isBuiltIn,lower,withArticle as an} from '../../shared/organizationWording.js';


function Reference({item}){
 const {terms}=useWording(),gift=terms.gift.singular;
 return <div className="pay-identity">
  <strong>{item.label||(item.kind==='gift'?gift:'Membership dues')}</strong>
  <small>{item.kind==='gift'?gift+' ID':'Enrollment ID'} <code>{item.sourceId}</code></small>
  <small>{item.kind==='gift'?gift+' version '+item.sourceVersion:'Term '+item.termVersion+' · Assessment version '+item.sourceVersion}</small>
 </div>;
}
function message(status){
 if(status===401||status===403)return 'Check access to the source module and sign in again before retrying.';
 if(status===409||status===404)return 'The source or comparison changed. Refresh before reviewing again.';
 return 'Unable to verify this comparison. Refresh to try again.';
}

export default function PaymentsSources({client,access,provider,sources={},row,partyName,recordedName,recoveryRef,onGuard}){
 const [view,setView]=useState({loading:true}),[review,setReview]=useState(null),[busy,setBusy]=useState(false);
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
 const eligible=row.status==='posted'&&!row.refundMinor&&!row.lossMinor;
 const api=sourceApi(client,row,sources);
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
   hold.settle();setView({error:(saved?'Change accepted. ':'')+message(err?.status)});
  }finally{if(!signal.aborted)flight.current=null;}
 }
 useEffect(()=>{
  if(eligible&&accessFor(access).read&&(gift||dues))read();
  return ()=>flight.current?.abort();
 },[client,row.settlementId,gift,dues,eligible]);
 useEffect(()=>{const free=hold.claim();if(free&&(view.focus||view.error||pending))focus.current?.focus();},[view,pending]);
 function select(item,linked){
  if(!writable||flight.current)return;
  const command=sourceCommand(row,sources,state,item,linked);
  setReview({item,command});onGuard(true);
 }
 function close(){
  if(flight.current)return;
  setReview(null);onGuard(false);
 }
 async function save(event){
  event?.preventDefault();
  if(flight.current||!canRecover||(!pending&&!writable))return;
  const command=pending||review.command;
  if(!sources[command.body.kind])return;
  const controller=new AbortController(),{signal}=controller;
  flight.current=controller;setBusy(true);onGuard(true);
  if(recoveryRef)recoveryRef.current={kind:'source',command};
  let result,denied;
  try{result=await api.save(command,signal);}
  catch(err){if([400,401,403,404,409].includes(err?.status))denied=err.status;}
  if(signal.aborted)return;
  flight.current=null;setBusy(false);setReview(null);
  if(!result&&!denied){setPending(command);return;}
  if(recoveryRef?.current?.command===command)recoveryRef.current=null;
  onGuard(false);setPending(null);
  if(denied){setView({error:message(denied)});return;}
  await read(null,1,{command,result});
 }
 if(!accessFor(access).read||row.status!=='posted')return null;
 const hidden=state&&!link&&state.version%2===1;
 const allow=state?.eligible&&writable&&!link&&!hidden;
 return <section className="pay-panel pay-stack" aria-label="Source comparison">
  <div className="pay-line">
   <h3>Source comparison</h3>
   {eligible&&(gift||dues)&&!review&&!busy&&(!pending||view.error)?
    <button type="button" className="prod-secondary" onClick={()=>read()}>Refresh comparison</button>:null}
  </div>
  <p>This simulation does not confirm payment{giftWord==='payment'?' or settle a debt':`, settle a debt or change ${changed}`}. Compare the full gross amount before fees.</p>
  {!eligible?<p>Only simulated payouts without refunds or losses can be compared.</p>:
   !gift&&!dues?<p>{sources.gift?terms.gift.singular+' comparison requires a two-decimal currency.':'Membership or Fundraising access is required to compare records.'}</p>:
   view.loading?<p role="status">Checking the comparison…</p>:
   view.error?<p role="alert" ref={focus} tabIndex={-1}>{view.error}</p>:
   pending?<div role="alert" ref={focus} tabIndex={-1} className="pay-stack">
    <p>Save unconfirmed. Verify the original {pending.body.linked?'comparison':'removal'} before making another change.</p>
    {canRecover&&sources[pending.body.kind]?<div><button type="button" disabled={busy} onClick={save}>{busy?'Checking…':'Retry save'}</button></div>:
     <p>Check your access to the source module before retrying.</p>}
   </div>:<>
    {view.notice?<p className="pay-saved" role="status" tabIndex={-1} ref={focus}>{view.notice}</p>:null}
    {hidden?<p>The linked record is unavailable. Restore source module access before changing the comparison.</p>:
     link?<>
      <strong>{link.current?'Source matches':'Source changed'}</strong>
      {!link.current?<p>The original record changed or is no longer eligible. Review the stored reference before removing the comparison.</p>:null}
      <Reference item={link}/>
      {writable?<div><button type="button" className="prod-secondary" onClick={()=>select(link,false)}>Remove comparison</button></div>:null}
     </>:<>
      <strong>No comparison</strong>
      {!state.eligible?<p>Check that the payer is active and the source module is available.</p>:null}
      {allow?<div className="fr-actions">
       {dues?<button type="button" className="prod-secondary" onClick={()=>read('dues')}>Find dues</button>:null}
       {gift?<button type="button" className="prod-secondary" onClick={()=>read('gift')}>{`Find ${giftsWord}`}</button>:null}
      </div>:null}
     </>}
    {!writable?<p>Comparisons are read-only without write access and the test provider.</p>:null}
    {results&&allow?<div className="pay-stack">
     <small role="status" tabIndex={-1} ref={focus}>Page {results.page} · {results.candidates.length} eligible {kind==='gift'?giftsWord:'dues assessments'}</small>
     {results.candidates.length?<ul className="pay-list pay-directory" aria-label="Matching sources">
      {results.candidates.map(item=><li key={item.sourceId+'/'+item.termVersion}>
       <div id={'pay-source-'+item.sourceId+'-'+item.termVersion}>
        <Reference item={item}/><div className="pay-line"><span>Record amount</span><strong>{formatMoney(item)}</strong></div>
       </div>
       <div><button type="button" className="prod-secondary" aria-describedby={'pay-source-'+item.sourceId+'-'+item.termVersion}
        onClick={()=>select(item,true)}>Review comparison</button></div>
      </li>)}
     </ul>:<p>No eligible records on this page. Check the payer, currency and gross amount, and whether the record is already linked.</p>}
     <div className="fr-actions">
      {results.page>1?<button type="button" className="prod-secondary" onClick={()=>read(kind,results.page-1)}>Previous sources</button>:null}
      {results.hasMore?<button type="button" className="prod-secondary" onClick={()=>read(kind,results.page+1)}>Next sources</button>:null}
     </div>
    </div>:null}
   </>}
  {review?<FundraisingDialog title={review.command.body.linked?'Review comparison':'Remove comparison'} idPrefix="pay-source-dialog" onClose={close}>
   <form className="pay-form" onSubmit={save}>
    <p>Simulation only. This does not confirm payment{giftWord==='payment'?' or settle a debt':`, settle a debt or change ${changed}`}.</p>
    <div className="pay-identity">
     <strong>{partyName}</strong>
     {recordedName?<div>Recorded under {recordedName}</div>:null}
     <small>Internal posting ID <code>{row.postingId}</code></small>
     <small>Settlement ID <code>{row.settlementId}</code></small>
    </div>
    <div className="pay-line"><span>Simulated gross</span><strong>{formatMoney({...row,amountMinor:row.grossMinor})}</strong></div>
    <Reference item={review.item}/>
    {review.command.body.linked?<div className="pay-line"><span>Record amount</span><strong>{formatMoney(review.item)}</strong></div>:
     <p>Remove only this comparison. The original record and the internal posting remain unchanged.</p>}
    <div className="fr-actions"><button disabled={busy} type="submit">{busy?'Saving…':review.command.body.linked?'Confirm comparison':'Confirm removal'}</button>
     <button type="button" className="prod-secondary" disabled={busy} onClick={close}>Go back</button>
    </div>
   </form>
  </FundraisingDialog>:null}
 </section>;
}
