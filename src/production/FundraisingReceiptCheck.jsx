import React,{useEffect,useRef,useState} from 'react';
import {signInAgain} from '../../shared/signInAgain.js';
import {readPeopleCsv} from '../../shared/peopleCsvMapping.js';
import {createFundraisingApi} from './fundraisingApi.js';
import {centsToDecimal,MAX_MONEY_CENTS} from './fundraisingMoney.js';
import './FundraisingReceiptCheck.css';

const header='external_ref,party_id,gift_date,amount_cents,currency,receipt_number,issue_date,receipt_status';
const reasons={
 missing_gift:'No gift has this external reference.',
 donor_mismatch:'Donor ID differs from the gift record.',
 gift_mismatch:'Gift details differ. Check the amount, currency, date, type and status.',
 receipt_missing:'No matching individual receipt.',
 number_conflict:'This receipt number belongs to another record.',
 receipt_mismatch:'Receipt details differ. Check the donor, issue date, status and amount.'
};

// The server decides eligibility. Use the original file for refusal guidance and to check the response.
function inspect({source,expectedCount,expectedCents},currency){
 let matrix;
 try{({matrix}=readPeopleCsv(source));}catch{return {error:'Check the CSV header, encoding and quotes.'};}
 const [columns,...rows]=matrix;
 if(columns.length!==8||columns.join(',')!==header)return {error:'Use the receipt template header in its original order.'};
 if(rows.length!==expectedCount)return {error:'Expected '+expectedCount+(expectedCount===1?' receipt':' receipts')+', but the file contains '+rows.length+'.'};
 const numbers=new Set(),refs=new Set();
 let cents=0;
 for(const [index,row] of rows.entries()){
  const [ref,party,date,amount,code,number,issue,status]=row;
  const bad=message=>({error:'Row '+(index+2)+'. '+message});
  if(row.length!==8)return bad('Use all eight columns.');
  if(!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(ref)||refs.has(ref))return bad('Use a valid, unique gift reference.');
  if(!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,39}$/.test(number)||numbers.has(number))return bad('Use a valid, unique receipt number.');
  if(!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(party))return bad('Use a lowercase donor ID.');
  if(!/^[1-9]\d{0,12}$/.test(amount)||Number(amount)>MAX_MONEY_CENTS)return bad('Enter positive whole cents without leading zeros.');
  if(code!==currency)return bad('Use '+currency+' for every gift.');
  if(!['issued','voided'].includes(status))return bad('Use issued or voided for receipt_status.');
  if(![date,issue].every(d=>/^\d{4}-\d{2}-\d{2}$/.test(d))||issue<date)return bad('Check both dates. The issue date must be on or after the gift date.');
  numbers.add(number);refs.add(ref);cents+=Number(amount);
 }
 if(cents!==expectedCents)return {error:'Expected '+expectedCents+' cents, but the file totals '+cents+' cents.'};
 return {rows};
}

function verify(result,input,currency){
 const {rows}=inspect(input,currency);
 if(!rows||result?.count!==input.expectedCount||result.totalCents!==input.expectedCents||result.currency!==currency||
    !Array.isArray(result.rows)||result.rows.length!==rows.length)throw new Error('Unexpected totals');
 let matchedCount=0,matchedCents=0;
 for(const [i,row] of result.rows.entries()){
  const [ref,party,date,amount,code,number,issue,status]=rows[i];
  if(row.externalRef!==ref||row.partyId!==party||row.giftDate!==date||row.amountCents!==Number(amount)||
     row.currency!==code||row.receiptNumber!==number||row.issueDate!==issue||row.receiptStatus!==status||
     !Array.isArray(row.issues)||new Set(row.issues).size!==row.issues.length||
     row.issues.some(key=>typeof key!=='string'||!Object.hasOwn(reasons,key)))throw new Error('Unexpected receipt');
  if(!row.issues.length){matchedCount++;matchedCents+=row.amountCents;}
 }
 if(matchedCount!==result.matchedCount||matchedCents!==result.matchedCents)throw new Error('Unexpected matches');
 return result;
}

function Results({result}){
 const money=cents=>result.currency+' '+centsToDecimal(cents);
 return <section aria-label="Receipt comparison results">
  <h3>Receipt comparison results</h3>
  <div className="receipt-totals">
   <span>Source total including voided receipts · {result.count} · {money(result.totalCents)}</span>
   <span>Matched {result.matchedCount} · {money(result.matchedCents)}</span>
   <span>Exceptions {result.count-result.matchedCount} · {money(result.totalCents-result.matchedCents)}</span>
  </div>
  {result.matchedCount<result.count?<p>Review each exception against your source records and organization’s receipt policy before taking action.</p>:<p>All submitted rows matched.</p>}
  <ol>{result.rows.map(row=><li key={row.receiptNumber}>
   <strong>{row.receiptNumber} · {money(row.amountCents)} · {row.receiptStatus}</strong>
   <div>Gift {row.externalRef} on {row.giftDate} · Issued {row.issueDate}</div>
   <div>Donor ID <code>{row.partyId}</code></div>
   {row.issues.length?<div><strong>Exception</strong> {row.issues.map(code=>reasons[code]).join(' ')}</div>:<strong>Matched</strong>}
  </li>)}</ol>
 </section>;
}

