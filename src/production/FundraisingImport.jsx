import React,{useEffect,useMemo,useRef,useState} from 'react';
import FundraisingReceiptCheck from './FundraisingReceiptCheck.jsx';
import FundraisingImportHistory from './FundraisingImportHistory.jsx';
import FundraisingDonorPicker from './FundraisingDonorPicker.jsx';
import {readPeopleCsv} from '../../shared/peopleCsvMapping.js';
import {createFundraisingApi} from './fundraisingApi.js';
import {centsToDecimal} from './fundraisingMoney.js';
import './FundraisingImport.css';

const header='external_ref,party_id,gift_date,amount_cents,currency,payment_method,designation_id,pledge_id,receipt_status';
const id=value=>typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
const name=value=>typeof value==='string'&&value.trim().length>0;
const positive=value=>Number.isSafeInteger(value)&&value>0;
const check=condition=>{if(!condition)throw new Error('Import mismatch');};
const add=(map,key,value)=>map.set(key,(map.get(key)??0)+value);

// Run only after server refusal. The server remains authoritative for every review and commit.
function mismatch({source,expectedCount,expectedCents}){
 let matrix;
 try{({matrix}=readPeopleCsv(source));}catch{return 'Check the CSV header, encoding and quotation marks.';}
 const [columns,...rows]=matrix;
 if(columns.length!==9||columns.join(',')!==header)return 'The CSV header differs from the template. Use the exact names and order.';
 if(rows.length!==expectedCount)return 'The CSV contains '+rows.length+' gift rows. You expected '+expectedCount+'. Check both records.';
 let cents=0;
 for(const [index,row] of rows.entries()){
  if(row.length!==9)return 'Check the number of columns on row '+(index+2)+'.';
  if(!/^[1-9]\d{0,12}$/.test(row[3])||Number(row[3])>1000000000000)return 'Check the amount in whole cents on row '+(index+2)+'.';
  cents+=Number(row[3]);
 }
 if(cents!==expectedCents)return 'The CSV totals '+cents+' cents. You expected '+expectedCents+'. Reconcile the difference with your original records.';
}

function verify(result,input,currency,review){
 check(result?.count===input.expectedCount&&result.totalCents===input.expectedCents&&result.currency===currency&&result.receiptCount===0);
 check(typeof result.committed==='boolean'&&typeof result.reviewToken==='string'&&/^[a-f0-9]{64}$/.test(result.reviewToken));
 check(Array.isArray(result.rows)&&result.rows.length===input.expectedCount&&Array.isArray(result.designations)&&Array.isArray(result.pledges));
 const {matrix:[columns,...lines]}=readPeopleCsv(input.source);
 check(columns.length===9&&columns.join(',')===header&&lines.length===result.count);
 const refs=new Set(),funds=new Map(),pledges=new Map();
 let total=0;
 result.rows.forEach((row,i)=>{
  const [ref,party,date,amount,code,method,designation,pledge,receipt,...extra]=lines[i];
  check(!extra.length&&receipt==='none'&&code===currency&&ref===row.externalRef&&/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(ref)&&!refs.has(ref));
  check(id(row.partyId)&&row.partyId===party&&name(row.donorName)&&id(row.designationId)&&row.designationId===designation&&name(row.designationName));
  check(row.giftDate===date&&/^\d{4}-\d{2}-\d{2}$/.test(date)&&row.paymentMethod===method&&['cash','check','credit_card','ach'].includes(method));
  check(/^\d+$/.test(amount)&&positive(row.amountCents)&&row.amountCents===Number(amount));
  check(pledge?id(row.pledgeId)&&row.pledgeId===pledge:row.pledgeId===null);
  refs.add(ref);total+=row.amountCents;
  add(funds,row.designationId,row.amountCents);
  if(pledge)add(pledges,row.pledgeId,row.amountCents);
 });
 check(total===result.totalCents&&funds.size===result.designations.length&&pledges.size===result.pledges.length);
 for(const fund of result.designations){
  check(funds.has(fund.designationId)&&fund.amountCents===funds.get(fund.designationId));
  check(result.rows.every(row=>row.designationId!==fund.designationId||row.designationName===fund.name));
  funds.delete(fund.designationId);
 }
 for(const pledge of result.pledges){
  check(name(pledge.name)&&positive(pledge.beforeCents)&&Number.isSafeInteger(pledge.afterCents)&&pledge.afterCents>=0);
  check(pledge.beforeCents-pledge.afterCents===pledges.get(pledge.pledgeId));pledges.delete(pledge.pledgeId);
 }
 if(review){
  check(result.committed&&result.reviewToken===review.reviewToken);
  for(const key of ['rows','designations','pledges']){
   check(result[key].every((row,i)=>Object.entries(review[key][i]).every(([field,value])=>row[field]===value)));
  }
 }
 if(result.committed){
  check(id(result.batchId)&&typeof result.replayed==='boolean'&&(review||result.replayed));
  check(Array.isArray(result.giftIds)&&result.giftIds.length===result.count&&result.giftIds.every(id)&&new Set(result.giftIds).size===result.count);
 }else check(!result.replayed&&!result.batchId&&!result.giftIds);
 return result;
}

