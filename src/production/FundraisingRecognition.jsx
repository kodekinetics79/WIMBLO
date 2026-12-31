import React,{useEffect,useMemo,useRef,useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import {signInAgain,notSent} from '../../shared/signInAgain.js';
import FundraisingDonorPicker from './FundraisingDonorPicker.jsx';
import {createFundraisingApi} from './fundraisingApi.js';
import './FundraisingRecognition.css';
import {useWording} from './wording.jsx';
import {isBuiltIn,lower,withArticle as an} from '../../shared/organizationWording.js';
import {dayOf} from './workspaceTime.js';


const kinds={soft_credit:'Soft credit',in_honor:'In honor of',in_memory:'In memory of'};
const statuses={active:'Active',withdrawn:'Withdrawn',ineligible:'Ineligible'};
const privacy='Internal only. Recognition does not change giving totals, issue receipts, publish names or contact anyone.';
const id=value=>typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
const text=value=>typeof value==='string'&&value.trim().length>0;
const stamp=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T.+Z$/.test(value)&&Number.isFinite(Date.parse(value));
const validReason=value=>text(value)&&value.length<=500&&!/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(value);
const check=ok=>{if(!ok)throw new Error('Invalid recognition response');};
const allowed=(access,client)=>access?.canWrite&&access.canRecognize!==false&&!client?.synthetic;
const canGrant=gift=>gift.status==='posted'&&gift.giftType!=='fee_payment';

// A name alone cannot identify a recipient. Keep the ID visible in both picker modes.
function recipientSearch(client,activeOnly){
 return {request:async(path,options)=>{
  const {parties}=await client.request(path,options);
  return {parties:parties.filter(p=>id(p.partyId)&&text(p.displayName)&&(!activeOnly||p.status==='active'&&!p.importRetiredAt))
   .map(p=>({...p,displayName:p.displayName+' · Record ID '+p.partyId}))};
 }};
}

// `person` is who the requested record is now, when it has since been merged.
function verifyEntries(entries,partyId,person=partyId){
 check(Array.isArray(entries)&&entries.length<=(partyId?10:50));
 const ids=new Set();
 for(const entry of entries){
  check(id(entry.recognitionId)&&!ids.has(entry.recognitionId)&&id(entry.partyId)&&text(entry.displayName));
  ids.add(entry.recognitionId);
  check(text(entry.kind)&&Object.hasOwn(kinds,entry.kind)&&text(entry.status)&&Object.hasOwn(statuses,entry.status)&&stamp(entry.createdAt));
  if(entry.status==='withdrawn')check(stamp(entry.withdrawnAt)&&validReason(entry.reason));
  else check(entry.withdrawnAt===null&&entry.reason===null);
  if(partyId){
   check((entry.partyId===partyId||entry.partyId===person)&&id(entry.giftId)&&typeof entry.giftDate==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(entry.giftDate));
   check(entry.externalRef===null||text(entry.externalRef));
  }
 }
}

function verifyLedger(data,gift,saved){
 check(data.giftId===gift.giftId&&Number.isSafeInteger(data.giftVersion)&&data.giftVersion>0);
 verifyEntries(data.entries);
 const open=new Set();
 for(const entry of data.entries){
  if(entry.status==='withdrawn')continue;
  // A credit two records of one person both hold is listed twice and counted once.
  const key=entry.countedElsewhere?entry.recognitionId:entry.partyId+'/'+entry.kind;
  check(!open.has(key));open.add(key);
  if(entry.status==='active'&&data.giftVersion===gift.version)check(canGrant(gift)&&(entry.kind!=='soft_credit'||entry.partyId!==gift.partyId));
 }
 check(data.revision===2*data.entries.length-open.size);
 if(saved){
  const {body,result}=saved;
  const found=data.entries.find(e=>e.recognitionId===result.recognitionId);
  check(found&&data.revision>=result.revision);
  if(body.action==='grant')check(found.partyId===body.partyId&&found.kind===body.kind);
  else check(found.status==='withdrawn'&&found.reason===body.reason);
  if(body.action==='withdraw')return 'Recognition withdrawn.';
  if(found.status==='withdrawn')return 'This recognition is now withdrawn.';
  if(found.status==='ineligible')return 'This recognition is now ineligible.';
  return result.replayed?'Recognition already recorded.':'Recognition added.';
 }
}

function Entry({entry,showGift=false,timeZone}){
 const {terms}=useWording(),giftWord=terms.gift.singular,person=lower(terms.person.singular);
 return <>
  <div><strong>{entry.displayName}</strong> · {kinds[entry.kind]} · <strong>{statuses[entry.status]}</strong></div>
  <div id={'fr-rec-id-'+entry.recognitionId}>Record ID <code>{entry.partyId}</code></div>
  {showGift?<><div>{giftWord} on {entry.giftDate} · {entry.externalRef||'No external reference'}</div><div>{giftWord} ID <code>{entry.giftId}</code></div></>:null}
  <div>Added <time dateTime={entry.createdAt}>{dayOf(entry.createdAt,timeZone)}</time>
   {entry.withdrawnAt?<> · Withdrawn <time dateTime={entry.withdrawnAt}>{dayOf(entry.withdrawnAt,timeZone)}</time> · {entry.reason}</>:null}
  </div>
  {entry.recordedName?<div>Recorded under {entry.recordedName}, an earlier record of this {person}.</div>:null}
  {entry.countedElsewhere?<p>This is a second copy of a credit this {person} already holds, so it is never counted again. The original record remains in history.</p>:
   entry.status==='ineligible'?<p>This {lower(giftWord)} or recipient no longer qualifies. The original record remains in history.</p>:null}
 </>;
}

function denied(e){
 return signInAgain(e)||([401,403].includes(e.status)?'Sign in again with staff, administrator or owner access.':'');
}

export function GiftRecognition({client,access,gift,onReload}){
 const [open,setOpen]=useState(false),[ledger,setLedger]=useState(null),[busy,setBusy]=useState('');
 const [party,setParty]=useState(null),[kind,setKind]=useState('soft_credit'),[withdraw,setWithdraw]=useState(null),[reason,setReason]=useState('');
 const [error,setError]=useState(''),[notice,setNotice]=useState(''),[pending,setPending]=useState(null),[stale,setStale]=useState(false);
 const flight=useRef(null),feedback=useRef(null),reasonField=useRef(null);
 const activeClient=useMemo(()=>recipientSearch(client,true),[client]);
 const hold=useLoadFocus();
 const {terms}=useWording(),giftWord=lower(terms.gift.singular),donorWord=lower(terms.donor.singular);
 const person=lower(terms.person.singular),organization=lower(terms.organization.singular);
 useEffect(()=>()=>flight.current?.abort(),[client,gift.giftId,gift.version]);
 useEffect(()=>{const free=hold.claim();if(free&&(error||notice))feedback.current?.focus();},[error,notice]);
 useEffect(()=>{if(withdraw)reasonField.current?.focus();},[withdraw]);
 if(!allowed(access,client))return null;
 const api=createFundraisingApi(client);
 function reset(){
  setReason('');setWithdraw(null);setParty(null);setKind('soft_credit');setNotice('');setError('');
 }
 async function load(saved){
  if(flight.current)return;
  hold.start(!saved);
  const request=new AbortController(),{signal}=request;
  flight.current=request;setBusy('Loading recognition…');setLedger(null);setStale(false);reset();
  try{
   const data=await api.readRecognition(gift.giftId,{signal});
   if(signal.aborted)return;
   const message=verifyLedger(data,gift,saved);
   if(data.giftVersion!==gift.version){hold.settle();setStale(true);return setError(`The ${giftWord} changed. Reload the ${giftWord} to see its current recognition.`);}
   setLedger(data);
   if(saved)setNotice(message);
  }catch(e){
   if(signal.aborted)return;
   hold.settle();setError(denied(e)||(saved?'The change was accepted. Refresh recognition to check the current record.':'Could not load recognition. Try again.'));
  }finally{
   if(flight.current===request){flight.current=null;setBusy('');}
  }
 }
 async function save(body){
  if(flight.current||!ledger||(pending&&pending!==body))return;
  const request=new AbortController(),{signal}=request;
  flight.current=request;setBusy('Saving recognition…');setError('');setNotice('');
  try{
   const result=await api.writeRecognition(gift.giftId,body,{signal});
   if(signal.aborted)return;
   check(result.requestId===body.requestId&&id(result.recognitionId)&&typeof result.replayed==='boolean'&&result.revision===body.expectedRevision+1);
   check(body.action==='withdraw'?result.recognitionId===body.recognitionId:!ledger.entries.some(e=>e.recognitionId===result.recognitionId));
   setPending(null);
   flight.current=null;
   await load({body,result});
  }catch(e){
   if(signal.aborted)return;
   // Refused for an old sign-in: a first request was not sent, and a retry leaves the earlier one unknown.
   const refused=notSent(e,Boolean(pending));
   if(refused){setError(refused);}
   else if([400,401,403,404,409].includes(e.status)){
    setPending(null);setLedger(null);reset();
    setError(denied(e)||(e.code==='CONFLICT_REFUSED'?e.message:
      e.status===409?'Recognition or eligibility changed. Reload recognition and check the latest entries.':`Check the ${giftWord} and recipient. Reload recognition before trying again.`));
   }else{
    setPending(body);
    setError(`Save unconfirmed. Retry the same request before leaving this ${giftWord}.`);
   }
  }finally{
   if(flight.current===request){flight.current=null;setBusy('');}
  }
 }
 const eligible=canGrant(gift)&&ledger?.entries.length<50;
 function submit(event){
  event.preventDefault();
  if(!ledger||flight.current||pending)return;
  setNotice('');
  const base={requestId:crypto.randomUUID(),expectedGiftVersion:gift.version,expectedRevision:ledger.revision};
  if(withdraw){
   if(!validReason(reason.trim()))return setError('Enter a withdrawal reason of 1 to 500 characters on one line.');
   return save({...base,action:'withdraw',recognitionId:withdraw,reason:reason.trim()});
  }
  if(!eligible||!id(party?.partyId))return setError(`Select an active ${person} or ${organization}.`);
  if(kind==='soft_credit'&&party.partyId===gift.partyId)return setError(`Soft credit must go to someone other than the ${giftWord} ${donorWord}.`);
  if(ledger.entries.some(e=>e.partyId===party.partyId&&e.kind===kind&&e.status!=='withdrawn'))return setError(`This recognition already exists on the ${giftWord}.`);
  return save({...base,action:'grant',kind,partyId:party.partyId});
 }
 function toggle(){
  if(pending||busy==='Saving recognition…')return;
  setOpen(!open);
  if(!open)return load();
  flight.current?.abort();flight.current=null;setBusy('');setLedger(null);reset();
 }
 return <div className="fr-recognition fr-no-print">
  <button type="button" aria-expanded={open} className="prod-secondary" disabled={Boolean(pending||busy==='Saving recognition…')} onClick={toggle}>Manage recognition</button>
  {open?<section aria-label={`${terms.gift.singular} recognition`}>
   <h3>{terms.gift.singular} recognition</h3>
   <p>{privacy}</p>
   {busy?<p role="status">{busy}</p>:null}
   {error?<div ref={feedback} className="prod-inline-error fr-inline-error" role="alert" tabIndex={-1}>{error}
    {pending?<button type="button" disabled={Boolean(busy)} onClick={()=>save(pending)}>Retry recognition</button>:null}
    {stale?<button type="button" onClick={onReload}>{`Reload ${giftWord}`}</button>:null}
   </div>:null}
   {notice?<p ref={feedback} role="status" tabIndex={-1}>{notice}</p>:null}
   {!busy&&!pending&&!stale?<button type="button" className="prod-secondary" onClick={()=>load()}>{ledger?'Refresh recognition':'Reload recognition'}</button>:null}
   {ledger&&!pending&&!busy?<><h4>Recognition history</h4>
    {ledger.entries.length?<ol>{ledger.entries.map(entry=><li key={entry.recognitionId}>
     <Entry entry={entry} timeZone={access.timeZone}/>
     {entry.status!=='withdrawn'&&!withdraw?<button type="button" className="prod-secondary"
      aria-describedby={'fr-rec-id-'+entry.recognitionId} onClick={()=>{reset();setWithdraw(entry.recognitionId);}}>Withdraw</button>:null}
     {entry.recognitionId===withdraw?<form className="fr-form" aria-label="Withdraw recognition" onSubmit={submit}>
      <p id="fr-rec-confirm">Withdraw {kinds[entry.kind]} for <strong>{entry.displayName}</strong> · Record ID <code>{entry.partyId}</code>?</p>
      <div className="fr-field"><label htmlFor="fr-rec-reason">Withdrawal reason</label>
       <textarea ref={reasonField} id="fr-rec-reason" aria-describedby="fr-rec-confirm" maxLength={500} value={reason} required onChange={e=>setReason(e.target.value)}/></div>
      <div className="fr-actions"><button type="submit" className="prod-danger" aria-describedby="fr-rec-confirm">Confirm withdrawal</button><button type="button" className="prod-secondary" onClick={reset}>Cancel</button></div>
     </form>:null}
    </li>)}</ol>:<p>No recognition recorded.</p>}
    {!withdraw&&eligible?<form className="fr-form" aria-label="Add recognition" onSubmit={submit}>
     <div className="fr-field"><label htmlFor="fr-rec-type">Recognition type</label>
      <select id="fr-rec-type" value={kind} onChange={e=>{setKind(e.target.value);setError('');}}>
       {Object.entries(kinds).map(([value,label])=><option key={value} value={value}>{label}</option>)}
      </select></div>
     <FundraisingDonorPicker client={activeClient} inputId="fr-rec-party" label={isBuiltIn(terms.person.singular)&&isBuiltIn(terms.organization.singular)?`Recognize ${an(person)} or ${organization}`:`Recognize from ${lower(terms.person.plural)} or ${lower(terms.organization.plural)}`} value={party} onChange={p=>{setParty(p);setError('');}}/>
     <small>Choose another active record for soft credit. A tribute can honor or remember the {donorWord}.</small>
     <button type="submit">Add recognition</button>
    </form>:null}
    {!eligible?<p>{canGrant(gift)?`This ${giftWord} has reached the recognition limit.`:`Only posted ${lower(terms.gift.plural)} other than fees can receive new recognition.`}</p>:null}
   </>:null}
  </section>:null}
 </div>;
}

export function RecognitionDirectory({client,access,renderGift}){
 const [selectedGift,setSelectedGift]=useState(null);
 const returnTo=useRef(null),searchButton=useRef(null);
 const directoryClient=useMemo(()=>recipientSearch(client,false),[client]);
 const [party,setParty]=useState(null),[page,setPage]=useState(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const flight=useRef(null);
 const {terms}=useWording();
 useEffect(()=>()=>flight.current?.abort(),[client]);
 useEffect(()=>{
  if(!returnTo.current||selectedGift||busy)return;
  const back=document.getElementById('fr-rec-open-'+returnTo.current);
  (back||searchButton.current)?.focus();returnTo.current=null;
 },[page,selectedGift,busy]);
 if(!allowed(access,client))return null;
 function select(value){
  flight.current?.abort();flight.current=null;setParty(value);setPage(null);setError('');setBusy(false);
 }
 async function show(offset){
  if(flight.current||!id(party?.partyId))return;
  const request=new AbortController(),{signal}=request;
  const partyId=party.partyId;
  flight.current=request;setBusy(true);setPage(null);setError('');
  try{
   const result=await createFundraisingApi(client).listRecognition({partyId,limit:10,offset},{signal});
   if(signal.aborted)return;
   check(result.partyId===partyId&&typeof result.hasMore==='boolean');
   verifyEntries(result.entries,partyId,result.personPartyId);
   check(!result.hasMore||result.entries.length===10);
   setPage({...result,offset});
  }catch(e){
   if(!signal.aborted)setError(denied(e)||'Could not load recognition for this record. Check the selection and try again.');
  }finally{if(flight.current===request){flight.current=null;setBusy(false);}}
 }
 function onOpenGift(giftId,recognitionId){
  returnTo.current=recognitionId;
  setSelectedGift(giftId);
 }
 if(selectedGift)return renderGift(selectedGift,()=>{
  setSelectedGift(null);
  return show(page.offset);
 });
 return <section className="fr-recognition fr-no-print" aria-label="Recognition by recipient">
  <h2>Recognition</h2>
  <p>{privacy} To add or withdraw recognition, open the original {lower(terms.gift.singular)} in {terms.gift.plural}.</p>
  <FundraisingDonorPicker client={directoryClient} inputId="fr-rec-search" label="Find recognition for" value={party} onChange={select}/>
  <button type="button" ref={searchButton} disabled={busy||!party} onClick={()=>show(0)}>Show recognition</button>
  {busy?<p role="status">Loading recognition…</p>:null}
  {error?<p role="alert" className="prod-inline-error fr-inline-error">{error}</p>:null}
  {page?<><p role="status">{page.entries.length?'Showing '+(page.offset+1)+'–'+(page.offset+page.entries.length)+' · Newest first':'No recognition found.'}</p>
   <ol start={page.offset+1}>{page.entries.map(entry=><li key={entry.recognitionId}><Entry entry={entry} timeZone={access.timeZone} showGift/>
    {renderGift?<button id={'fr-rec-open-'+entry.recognitionId} type="button" className="prod-secondary"
     onClick={()=>onOpenGift(entry.giftId,entry.recognitionId)}>{`Open ${lower(terms.gift.singular)}`}</button>:null}
   </li>)}</ol>
   <div className="fr-actions">
    {page.offset?<button type="button" className="prod-secondary" onClick={()=>show(page.offset-10)}>Previous page</button>:null}
    {page.hasMore?<button type="button" className="prod-secondary" onClick={()=>show(page.offset+10)}>Next page</button>:null}
   </div>
  </>:null}
 </section>;
}
