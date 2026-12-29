import React,{useEffect,useRef,useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import PaymentsSources from './PaymentsSources.jsx';
import FundraisingDialog from './FundraisingDialog.jsx';
import {accessFor,createPaymentsApi,currencies,formatMoney} from './PaymentsApi.js';
import {amountLabels,checkMatch,createSettlementsApi,settlementCommand,verifyReceipt} from './PaymentsSettlementApi.js';
import {salesScale} from '../../shared/salesMoney.js';
import {signInAgain} from '../../shared/signInAgain.js';

const titles={create:'New simulated payout',match:'Match capture',unmatch:'Remove match',post:'Post simulation'};
const confirm={create:'Confirm payout',match:'Confirm match',unmatch:'Confirm removal',post:'Confirm posting'};
const labels={unmatched:'Unmatched',matched:'Matched',posted:'Posted internally'};
const changes={create:'Recorded',match:'Matched',unmatch:'Match removed',post:'Posted internally'};
const money=(row,key)=>formatMoney({...row,amountMinor:row[key+'Minor']});
const date=stamp=><time dateTime={stamp}>{stamp.slice(0,-1).replace('T',' ')} UTC</time>;
function failure(status,cause){
 if(status===401||status===403)return signInAgain(cause)||'Sign out and sign in again, then check your Payments access.';
 if(status===409||status===404)return 'The settlement, test provider or capture changed. Reload and review the latest records.';
 return 'Unable to verify simulated settlement data. Reload to try again.';
}

function Breakdown({row}){
 return <dl className={money(row,'gross').length>12?'pay-totals pay-wide':'pay-totals'} aria-label="Simulated payout amounts">
  {['net','gross','fee','refund','loss'].map(key=><div key={key}><dt>{amountLabels[key]}</dt><dd>{money(row,key)}</dd></div>)}
 </dl>;
}
function Source({detail}){
 const {intent,balances}=detail;
 return <div className="pay-identity">
  <strong>{intent.partyName}</strong>
  {intent.recordedName?<div>Recorded under {intent.recordedName}</div>:null}
  <small>Intent ID <code>{intent.intentId}</code> · Version {intent.version}</small>
  <small>CRM record ID <code>{intent.partyId}</code></small>
  <div className="pay-line"><span>Simulated capture</span><strong>{formatMoney(intent)}</strong></div>
  <div className="pay-line"><span>Refunds</span><strong>{formatMoney({...intent,amountMinor:balances.refundedMinor})}</strong></div>
  <div className="pay-line"><span>Losses</span><strong>{formatMoney({...intent,amountMinor:balances.lostMinor})}</strong></div>
  {balances.disputedMinor?<div className="pay-line"><span>Open dispute</span><strong>{formatMoney({...intent,amountMinor:balances.disputedMinor})}</strong></div>:
   <small>No open dispute</small>}
 </div>;
}
function PayoutFields({fields,update}){
 const scale=salesScale(fields.currency);
 return <>
  <p>Enter all amounts from one simulated payout. Enter zero for any amount that does not apply.</p>
  <label>Currency<select required name="currency" value={fields.currency} onChange={e=>update('currency',e.target.value)}>
   <option value="">Choose a currency</option>{currencies.map(code=><option key={code}>{code}</option>)}
  </select></label>
  <small id="settlement-precision">{scale===null?'Choose the payout currency.':scale?'Use up to '+scale+' decimal places.':'Whole units only.'} Net must equal gross minus the fee, refunds and losses.</small>
  <div className="pay-inputs">
   {Object.entries(amountLabels).map(([key,name])=><label key={key}>{name}
    <input name={key} type="text" autoComplete="off" required maxLength={40} inputMode="decimal" aria-describedby="settlement-precision"
     value={fields[key]} onChange={e=>update(key,e.target.value)}/>
   </label>)}
  </div>
 </>;
}

function CapturePicker({client,row,onSelect,onDenied}){
 const [q,setQ]=useState(''),[view,setView]=useState(null);
 const flight=useRef(null),feedback=useRef(null);
 const hold=useLoadFocus();
 useEffect(()=>()=>flight.current?.abort(),[client]);
 useEffect(()=>{const free=hold.claim();if(free&&(view?.error||view?.list))feedback.current?.focus();},[view]);
 async function read(page,intent){
  flight.current?.abort();hold.start();
  const controller=new AbortController(),{signal}=controller;
  flight.current=controller;setView({busy:true});
  try{
   const api=createPaymentsApi(client);
   if(!intent){
    const list=await api.list(q.trim(),page,signal);if(signal.aborted)return;
    if(list.provider!=='test')return onDenied(409);
    hold.settle();setView({list});return;
   }
   const candidate=await api.detail(intent.intentId,signal);if(signal.aborted)return;
   if(candidate.provider!=='test')return onDenied(409);
   hold.settle();
   if(candidate.intent.version!==intent.version)return setView({error:'This capture changed. Search again.'});
   try{checkMatch(row,candidate);}catch(err){setView({list:view.list,error:err.message});return;}
   onSelect(candidate);
  }catch(err){
   if(signal.aborted)return;
   if([401,403].includes(err?.status))return onDenied(err.status,err);
   hold.settle();setView({error:'Could not verify the capture. Search again.'});
  }
 }
 const list=view?.list,items=list?.intents.filter(r=>r.status==='simulated')||[];
 return <form className="pay-form" onSubmit={e=>{e.preventDefault();read(1);}}>
  <p>Choose one simulated capture. Currency, gross, refunds and losses must match. A capture with an open dispute cannot be linked.</p>
  <label>Contact name<input type="search" autoComplete="off" maxLength={200} value={q} onChange={e=>{
   flight.current?.abort();setQ(e.target.value);setView(null);
  }}/></label>
  <button type="submit">Find captures</button>
  {view?.busy?<p role="status">Checking captures…</p>:null}
  {view?.error?<p role="alert" tabIndex={-1} ref={feedback}>{view.error}</p>:null}
  {list?<><small tabIndex={-1} ref={view.error?null:feedback} role="status">Page {list.page} · {items.length} simulated captures on this page</small>
   <ul className="pay-list" aria-label="Simulated captures">{items.map(item=><li key={item.intentId} className="pay-identity">
    <div className="pay-headline"><strong>{item.partyName}</strong><strong>{formatMoney(item)}</strong></div>
    {item.recordedName?<div>Recorded under {item.recordedName}</div>:null}
    <small id={'candidate-'+item.intentId}>Intent ID <code>{item.intentId}</code> · Version {item.version}</small>
    <small>Updated {date(item.updatedAt)}</small>
    <button type="button" className="prod-secondary" aria-describedby={'candidate-'+item.intentId} onClick={()=>read(list.page,item)}>Review capture</button>
   </li>)}</ul>
   <Pager {...list} open={p=>read(p)}/>
  </>:null}
 </form>;
}

function Pager({page,hasMore,open}){
 return page>1||hasMore?<div className="fr-actions">
  {page>1?<button type="button" className="prod-secondary" onClick={()=>open(page-1)}>Previous page</button>:null}
  {hasMore?<button type="button" className="prod-secondary" onClick={()=>open(page+1)}>Next page</button>:null}
 </div>:null;
}

export function SettlementDialog({action,client,access,provider,row,source,recovery,recoveryRef,onClose,onDenied,onSaved}){
 const [fields,setFields]=useState({currency:'',gross:'',fee:'',refund:'',loss:'',net:''});
 const [candidate,setCandidate]=useState(source||null),[review,setReview]=useState(recovery||null);
 const [pending,setPending]=useState(recovery||null),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const flight=useRef(null),heading=useRef(null),feedback=useRef(null);
 const entering=action==='create'&&!review;
 const picking=action==='match'&&!candidate;
 useEffect(()=>()=>flight.current?.controller.abort(),[client]);
 useEffect(()=>{if(review||candidate)heading.current?.focus();},[review,candidate]);
 useEffect(()=>{if(error)feedback.current?.focus();},[error]);
 function close(){
  flight.current?.controller.abort();
  onClose(flight.current?.command||pending,candidate);
 }
 async function submit(e){
  e.preventDefault();if(flight.current)return;
  let command;
  try{command=pending||review||settlementCommand(access,provider,action,row,candidate,fields);}
  catch(err){setError(err.message);return;}
  if(entering){setReview(command);setError('');return;}
  const controller=new AbortController(),{signal}=controller;
  if(recoveryRef){
   const context=candidate?{intent:candidate.intent,balances:candidate.balances}:null;
   recoveryRef.current={kind:'settlement',command,candidate:context};
  }
  flight.current={controller,command};setBusy(true);setError('');
  try{
   const result=await createSettlementsApi(client).save(command,signal);
   if(!signal.aborted){
    if(recoveryRef?.current?.command===command)recoveryRef.current=null;
    onSaved({command,result});
   }
  }catch(err){
   if(signal.aborted)return;
   if([400,401,403,404,409].includes(err?.status)){
    if(recoveryRef?.current?.command===command)recoveryRef.current=null;
    return onDenied(err.status,err);
   }
   setPending(command);setError('Save unconfirmed. Retry this exact request to verify the result.');
  }finally{if(!signal.aborted){flight.current=null;setBusy(false);}}
 }
 const back=<button type="button" className="prod-secondary" onClick={close}>{busy||pending?'Keep for retry':'Go back'}</button>;
 return <FundraisingDialog title={titles[action]} idPrefix="pay-settlement" onClose={close}>
  {picking?<><CapturePicker {...{client,row,onDenied}} onSelect={setCandidate}/><div className="fr-actions">{back}</div></>:
   <form className="pay-form" aria-label={titles[action]} onSubmit={submit}>
    {entering?<PayoutFields fields={fields} update={(key,value)=>{setError('');setFields({...fields,[key]:value});}}/>:<>
     <h3 tabIndex={-1} ref={heading}>Review simulated payout</h3>
     {row?<small>Settlement ID <code>{row.settlementId}</code> · Version {row.version}</small>:null}
     <Breakdown row={row||review.body}/>
     {candidate?<Source detail={candidate}/>:null}
     <p>{action==='post'?'This creates one permanent internal posting. You cannot remove the match afterward. Refunds, disputes and losses can still be recorded on the capture.':
      action==='match'?'Matching pauses capture adjustments until you remove the match or post the payout.':
      action==='unmatch'?'This returns the payout to unmatched and unlocks capture adjustments.':
      'This payout will stay unmatched until you choose a capture.'}</p>
    </>}
    <small>Simulation only. No funds move and no donation or accounting entry is created.</small>
    {busy?<p role="status">Saving…</p>:null}
    {error?<p role="alert" tabIndex={-1} ref={feedback} className="prod-inline-error">{error}</p>:null}
    <div className="fr-actions">
     <button type="submit" disabled={busy}>{pending?'Retry save':entering?'Review payout':confirm[action]}</button>
     {!pending&&!busy&&action==='create'&&review?<button type="button" className="prod-secondary" onClick={()=>setReview(null)}>Edit amounts</button>:null}
     {!pending&&!busy&&action==='match'?<button type="button" className="prod-secondary" onClick={()=>setCandidate(null)}>Choose another capture</button>:null}
     {back}
    </div>
   </form>}
 </FundraisingDialog>;
}

function Statement({row}){
 return <div className="pay-summary pay-stack">
  <div className="pay-headline">
   <div className="pay-contact"><strong>{labels[row.status]}</strong><span>Simulated payout</span><small>Version {row.version}</small></div>
   <strong className="pay-amount">{money(row,'net')}</strong>
  </div>
  <div className="pay-meta">
   <small>Settlement ID <code>{row.settlementId}</code></small>
   {row.postingId?<small>Internal posting ID <code>{row.postingId}</code></small>:null}
   <small>Recorded {date(row.createdAt)}</small><small>Updated {date(row.updatedAt)}</small>
  </div>
 </div>;
}

export default function PaymentsSettlements({client,access,provider,sources,initialId,restore,recoveryRef,onGuard,onIntent}){
 const [comparing,setComparing]=useState(()=>recoveryRef?.current?.kind==='source');
 function guardSource(active){setComparing(active);onGuard(active);}
 const [view,setView]=useState(restore?{target:{id:restore.command.row?.settlementId}}:{loading:true});
 const [dialog,setDialog]=useState(null),[pending,setPending]=useState(restore||null);
 const flight=useRef(null),focus=useRef(null);
 const hold=useLoadFocus();
 const {target={},list,detail,source}=view,row=detail?.settlement;
 const writable=accessFor(access).write&&provider==='test'&&(!source||source.provider==='test');
 const listPage=target.listPage||1;
 async function load(next={},saved=null){
  flight.current?.abort();setDialog(null);setPending(null);onGuard(comparing);
  if(!next.changed)hold.start(!saved||saved===view.saved);
  const controller=new AbortController(),{signal}=controller;
  flight.current=controller;setView({target:next,loading:true});
  const api=createSettlementsApi(client);
  try{
   if(!next.id){
    const result=await api.list(next.listPage||1,signal);
    if(signal.aborted)return;
    hold.settle();setView({target:next,list:result});
    return;
   }
   const data=await api.detail(next.id,next.page||1,signal);if(signal.aborted)return;
   const current=data.settlement;
   if(next.version&&current.version!==next.version)return load({id:next.id,listPage:next.listPage,changed:true});
   const selected=current.intentId?await createPaymentsApi(client).detail(current.intentId,signal):null;
   if(signal.aborted)return;
   if(selected)checkMatch(current,selected,data.afterPosting);
   hold.settle();
   const notice=saved?verifyReceipt(data,saved):next.changed?'Settlement changed. Showing the latest history.':'';
   setView({target:next,detail:data,source:selected,notice});
  }catch(err){
   if(signal.aborted)return;
   hold.settle();setView({target:next,saved,error:(saved?'Change accepted. ':'')+failure(err?.status,err)});
  }
 }
 useEffect(()=>{if(!restore)load({id:initialId});return ()=>flight.current?.abort();},[client,initialId]);
 useEffect(()=>{const free=hold.claim();if(free&&!view.loading)focus.current?.focus();},[view,pending]);
 function launch(action){onGuard(true);setDialog(action);}
 function close(command,candidate){
  setDialog(null);setPending(command?{command,candidate}:null);onGuard(Boolean(command));
 }
 function denied(status,cause){
  close();setView({target:{id:target.id,listPage},error:failure(status,cause)});
 }
 return <section className="pay-stack" aria-label="Simulated settlements">
  {view.loading?<p role="status">Checking simulated settlements…</p>:null}
  {view.error?<div role="alert" tabIndex={-1} ref={focus} className="pay-stack prod-inline-error">
   {view.error}
   <div className="fr-actions">
    <button type="button" onClick={()=>load(target,view.saved)}>Reload</button>
    {target.id?<button type="button" className="prod-secondary" disabled={comparing} onClick={()=>load({listPage})}>Back to settlements</button>:null}
   </div>
  </div>:null}
  {pending?<div role="alert" tabIndex={-1} ref={focus} className="pay-stack">
   Save unconfirmed. Resume this request before leaving Settlements.
   <div><button type="button" onClick={()=>launch(pending.command.action)}>Resume save</button></div>
  </div>:null}
  {list&&!pending?<section className="pay-panel pay-stack">
   <div className="pay-line">
    <h2 ref={focus} tabIndex={-1}>Simulated settlements</h2>
    {writable?<button type="button" onClick={()=>launch('create')}>{titles.create}</button>:null}
   </div>
   <p>Each payout can match one simulated capture. Amounts shown are net. No funds move.</p>
   <div className="pay-line"><small>Newest first · Page {list.page}</small>
    <button type="button" className="prod-secondary" onClick={()=>load(target)}>Refresh settlements</button>
   </div>
   {list.settlements.length?<ul className="pay-list pay-directory" aria-label="Simulated payouts">
    {list.settlements.map(item=><li key={item.settlementId}>
     <div id={'settlement-'+item.settlementId}><Statement row={item}/></div>
     <div><button type="button" aria-describedby={'settlement-'+item.settlementId} className="prod-secondary"
      onClick={()=>load({id:item.settlementId,listPage})}>Open settlement</button></div>
    </li>)}
   </ul>:<p>No simulated payouts on this page.</p>}
   <Pager {...list} open={page=>load({listPage:page})}/>
  </section>:null}
  {row&&!pending?<section aria-label="Settlement details" className="pay-stack">
   <div className="fr-actions">
    <button type="button" className="prod-secondary" disabled={comparing} onClick={()=>load({listPage})}>Back to settlements</button>
    <button type="button" className="prod-secondary" disabled={comparing} onClick={()=>load({id:target.id,listPage})}>Refresh settlement</button>
   </div>
   {view.notice?<p tabIndex={-1} ref={focus} role="status" className="pay-saved">{view.notice}</p>:null}
   <div className="pay-panel pay-stack">
    <h2 ref={view.notice||target.version?null:focus} tabIndex={-1}>Settlement details</h2>
    <Statement row={row}/><Breakdown row={row}/>
    <p>{row.status==='unmatched'?'Unmatched simulated funds. No capture is linked and nothing has been posted.':
     row.status==='matched'?'Review the capture before posting. Adjustments are paused until the match is removed or the payout is posted.':
     'The simulated payout is posted internally. The match cannot be removed. Refunds, disputes, releases and losses can still be recorded on the capture.'}</p>
    {[['refundedMinor','Refunded'],['lostMinor','Lost']].map(([key,word])=>detail.afterPosting?.[key]?
     <p key={key}>{word} after posting, not reconciled to a bank batch: {formatMoney({...row,amountMinor:detail.afterPosting[key]})}</p>:null)}
    {source?<><Source detail={source}/><div><button type="button" className="prod-secondary" disabled={comparing} onClick={()=>onIntent(row.intentId)}>Review intent</button></div></>:null}
    <small>No funds move. No accounting or donation records change.</small>
    {writable&&row.status!=='posted'?<div className="fr-actions">
     {row.status==='unmatched'?<button type="button" onClick={()=>launch('match')}>{titles.match}</button>:<>
      <button type="button" onClick={()=>launch('post')}>{titles.post}</button>
      <button type="button" className="prod-secondary" onClick={()=>launch('unmatch')}>{titles.unmatch}</button>
     </>}
    </div>:null}
   </div>
   {row.status==='posted'?<PaymentsSources key={row.settlementId} {...{client,access,row,sources,recoveryRef}} after={detail.afterPosting}
    provider={source.provider} partyName={source.intent.partyName} recordedName={source.intent.recordedName} onGuard={guardSource}/>:null}
   <section aria-label="Settlement history" className="pay-panel pay-stack">
    <h3 ref={target.version?focus:null} tabIndex={-1}>Settlement history</h3>
    <small>Newest first · Page {detail.page}</small>
    <ol className="pay-list pay-events">{detail.events.map(ev=><li key={ev.version}>
     <div className="pay-line"><strong>{changes[ev.action]}</strong><small>Version {ev.version}</small></div>
     <div className="pay-meta"><small>Recorded by <code>{ev.actorIdentityId}</code></small><small>{date(ev.at)}</small>
      {ev.intentId?<small>Intent ID <code>{ev.intentId}</code> · Version {ev.intentVersion}</small>:null}
     </div>
    </li>)}</ol>
    {!comparing?<Pager {...detail} open={page=>load({id:target.id,listPage,page,version:row.version})}/>:null}
   </section>
  </section>:null}
  {dialog?<SettlementDialog {...{client,access,provider,recoveryRef}} row={pending?.command.row||row} action={dialog}
   source={pending?.candidate||source} recovery={pending?.command} onClose={close} onDenied={denied}
   onSaved={saved=>load({id:saved.result.settlementId,listPage},saved)}/>:null}
 </section>;
}
