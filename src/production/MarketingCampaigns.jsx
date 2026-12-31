import React,{useEffect,useRef,useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import FundraisingDialog from './FundraisingDialog.jsx';
import {mayManage} from './MarketingApi.js';
import {createDefinitionsApi} from './MarketingDefinitionsApi.js';
import {draftCommand,approvalCommand,createCampaignApi,confirmSaved} from './MarketingCampaignsApi.js';
import MarketingSend from './MarketingSend.jsx';
import MarketingRuns from './MarketingRuns.jsx';
import MarketingResults from './MarketingResults.jsx';
import './MarketingCampaigns.css';
import {signInAgain,notSent} from '../../shared/signInAgain.js';

function Message({template}){
 return <div className="mk-identity">
  <strong>Subject</strong><span className="mk-subject">{template.subject}</span>
  <strong>Body</strong><p className="mk-copy">{template.body}</p>
 </div>;
}
function Digest({value}){return <small>Source digest <code>{value}</code></small>;}
function failure(status,cause){
 if(status===401||status===403||signInAgain(cause))return signInAgain(cause)||'Sign out and sign in again, then check your access to Marketing.';
 if(status===404)return 'This campaign or a selected record is unavailable. Check the latest list.';
 if(status===409)return 'Review required. The campaign, audience, template or permissions may have changed. Reload and check the current draft. If a source changed, edit the campaign to select its latest version.';
 return 'Could not verify campaign data. Reload to try again.';
}
const options={
 audiences:{key:'audienceId',version:'audienceVersion',label:'Audience',empty:'No audiences on this page.'},
 templates:{key:'templateId',version:'templateVersion',label:'Approved template',empty:'No approved templates on this page.'}
};
export function CampaignDialog({client,access,detail,preview,approve,recovery,onClose,onRefused,onSaved}){
 const row=detail?.campaign,title=approve?'Approve campaign':row?'Edit campaign':'New campaign';
 const [name,setName]=useState(row?.name||''),[picker,setPicker]=useState({loading:true});
 const [pending,setPending]=useState(recovery),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const read=useRef(null),flight=useRef(null),feedback=useRef(null);
 async function choices(kind,page=1){
  read.current?.abort();
  const controller=new AbortController(),{signal}=controller;
  read.current=controller;setError('');setPicker({loading:true});
  try{
   const api=createDefinitionsApi(client);
   const entries=await Promise.all((kind?[kind]:Object.keys(options)).map(async k=>{
    const data=await api.list(k,page,signal);
    const {key,version}=options[k];
    const rows=k==='templates'?data.rows.filter(r=>r.status==='approved'):data.rows;
    const selected=rows.find(r=>r[key]===row?.[key]&&r.version===row[version]);
    return [k,{...data,rows,selected}];
   }));
   if(!signal.aborted)setPicker({...(kind?picker:{}),...Object.fromEntries(entries),loading:false});
  }catch(err){
   if(signal.aborted)return;
   if([401,403,404,409].includes(err?.status)){onRefused(err.status,err);return;}
   setPicker({failed:true});setError('Could not load current audiences and approved templates. Reload the choices.');
  }
 }
 useEffect(()=>{
  if(!approve&&!recovery)choices();
  return ()=>{read.current?.abort();flight.current?.controller.abort();};
 },[client]);
 useEffect(()=>{if(error)feedback.current?.focus();},[error]);
 function close(){
  const command=flight.current?.command||pending;
  flight.current?.controller.abort();read.current?.abort();onClose(command);
 }
 async function submit(e){
  e.preventDefault();if(flight.current||!mayManage(access))return;
  let command;
  try{
   command=pending||(approve?approvalCommand(access,detail,preview):
    draftCommand(access,detail,name,picker.audiences?.selected,picker.templates?.selected));
  }catch(err){setError(err.message);return;}
  const controller=new AbortController(),{signal}=controller;
  flight.current={controller,command};setBusy(true);setError('');
  let result;
  try{
   result=await createCampaignApi(client).save(command,signal);
  }catch(err){
   if(signal.aborted)return;
   if([400,401,403,404,409].includes(err?.status)){onRefused(err.status,err);return;}
   const held=notSent(err,pending);if(!held)setPending(command);setError(held||'Save unconfirmed. Retry the original request to verify the result.');
  }finally{if(!signal.aborted){flight.current=null;setBusy(false);}}
  if(result&&!signal.aborted)onSaved({command,result});
 }
 const ready=approve||pending||(!picker.loading&&!picker.failed);
 const selected=picker.templates?.selected;
 return <FundraisingDialog title={title} idPrefix="mk-campaign" onClose={close}>
  <form aria-label={title} className="mk-form" onSubmit={submit}>
   {approve?<div className="mk-stack">
    <strong>{row.name} · Draft version {row.version}</strong>
    <p>{row.audienceName} · Audience version {row.audienceVersion}</p>
    <p>{row.templateName} · Template version {row.templateVersion}</p>
    <Message template={detail.template}/>
    <strong>Recipients in the reviewed preview · {preview.eligibleCount}</strong>
    <Digest value={preview.sourceDigest}/>
    <p>Approval preserves this message and the full recipient list across all pages. Nothing is sent until you send the campaign.</p>
   </div>:pending?<div className="mk-stack">
    <strong>{pending.expected.name}</strong>
    <p>{pending.expected.audienceName} · Audience version {pending.expected.audienceVersion}</p>
    <p>{pending.expected.templateName} · Template version {pending.expected.templateVersion}</p>
    <Message template={pending.template}/>
   </div>:<>
    <label>Campaign name<input data-autofocus="" required maxLength={120} name="name" value={name} disabled={busy}
     onChange={e=>{setName(e.target.value);setError('');}}/></label>
    {row?<small>Editing version {row.version}. Saving creates a new draft. Earlier approvals remain in history.</small>:null}
    {picker.loading?<p role="status">Loading audiences and approved templates…</p>:null}
    {picker.failed?<button type="button" onClick={()=>choices()}>Reload choices</button>:null}
    {ready?Object.entries(options).map(([kind,{key,label,empty}])=>{
     const entry=picker[kind];
     return <div className="mk-identity" key={kind}>
      <label>{label}<select aria-label={label} name={key} required value={entry.selected?.[key]||''} disabled={busy}
       onChange={e=>{setPicker({...picker,[kind]:{...entry,selected:entry.rows.find(r=>r[key]===e.target.value)}});setError('');}}>
       <option value="">Choose {kind==='templates'?'a template':'an audience'}</option>
       {entry.rows.map(r=><option key={r[key]} value={r[key]}>{r.name} · v{r.version} · {r[key]}</option>)}
      </select></label>
      <small>Page {entry.page} · {entry.rows.length?entry.selected?entry.selected[key]:'Select a current version.':empty}</small>
      {entry.page>1||entry.hasMore?<div className="fr-actions">
       {entry.page>1?<button type="button" className="prod-secondary" disabled={busy} onClick={()=>choices(kind,entry.page-1)}>{kind==='templates'?'Previous templates':'Previous audiences'}</button>:null}
       {entry.hasMore?<button type="button" className="prod-secondary" disabled={busy} onClick={()=>choices(kind,entry.page+1)}>{kind==='templates'?'Next templates':'Next audiences'}</button>:null}
      </div>:null}
     </div>;
    }):null}
    {selected?<Message template={selected}/>:null}
   </>}
   {busy?<p role="status">Saving…</p>:null}
   {error?<div role="alert" className="prod-inline-error" tabIndex={-1} ref={feedback}>{error}</div>:null}
   <div className="fr-actions">
    <button type="submit" disabled={busy||!ready}>{pending?'Retry save':approve?'Confirm approval':'Save draft'}</button>
    <button type="button" className="prod-secondary" onClick={close}>{busy||pending?'Keep for retry':'Go back'}</button>
   </div>
  </form>
 </FundraisingDialog>;
}

function Status({row}){
 return <div className="mk-labels">
  <span>Version {row.version}</span><span className={row.status==='approved'?'mk-eligible':''}>{row.status==='approved'?'Approved':'Draft'}</span>
  {row.status==='approved'?null:<span>Not sent</span>}
 </div>;
}
function Recipients({data}){
 return <>
  <small>Page {data.page}</small>
  {data.recipients.length?<ul className="mk-list" aria-label="Recipients">{data.recipients.map(r=>
   <li key={r.partyId} className="mk-identity">
    <strong>{r.partyName}</strong><bdi>{r.email}</bdi>
    <small>CRM record ID <code>{r.partyId}</code> · Contact ID <code>{r.contactId}</code> · Consent version {r.consentVersion}</small>
   </li>)}</ul>:<p>No eligible recipients. Review the audience and current permissions before approving.</p>}
 </>;
}
export default function MarketingCampaigns({client,access,onRecovery}){
 const [view,setView]=useState({loading:true}),[dialog,setDialog]=useState(null),[pending,setPending]=useState(null);
 const flight=useRef(null),focus=useRef(null);
 const hold=useLoadFocus();
 const canWrite=mayManage(access);
 const [recoveringRun,setRecoveringRun]=useState(false);
 // The campaign version the server said has no email provider and no earlier run: it has no results to window.
 const [noResults,setNoResults]=useState('');
 function recoverRun(locked){setRecoveringRun(locked);onRecovery(locked);}
 function markHistorical(){setView(old=>({...old,detail:{...old.detail,current:false}}));}
 function start(saved){
  hold.start(!saved||saved===view.saved);flight.current?.abort();flight.current=new AbortController();setView({loading:true});
  return flight.current.signal;
 }
 async function load(target={},saved=null){
  const {campaignId,version,page=1,back=1}=target;
  const signal=start(saved),api=createCampaignApi(client);
  try{
   if(!campaignId){
    const list=await api.list(page,signal);
    if(signal.aborted)return;
    hold.settle();setView({list,back:page});
    return;
   }
   const detail=await api.detail(campaignId,version,page,signal);
   if(signal.aborted)return;
   hold.settle();
   const notice=saved?confirmSaved(detail,saved):'';
   setView({detail,back,notice});
  }catch(err){
   if(signal.aborted)return;
   hold.settle();setView({target,saved,back,error:(saved?'Save accepted. ':'')+failure(err?.status,err)});
  }
 }
 useEffect(()=>{load();return ()=>flight.current?.abort();},[client]);
 useEffect(()=>{const free=hold.claim();if(free&&!view.loading)focus.current?.focus();},[view,pending]);
 const {list,detail,preview,back}=view,row=detail?.campaign;
 const historical=detail&&!detail.current;
 const target=(version=row.version,page=1)=>({campaignId:row.campaignId,version,page,back});
 function close(command){setDialog(null);setPending(command||null);onRecovery(Boolean(command));}
 function refuse(status,cause){
  close(null);setView({back,target:row?target():{page:back},error:failure(status,cause)});
 }
 function saved({command,result}){
  close(null);return load({campaignId:result.campaignId,version:result.version,back:1},{command,result});
 }
 async function review(page=1,before=null){
  const signal=start();
  try{
   const live=await createCampaignApi(client).preview(detail,page,signal,before);
   if(signal.aborted)return;
   hold.settle();setView({detail,preview:live,back});
  }catch(err){
   if(signal.aborted)return;
   hold.settle();setView({back,target:target(),error:failure(err?.status,err)});
  }
 }
 const snapshot=row?.status==='approved';
 const recipients=snapshot?detail:preview;
 function recipientPage(next){return snapshot?load(target(row.version,next)):review(next,preview);}
 return <section className="mk-panel mk-stack" aria-label={detail&&!pending?'Campaign details':'Campaigns'}>
  {view.loading?<p role="status">Loading campaign data…</p>:null}
  {view.error?<div role="alert" ref={focus} tabIndex={-1} className="prod-inline-error mk-stack">
   {view.error}
   <div className="fr-actions">
    <button type="button" onClick={()=>load(view.target,view.saved)}>Reload</button>
    {view.target.campaignId?<button type="button" disabled={recoveringRun} className="prod-secondary" onClick={()=>load({page:back})}>Back to campaigns</button>:null}
   </div>
  </div>:null}
  {pending?<div role="alert" ref={focus} tabIndex={-1} className="fr-note mk-stack">
   Save unconfirmed. Resume the original request before leaving Marketing.
   <div><button type="button" onClick={()=>setDialog({approve:pending.approve})}>Resume save</button></div>
  </div>:null}
  {list&&!pending?<>
   <div className="mk-line">
    <h2 ref={focus} tabIndex={-1}>Campaigns</h2>
    <div className="fr-actions">
     {canWrite?<button type="button" onClick={()=>setDialog({})}>New campaign</button>:null}
     <button type="button" className="prod-secondary" onClick={()=>load({page:list.page})}>Refresh campaigns</button>
    </div>
   </div>
   <p>Combine a saved audience and an approved template. Review who qualifies before recording an approval.</p>
   <small>Page {list.page} · Latest campaign versions</small>
   {list.campaigns.length?<ul className="mk-list" aria-label="Campaigns">
    {list.campaigns.map(item=><li key={item.campaignId} className="mk-line">
     <div className="mk-stack" id={'mk-'+item.campaignId}>
      <h3>{item.name}</h3><Status row={item}/>
      <span>{item.audienceName} · {item.templateName}</span>
      <small>Campaign ID <code>{item.campaignId}</code></small>
     </div>
     <button type="button" aria-describedby={'mk-'+item.campaignId} onClick={()=>load({campaignId:item.campaignId,version:item.version,back})}>Open campaign</button>
    </li>)}
   </ul>:<p>No campaigns on this page.</p>}
   <div className="fr-actions">
    {list.page>1?<button type="button" className="prod-secondary" onClick={()=>load({page:list.page-1})}>Previous campaigns</button>:null}
    {list.hasMore?<button type="button" onClick={()=>load({page:list.page+1})}>Next campaigns</button>:null}
   </div>
  </>:null}
  {detail&&!pending?<>
   <div className="fr-actions">
    <button type="button" disabled={recoveringRun} className="prod-secondary" onClick={()=>load({page:back})}>Back to campaigns</button>
    {row.version>1?<button type="button" disabled={recoveringRun} className="prod-secondary" onClick={()=>load(target(row.version-1))}>Previous version</button>:null}
    {historical?<button type="button" disabled={recoveringRun} className="prod-secondary" onClick={()=>load(target(row.version+1))}>Next version</button>:null}
   </div>
   {view.notice?<p role="status" className="fr-saved" tabIndex={-1} ref={focus}>{view.notice}</p>:null}
   <div className="mk-line">
    <h2 ref={view.notice||preview?null:focus} tabIndex={-1}>{row.name}</h2>
    <Status row={row}/>
   </div>
   {historical?<p className="fr-note">Historical version. Open the next version to review later changes.</p>:null}
   <small>Campaign ID <code>{row.campaignId}</code></small>
   <div className="mk-identity">
    <strong>{row.audienceName} · Audience version {row.audienceVersion}</strong>
    <small>Audience ID <code>{row.audienceId}</code></small>
    <strong>{row.templateName} · Template version {row.templateVersion}</strong>
    <small>Template ID <code>{row.templateId}</code></small>
   </div>
   <Message template={detail.template}/>
   {canWrite&&detail.current?<div className="fr-actions">
    {!snapshot?<button type="button" onClick={()=>review()}>{preview?'Refresh preview':'Preview recipients'}</button>:null}
    <button type="button" disabled={recoveringRun} className="prod-secondary" onClick={()=>setDialog({})}>Edit campaign</button>
   </div>:null}
   {snapshot?<MarketingSend key={'send-'+row.campaignId+'-'+row.version} {...{client,access}} campaign={row} current={detail.current}
    onRecovery={recoverRun} onRefused={refuse}/>:null}
   {snapshot?<MarketingRuns key={row.campaignId+'-'+row.version} {...{client,access}} campaign={row} current={detail.current}
    onRecovery={recoverRun} onRefused={refuse} onHistorical={markHistorical}
    onUnavailable={off=>setNoResults(off?row.campaignId+'-'+row.version:'')}/>:null}
   {snapshot&&!recoveringRun&&noResults!==row.campaignId+'-'+row.version?<MarketingResults key={'results-'+row.campaignId+'-'+row.version} client={client} campaign={row} onRefused={refuse}/>:null}
   {recipients?<section className="mk-recipient-review mk-stack" aria-label={snapshot?'Recipient snapshot':'Live preview'}>
    <h3 ref={preview?focus:null} tabIndex={-1}>{snapshot?'Recipient snapshot':'Live preview'}</h3>
    {snapshot?<>
     <strong>Recipients at approval · {row.recipientCount}</strong>
     <p>This historical list stays unchanged after withdrawals and address changes. It does not establish current permission.</p>
     <Digest value={row.sourceDigest}/>
    </>:<>
     <p>Only active primary addresses with current consent and no suppression qualify. Approval covers all eligible pages.</p>
     <dl className="mk-counts">
      <div><dt>Matched</dt><dd>{preview.matchedCount}</dd></div>
      <div><dt>Eligible</dt><dd>{preview.eligibleCount}</dd></div>
      <div><dt>Excluded</dt><dd>{preview.excludedCount}</dd></div>
     </dl>
     <Digest value={preview.sourceDigest}/>
    </>}
    <Recipients data={recipients}/>
    <div className="fr-actions">
     {recipients.page>1?<button type="button" disabled={recoveringRun} className="prod-secondary" onClick={()=>recipientPage(recipients.page-1)}>Previous recipients</button>:null}
     {recipients.hasMore?<button type="button" disabled={recoveringRun} className="prod-secondary" onClick={()=>recipientPage(recipients.page+1)}>Next recipients</button>:null}
     {preview?.eligibleCount>0&&canWrite?<button type="button" onClick={()=>setDialog({approve:true})}>Approve campaign</button>:null}
    </div>
   </section>:null}
  </>:null}
  {dialog?<CampaignDialog {...{client,access,detail,preview}} approve={dialog.approve} recovery={pending} onClose={close} onRefused={refuse} onSaved={saved}/>:null}
 </section>;
}
