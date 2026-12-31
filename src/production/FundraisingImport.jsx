import React,{useEffect,useMemo,useRef,useState} from 'react';
import {signInAgain,notSent} from '../../shared/signInAgain.js';
import FundraisingReceiptCheck from './FundraisingReceiptCheck.jsx';
import FundraisingImportHistory from './FundraisingImportHistory.jsx';
import FundraisingDonorPicker from './FundraisingDonorPicker.jsx';
import {readPeopleCsv} from '../../shared/peopleCsvMapping.js';
import {createFundraisingApi} from './fundraisingApi.js';
import {centsToDecimal} from './fundraisingMoney.js';
import './FundraisingImport.css';
import {useWording} from './wording.jsx';
import {isBuiltIn,lower,withArticle as an} from '../../shared/organizationWording.js';


const header='external_ref,party_id,gift_date,amount_cents,currency,payment_method,designation_id,pledge_id,receipt_status';
const campaignHeader=header+',campaign_id';
const splitHeader=campaignHeader+',split_allocations';
const headerWidth=columns=>columns?.length===9&&columns.join(',')===header?9:
 columns?.length===10&&columns.join(',')===campaignHeader?10:
 columns?.length===11&&columns.join(',')===splitHeader?11:0;
const id=value=>typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
const name=value=>typeof value==='string'&&value.trim().length>0;
const positive=value=>Number.isSafeInteger(value)&&value>0;
const check=condition=>{if(!condition)throw new Error('Import mismatch');};
const add=(map,key,value)=>map.set(key,(map.get(key)??0)+value);
const byDesignation=(a,b)=>a.designationId.localeCompare(b.designationId);
const sameSplit=(a,b)=>Array.isArray(a)&&Array.isArray(b)&&a.length===b.length&&
 a.every((item,i)=>['designationId','name','amountCents'].every(key=>item[key]===b[i][key]));
const wholeCents=value=>/^[1-9]\d{0,12}$/.test(value)&&Number(value)<=1_000_000_000_000;
// Split rows are deliberately separate from payments against existing pledges.
function splitInput(value,designation,pledge,amount){
 if(value===undefined||value==='')return [];
 if(designation||pledge)return null;
 const pieces=value.split(';'),seen=new Set(),result=[];
 if(pieces.length<2||pieces.length>100)return null;
 for(const piece of pieces){
  const fields=piece.split(':'),[designationId,cents]=fields;
  if(fields.length!==2||!id(designationId)||seen.has(designationId)||!wholeCents(cents))return null;
  seen.add(designationId);result.push({designationId,amountCents:Number(cents)});
 }
 return result.reduce((sum,a)=>sum+a.amountCents,0)===Number(amount)?result.sort(byDesignation):null;
}

// Run only after server refusal. The server remains authoritative for every review and commit.
function mismatch({source,expectedCount,expectedCents},giftWord){
 let matrix;
 try{({matrix}=readPeopleCsv(source));}catch{return 'Check the CSV header, encoding and quotation marks.';}
 const [columns,...rows]=matrix;
 const width=headerWidth(columns);
 if(!width)return 'The CSV header differs from the template. Use the exact names and order.';
 if(rows.length!==expectedCount)return 'The CSV contains '+rows.length+' '+giftWord+' rows. You expected '+expectedCount+'. Check both records.';
 let cents=0;
 for(const [index,row] of rows.entries()){
  if(row.length!==width)return 'Check the number of columns on row '+(index+2)+'.';
  if(width>=10&&row[9]!==''&&!id(row[9]))return 'Check the campaign ID on row '+(index+2)+'. Use a lowercase ID or leave it blank.';
  if(!wholeCents(row[3]))return 'Check the amount in whole cents on row '+(index+2)+'.';
  if(width===11&&!splitInput(row[10],row[6],row[7],row[3]))return 'Check split allocations on row '+(index+2)+'. Use distinct designation IDs and whole cents that equal the '+giftWord+' total; leave designation_id and pledge_id blank.';
  cents+=Number(row[3]);
 }
 if(cents!==expectedCents)return 'The CSV totals '+cents+' cents. You expected '+expectedCents+'. Reconcile the difference with your original records.';
}

