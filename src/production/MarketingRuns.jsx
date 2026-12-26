import React,{useEffect,useRef,useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import FundraisingDialog from './FundraisingDialog.jsx';
import {canSimulate,createRunApi,runCommand} from './MarketingRunsApi.js';
import {NO_EMAIL_PROVIDER} from '../../shared/providerNotices.js';

const format=new Intl.DateTimeFormat(undefined,{dateStyle:'medium',timeStyle:'medium',timeZone:'UTC'});
const denied=err=>[401,403,404].includes(err?.status);
function failure(err){
 return err?.status===409?'Review required. Refresh the test run to check permissions, revisions and any prior simulation.':
  'Could not verify this test run. Refresh to check the record.';
}
function Evidence({run}){
 const [event]=run.events;
 return <div className="mk-identity">
  <strong>Simulation completed</strong>
  <small>Run ID <code>{run.runId}</code></small>
  <small>Recorded <time dateTime={run.at}>{format.format(new Date(run.at))} UTC</time></small>
  <small>Event ID <code>{event.eventId}</code></small>
  <small>Completed <time dateTime={event.at}>{format.format(new Date(event.at))} UTC</time></small>
 </div>;
}

export default function MarketingRuns({client,access,campaign,current,onRecovery,onRefused,onHistorical,onUnavailable}){
 const [view,setView]=useState({loading:true}),[dialog,setDialog]=useState(false);
 const [pending,setPending]=useState(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const flight=useRef(null),focus=useRef(null),alert=useRef(null);
 const hold=useLoadFocus();
 async function load(saved=null,manual=true){
  flight.current?.controller.abort();hold.start(!saved||saved===view.saved);
  const controller=new AbortController(),{signal}=controller;
  flight.current={controller};setView({loading:true});
  try{
   const status=await createRunApi(client).status(campaign,signal,saved);
   if(signal.aborted)return;
   hold.settle();
   if(current&&!status.current)onHistorical();
   onUnavailable?.(status.mode==='disabled'&&!status.run);
   setView({status,saved,manual});
  }catch(err){
   if(signal.aborted)return;
   if(denied(err)){onRefused(err.status);return;}
   hold.settle();setView({saved,manual,error:(saved?'Simulation request accepted. ':'')+failure(err)});
  }finally{if(!signal.aborted)flight.current=null;}
 }
 useEffect(()=>{
  load(null,false);return ()=>flight.current?.controller.abort();
 },[client,campaign.campaignId,campaign.version]);
 useEffect(()=>{const free=hold.claim();if(free&&!dialog&&(view.manual||pending))focus.current?.focus();},[view,pending,dialog]);
 useEffect(()=>{if(error)alert.current?.focus();},[error]);
 function close(){
  const command=flight.current?.command||pending;
  flight.current?.controller.abort();flight.current=null;
  setPending(command||null);setBusy(false);setDialog(false);setError('');
  onRecovery(Boolean(command));
 }
 async function submit(e){
  e.preventDefault();if(flight.current||!canSimulate(access,current,view.status))return;
  const command=pending||runCommand(access,campaign,current,view.status);
  const controller=new AbortController(),{signal}=controller;
  flight.current={command,controller};setBusy(true);setError('');onRecovery(true);
  let saved;
  try{
   saved=await createRunApi(client).simulate(campaign,command,signal);
  }catch(err){
   if(signal.aborted)return;
   if(denied(err)||[400,409].includes(err?.status)){
    setPending(null);setDialog(false);onRecovery(false);
    if(denied(err))onRefused(err.status);
    else setView({error:failure(err),manual:true});
    return;
   }
   setPending(command);setError('Save unconfirmed. Retry the original request to check the result.');
  }finally{
   if(!signal.aborted){flight.current=null;setBusy(false);}
  }
  if(!saved||signal.aborted)return;
  setPending(null);setDialog(false);onRecovery(false);return load(saved);
 }
 const {status}=view,run=status?.run,off=status?.mode==='disabled';
 const allowed=canSimulate(access,current,status);
 return <section className="mk-recipient-review mk-stack" aria-label="Test run">
  <div className="mk-line">
   <h3 tabIndex={-1} ref={view.error||pending?null:focus}>Test run</h3>
   {status&&!off?<div className="mk-labels"><span>Test only</span></div>:null}
  </div>
  {view.loading?<p role="status">Checking test run…</p>:null}
  {off?<p className="fr-note" role="status">{NO_EMAIL_PROVIDER}</p>:null}
  {view.error?<div role="alert" ref={focus} tabIndex={-1} className="prod-inline-error">{view.error}</div>:null}
  {pending&&!dialog?<div role="alert" ref={focus} tabIndex={-1} className="fr-note mk-stack">
   Save unconfirmed. Resume the original simulation request before leaving Marketing.
   <div><button type="button" onClick={()=>setDialog(true)}>Resume save</button></div>
  </div>:null}
  {status&&!pending&&(!off||run)?<>
   <dl className="mk-counts">
    <div><dt>Sent</dt><dd>{status.sent}</dd></div>
    <div><dt>Simulated</dt><dd>{run?.simulatedCount||0}</dd></div>
   </dl>
   {off?null:<p>A local simulation records a count and one test event. No email leaves this workspace.</p>}
   {run?<Evidence run={run}/>:null}
   {off?null:!status.current||!current?<p>This historical version cannot run again.</p>:!status.eligible?<div className="mk-identity">
    <strong>Review required</strong>
    <p>Current permissions or sources no longer match this approval. A new draft and approval are needed to use changed records.</p>
   </div>:null}
  </>:null}
  {!pending&&!view.loading&&!off?<div className="fr-actions">
   {allowed?<button type="button" disabled={busy} onClick={()=>setDialog(true)}>Run simulation</button>:null}
   <button type="button" disabled={busy} className="prod-secondary" onClick={()=>load(view.saved)}>Refresh test run</button>
  </div>:null}
  {dialog?<FundraisingDialog title="Run simulation" idPrefix="mk-run" onClose={close}>
   <form className="mk-form" aria-label="Run simulation" onSubmit={submit}>
    <strong>{campaign.name} · Approved version {campaign.version}</strong>
    <p>Recipients at approval · {campaign.recipientCount}</p>
    <small>Source digest <code>{campaign.sourceDigest}</code></small>
    <p>Record one local simulation for this version. Eligibility is checked again. No messages will be sent.</p>
    {error?<div role="alert" className="prod-inline-error" tabIndex={-1} ref={alert}>{error}</div>:null}
    {busy?<p role="status">Checking simulation…</p>:null}
    <div className="fr-actions">
     <button type="submit" disabled={busy||!allowed}>{pending?'Retry save':'Confirm simulation'}</button>
     <button type="button" className="prod-secondary" onClick={close}>{pending||busy?'Keep for retry':'Go back'}</button>
    </div>
   </form>
  </FundraisingDialog>:null}
 </section>;
}
