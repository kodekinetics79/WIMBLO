import React,{useEffect,useRef,useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import {signInAgain,unconfirmedSignIn} from '../../shared/signInAgain.js';
import {createPortal} from 'react-dom';
import {formatSalesAmount,isSalesCurrency,salesScaleFields} from '../../shared/salesMoney.js';
import './QuoteDrafts.css';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';
import {zonedTime} from './workspaceTime.js';

// Keep the modal outside the scrolling board and its clipping and stacking contexts.
const renderDialog=node=>typeof document==='undefined'?node:createPortal(node,document.body);
const uuid=value=>typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const positive=n=>Number.isSafeInteger(n)&&n>0;
const cents=n=>Number.isSafeInteger(n)&&n>=0;
const quantity=n=>positive(n)&&n<=10000;
const validItem=row=>row&&uuid(row.productId)&&typeof row.sku==='string'&&/^[A-Z0-9][A-Z0-9._-]{0,63}$/.test(row.sku)&&
 typeof row.name==='string'&&row.name.trim()&&row.name.length<=160&&['product','service'].includes(row.kind)&&cents(row.unitPriceCents);
const validLines=lines=>Array.isArray(lines)&&lines.length>=1&&lines.length<=25&&
 lines.every(row=>validItem(row)&&positive(row.productVersion)&&quantity(row.quantity)&&
  cents(row.lineTotalCents)&&row.lineTotalCents===row.unitPriceCents*row.quantity)&&
 new Set(lines.map(row=>row.productId)).size===lines.length;
const sum=lines=>lines.reduce((total,row)=>total+row.lineTotalCents,0);
const validDraft=(row,opportunity)=>row&&row.opportunityId===opportunity.opportunityId&&row.currency===opportunity.currency&&
 isSalesCurrency(row.currency,row.currencyScale)&&
 uuid(row.requestId)&&positive(row.version)&&positive(row.opportunityVersion)&&positive(row.ownerVersion)&&
 typeof row.createdAt==='string'&&Number.isFinite(Date.parse(row.createdAt))&&validLines(row.lines)&&
 cents(row.totalCents)&&sum(row.lines)===row.totalCents;
function validHistory(result,opportunity,before){
 const rows=result?.drafts;
 return Array.isArray(rows)&&rows.length<=10&&typeof result.hasMore==='boolean'&&(!result.hasMore||rows.length>0)&&
  rows.every((row,i)=>validDraft(row,opportunity)&&(!before||row.version<before)&&(!i||rows[i-1].version>row.version));
}
const facts=['productId','productVersion','quantity','sku','kind','name','unitPriceCents','lineTotalCents'];
function receipt(saved,request,opportunity){
 const {body,lines}=request;
 return validDraft(saved,opportunity)&&saved.requestId===body.requestId&&saved.version===body.expectedVersion+1&&
  saved.opportunityVersion===body.expectedOpportunityVersion&&saved.ownerVersion===body.expectedOwnerVersion&&
  saved.lines.length===lines.length&&saved.lines.every((line,i)=>facts.every(key=>line[key]===lines[i][key]));
}
const selected=(product,count='1')=>({productId:product.productId,productVersion:product.version,sku:product.sku,
 name:product.name,kind:product.kind,unitPriceCents:product.unitPriceCents,quantity:count});
function calculate(rows){
 const lines=rows.map(row=>{
  const count=/^\d{1,5}$/.test(row.quantity)?Number(row.quantity):NaN;
  return {...row,quantity:count,lineTotalCents:row.unitPriceCents*count};
 });
 if(!rows.length)return {error:'Choose at least one catalog item.'};
 if(lines.some(row=>!quantity(row.quantity)))return {error:'Enter a whole quantity from 1 to 10,000 for each item.'};
 if(!validLines(lines)||!cents(sum(lines)))return {error:'The total is too large. Reduce the quantities or remove an item.'};
 return {lines,total:sum(lines)};
}

export default function QuoteDrafts({client,opportunity,readOnly=false,setPendingQuoteCount,timeZone,locale}){
 const {terms}=useWording(),one=lower(terms.opportunity.singular);
 const {opportunityId,version,ownerVersion=1,currency,status}=opportunity;
 const enabled=Boolean(client&&!client.synthetic&&uuid(opportunityId));
 const supported=isSalesCurrency(currency,opportunity.currencyScale);
 const writable=enabled&&supported&&!readOnly&&status==='open'&&positive(version)&&positive(ownerVersion);
 const path='/crm/opportunities/'+opportunityId+'/quote-drafts';
 const money=value=>supported?currency+' '+formatSalesAmount(value,currency):'Price hidden';
 const [open,setOpen]=useState(false),[history,setHistory]=useState(null),[editing,setEditing]=useState(null);
 const [query,setQuery]=useState(''),[catalog,setCatalog]=useState(null);
 const [error,setError]=useState(''),[notice,setNotice]=useState(''),[busy,setBusy]=useState('');
 const [stale,setStale]=useState(false),[retry,setRetry]=useState(null);
 const dialog=useRef(null),trigger=useRef(null),search=useRef(null),feedback=useRef(null);
 const active=useRef(null),pending=useRef(null),session=useRef(null),live=useRef(false);
 const hold=useLoadFocus();
 const rows=writable?editing:null,locked=Boolean(busy||retry||stale);
 // Owner edits can invalidate a saved request or refresh the whole board.
 // Keep each mounted retry protected until it resolves or the card unmounts.
 useEffect(()=>{
  if(!retry||!setPendingQuoteCount)return;
  setPendingQuoteCount(count=>count+1);
  return ()=>setPendingQuoteCount(count=>count-1);
 },[retry,setPendingQuoteCount]);
 const latest=history?.drafts[0];
 const totals=rows?calculate(rows):null;
 function edit(value){session.current=value;setEditing(value);}
 function clearEditor(){edit(null);setQuery('');setCatalog(null);setStale(false);setError('');}
 useEffect(()=>{
  live.current=true;
  setOpen(false);setHistory(null);setBusy('');setRetry(null);setNotice('');clearEditor();
  return ()=>{live.current=false;active.current?.abort();active.current=null;pending.current=null;session.current=null;};
 },[client,opportunityId,version,ownerVersion,status,currency,opportunity.currencyScale,writable]);
 useEffect(()=>{
  if(!open)return;
  const node=dialog.current;
  node?.showModal();
  // The dialog takes focus as it opens; a load still running compares with that.
  if(active.current)hold.start();
  return ()=>{node?.close();trigger.current?.focus();};
 },[open]);
 useEffect(()=>{const free=hold.claim();if(free&&open&&(error||notice))feedback.current?.focus();},[open,error,notice]);
 useEffect(()=>{if(rows)search.current?.focus();},[Boolean(rows)]);
 function start(kind){
  if(!live.current||active.current)return null;
  const controller=new AbortController();
  active.current=controller;setBusy(kind);setError('');setNotice('');
  return controller;
 }
 function finish(controller){if(active.current===controller){active.current=null;setBusy('');}}
 function close(event){
  event?.preventDefault();
  if(busy==='save')return;
  active.current?.abort();active.current=null;setBusy('');setOpen(false);
  // Preserve the exact request and locked lines while this opportunity stays mounted.
  if(!pending.current){setHistory(null);clearEditor();}
 }
 async function load(trail=[]){
  if(!enabled||pending.current)return;
  const controller=start('history');if(!controller)return;
  hold.start();clearEditor();setOpen(true);setHistory(null);
  const before=trail.at(-1);
  try{
   const result=await client.request(path+(before?'?beforeVersion='+before:''),{signal:controller.signal});
   if(controller.signal.aborted)return;
   if(!validHistory(result,opportunity,before))throw new Error('Invalid draft history');
   setHistory({...result,trail});
  }catch(e){
   if(controller.signal.aborted)return;
   hold.settle();setError(signInAgain(e)||(e?.status===403?'Quote drafts are unavailable with your current access.':'Could not verify the draft history. Reload drafts to try again.'));
  }finally{finish(controller);}
 }
 function begin(){
  if(!writable||locked||session.current||!history||history.trail.length)return;
  clearEditor();setNotice('');
  edit((latest?.lines??[]).map(row=>({...row,quantity:String(row.quantity)})));
 }
 const canChange=()=>writable&&rows&&rows===session.current&&!active.current&&!pending.current&&!stale;
 async function findItems(offset=0,q=query.trim()){
  if(!canChange())return;
  const controller=start('search');if(!controller)return;
  setCatalog(null);setQuery(q);
  try{
   const result=await client.request('/crm/products?status=active&limit=20&offset='+offset+(q?'&q='+encodeURIComponent(q):''),{signal:controller.signal});
   if(controller.signal.aborted)return;
   const items=result?.products;
   if(!Array.isArray(items)||items.length>20||typeof result.hasMore!=='boolean'||items.some(p=>!validItem(p)||!positive(p.version))||
    new Set(items.map(p=>p.productId)).size!==items.length)throw new Error('Invalid catalog');
   setCatalog({items:items.filter(p=>p.status==='active'&&p.currency===currency&&isSalesCurrency(p.currency,p.currencyScale)),more:result.hasMore,offset,q});
  }catch{if(!controller.signal.aborted)setError('Could not load the catalog. Search again to retry.');}
  finally{finish(controller);}
 }
 function add(product){
  if(!canChange()||!catalog?.items.includes(product))return;
  const existing=rows.find(row=>row.productId===product.productId);
  if(existing){
   if(existing.productVersion!==product.version)edit(rows.map(row=>row===existing?selected(product,row.quantity):row));
  }else if(rows.length<25)edit([...rows,selected(product)]);
 }
 async function save(event,replay=null){
  event?.preventDefault();
  if(!live.current||!writable||!rows||session.current!==rows||active.current||pending.current!==replay||stale||totals.error)return;
  // Line prices and totals are for local review only. The server resolves each selected version.
  const request=replay??{lines:totals.lines,body:{requestId:crypto.randomUUID(),expectedVersion:latest?.version??0,
   expectedOpportunityVersion:version,expectedOwnerVersion:ownerVersion,...salesScaleFields(currency),
   lines:totals.lines.map(({productId,productVersion,quantity})=>({productId,productVersion,quantity}))}};
  const controller=start('save');if(!controller)return;
  try{
   const result=await client.request(path,{method:'POST',body:request.body,signal:controller.signal});
   if(controller.signal.aborted)return;
   const saved=result?.draft;
   if(!receipt(saved,request,opportunity))throw new Error('Unverified draft');
   pending.current=null;setRetry(null);clearEditor();
   const drafts=[saved,...history.drafts];
   setHistory({drafts:drafts.slice(0,10),hasMore:history.hasMore||drafts.length>10,trail:[]});
   setNotice('Draft '+saved.version+' saved for internal review.');
  }catch(e){
   if(controller.signal.aborted)return;
   if(e?.status===409){
    pending.current=null;setRetry(null);setStale(true);
    setError(`The ${one}, catalog or draft changed. Reload drafts and check current catalog prices. If the ${one} changed, close this dialog and refresh the pipeline.`);
   }else if(replay||!e?.status||e.status===408||e.status>=500||e.code==='UNREADABLE_RESPONSE'){
    pending.current=request;setRetry(request);
    setError(unconfirmedSignIn(e)||(e?.status===401||e?.status===403?
     'The save is still unconfirmed. Check your access before retrying. You can close this dialog and reopen Quote drafts on this page.':
     'Could not confirm this save. Retry the same request or close this dialog and reopen Quote drafts on this page.'));
   }else setError(signInAgain(e)||(e.status===401||e.status===403?'Check your access before saving a draft.':'Could not save the draft. Review the items and quantities.'));
  }finally{finish(controller);}
 }
 if(!enabled)return null;
 const id='quote-'+opportunityId;
 return <>
  <button type="button" ref={trigger} aria-haspopup="dialog" aria-describedby={!open&&retry?id+'-retry':undefined} onClick={()=>pending.current?setOpen(true):load()}>Quote drafts</button>
  {!open&&retry?<p role="status" id={id+'-retry'}>Save unconfirmed. Reopen Quote drafts to retry before switching pipelines, refreshing or moving this {one}.</p>:null}
  {open?renderDialog(<dialog className="quote-drafts" ref={dialog} aria-labelledby={id} aria-describedby={id+'-help'} onCancel={close}>
   <div className="quote-layout">
    <header><h2 id={id}>Quote drafts · {opportunity.name}</h2>
     <button type="button" className="quote-secondary" disabled={busy==='save'} onClick={close}>Close drafts</button>
    </header>
    <p id={id+'-help'}>Internal estimates only. Saving a draft does not send a quote, accept an order or change the {one} value.</p>
    {!supported?<p role="status">{currency} requires review. Check the original currency and amount before quoting.</p>:null}
    {error?<div role="alert" tabIndex={-1} ref={feedback} className="prod-inline-error">
     <p>{error}</p>
     {retry&&writable?<button type="button" disabled={Boolean(busy)} onClick={()=>save(null,retry)}>Retry save</button>:null}
     {stale||!history?<button type="button" disabled={Boolean(busy)} onClick={()=>load()}>Reload drafts</button>:null}
    </div>:null}
    {notice?<p role="status" tabIndex={-1} className="prod-notice" ref={feedback}>{notice}</p>:null}
    {busy?<p role="status">{busy==='save'?'Saving draft…':busy==='search'?'Searching catalog…':'Loading drafts…'}</p>:null}
    {history&&!rows?<div className="quote-actions">
     {writable&&!history.trail.length?<button type="button" onClick={begin}>{latest?'Revise latest draft':'Create draft'}</button>:null}
     {history.trail.length?<button type="button" className="quote-secondary" onClick={()=>load(history.trail.slice(0,-1))}>Newer drafts</button>:null}
     {history.hasMore?<button type="button" className="quote-secondary" onClick={()=>load([...history.trail,history.drafts.at(-1).version])}>Older drafts</button>:null}
    </div>:null}
    {rows?<>
     <h3>Draft {(latest?.version??0)+1} · {currency}</h3>
     {latest?<p>This revision starts with the latest saved items. Search for a SKU to review its current price or replace an outdated item.</p>:null}
     <form className="quote-search" aria-label="Find products and services" onSubmit={event=>{event.preventDefault();return findItems();}}>
      <label>Product name or SKU<input type="search" name="quoteProductSearch" ref={search} maxLength={160} disabled={locked} value={query}
       onChange={event=>{if(canChange()){setQuery(event.target.value);setCatalog(null);}}}/></label>
      <button type="submit" disabled={locked}>Search catalog</button>
     </form>
     {catalog?<>
      {!catalog.items.length?<p role="status">No active {currency} items on this page.</p>:null}
      <ul className="quote-lines" aria-label="Matching catalog items">{catalog.items.map(p=>{
       const chosen=rows.find(row=>row.productId===p.productId),same=chosen?.productVersion===p.version;
       return <li key={p.productId} data-quote-product-id={p.productId}>
        <div id={id+'-match-'+p.productId}><strong>{p.name}</strong><p>{p.sku} · version {p.version} · {money(p.unitPriceCents)}</p></div>
        <button type="button" className="quote-secondary" aria-describedby={id+'-match-'+p.productId} disabled={locked||same||(!chosen&&rows.length>=25)}
         onClick={()=>add(p)}>{same?'Added':chosen?'Use current version':'Add item'}</button>
       </li>;
      })}</ul>
      {catalog.offset||catalog.more?<div className="quote-actions">
       <button type="button" className="quote-secondary" disabled={locked||!catalog.offset} onClick={()=>findItems(catalog.offset-20,catalog.q)}>Previous items</button>
       <button type="button" className="quote-secondary" disabled={locked||!catalog.more} onClick={()=>findItems(catalog.offset+20,catalog.q)}>Next items</button>
      </div>:null}
     </>:null}
     <form className="quote-editor" aria-label="Review quote draft" onSubmit={event=>save(event)}>
      <h3>Selected items · {rows.length} of 25</h3>
      <ul className="quote-lines">{rows.map((row,index)=><li key={row.productId}>
       <div id={id+'-item-'+row.productId}><strong>{row.name}</strong><p>{row.sku} · version {row.productVersion} · {money(row.unitPriceCents)} each</p></div>
       <label>Quantity<input type="number" inputMode="numeric" name="quoteQuantity" min="1" max="10000" step="1" required value={row.quantity} disabled={locked}
        aria-describedby={id+'-item-'+row.productId} onChange={e=>{if(canChange())edit(rows.map(value=>value===row?{...row,quantity:e.target.value}:value));}}/></label>
       {totals.lines?<strong>{money(totals.lines[index].lineTotalCents)}</strong>:null}
       <button type="button" className="quote-secondary" disabled={locked} aria-describedby={id+'-item-'+row.productId}
        onClick={()=>{if(canChange())edit(rows.filter(value=>value!==row));}}>Remove</button>
      </li>)}</ul>
      <p role="status">{totals.error||<strong>Draft total · {money(totals.total)}</strong>}</p>
      <div className="quote-actions"><button type="submit" disabled={locked||Boolean(totals.error)}>Save draft</button>
       <button type="button" disabled={locked} className="quote-secondary" onClick={()=>{if(canChange())clearEditor();}}>Cancel</button>
      </div>
     </form>
    </>:history?.drafts.length===0?<p>No quote drafts yet.</p>:null}
    {history?.drafts.map((draft,index)=><details key={draft.version} open={!rows&&index===0}>
     <summary>Draft {draft.version} · {money(draft.totalCents)}</summary>
     <p><time dateTime={draft.createdAt}>{zonedTime(draft.createdAt,timeZone,locale)}</time> · {terms.opportunity.singular} version {draft.opportunityVersion} · Owner version {draft.ownerVersion}</p>
     <ul className="quote-lines">{draft.lines.map(row=><li key={row.productId}><div>
      <strong>{row.name}</strong><p>{row.sku} · {row.kind} · version {row.productVersion}</p>
      <p>{row.quantity} × {money(row.unitPriceCents)}</p></div><strong>{money(row.lineTotalCents)}</strong>
     </li>)}</ul>
    </details>)}
   </div>
  </dialog>):null}
 </>;
}