function verify(result,input,currency,review){
 check(result?.count===input.expectedCount&&result.totalCents===input.expectedCents&&result.currency===currency&&result.receiptCount===0);
 check(typeof result.committed==='boolean'&&typeof result.reviewToken==='string'&&/^[a-f0-9]{64}$/.test(result.reviewToken));
 check(Array.isArray(result.rows)&&result.rows.length===input.expectedCount&&Array.isArray(result.designations)&&Array.isArray(result.pledges));
 const {matrix:[columns,...lines]}=readPeopleCsv(input.source);
 const width=headerWidth(columns);
 check(width&&lines.length===result.count);
 const refs=new Set(),funds=new Map(),pledges=new Map();
 let total=0;
 result.rows.forEach((row,i)=>{
  const [ref,party,date,amount,code,method,designation,pledge,receipt,campaign,split]=lines[i];
  check(lines[i].length===width&&receipt==='none'&&code===currency&&ref===row.externalRef&&/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(ref)&&!refs.has(ref));
  check(id(row.partyId)&&row.partyId===party&&name(row.donorName));
  check(row.giftDate===date&&/^\d{4}-\d{2}-\d{2}$/.test(date)&&row.paymentMethod===method&&['cash','check','credit_card','ach'].includes(method));
  check(wholeCents(amount)&&positive(row.amountCents)&&row.amountCents===Number(amount));
  check(pledge?id(row.pledgeId)&&row.pledgeId===pledge:row.pledgeId===null);
  check(campaign?id(campaign)&&row.campaignId===campaign&&name(row.campaignName):
   !Object.hasOwn(row,'campaignId')&&!Object.hasOwn(row,'campaignName'));
  const expected=splitInput(split,designation,pledge,amount);
  check(expected!==null);
  let allocations;
  if(expected.length){
   check(!Object.hasOwn(row,'designationId')&&!Object.hasOwn(row,'designationName'));
   check(Array.isArray(row.allocations)&&row.allocations.length===expected.length&&row.allocations.every((a,j)=>
    a.designationId===expected[j].designationId&&a.amountCents===expected[j].amountCents&&name(a.name)));
   allocations=row.allocations;
  }else{
   check(!Object.hasOwn(row,'allocations')&&id(row.designationId)&&row.designationId===designation&&name(row.designationName));
   allocations=[{designationId:row.designationId,name:row.designationName,amountCents:row.amountCents}];
  }
  refs.add(ref);total+=row.amountCents;
  for(const fund of allocations){
   const seen=funds.get(fund.designationId);
   check(!seen||seen.name===fund.name);
   funds.set(fund.designationId,{name:fund.name,amountCents:(seen?.amountCents??0)+fund.amountCents});
  }
  if(pledge)add(pledges,row.pledgeId,row.amountCents);
 });
 check(total===result.totalCents&&funds.size===result.designations.length&&pledges.size===result.pledges.length);
 for(const fund of result.designations){
  const expected=funds.get(fund.designationId);
  check(expected&&fund.amountCents===expected.amountCents&&fund.name===expected.name);
  funds.delete(fund.designationId);
 }
 for(const pledge of result.pledges){
  check(name(pledge.name)&&positive(pledge.beforeCents)&&Number.isSafeInteger(pledge.afterCents)&&pledge.afterCents>=0);
  check(pledge.beforeCents-pledge.afterCents===pledges.get(pledge.pledgeId));pledges.delete(pledge.pledgeId);
 }
 if(review){
  check(result.committed&&result.reviewToken===review.reviewToken);
  for(const key of ['rows','designations','pledges']){
   check(result[key].length===review[key].length&&result[key].every((row,i)=>Object.entries(review[key][i])
    .every(([field,value])=>field==='allocations'?sameSplit(row[field],value):row[field]===value)));
  }
 }
 if(result.committed){
  check(id(result.batchId)&&typeof result.replayed==='boolean'&&(review||result.replayed));
  check(Array.isArray(result.giftIds)&&result.giftIds.length===result.count&&result.giftIds.every(id)&&new Set(result.giftIds).size===result.count);
 }else check(!result.replayed&&!result.batchId&&!result.giftIds);
 return result;
}

