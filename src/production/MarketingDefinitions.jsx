import React,{useEffect,useRef,useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import FundraisingDialog from './FundraisingDialog.jsx';
import {mayManage} from './MarketingApi.js';
import {definitionCommand,createDefinitionsApi,givingFrom,savedNotice} from './MarketingDefinitionsApi.js';
import {SKIP_REASONS} from './MarketingSendApi.js';
import {centsToDecimal,formatMoney} from './fundraisingMoney.js';
import './MarketingDefinitions.css';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';
import {signInAgain,notSent} from '../../shared/signInAgain.js';

const partyNames=({person,organization})=>({all:`${person.plural} and ${lower(organization.plural)}`,person:person.plural,organization:organization.plural});
const criteria='Only active CRM records matching every filter are included. Enter exact tag and list names without commas. A name that does not exist matches no one. Leave all filters open to include every eligible record.';

const givingText=({rule,since,minimumCents})=>rule==='gave'?`Gave at least ${formatMoney(minimumCents)}${since?` since ${since}`:''}`:
 `Gave at least ${formatMoney(minimumCents)}, none since ${since}`;
const givingFields=giving=>giving?{givingRule:giving.rule,givingSince:giving.since??'',givingAmount:centsToDecimal(giving.minimumCents)}:{givingRule:'',givingSince:'',givingAmount:'0.01'};

function Filters({row}){
 const {terms}=useWording();
 return <div className="mk-labels">
  <span>{partyNames(terms)[row.partyType]}</span><span>{row.tag?'Tag · '+row.tag:'Any tag'}</span><span>{row.list?'List · '+row.list:'Any list'}</span>
  {row.giving?<span>{givingText(row.giving)}</span>:null}
 </div>;
}
function Content({row}){
 return <div className="mk-identity"><strong>Subject</strong><span style={{whiteSpace:'pre-wrap'}}>{row.subject}</span>
  <strong>Body</strong><p className="mk-copy">{row.body}</p>
 </div>;
}

export function DefinitionDialog({client,access,kind,row,approve,recovery,onSaved,onClose,onRefused}){
 const audience=kind==='audiences';
 const {terms}=useWording();
 const title=approve?'Approve template':(row?'Edit ':'New ')+(audience?'audience':'template');
 const [fields,setFields]=useState(()=>{
  const initial=recovery?.body||row||{partyType:'all',tag:null,list:null};
  return audience?{...initial,...givingFields(initial.giving)}:initial;
 });
 const [pending,setPending]=useState(recovery),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const flight=useRef(null),feedback=useRef(null);
 useEffect(()=>()=>flight.current?.controller.abort(),[client]);
 useEffect(()=>{if(error)feedback.current?.focus();},[error]);
 function bind(name){
  return {name,value:fields[name]??'',disabled:Boolean(busy||pending),
   onChange:e=>{setFields({...fields,[name]:e.target.value});setError('');}};
 }
 function close(){
  const command=flight.current?.command||pending;
  flight.current?.controller.abort();
  onClose(command);
 }
 async function submit(e){
  e.preventDefault();if(flight.current||!mayManage(access))return;
  let command;
  try{command=pending||definitionCommand(kind,access,row,audience?{...fields,giving:givingFrom(fields)}:fields,approve);}
  catch(err){setError(err.message);return;}
  const controller=new AbortController(),{signal}=controller;
  flight.current={controller,command};setBusy(true);setError('');
  let result;
  try{
   result=await createDefinitionsApi(client).save(command,signal);
  }catch(err){
   if(signal.aborted)return;
   if([401,403,404,409].includes(err?.status)){onRefused(err.status,err);return;}
   if(err?.status===400){
    setPending(null);setError('Check the fields before submitting again.');
   }else{
    const held=notSent(err,pending);if(!held)setPending(command);setError(held||'Save unconfirmed. Retry the original request to verify the result.');
   }
  }finally{if(!signal.aborted){flight.current=null;setBusy(false);}}
  if(result&&!signal.aborted)onSaved({command,result});
 }
 return <FundraisingDialog title={title} idPrefix="mk-definition" onClose={close}>
  <form className="mk-form" aria-label={title} onSubmit={submit}>
   {approve?<div className="mk-stack">
    <strong>{row.name} · Version {row.version}</strong>
    <Content row={row}/>
    <p>Review the subject and full message. Approval saves this exact text for campaigns. Nothing is sent now.</p>
   </div>:<>
    {row?<small>Editing version {row.version}</small>:null}
    <label>{audience?'Audience name':'Template name'}<input data-autofocus="" required maxLength={120} {...bind('name')}/></label>
    {audience?<>
     <label>Party type<select {...bind('partyType')}>{Object.entries(partyNames(terms)).map(([value,label])=>
      <option key={value} value={value}>{label}</option>)}</select></label>
     <label>Tag<input maxLength={80} placeholder="Any tag" {...bind('tag')}/></label>
     <label>List<input maxLength={80} placeholder="Any list" {...bind('list')}/></label>
     <label>Giving<select {...bind('givingRule')}>
      <option value="">Any giving</option><option value="gave">Gave</option><option value="lapsed">Gave before, but not since</option>
     </select></label>
     {fields.givingRule?<>
      <label>{fields.givingRule==='gave'?'Since (leave empty for all time)':'Not since'}<input type="date" required={fields.givingRule==='lapsed'} {...bind('givingSince')}/></label>
      <label>Least amount in total<input inputMode="decimal" required aria-describedby="mk-giving" {...bind('givingAmount')}/></label>
      <small id="mk-giving">Recorded money gifts in your base currency. Refunded, voided and in-kind gifts do not count.</small>
     </>:null}
     <small>{criteria}</small>
    </>:<>
     <label>Subject<input required maxLength={120} {...bind('subject')}/></label>
     <label>Body<textarea rows={8} required maxLength={10000} aria-describedby="mk-plain" {...bind('body')}/></label>
     <small id="mk-plain">Plain text only, up to 10,000 characters. Every edit creates a draft that needs approval.</small>
    </>}
   </>}
   {busy?<p role="status">Saving…</p>:null}
   {error?<div role="alert" ref={feedback} tabIndex={-1} className="prod-inline-error">{error}</div>:null}
   <div className="fr-actions">
    <button type="submit" disabled={busy}>{pending?'Retry save':approve?'Confirm approval':audience?'Save audience':'Save draft'}</button>
    <button type="button" className="prod-secondary" onClick={close}>{busy||pending?'Keep for retry':'Go back'}</button>
   </div>
  </form>
 </FundraisingDialog>;
}

function failure(status,cause){
 if(status===401||status===403||signInAgain(cause))return signInAgain(cause)||'Sign out and sign in again, then check your access to Marketing.';
 if(status===404)return 'This record is unavailable. Reload the list to review current records.';
 if(status===409)return 'This record changed or conflicts with another revision. Reload the latest list before continuing.';
 return 'Could not verify Marketing data. Reload to try again.';
}

export default function MarketingDefinitions({kind,client,access,onRecovery}){
 const [view,setView]=useState({loading:true}),[dialog,setDialog]=useState(null),[pending,setPending]=useState(null);
 const flight=useRef(null),focus=useRef(null);
 const hold=useLoadFocus();
 const audience=kind==='audiences',canWrite=mayManage(access);
 const title=audience?'Audiences':'Templates';
 async function list(page=1,saved=null){
  flight.current?.abort();hold.start(!saved||saved===view.saved);
  const controller=new AbortController(),{signal}=controller;
  flight.current=controller;setView({loading:true});
  try{
   const data=await createDefinitionsApi(client).list(kind,page,signal);
   if(signal.aborted)return;
   hold.settle();
   const notice=saved?savedNotice(data,saved):'';
   setView({list:data,notice});
  }catch(err){
   if(signal.aborted)return;
   hold.settle();setView({page,saved,error:(saved?'Save accepted. ':'')+failure(err?.status,err)});
  }
 }
 useEffect(()=>{list();return ()=>flight.current?.abort();},[client,kind]);
 useEffect(()=>{const free=hold.claim();if(free&&!view.loading)focus.current?.focus();},[view,pending]);
 async function preview(row,back,page=1,before=null){
  flight.current?.abort();hold.start();
  const controller=new AbortController(),{signal}=controller;
  flight.current=controller;setView({loading:true});
  try{
   const data=await createDefinitionsApi(client).preview(row,page,signal);
   if(signal.aborted)return;
   hold.settle();
   if(before&&(data.sourceDigest!==before.sourceDigest||data.matchedCount!==before.matchedCount||data.eligibleCount!==before.eligibleCount)){
    setView({back,row,error:'The audience changed while you were reading. Reload the preview from the first page.'});return;
   }
   setView({back,preview:data});
  }catch(err){
   if(signal.aborted)return;
   hold.settle();
   const reset=[401,403,404,409].includes(err?.status);
   setView({page:back,back,row:reset?null:row,error:failure(err?.status,err)});
  }
 }
 async function excluded(page=1){
  flight.current?.abort();hold.start();
  const controller=new AbortController(),{signal}=controller,shown=view;
  flight.current=controller;setView({loading:true});
  try{
   const people=await createDefinitionsApi(client).excluded(shown.preview.audience,page,signal);
   if(signal.aborted)return;
   hold.settle();setView({...shown,excluded:people});
  }catch(err){
   if(signal.aborted)return;
   hold.settle();setView({back:shown.back,row:shown.preview.audience,error:failure(err?.status,err)});
  }
 }
 function close(command){
  setDialog(null);setPending(command||null);onRecovery(Boolean(command));
 }
 function refuse(status,cause){
  close(null);setView({page:1,error:failure(status,cause)});
 }
 const {list:data,preview:review,back,excluded:left}=view;
 return <section className="mk-panel mk-stack" aria-label={review?'Audience preview':title}>
  {view.loading?<p role="status">Loading {kind}…</p>:null}
  {view.error?<div role="alert" className="prod-inline-error mk-stack" tabIndex={-1} ref={focus}>
   {view.error}
   <div className="fr-actions">
    <button type="button" onClick={()=>view.row?preview(view.row,back):list(view.page,view.saved)}>Reload</button>
    {view.row?<button type="button" className="prod-secondary" onClick={()=>list(back)}>Back to audiences</button>:null}
   </div>
  </div>:null}
  {pending?<div className="fr-note mk-stack" role="alert" ref={focus} tabIndex={-1}>
   Save unconfirmed. Resume the original request before leaving Marketing.
   <div><button type="button" onClick={()=>setDialog({row:pending.row,approve:pending.approve})}>Resume save</button></div>
  </div>:null}
  {data&&!pending?<>
   {view.notice?<p role="status" className="fr-saved" ref={focus} tabIndex={-1}>{view.notice}</p>:null}
   <div className="mk-line">
    <h2 ref={view.notice?null:focus} tabIndex={-1}>{title}</h2>
    <div className="fr-actions">
     {canWrite?<button type="button" onClick={()=>setDialog({row:null})}>{audience?'New audience':'New template'}</button>:null}
     <button type="button" className="prod-secondary" onClick={()=>list(data.page)}>{audience?'Refresh audiences':'Refresh templates'}</button>
    </div>
   </div>
   <p>{audience?'Save CRM filters and preview who qualifies today. Permissions are checked again on each refresh.':
     'Review reusable plain-text messages. Each edit starts a new draft, including edits to approved templates.'}</p>
   <small>Page {data.page} · Latest revision of each {audience?'audience':'template'}</small>
   {data.rows.length?<ul className="mk-list" aria-label={title}>{data.rows.map(row=>{
    const id=row.audienceId||row.templateId;
    return <li key={id} className="mk-stack">
     <div className="mk-line">
      <h3 id={'mk-'+id}>{row.name}</h3>
      <div className="mk-labels">
       <span>Version {row.version}</span>
       {!audience?<span className={row.status==='approved'?'mk-eligible':''}>{row.status==='approved'?'Approved':'Draft'}</span>:null}
      </div>
     </div>
     {audience?<Filters row={row}/>:<Content row={row}/>}
     <small>{audience?'Audience ID':'Template ID'} <code>{id}</code></small>
     <div className="fr-actions">
      {audience?<button type="button" aria-describedby={'mk-'+id} onClick={()=>preview(row,data.page)}>Preview audience</button>:null}
      {canWrite&&!audience&&row.status==='draft'?<button type="button" aria-describedby={'mk-'+id}
       onClick={()=>setDialog({row,approve:true})}>Approve template</button>:null}
      {canWrite?<button type="button" className="prod-secondary" aria-describedby={'mk-'+id}
       onClick={()=>setDialog({row})}>{audience?'Edit audience':'Edit template'}</button>:null}
     </div>
    </li>;
   })}</ul>:<p>No {kind} on this page.</p>}
   <div className="fr-actions">
    {data.page>1?<button type="button" className="prod-secondary" onClick={()=>list(data.page-1)}>{audience?'Previous audiences':'Previous templates'}</button>:null}
    {data.hasMore?<button type="button" onClick={()=>list(data.page+1)}>{audience?'Next audiences':'Next templates'}</button>:null}
   </div>
  </>:null}
  {review?<>
   <div className="mk-line">
    <h2 ref={left?null:focus} tabIndex={-1}>Audience preview</h2>
    <div className="fr-actions">
     <button type="button" className="prod-secondary" onClick={()=>list(back)}>Back to audiences</button>
     <button type="button" onClick={()=>preview(review.audience,back)}>Refresh preview</button>
    </div>
   </div>
   <h3>{review.audience.name} · Version {review.audience.version}</h3>
   <Filters row={review.audience}/>
   <dl className="mk-counts">
    <div><dt>Matched</dt><dd>{review.matchedCount}</dd></div>
    <div><dt>Eligible</dt><dd>{review.eligibleCount}</dd></div>
    <div><dt>Excluded</dt><dd>{review.excludedCount}</dd></div>
   </dl>
   <p>Counts include each matching active CRM record once. Only active primary emails with current consent and no suppression qualify. Excluded addresses stay private.</p>
   {left?<section className="mk-stack" aria-label="Excluded people">
    <div className="mk-line"><h3 ref={focus} tabIndex={-1}>Excluded people</h3><small>Page {left.page}</small></div>
    <p>{left.reasons.map(row=>`${SKIP_REASONS[row.reason]} · ${row.count}`).join(', ')||'Nobody is excluded.'}</p>
    {left.people.length?<ul className="mk-list" aria-label="Excluded people">{left.people.map(p=><li key={p.partyId} className="mk-identity">
     <strong>{p.partyName}</strong><small>{SKIP_REASONS[p.reason]}</small></li>)}</ul>:null}
    {left.page>1||left.hasMore?<div className="fr-actions">
     {left.page>1?<button type="button" className="prod-secondary" onClick={()=>excluded(left.page-1)}>Previous excluded</button>:null}
     {left.hasMore?<button type="button" className="prod-secondary" onClick={()=>excluded(left.page+1)}>Next excluded</button>:null}
    </div>:null}
   </section>:review.excludedCount?<div><button type="button" className="prod-secondary" onClick={()=>excluded()}>Show who is excluded</button></div>:null}
   <small>Source digest <code>{review.sourceDigest}</code></small>
   <div className="mk-line"><h3>Eligible recipients</h3><small>Page {review.page}</small></div>
   {review.recipients.length?<ul className="mk-list" aria-label="Eligible recipients">{review.recipients.map(r=>
    <li key={r.partyId} className="mk-identity">
     <strong>{r.partyName}</strong><bdi>{r.email}</bdi>
     <small>CRM record ID <code>{r.partyId}</code> · Contact ID <code>{r.contactId}</code></small>
    </li>)}</ul>:<p>No eligible recipients.</p>}
   <div className="fr-actions">
    {review.page>1?<button type="button" className="prod-secondary"
     onClick={()=>preview(review.audience,back,review.page-1,review)}>Previous recipients</button>:null}
    {review.hasMore?<button type="button" onClick={()=>preview(review.audience,back,review.page+1,review)}>Next recipients</button>:null}
   </div>
  </>:null}
  {dialog?<DefinitionDialog {...{client,access,kind}} {...dialog} recovery={pending}
   onClose={close} onRefused={refuse} onSaved={saved=>{close(null);return list(1,saved);}}/>:null}
 </section>;
}
