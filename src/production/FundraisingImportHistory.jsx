import React,{useEffect,useRef,useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import {signInAgain} from '../../shared/signInAgain.js';
import {createFundraisingApi} from './fundraisingApi.js';
import {centsToDecimal} from './fundraisingMoney.js';
import {GIFT_TYPES,GIFT_KINDS,PAYMENT_METHODS,labelOf} from './fundraisingLabels.js';
import './FundraisingImportHistory.css';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';
import {zonedTime} from './workspaceTime.js';

const pageSize=10;
const uuid=s=>typeof s==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(s);
const text=s=>typeof s==='string'&&s.trim().length>0;
const cents=n=>Number.isSafeInteger(n)&&n>=0;
const positive=n=>cents(n)&&n>0;
const date=s=>typeof s==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(s)&&Number.isFinite(Date.parse(s))&&new Date(s).toISOString().slice(0,10)===s;
const check=ok=>{if(!ok)throw new Error('Inconsistent gift history.');};
const unique=values=>new Set(values).size===values.length;
const add=(totals,key,value)=>totals.set(key,(totals.get(key)??0)+value);
function accumulate(totals,d){
 const previous=totals.get(d.designationId);
 check(!previous||previous.name===d.name);
 totals.set(d.designationId,{name:d.name,amountCents:(previous?.amountCents??0)+d.amountCents});
}
function checkedAllocations(rows,total,min=1){
 check(Array.isArray(rows)&&rows.length>=min&&rows.length<=100);
 const ids=rows.map(d=>d.designationId);
 check(unique(ids)&&rows.every(d=>uuid(d.designationId)&&text(d.name)&&positive(d.amountCents)));
 check(rows.reduce((sum,d)=>sum+d.amountCents,0)===total);
 return rows;
}
function originalAllocations(row){
 if(Object.hasOwn(row,'allocations')){
  check(!Object.hasOwn(row,'designationId')&&!Object.hasOwn(row,'designationName')&&row.pledgeId===null);
  const rows=checkedAllocations(row.allocations,row.amountCents,2);
  check(rows.every((d,i)=>i===0||rows[i-1].designationId.localeCompare(d.designationId)<0));
  return rows;
 }
 return checkedAllocations([{designationId:row.designationId,name:row.designationName,amountCents:row.amountCents}],row.amountCents);
}
function sameAllocations(a,b){
 const amounts=new Map(a.map(d=>[d.designationId,d.amountCents]));
 return a.length===b.length&&b.every(d=>amounts.get(d.designationId)===d.amountCents);
}
function batch(b,currency){
 check(uuid(b.batchId)&&typeof b.createdAt==='string'&&b.createdAt.endsWith('Z')&&Number.isFinite(Date.parse(b.createdAt)));
 check(b.currency===currency&&positive(b.count)&&b.count<=100&&positive(b.totalCents));
}
function verifyPage(data,currency,filter){
 const {batches,hasMore}=data;
 check(Array.isArray(batches)&&batches.length<=pageSize&&typeof hasMore==='boolean'&&(!hasMore||batches.length===pageSize));
 check(unique(batches.map(item=>item.batchId)));
 for(const item of batches){batch(item,currency);check(!filter||item.batchId===filter);}
}
function allocations(totals,rows){
 check(Array.isArray(rows)&&rows.length===totals.size);
 for(const fund of rows){
  const expected=totals.get(fund.designationId);
  check(expected&&text(fund.name)&&positive(fund.amountCents)&&expected.amountCents===fund.amountCents&&expected.name===fund.name);
  totals.delete(fund.designationId);
 }
}
function verify(data,selected){
 batch(data,selected.currency);
 for(const key of ['batchId','createdAt','count','totalCents'])check(data[key]===selected[key]);
 const {original,current,count}=data;
 check(original.receiptCount===0&&Array.isArray(original.giftIds)&&unique(original.giftIds)&&original.giftIds.length===count);
 for(const snapshot of [original,current])check(Array.isArray(snapshot.rows)&&snapshot.rows.length===count&&Array.isArray(snapshot.pledges));
 const before=new Map(),after=new Map(),payments=new Map(),linked=new Set();
 let total=0,posted=0,postedCount=0;
 for(let i=0;i<count;i++){
  const a=original.rows[i],b=current.rows[i];
  for(const row of [a,b]){
   check(uuid(row.partyId)&&text(row.donorName)&&positive(row.amountCents)&&date(row.giftDate)&&PAYMENT_METHODS.some(m=>m.value===row.paymentMethod));
   if(row.pledgeId!==null){check(uuid(row.pledgeId));linked.add(row.pledgeId);}
  }
  check(text(a.externalRef));
  const initial=originalAllocations(a);
  check(Object.hasOwn(a,'campaignId')||Object.hasOwn(a,'campaignName')?uuid(a.campaignId)&&text(a.campaignName):true);
  total+=a.amountCents;for(const d of initial)accumulate(before,d);
  if(a.pledgeId)add(payments,a.pledgeId,a.amountCents);
  check(uuid(b.giftId)&&b.giftId===original.giftIds[i]&&typeof b.changed==='boolean'&&(b.externalRef===null||text(b.externalRef)));
  check(GIFT_TYPES.some(t=>t.value===b.giftType)&&GIFT_KINDS.some(k=>k.value===b.giftKind));
  check(b.campaignId===null?b.campaignName===null:uuid(b.campaignId)&&text(b.campaignName));
  check(['posted','voided','refunded'].includes(b.status)&&Array.isArray(b.allocations)&&Array.isArray(b.receipts));
  if(b.status==='posted'){posted+=b.amountCents;postedCount++;}
  const actual=checkedAllocations(b.allocations,b.amountCents);
  for(const d of actual)if(b.status==='posted')accumulate(after,d);
  if(!b.changed){
   check(b.giftType==='cash'&&b.giftKind===(a.pledgeId?'pledge_payment':'one_time')&&b.campaignId===(a.campaignId??null));
   check(b.status==='posted'&&sameAllocations(initial,actual));
   for(const key of ['partyId','externalRef','amountCents','giftDate','paymentMethod','pledgeId'])check(a[key]===b[key]);
  }
  for(const receipt of b.receipts){
   check(uuid(receipt.receiptId)&&['annual','individual'].includes(receipt.kind)&&['prepared','issued','voided'].includes(receipt.status));
   check((receipt.issueDate===null||date(receipt.issueDate))&&(receipt.receiptNumber===null||text(receipt.receiptNumber)));
  }
 }
 check(positive(total)&&total===data.totalCents&&cents(posted)&&posted===current.postedCents&&postedCount===current.postedCount);
 allocations(before,original.designations);allocations(after,current.designations);
 for(const p of original.pledges){
  check(text(p.name)&&positive(p.beforeCents)&&cents(p.afterCents)&&p.beforeCents-p.afterCents===payments.get(p.pledgeId));
  payments.delete(p.pledgeId);
 }
 for(const p of current.pledges)check(text(p.name)&&cents(p.outstandingCents)&&linked.delete(p.pledgeId));
 check(!linked.size&&!payments.size);
}

function Comparison({data,access}){
 const {terms}=useWording(),giftWord=terms.gift.singular,gifts=lower(terms.gift.plural);
 const {original,current,currency}=data;
 const money=n=>currency+' '+centsToDecimal(n);
 function facts(row,initial){
  return <div>
   <strong>{initial?'Original':'Current'} · {money(row.amountCents)}</strong>
   <p>{row.externalRef??'No reference'} · {row.giftDate} · {labelOf(PAYMENT_METHODS,row.paymentMethod)} · {initial?'posted':row.status}</p>
   <p>{labelOf(GIFT_TYPES,initial?'cash':row.giftType)} · {labelOf(GIFT_KINDS,initial?(row.pledgeId?'pledge_payment':'one_time'):row.giftKind)}</p>
   {row.campaignId?<p>Campaign {row.campaignName} · <code>{row.campaignId}</code></p>:<p>No campaign</p>}
   <p>{row.donorName} · <code>{row.partyId}</code></p>
   {initial&&!row.allocations?<p>{row.designationName} · <code>{row.designationId}</code></p>:
    <ul className="history-allocation-list" aria-label={initial?'Original allocations':'Current allocations'}>{row.allocations.map(d=>
     <li key={d.designationId}><div><strong>{d.name}</strong><code>{d.designationId}</code></div><span>{money(d.amountCents)}</span></li>)}</ul>}
   <p>{row.pledgeId?'Pledge '+row.pledgeId:'No pledge'}</p>
  </div>;
 }
 function totals(title,rows){
  return <div><strong>{title}</strong>
   {rows.length?rows.map(d=><p key={d.designationId}>{d.name} · {money(d.amountCents)} <code>{d.designationId}</code></p>):<p>No posted allocations.</p>}
  </div>;
 }
 return <>
  <p>Batch <code>{data.batchId}</code> · {zonedTime(data.createdAt,access.timeZone,access.locale)}</p>
  <div className="history-pair">
   <div>Original · {data.count} {gifts} · <strong data-history-total="original">{money(data.totalCents)}</strong></div>
   <div>Still posted · {current.postedCount} {gifts} · <strong data-history-total="current">{money(current.postedCents)}</strong></div>
  </div>
  <p>Current totals exclude refunded and voided {gifts}. Refresh to check for changes.</p>
  <h4>Designation totals</h4>
  <div className="history-pair">{totals('Original',original.designations)}{totals('Current',current.designations)}</div>
  {current.pledges.length?<><h4>Outstanding pledges</h4><p>Current balances include all {gifts} linked to each pledge.</p>
   {current.pledges.map(p=>{
    const then=original.pledges.find(item=>item.pledgeId===p.pledgeId);
    return <div key={p.pledgeId} data-history-pledge={p.pledgeId}>
     <strong>{p.name}</strong> · <code>{p.pledgeId}</code>
     <p>{then?'At posting '+money(then.beforeCents)+' to '+money(then.afterCents):'Added after posting'} · Current <strong data-history-total="outstanding">{money(p.outstandingCents)}</strong></p>
    </div>;
   })}</>:null}
  <h4>{giftWord} records</h4>
  <p>No tax receipts were issued by the import. The receipt history below is separate from {lower(giftWord)} changes.</p>
  {current.rows.map((row,i)=><div className="history-item" key={row.giftId} data-history-gift={row.giftId}>
   <strong>{giftWord} {row.changed?'changed':'unchanged'}</strong> · <code>{row.giftId}</code>
   <div className="history-pair">{facts(original.rows[i],true)}{facts(row,false)}</div>
   {row.receipts.length?row.receipts.map(r=><p key={r.receiptId}>{r.kind==='annual'?'Annual':'Individual'} receipt · {r.status} · {r.receiptNumber??'No number'} · {r.issueDate??'No issue date'} · <code>{r.receiptId}</code></p>)
    :<p>No linked receipts.</p>}
  </div>)}
 </>;
}

export default function FundraisingImportHistory({client,access,currency}){
 const [open,setOpen]=useState(false),[query,setQuery]=useState(''),[view,setView]=useState(null);
 const flight=useRef(null),focus=useRef(null);
 const hold=useLoadFocus();
 const {terms}=useWording();
 useEffect(()=>()=>flight.current?.abort(),[client,currency]);
 useEffect(()=>{const free=hold.claim();if(free&&view&&!view.loading&&!view.editing)focus.current?.focus();},[view]);
 if(!access?.canAdmin||client.synthetic)return null;
 const api=createFundraisingApi(client);
 async function load(filter='',offset=0,selected=null){
  flight.current?.abort();hold.start();
  const controller=new AbortController(),{signal}=controller;
  flight.current=controller;
  const next={filter,offset,selected,client};
  setView({...next,loading:true});
  try{
   const data=selected?await api.getGiftImport(selected.batchId,{signal}):
    await api.listGiftImports({limit:pageSize,offset,batchId:filter},{signal});
   if(signal.aborted)return;
   if(selected)verify(data,selected);else verifyPage(data,currency,filter);
   hold.settle();
   setView({...next,data});
  }catch(e){
   if(signal.aborted)return;
   const error=signInAgain(e)||([401,403].includes(e.status)?'Sign in again with owner or administrator access.':e.status===404?'Batch unavailable.':'Could not verify the batch records. Try again.');
   hold.settle();setView({...next,error});
  }
 }
 function toggle(){
  if(open){flight.current?.abort();setView(null);setQuery('');setOpen(false);return;}
  setOpen(true);return load();
 }
 function editQuery(event){
  flight.current?.abort();
  setQuery(event.target.value);
  setView({client,editing:true});
 }
 function search(event){
  event.preventDefault();
  const key=query.trim().toLowerCase();
  if(!uuid(key)){flight.current?.abort();setView({client,error:'Enter a complete batch ID.',invalid:true});return;}
  return load(key);
 }
 const state=view?.client===client?view:null;
 const {filter,offset,selected,data,loading,error,invalid}=state??{};
 return <div className="import-history">
  <button type="button" className="prod-secondary" aria-expanded={open} onClick={toggle}>Review earlier batches</button>
  {open&&state?<section aria-label="Import history">
   {selected?<button type="button" className="prod-secondary" onClick={()=>load(filter,offset)}>Back to batches</button>:
    <form className="fr-actions" onSubmit={search}>
     <label className="fr-field">Batch ID<input type="search" required value={query} onChange={editQuery}/></label>
     <button type="submit">Find batch</button>
     <button type="button" className="prod-secondary" onClick={()=>{setQuery('');return load();}}>Show recent batches</button>
    </form>}
   {state.editing?null:loading?<p role="status">Loading batch records…</p>:error?<div ref={focus} tabIndex={-1} className="fr-inline-error" role="alert">
    {error}{!invalid?<button type="button" onClick={()=>load(filter,offset,selected)}>Retry lookup</button>:null}
   </div>:selected?<section aria-label="Batch reconciliation">
    <h3 ref={focus} tabIndex={-1}>Batch reconciliation</h3>
    <button type="button" onClick={()=>load(filter,offset,selected)}>Refresh comparison</button>
    <Comparison data={data} access={access}/>
   </section>:<>
    <h3 ref={focus} tabIndex={-1}>{filter?'Batch search results':'Recent batches'}</h3>
    {!data.batches.length?<p role="status">No matching batches.</p>:null}
    {data.batches.map(b=><div className="history-item" key={b.batchId}>
     <p>{zonedTime(b.createdAt,access.timeZone,access.locale)} · {b.count} {lower(terms.gift.plural)} · {b.currency+' '+centsToDecimal(b.totalCents)}</p>
     <button type="button" className="prod-secondary" onClick={()=>load(filter,offset,b)}>{'Reconcile '+b.batchId}</button>
    </div>)}
    {offset?<button type="button" onClick={()=>load(filter,offset-pageSize)}>Previous batches</button>:null}
    {data.hasMore&&offset<100000?<button type="button" onClick={()=>load(filter,offset+pageSize)}>Next batches</button>:null}
    {data.hasMore&&offset>=100000?<p>Use the batch ID to find older records.</p>:null}
   </>}
  </section>:null}
 </div>;
}