function Summary({result}){
 const money=value=>result.currency+' '+centsToDecimal(value);
 return <>
  <p><strong>{result.count} {result.count===1?'gift':'gifts'} · {money(result.totalCents)}</strong> · 0 tax receipts</p>
  <h3>Designation totals</h3>
  <ul>{result.designations.map(d=><li key={d.designationId}>{d.name} · {money(d.amountCents)}</li>)}</ul>
  {result.pledges.length?<><h3>Outstanding pledge balances</h3>
   <ul>{result.pledges.map(p=><li key={p.pledgeId}>{p.name} · {money(p.beforeCents)} to {money(p.afterCents)} <code>{p.pledgeId}</code></li>)}</ul>
  </>:<p>No linked pledges.</p>}
  <h3>Gift details</h3>
  <ol>{result.rows.map((row,i)=><li key={row.externalRef}>
   <strong>{row.externalRef} · {money(row.amountCents)}</strong> · {row.giftDate} · {row.paymentMethod.replace('_',' ')}
   <div>{row.donorName} · {row.designationName}</div>
   <div>Donor ID <code>{row.partyId}</code></div>
   <div>Designation ID <code>{row.designationId}</code></div>
   {row.pledgeId?<div>Pledge ID <code>{row.pledgeId}</code></div>:null}
   {result.committed?<div>Gift ID <code>{result.giftIds[i]}</code></div>:null}
  </li>)}</ol>
 </>;
}

function RecordId({label,value}){
 return <label className="fr-field">{label}<input readOnly value={value} aria-label={label} onFocus={e=>e.target.select()} onClick={e=>e.target.select()}/></label>;
}

function PledgeIds({client,currency,partyId,funds}){
 const [page,setPage]=useState(null),[offset,setOffset]=useState(0),[attempt,setAttempt]=useState(0);
 useEffect(()=>{
  const controller=new AbortController(),{signal}=controller;
  setPage(null);
  createFundraisingApi(client).listPledges({partyId,status:'active',limit:25,offset},{signal}).then(rows=>{
   if(signal.aborted)return;
   if(!Array.isArray(rows)||rows.some(p=>p.partyId!==partyId||p.status!=='active'||!id(p.pledgeId)||!name(p.name)))throw new Error('Unexpected pledge.');
   setPage({rows,offset});
  }).catch(()=>{if(!signal.aborted)setPage({error:true,offset});});
  return ()=>controller.abort();
 },[client,partyId,offset,attempt]);
 if(page?.offset!==offset)return <p role="status">Loading pledges…</p>;
 if(page.error)return <p role="alert">Could not load pledges. <button type="button" onClick={()=>setAttempt(n=>n+1)}>Retry pledges</button></p>;
 const items=page.rows.filter(p=>p.currency===currency&&positive(p.balanceCents)&&(!p.designationId||funds.some(d=>d.designationId===p.designationId)));
 return <>
  {items.length?items.map(p=><div key={p.pledgeId}>
   <RecordId label={'Pledge ID for '+p.name} value={p.pledgeId}/>
   <small>{currency+' '+centsToDecimal(p.balanceCents)} outstanding · {funds.find(d=>d.designationId===p.designationId)?.name??'Any active designation'}</small>
  </div>):<p role="status">No matching outstanding pledges on this page.</p>}
  {offset>0?<button type="button" className="prod-secondary" onClick={()=>setOffset(offset-25)}>Previous pledges</button>:null}
  {page.rows.length===25?<button type="button" className="prod-secondary" onClick={()=>setOffset(offset+25)}>Next pledges</button>:null}
 </>;
}