function Duplicates({total,matches,items}){
 const {terms}=useWording(),gift=lower(terms.gift.singular),donor=lower(terms.donor.singular);
 return <div className="prod-readonly-banner" role="note" aria-label={`Possible duplicate ${lower(terms.gift.plural)}`}>
  <strong>{total} {total===1?'row':'rows'} may duplicate another {gift}{matches>items.length?' (first '+items.length+' of '+matches+' matches shown)':''}.</strong> Posting is still allowed. Check that this money has not already been recorded.
  <ul>{items.map(d=><li key={d.row+':'+d.existingGiftId}>{`Row ${d.row} (${d.externalRef}): same ${donor}, date and amount as ${d.existingGiftId?'posted '+gift+' '+d.existingGiftId:'another row in this file'}`}</li>)}</ul>
 </div>;
}
function ImportSteps({step}){
 const {terms}=useWording();
 return <ol className="gift-import-steps" aria-label="Import progress">
  {['Prepare file',`Review ${lower(terms.gift.plural)}`,'Confirm posting'].map((label,i)=><li key={label} aria-current={step===i?'step':undefined} data-complete={i<step||undefined}>
   <span className="gift-import-step-index" aria-hidden="true">{i+1}</span><span>{label}{i<step?<small>Complete</small>:null}</span>
  </li>)}
 </ol>;
}
function Summary({result}){
 const {terms}=useWording();
 const money=value=>result.currency+' '+centsToDecimal(value);
 return <>
  <div className="gift-import-metrics" role="group" aria-label="Reconciled totals">
   <div><span>{terms.gift.singular} count</span><strong>{result.count}</strong></div>
   <div><span>{terms.gift.singular} total</span><strong>{money(result.totalCents)}</strong></div>
   <div><span>Tax receipts</span><strong>{result.receiptCount}</strong></div>
  </div>
  <h3>Designation totals</h3>
  <ul className="gift-import-totals">{result.designations.map(d=><li key={d.designationId}><span>{d.name}</span><strong>{money(d.amountCents)}</strong></li>)}</ul>
  {result.pledges.length?<><h3>Outstanding pledge balances</h3>
   <ul>{result.pledges.map(p=><li key={p.pledgeId}>{p.name} · {money(p.beforeCents)} to {money(p.afterCents)} <code>{p.pledgeId}</code></li>)}</ul>
  </>:<p>No linked pledges.</p>}
  <h3>{terms.gift.singular} details</h3>
  <ol className="gift-import-gifts">{result.rows.map((row,i)=><li key={row.externalRef}>
   <strong>{row.externalRef} · {money(row.amountCents)}</strong> · {row.giftDate} · {row.paymentMethod.replace('_',' ')}
   <div>{row.donorName}{row.designationName?' · '+row.designationName:null}</div>
   {row.allocations?<table className="gift-import-split-table" aria-label={'Split allocations for '+row.externalRef}>
    <thead><tr><th scope="col">Designation</th><th scope="col">Amount</th></tr></thead>
    <tbody>{row.allocations.map(a=><tr key={a.designationId}><th scope="row">{a.name}<code>{a.designationId}</code></th><td>{money(a.amountCents)}</td></tr>)}</tbody>
   </table>:null}
   <div>{terms.donor.singular} ID <code>{row.partyId}</code></div>
   {row.designationId?<div>Designation ID <code>{row.designationId}</code></div>:null}
   {row.campaignId?<div>Campaign {row.campaignName} · <code>{row.campaignId}</code></div>:<div>No campaign</div>}
   {row.pledgeId?<div>Pledge ID <code>{row.pledgeId}</code></div>:null}
   {result.committed?<div>{terms.gift.singular} ID <code>{result.giftIds[i]}</code></div>:null}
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
   if(!Array.isArray(rows)||rows.some(p=>(p.personPartyId??p.partyId)!==partyId||p.status!=='active'||!id(p.pledgeId)||!name(p.name)))throw new Error('Unexpected pledge.');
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
 const {terms}=useWording(),donorWord=lower(terms.donor.singular);
 const activeClient=useMemo(()=>({request:async(path,options)=>{
  const {parties}=await client.request(path,options);
  return {parties:parties.filter(p=>p.status==='active'&&!p.importRetiredAt&&id(p.partyId)&&name(p.displayName))};
 }}),[client]);
 const funds=(reference?.designations??[]).filter(d=>d.status==='active'&&id(d.designationId)&&name(d.name));
 const campaigns=(reference?.campaigns??[]).filter(c=>id(c.campaignId)&&name(c.name));
 return <section className="fr-allocations" aria-label="Record IDs">
  <p>Select an ID to copy it into your CSV. Check the {donorWord}, designation and any campaign before posting.</p>
  <FundraisingDonorPicker client={activeClient} inputId="gift-import-donor" label={`Search ${lower(terms.donor.plural)}`} required={false} value={donor} onChange={setDonor}/>
  {donor?<RecordId label={`${terms.donor.singular} ID`} value={donor.partyId}/>:null}
  {referenceStatus==='loading'?<p role="status">Loading designations and campaigns…</p>:referenceStatus==='error'?
   <p role="alert">Could not load designations and campaigns. <button type="button" onClick={reloadReference}>Retry reference records</button></p>:<>
    {donor?<><h3>Optional pledge</h3><PledgeIds key={donor.partyId} partyId={donor.partyId} client={client} currency={currency} funds={funds}/></>:null}
    <h3>Active designations</h3>
    {funds.length?funds.map(d=><RecordId key={d.designationId} label={'Designation ID for '+d.name} value={d.designationId}/>):<p>No active designations. Add one in Designations.</p>}
    <h3>Campaigns (optional)</h3>
    {campaigns.length?campaigns.map(c=><RecordId key={c.campaignId} label={'Campaign ID for '+c.name} value={c.campaignId}/>):<p>No campaigns. Leave campaign_id blank or add a campaign in Campaigns.</p>}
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
 const {terms}=useWording(),giftWord=lower(terms.gift.singular),giftsWord=lower(terms.gift.plural),donorWord=lower(terms.donor.singular);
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
  if(signInAgain(e))return signInAgain(e);
  if(e.status===401||e.status===403)return 'Sign in again with owner or administrator access, then review the same file.';
  if(e.code==='CONFLICT_REFUSED')return e.message;
  if(e.status===409)return 'The source, records or review changed. Review the original file again and check for previously posted '+giftsWord+'.';
  if(e.status===400&&['The CSV row count differs from the expected number of gifts.','The CSV total differs from the expected cents.',
   'Use the exact gift template header and column order.','Remove empty rows or invalid line endings.'].includes(e.message))return e.message;
  if(e.status===400||e.status===404)return 'Check the CSV format, expected totals, '+donorWord+' IDs, active designations, campaign IDs and outstanding pledges before reviewing again.';
  return 'Could not verify this file. Check that it uses UTF-8, then review the same file again.';
 }
 async function preview(event){
  event.preventDefault();
  if(flight.current||pending||saved)return;
  invalidate();
  if(!file||!file.size||file.size>65536)return setError('Choose a nonempty CSV file up to 64 KiB.');
  if(!/^[1-9]\d*$/.test(count)||Number(count)>100)return setError(`Enter an expected count of 1 to 100 ${giftsWord}.`);
  if(!/^[1-9]\d*$/.test(total)||!positive(Number(total)))return setError('Enter the expected total as a positive whole number of cents.');
  const controller=new AbortController(),{signal}=controller;
  flight.current=controller;setBusy(`Reviewing ${giftsWord}…`);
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
  }catch(e){if(!signal.aborted)setError((e.status===400&&input&&mismatch(input,giftWord))||issue(e));}
  finally{if(flight.current===controller){flight.current=null;setBusy('');}}
 }
 async function post(){
  if(!review||current.current!==review||!approved||!approval.current||flight.current||saved)return;
  const controller=new AbortController(),{signal}=controller;
  flight.current=controller;setBusy(`Posting ${giftsWord}…`);setError('');
  try{
   const result=await api.commitGiftImport(review.body,{signal});
   if(signal.aborted)return;
   setSaved(verify(result,review.body,currency,review.result));
   setPending(false);invalidate();
  }catch(e){
   if(signal.aborted)return;
   // Refused for an old sign-in: a first posting was not sent, and a retry leaves the earlier one unknown.
   const refused=notSent(e,pending);
   if(refused){setError(refused);}
   else if([400,401,403,404,409].includes(e.status)){
    invalidate();setPending(false);setError(issue(e));
   }else{
    setPending(true);setError('Posting is unconfirmed. Retry the same batch or review the identical file after reloading. Do not change its references.');
   }
  }finally{if(flight.current===controller){flight.current=null;setBusy('');}}
 }
 if(saved)return <section className="gift-import" aria-label="Import confirmation">
  <h2 ref={heading} tabIndex={-1}>{saved.replayed?'Import already posted':`${terms.gift.plural} posted`}</h2>
  <ImportSteps step={2}/>
  {saved.replayed?<p className="fr-note">These are the figures from when this file was first posted. Pledge balances and tax receipt status reflect that posting. Check {terms.gift.plural} and Pledges for current records.</p>:null}
  <p>Batch ID <code>{saved.batchId}</code></p>
  <Summary result={saved}/>
  <FundraisingImportHistory client={client} access={access} currency={currency}/>
  <FundraisingReceiptCheck client={client} access={access} currency={currency}/>
  <button type="button" onClick={()=>{setSaved(null);setFile(null);setCount('');setTotal('');}}>Import another file</button>
 </section>;
 return <div className="gift-import">
  <header className="gift-import-heading">
   <div><h2>Import historical {giftsWord}</h2><p>Record up to 100 {giftsWord} in {currency}. No payments, messages or tax receipts are issued.</p></div>
   <FundraisingImportHistory client={client} access={access} currency={currency}/>
  </header>
  <ImportSteps step={review?1:0}/>
  <section className="gift-import-panel" aria-labelledby="gift-import-prepare">
  <h3 id="gift-import-prepare">Prepare your file</h3>
  <p>Choose a template and enter the control totals from your original records.</p>
  <div className="fr-actions gift-import-templates">
   <a href={'data:text/csv;charset=utf-8,'+encodeURIComponent(header+'\r\n')} download="gift-import.csv">Download CSV template</a>
   <a href={'data:text/csv;charset=utf-8,'+encodeURIComponent(campaignHeader+'\r\n')} download="gift-import-with-campaign.csv">Download CSV template with campaign</a>
   <a href={'data:text/csv;charset=utf-8,'+encodeURIComponent(splitHeader+'\r\n')} download="gift-import-split.csv">Download split allocation template</a>
   <button type="button" className="prod-secondary" aria-expanded={finding} onClick={()=>setFinding(!finding)}>Find record IDs</button>
  </div>
  {finding?<FindIds client={client} currency={currency} reference={reference} referenceStatus={referenceStatus} reloadReference={reloadReference}/>:null}
  <details><summary>CSV format and eligibility</summary>
   <p>Use UTF-8, up to 64 KiB, with the original header in this exact order.</p><code>{header}</code>
   <p>Use a unique, stable external reference and one active {donorWord} per row. Copy lowercase record IDs from Find record IDs. Use YYYY-MM-DD dates through today in UTC, positive whole cents and the organization currency.</p>
   <p>The campaign template adds an optional campaign_id. Use the split allocation template {isBuiltIn(terms.gift.singular)?`if ${an(giftWord)} supports`:`for ${giftsWord} that support`} two or more active designations. Leave designation_id and pledge_id blank on that row; in split_allocations enter each lowercase designation ID followed by whole cents, separated by a colon, with semicolons between allocations. Their total must equal the {giftWord} amount. Leave split_allocations blank for one designation.</p>
   <p>Split {giftsWord} cannot be linked to a pledge in this import.</p>
   <p>Use cash, check, credit_card or ach. Leave pledge_id blank unless applying the {giftWord} to an outstanding pledge. Only {giftsWord} without prior receipts qualify. Set receipt_status to none.</p>
  </details>
  <form className="fr-form gift-import-form" aria-label={`${terms.gift.singular} import`} onSubmit={preview}>
   <div className="fr-field"><label htmlFor="gift-file">{terms.gift.singular} CSV file</label>
    <input id="gift-file" name="giftFile" type="file" accept=".csv,text/csv" required disabled={locked} onChange={e=>change(setFile,e.target.files[0])}/></div>
   <div className="fr-field"><label htmlFor="gift-count">Expected {giftWord} count</label>
    <input id="gift-count" name="giftCount" inputMode="numeric" required maxLength={3} value={count} disabled={locked} onChange={e=>change(setCount,e.target.value)}/></div>
   <div className="fr-field"><label htmlFor="gift-total">Expected total in cents</label>
    <input id="gift-total" name="giftTotal" inputMode="numeric" required maxLength={16} value={total} disabled={locked} onChange={e=>change(setTotal,e.target.value)}/></div>
   <div className="gift-import-form-submit"><button type="submit" disabled={locked}>Review import</button>
    <span>Validate the file before posting.</span></div>
  </form>
  <p className="gift-import-note">If a save was interrupted, review the identical file with the same totals to check whether it posted.</p>
  </section>
  {busy?<p role="status">{busy}</p>:null}
  {error?<div ref={feedback} role="alert" tabIndex={-1} className="prod-inline-error fr-inline-error">{error}
   {pending?<button type="button" disabled={Boolean(busy)} onClick={post}>Retry posting</button>:null}
  </div>:null}
  {review?<section className="gift-import-panel gift-import-review" aria-label={`${terms.gift.singular} reconciliation`}>
   <h2 tabIndex={-1} ref={heading}>Review {giftsWord}</h2>
   <p className="gift-import-note">The file matches your control totals. Review every {giftWord} and allocation before approving.</p>
   <Summary result={review.result}/>
   {review.result.duplicates?.total?<Duplicates {...review.result.duplicates}/>:null}
   <p>Check every reference, allocation and balance before posting. All {giftsWord} will be recorded together.</p>
   <div className="fr-check"><label><input type="checkbox" name="approveImport" checked={approved} disabled={locked}
    onChange={e=>{approval.current=e.target.checked;setApproved(e.target.checked);}}/>I approve posting these {giftsWord}</label></div>
   <button type="button" disabled={!approved||locked} onClick={post}>{`Post ${giftsWord}`}</button>
  </section>:null}
  <div className="gift-import-secondary"><FundraisingReceiptCheck client={client} access={access} currency={currency}/></div>
 </div>;
}
