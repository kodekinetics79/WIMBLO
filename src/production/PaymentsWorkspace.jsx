import React,{useEffect,useRef,useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import {accessFor,actionsFor,createPaymentsApi,eventNames,formatMoney,labels,titles,verifySaved} from './PaymentsApi.js';
import {PaymentsDialog} from './PaymentsDialog.jsx';
import PaymentsSettlements from './PaymentsSettlements.jsx';
import {createSettlementsApi} from './PaymentsSettlementApi.js';
import {NO_PAYMENT_PROVIDER} from '../../shared/providerNotices.js';
import './Payments.css';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';
import './WorkspaceSystem.css';
import {signInAgain} from '../../shared/signInAgain.js';
import {zonedTime} from './workspaceTime.js';

function Time({value,access}){return <time dateTime={value}>{zonedTime(value,access.timeZone,access.locale)}</time>;}
function Summary({row,access,children,showPrepared=false}){
 return <div className="pay-summary pay-stack">
  <div className="pay-headline">
   <div className="pay-contact">
    <strong>{row.partyName}</strong>
    {row.recordedName?<div>Recorded under {row.recordedName}</div>:null}
    <span>{labels[row.status]}</span>
    <small>Version {row.version}</small>
   </div>
   <strong className="pay-amount">{formatMoney(row)}</strong>
  </div>
  {children}
  <div className="pay-meta">
   <small>Planned payment ID <code>{row.intentId}</code></small>
   <small>Contact record ID <code>{row.partyId}</code></small>
   <small>Updated <Time value={row.updatedAt} access={access}/></small>
   {showPrepared?<small>Planned <Time value={row.createdAt} access={access}/></small>:null}
  </div>
  {row.status==='prepared'&&!row.partyActive?<p>This contact is unavailable for a practice payment.</p>:
   !row.partyVersionCurrent&&row.status==='prepared'?<p>This contact changed. Cancel this planned payment and create a new one.</p>:null}
 </div>;
}
const balanceLabels={availableMinor:'Available',capturedMinor:'Practice payment',refundedMinor:'Refunded',disputedMinor:'In dispute',lostMinor:'Lost'};
function TestBalances({row,balances,provider}){
 const {terms}=useWording();
 return <section className="pay-balances pay-stack" aria-label="Practice totals">
  <h3>Practice totals</h3>
  <dl className={formatMoney(row).length>12?'pay-totals pay-wide':'pay-totals'}>{Object.entries(balanceLabels).map(([key,label])=>
   <div key={key}><dt>{label}</dt><dd>{formatMoney({...row,amountMinor:balances[key]})}</dd></div>)}
  </dl>
  <p>Practice payments do not change {lower(terms.gift.singular)==='payment'?'receipts':`${lower(terms.gift.plural)} or receipts`}.</p>
  {provider==='disabled'?null:
   balances.disputedMinor?<p>One dispute is open. Record it as won or lost.{balances.availableMinor?' You can still refund the available amount.':''}</p>:
   !balances.availableMinor?<p>No practice amount is left.</p>:null}
 </section>;
}
function EventHistory({events,page,hasMore,onPage,focus,access}){
 return <section className="pay-panel pay-stack" aria-label="Practice history">
  <h3 ref={focus} tabIndex={-1}>Practice history</h3>
  {events.length?<><p>This history is for practice. It does not show that anyone paid or that money reached your bank.</p>
   <small>Newest first · Page {page}</small><ol className="pay-list pay-events">{events.map(item=><li key={item.eventId}>
    <div className="pay-headline"><strong>{eventNames[item.type]}</strong><strong>{formatMoney(item)}</strong></div>
    <div className="pay-meta"><small>History entry ID <code>{item.eventId}</code></small><small><Time value={item.at} access={access}/></small></div>
   </li>)}</ol>
   {page>1||hasMore?<div className="fr-actions">
    {page>1?<button type="button" className="prod-secondary" onClick={()=>onPage(page-1)}>Newer entries</button>:null}
    {hasMore?<button type="button" className="prod-secondary" onClick={()=>onPage(page+1)}>Older entries</button>:null}
   </div>:null}
  </>:<p>No practice history yet.</p>}
 </section>;
}
function failure(status,action,cause){
 if(status===401||status===403||signInAgain(cause))return signInAgain(cause)||'Sign out and sign in again, then check your Payments access.';
 if(status===404)return 'This record is unavailable. Reload to see current planned payments.';
 if((status===409||status===400)&&['refund','dispute','release','loss'].includes(action))
  return 'This practice step could not be recorded. Reload and check the latest practice totals.';
 if(status===400)return 'Check the contact, amount and currency, then try the planned payment again.';
 if(status===409)return action==='simulate'?'This planned payment, contact or payment setup changed. Reload to check the current status. If the contact changed, cancel the planned payment and create a new one.':
  'This contact or planned payment changed. Reload and check the latest details.';
 return 'Could not check planned payments. Reload to try again.';
}
export function PaymentsSession({client,access,recoveryRef,sources}){
 const [view,setView]=useState({loading:true}),[query,setQuery]=useState(''),[selection,setSelection]=useState({q:'',page:1});
 const [dialog,setDialog]=useState(null),[pending,setPending]=useState(null);
 const [settlements,setSettlements]=useState(null),[guard,setGuard]=useState(false);
 const flight=useRef(null),focus=useRef(null);
 const hold=useLoadFocus();
 const writable=accessFor(access).write;
 async function load(target={},saved=null){
  flight.current?.abort();setDialog(null);setPending(null);hold.start(!saved||saved===view.saved);
  const controller=new AbortController(),{signal}=controller;
  flight.current=controller;setView(previous=>({target,loading:true,provider:target.intentId?undefined:previous.provider}));
  const {intentId,q='',page=1}=target;
  try{
   const api=createPaymentsApi(client);
   if(!intentId){
    setSelection({q,page});setQuery(q);
    const list=await api.list(q,page,signal);
    if(signal.aborted)return;
    // The workspace scopes this ref to one signed-in actor, tenant and module.
    // Verify current access before showing any prior review.
    const savedRequest=writable&&recoveryRef?.current;
    if(savedRequest){
     hold.settle();
     const {kind,command}=savedRequest;
     if(kind==='source'){
      setGuard(true);setSettlements({id:command.settlementId});
      setView({provider:list.provider});
     }else if(kind==='settlement'){
      setGuard(true);setSettlements({restore:savedRequest});
      setView({provider:list.provider});
     }else{
      setPending(command);
      setView({provider:list.provider,target:{intentId:command.row?.intentId}});
     }
    }else{
      // A capture can be recorded with no intent, so look before treating an empty list as nothing to show.
      // A failed look counts as some, so a way to the records is never hidden.
      const settled=list.provider==='disabled'&&page===1&&!q&&!list.intents.length
       &&await createSettlementsApi(client).list(1,signal).then(found=>found.settlements.length>0,()=>true);
      if(signal.aborted)return;
      hold.settle();setView({target,list,provider:list.provider,settled});
    }
    return;
   }
   let detail=await api.detail(intentId,signal,page,target.history);if(signal.aborted)return;
   let notice='';
   if(detail.changed){
    target={intentId};
    detail=await api.detail(intentId,signal);if(signal.aborted)return;
    notice='The planned payment changed. Showing the latest practice history.';
   }
   hold.settle();setView({target,detail,provider:detail.provider,notice:saved?verifySaved(detail,saved):notice});
  }catch(err){
   if(signal.aborted)return;
   hold.settle();setView({target:intentId?{intentId}:target,saved,error:(saved?'Change accepted. ':'')+failure(err?.status,undefined,err)});
  }
 }
 useEffect(()=>{load();return ()=>flight.current?.abort();},[client]);
 useEffect(()=>{
  const free=hold.claim();
  // Keep keyboard focus in the task guide when a background read finishes.
  if(globalThis.document?.activeElement?.matches?.('#production-main:has(> .guided-tips),.guided-tips *'))return;
  if(free&&!view.loading&&!view.idle)focus.current?.focus();
 },[view,pending]);
 const {target={},list,detail,provider}=view,row=detail?.intent;
 // With no provider and no history, every control here would lead nowhere.
 const nothing=provider==='disabled'&&!settlements&&!pending&&list?.page===1&&!list.intents.length&&!selection.q&&!view.settled;
 function showPage(page){
  // Only retain newer event rows while viewing the same version.
  const previous=target.history?.newer||[];
  const newer=page>detail.page?[...previous,...detail.events]:previous.slice(0,(page-1)*25);
  return load({intentId:row.intentId,page,history:{version:row.version,newer}});
 }
 function openIntents(intentId){
  if(guard)return;
  setSettlements(null);return load(intentId?{intentId}:selection);
 }
 function openSettlements(id){
  if(dialog||pending||view.loading||!provider)return;
  setSettlements({id});
 }
 function change(e){
  if(!provider)return;
  flight.current?.abort();setQuery(e.target.value);setView({idle:true,provider});
 }
 function search(e){e.preventDefault();if(!provider)return;return load({q:query.trim(),page:1,search:true});}
 function close(command){setDialog(null);setPending(command||null);}
 function refuse(status,cause,action){close();setView({target,error:failure(status,action,cause)});}
 function saved({command,result}){return load({intentId:result.intentId},{command,result});}
 return <section className="fr-workspace pay-workspace" aria-label="Payments">
  <header className="fr-header prod-page-head">
   <div><p>Practice records only</p><h1>Payments</h1></div>
   <div className="pay-provider">
    <span>No money collected.</span>
    {provider==='test'?<span>Practice only</span>:null}
    {!writable?<span>Read-only</span>:null}
   </div>
  </header>
  <p>Cash, cheques and bank transfers for membership dues are recorded on the membership.</p>
  {provider==='disabled'?<p className="fr-note" role="status">{NO_PAYMENT_PROVIDER}</p>:null}
  {provider&&!pending&&!nothing?<div className="fr-tabs" role="group" aria-label="Payments views">
   <button type="button" disabled={guard||Boolean(dialog)} className={!settlements?'is-active':''} aria-pressed={!settlements} onClick={()=>openIntents()}>Planned payments</button>
   <button type="button" disabled={guard||Boolean(dialog)||Boolean(view.loading)} className={settlements?'is-active':''} aria-pressed={Boolean(settlements)} onClick={()=>openSettlements()}>Payouts</button>
  </div>:null}
  {settlements?<PaymentsSettlements {...{client,access,provider,sources}} initialId={settlements.id} restore={settlements.restore} recoveryRef={recoveryRef} onGuard={setGuard} onIntent={openIntents}/>:<>
  {view.loading?<p role="status">Checking planned payments…</p>:null}
  {view.error?<div role="alert" className="prod-inline-error pay-stack" ref={focus} tabIndex={-1}>
   {view.error}
   <div className="fr-actions">
    <button type="button" onClick={()=>load(target,view.saved)}>Reload</button>
    {target.intentId?<button type="button" className="prod-secondary" onClick={()=>load(selection)}>Back to planned payments</button>:null}
   </div>
  </div>:null}
  {pending?<div role="alert" className="fr-note pay-stack" ref={focus} tabIndex={-1}>
   Save unconfirmed. Resume this request before leaving Payments.
   <div><button type="button" onClick={()=>setDialog(pending.action)}>Resume save</button></div>
  </div>:null}
  {!pending&&!view.error&&!target.intentId&&!nothing?<section className="pay-panel pay-stack" aria-label="Planned payments">
   <div className="pay-line">
    <h2>Planned payments</h2>
    {writable&&provider==='test'?<button type="button" disabled={Boolean(view.loading)} onClick={()=>setDialog('prepare')}>New planned payment</button>:null}
   </div>
   <p className="pay-guidance">Choose an existing contact. Never enter card or bank details. A planned payment collects no money and creates no donation or receipt.</p>
   <form role="search" className="pay-search" aria-label="Planned payments" onSubmit={search}>
    <label>Contact name<input type="search" disabled={!provider} autoComplete="off" name="q" maxLength={200} value={query} onChange={change}/></label>
    <button type="submit" className="prod-secondary" disabled={!provider}>Search</button>
    <button type="button" className="prod-secondary" disabled={!provider} onClick={()=>load()}>Clear search</button>
   </form>
   {list?<div className="pay-stack">
    <div className="pay-line">
     <small tabIndex={-1} ref={target.search?null:focus} role="status">Page {list.page} · {list.intents.length} {list.intents.length===1?'planned payment':'planned payments'}</small>
     <button type="button" className="prod-secondary" onClick={()=>load(selection)}>Refresh planned payments</button>
    </div>
    {list.intents.length?<ul className="pay-list pay-directory" aria-label="Planned payments">
     {list.intents.map(item=><li key={item.intentId}>
      <div id={'pay-'+item.intentId}><Summary row={item} access={access}/></div>
      <div><button type="button" className="prod-secondary" aria-describedby={'pay-'+item.intentId}
       onClick={()=>load({intentId:item.intentId})}>Open planned payment</button></div>
     </li>)}
    </ul>:<p>{selection.q?'No planned payments match this contact name.':'No planned payments on this page.'}</p>}
    <div className="fr-actions">
     {list.page>1?<button type="button" className="prod-secondary" onClick={()=>load({...selection,page:list.page-1})}>Previous planned payments</button>:null}
     {list.hasMore?<button type="button" onClick={()=>load({...selection,page:list.page+1})}>Next planned payments</button>:null}
    </div>
   </div>:null}
  </section>:null}
  {detail&&!pending?<section aria-label="Planned payment details" className="pay-stack">
   <div className="fr-actions">
    <button type="button" className="prod-secondary" onClick={()=>load(selection)}>Back to planned payments</button>
    <button type="button" className="prod-secondary" onClick={()=>load({intentId:row.intentId})}>Refresh planned payment</button>
   </div>
   {view.notice?<p role="status" className="pay-saved" ref={focus} tabIndex={-1}>{view.notice}</p>:null}
   <div className="pay-panel pay-stack">
    <h2 ref={view.notice||target.history?null:focus} tabIndex={-1}>Planned payment details</h2>
    <Summary row={row} access={access} showPrepared>
     {row.status==='simulated'?<TestBalances row={row} balances={detail.balances} provider={provider}/>:null}
    </Summary>
    {row.status==='prepared'&&row.partyActive&&row.partyVersionCurrent?<p>{provider==='test'?'You can record one practice payment. No bank or card service is used.':
     'This planned payment can be cancelled.'}</p>:null}
    {detail.settlement?<div className="pay-stack">
     <p>{detail.settlement.status==='posted'?'This payout is final. You can still practice refunds and disputes.':'Matched to a practice payout. Remove the match or mark the payout final before changing this payment.'}</p>
     <small>Payout ID <code>{detail.settlement.settlementId}</code> · Version {detail.settlement.version}</small>
     <div><button type="button" className="prod-secondary" onClick={()=>openSettlements(detail.settlement.settlementId)}>Review payout</button></div>
    </div>:null}
    {detail.settlement?.status==='matched'?null:<div className="fr-actions">{actionsFor(access,provider,row,detail.balances).map((action,index)=>
     <button type="button" key={action} className={action==='cancel'||index>0?'prod-secondary':''} onClick={()=>setDialog(action)}>{titles[action]}</button>)}</div>}
   </div>
   <EventHistory {...detail} access={access} onPage={showPage} focus={target.history?focus:null}/>
  </section>:null}
  {dialog?<PaymentsDialog {...{client,access,provider,recoveryRef}} row={pending?.row||row} action={dialog} balances={pending?.balances||detail?.balances} recovery={pending}
   onClose={close} onSaved={saved} onRefused={refuse}/>:null}
  </>}
 </section>;
}

export default function PaymentsWorkspace({client,access,recoveryRef,sources}){
 if(client.synthetic||!accessFor(access).read){
  return <section aria-label="Payments"><h1>Payments</h1><p role="alert">Payments is unavailable in this workspace.</p></section>;
 }
 return <PaymentsSession key={[access.role,Boolean(access.admin),Boolean(access.writable),Boolean(sources?.dues),Boolean(sources?.gift)].join('-')} {...{client,access,recoveryRef,sources}}/>;
}