function FindIds({client,currency,reference,referenceStatus,reloadReference}){
 const [donor,setDonor]=useState(null);
 const activeClient=useMemo(()=>({request:async(path,options)=>{
  const {parties}=await client.request(path,options);
  return {parties:parties.filter(p=>p.status==='active'&&!p.importRetiredAt&&id(p.partyId)&&name(p.displayName))};
 }}),[client]);
 const funds=(reference?.designations??[]).filter(d=>d.status==='active'&&id(d.designationId)&&name(d.name));
 return <section className="fr-allocations" aria-label="Record IDs">
  <p>Select an ID to copy it into your CSV. Check the donor name and the designation before posting.</p>
  <FundraisingDonorPicker client={activeClient} inputId="gift-import-donor" label="Search donors" required={false} value={donor} onChange={setDonor}/>
  {donor?<RecordId label="Donor ID" value={donor.partyId}/>:null}
  {referenceStatus==='loading'?<p role="status">Loading designations…</p>:referenceStatus==='error'?
   <p role="alert">Could not load designations. <button type="button" onClick={reloadReference}>Retry designations</button></p>:<>
    {donor?<><h3>Optional pledge</h3><PledgeIds key={donor.partyId} partyId={donor.partyId} client={client} currency={currency} funds={funds}/></>:null}
    <h3>Active designations</h3>
    {funds.length?funds.map(d=><RecordId key={d.designationId} label={'Designation ID for '+d.name} value={d.designationId}/>):<p>No active designations. Add one in Designations.</p>}
   </>}
 </section>;
}