export default function FundraisingReceiptCheck({client,access,currency}){
 const [file,setFile]=useState(null),[count,setCount]=useState(''),[total,setTotal]=useState('');
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[comparison,setComparison]=useState(null);
 const flight=useRef(null),feedback=useRef(null);
 const allowed=access?.canAdmin&&!client?.synthetic;
 useEffect(()=>()=>{flight.current?.abort();},[client,currency,allowed]);
 useEffect(()=>{if(error||comparison)feedback.current?.focus();},[error,comparison]);
 if(!allowed)return null;

 function clear(){
  flight.current?.abort();flight.current=null;
  setBusy(false);setError('');setComparison(null);
 }
 async function compare(event){
  event.preventDefault();
  if(flight.current&&!flight.current.signal.aborted)return;
  clear();
  if(!file?.size||file.size>65536)return setError('Choose a nonempty receipts CSV up to 64 KiB.');
  if(!/^[1-9]\d*$/.test(count)||Number(count)>100)return setError('Enter a count of 1 to 100 receipts.');
  if(!/^[1-9]\d*$/.test(total)||Number(total)>MAX_MONEY_CENTS*Number(count))return setError('Enter the expected total as positive whole cents within the allowed amount.');
  const request=new AbortController(),{signal}=request;
  flight.current=request;setBusy(true);
  let input;
  try{
   const source=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(await file.arrayBuffer());
   if(signal.aborted)return;
   input={source,expectedCount:Number(count),expectedCents:Number(total)};
   const result=await createFundraisingApi(client).checkGiftReceipts(input,{signal});
   if(!signal.aborted)setComparison({client,result:verify(result,input,currency)});
  }catch(e){
   if(signal.aborted)return;
   if(signInAgain(e))setError(signInAgain(e));
   else if(!input)setError('Could not read the file. Use UTF-8 CSV.');
   else if(e.status===400)setError(inspect(input,currency).error||'Check the receipt template, blank lines, dates through today and two-decimal currency.');
   else if([401,403].includes(e.status))setError('Sign in again as an owner or administrator and retry.');
   else setError('Could not verify the receipt comparison. Try again.');
  }finally{
   if(flight.current===request){flight.current=null;setBusy(false);}
  }
 }
 return <details className="receipt-check" onToggle={e=>{if(!e.currentTarget.open)clear();}}>
  <summary>Compare prior receipts</summary>
  <section aria-label="Prior receipt comparison">
   <p>Compare individual monetary receipts with existing gifts. This check does not issue receipts, save the file or change records.</p>
   <div className="fr-actions"><a href={'data:text/csv;charset=utf-8,'+encodeURIComponent(header+'\r\n')} download="prior-receipts.csv">Download receipt template</a></div>
   <p>Use 1–100 receipts in {currency} in a UTF-8 CSV up to 64 KiB. Enter the count and total separately from your source records, including voided receipts. Exclude annual receipts.</p>
   <p>Use a unique gift reference, lowercase donor ID, positive whole cents and a unique receipt number per row. Set receipt_status to issued or voided. Use YYYY-MM-DD dates from the gift date through today in UTC.</p>
   <form className="fr-form" aria-label="Receipt comparison" onSubmit={compare}>
    <div className="fr-field"><label htmlFor="prior-file">Prior receipts CSV</label>
     <input id="prior-file" type="file" name="receiptFile" accept=".csv,text/csv" required onChange={e=>{clear();setFile(e.target.files[0]);}}/></div>
    <div className="fr-field"><label htmlFor="prior-count">Expected receipt count</label>
     <input id="prior-count" name="receiptCount" inputMode="numeric" maxLength={3} required value={count} onChange={e=>{clear();setCount(e.target.value);}}/></div>
    <div className="fr-field"><label htmlFor="prior-total">Expected receipt total (cents)</label>
     <input id="prior-total" name="receiptTotal" inputMode="numeric" maxLength={15} required value={total} onChange={e=>{clear();setTotal(e.target.value);}}/></div>
    <button type="submit" disabled={busy}>Compare receipts</button>
   </form>
   {busy?<p role="status">Comparing receipts…</p>:null}
   {error?<div ref={feedback} tabIndex={-1} role="alert" className="prod-inline-error fr-inline-error">{error}</div>:null}
   {comparison?.client===client&&comparison?.result.currency===currency?<div ref={feedback} tabIndex={-1}><Results result={comparison.result}/></div>:null}
  </section>
 </details>;
}