export default function FundraisingImport({client,access,currency,reference,referenceStatus,reloadReference}){
 const [finding,setFinding]=useState(false);
 const [file,setFile]=useState(null),[count,setCount]=useState(''),[total,setTotal]=useState('');
 const [review,setReview]=useState(null),[approved,setApproved]=useState(false),[pending,setPending]=useState(false);
 const [busy,setBusy]=useState(''),[error,setError]=useState(''),[saved,setSaved]=useState(null);
 const flight=useRef(null),feedback=useRef(null),heading=useRef(null),current=useRef(null),approval=useRef(false);
 useEffect(()=>()=>{flight.current?.abort();current.current=null;approval.current=false;},[client,currency]);
 useEffect(()=>{if(error)feedback.current?.focus();else if(review||saved)heading.current?.focus();},[error,review,saved]);
 if(!access?.canAdmin||client?.synthetic)return null;
 const api=createFundraisingApi(client),locked=Boolean(busy||pending);
 function invalidate(){
  current.current=null;approval.current=false;setReview(null);setApproved(false);setError('');
 }
 function change(setter,value){
  if(flight.current||pending)return;
  invalidate();setter(value);
 }
 function issue(e){
  if(e.status===401||e.status===403)return 'Sign in again with owner or administrator access, then review the same file.';
  if(e.status===409)return 'The source, records or review changed. Review the original file again and check for previously posted gifts.';
  if(e.status===400&&['The CSV row count differs from the expected number of gifts.','The CSV total differs from the expected cents.',
   'Use the exact gift template header and column order.','Remove empty rows or invalid line endings.'].includes(e.message))return e.message;
  if(e.status===400||e.status===404)return 'Check the CSV format, expected totals, donor IDs, active designations and outstanding pledges before reviewing again.';
  return 'Could not verify this file. Check that it uses UTF-8, then review the same file again.';
 }
 async function preview(event){
  event.preventDefault();
  if(flight.current||pending||saved)return;
  invalidate();
  if(!file||!file.size||file.size>65536)return setError('Choose a nonempty CSV file up to 64 KiB.');
  if(!/^[1-9]\d*$/.test(count)||Number(count)>100)return setError('Enter an expected count of 1 to 100 gifts.');
  if(!/^[1-9]\d*$/.test(total)||!positive(Number(total)))return setError('Enter the expected total as a positive whole number of cents.');
  const controller=new AbortController(),{signal}=controller;
  flight.current=controller;setBusy('Reviewing gifts…');
  let input;
  try{
   const source=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(await file.arrayBuffer());
   if(signal.aborted)return;
   input={source,expectedCount:Number(count),expectedCents:Number(total)};
   const reply=await api.previewGiftImport(input,{signal});
   if(signal.aborted)return;
   const result=verify(reply,input,currency);
   if(result.committed)setSaved(result);
   else{
    current.current={result,body:{...input,reviewToken:result.reviewToken}};
    setReview(current.current);
   }
  }catch(e){if(!signal.aborted)setError((e.status===400&&input&&mismatch(input))||issue(e));}
  finally{if(flight.current===controller){flight.current=null;setBusy('');}}
 }
 async function post(){
  if(!review||current.current!==review||!approved||!approval.current||flight.current||saved)return;
  const controller=new AbortController(),{signal}=controller;
  flight.current=controller;setBusy('Posting gifts…');setError('');
  try{
   const result=await api.commitGiftImport(review.body,{signal});
   if(signal.aborted)return;
   setSaved(verify(result,review.body,currency,review.result));
   setPending(false);invalidate();
  }catch(e){
   if(signal.aborted)return;
   if([400,401,403,404,409].includes(e.status)){
    invalidate();setPending(false);setError(issue(e));
   }else{
    setPending(true);setError('Posting is unconfirmed. Retry the same batch or review the identical file after reloading. Do not change its references.');
   }
  }finally{if(flight.current===controller){flight.current=null;setBusy('');}}
 }
 if(saved)return <section className="gift-import" aria-label="Import confirmation">
  <h2 ref={heading} tabIndex={-1}>{saved.replayed?'Import already posted':'Gifts posted'}</h2>
  {saved.replayed?<p className="fr-note">Original posting snapshot. Pledge balances and tax receipt status reflect that posting. Check Gifts and Pledges for current records.</p>:null}
  <p>Batch ID <code>{saved.batchId}</code></p>
  <FundraisingImportHistory client={client} access={access} currency={currency}/>
  <FundraisingReceiptCheck client={client} access={access} currency={currency}/>
  <Summary result={saved}/>
  <button type="button" onClick={()=>{setSaved(null);setFile(null);setCount('');setTotal('');}}>Import another file</button>
 </section>;
 return <div className="gift-import">
  <h2>Import historical gifts</h2>
  <FundraisingImportHistory client={client} access={access} currency={currency}/>
  <p>Upload 1 to 100 monetary gifts in {currency}. Enter the totals independently from your source records. Posting records gifts without collecting payments, sending messages or issuing tax receipts.</p>
  <div className="fr-actions">
   <a href={'data:text/csv;charset=utf-8,'+encodeURIComponent(header+'\r\n')} download="gift-import.csv">Download CSV template</a>
   <button type="button" className="prod-secondary" aria-expanded={finding} onClick={()=>setFinding(!finding)}>Find record IDs</button>
  </div>
  {finding?<FindIds client={client} currency={currency} reference={reference} referenceStatus={referenceStatus} reloadReference={reloadReference}/>:null}
  <details><summary>CSV format and eligibility</summary>
   <p>Use UTF-8, up to 64 KiB, with this header in order.</p><code>{header}</code>
   <p>Use a unique, stable external reference, one active donor ID and one active designation ID per row. Copy lowercase IDs from Find record IDs. Use YYYY-MM-DD dates through today in UTC, positive integer cents and the organization currency.</p>
   <p>Use cash, check, credit_card or ach. Leave pledge_id blank unless applying the gift to an outstanding pledge. Only gifts without prior receipts qualify. Set receipt_status to none.</p>
  </details>
  <FundraisingReceiptCheck client={client} access={access} currency={currency}/>
  <p>If a save was interrupted, review the identical file with the same totals to check whether it posted.</p>
  <form className="fr-form" aria-label="Gift import" onSubmit={preview}>
   <div className="fr-field"><label htmlFor="gift-file">Gift CSV file</label>
    <input id="gift-file" name="giftFile" type="file" accept=".csv,text/csv" required disabled={locked} onChange={e=>change(setFile,e.target.files[0])}/></div>
   <div className="fr-field"><label htmlFor="gift-count">Expected gift count</label>
    <input id="gift-count" name="giftCount" inputMode="numeric" required maxLength={3} value={count} disabled={locked} onChange={e=>change(setCount,e.target.value)}/></div>
   <div className="fr-field"><label htmlFor="gift-total">Expected total in cents</label>
    <input id="gift-total" name="giftTotal" inputMode="numeric" required maxLength={16} value={total} disabled={locked} onChange={e=>change(setTotal,e.target.value)}/></div>
   <button type="submit" disabled={locked}>Review import</button>
  </form>
  {busy?<p role="status">{busy}</p>:null}
  {error?<div ref={feedback} role="alert" tabIndex={-1} className="prod-inline-error fr-inline-error">{error}
   {pending?<button type="button" disabled={Boolean(busy)} onClick={post}>Retry posting</button>:null}
  </div>:null}
  {review?<section aria-label="Gift reconciliation">
   <h2 tabIndex={-1} ref={heading}>Review gifts</h2>
   <Summary result={review.result}/>
   <p>Check every reference, allocation and balance before posting. All gifts will be recorded together.</p>
   <div className="fr-check"><label><input type="checkbox" name="approveImport" checked={approved} disabled={locked}
    onChange={e=>{approval.current=e.target.checked;setApproved(e.target.checked);}}/>I approve posting these gifts</label></div>
   <button type="button" disabled={!approved||locked} onClick={post}>Post gifts</button>
  </section>:null}
 </div>;
}
