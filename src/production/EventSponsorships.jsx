import React,{useEffect,useRef,useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import {amount,available,createSponsorApi,verifySponsorSave} from './EventSponsorApi.js';
import {SponsorDialog} from './EventSponsorDialog.jsx';
import './EventSponsorships.css';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';

export {SponsorDialog,SponsorOrganization,GiftPicker} from './EventSponsorDialog.jsx';

function SponsorCard({sponsor,currency,admin,open}){
 const {terms}=useWording();
 const gift=lower(terms.gift.singular),gifts=lower(terms.gift.plural),organization=lower(terms.organization.singular);
 const {sponsorshipId,title,displayName,benefits,links,organizationActive}=sponsor;
 const outstanding=available(sponsor);
 return <article className="ev-panel ev-stack es-agreement" aria-labelledby={'es-'+sponsorshipId}>
  <div className="ev-info">
   <h4 id={'es-'+sponsorshipId}>{title}</h4>
   <strong>{displayName}</strong><small>{terms.organization.singular} ID <code>{sponsor.partyId}</code></small>
   {sponsor.recordedName?<div>Recorded under {sponsor.recordedName}</div>:null}
  </div>
  {!organizationActive?<p className="fr-note">This {organization} is inactive. Benefit updates and new {gift} links are unavailable.</p>:null}
  <dl className="ev-stats">
   {['Commitment','Received','Future','Balance'].map((name,i)=>
    <div key={name}><dt>{name}</dt><dd>{amount(currency,[sponsor.amountCents,sponsor.receivedCents,sponsor.reservedCents,sponsor.balanceCents][i])}</dd></div>)}
  </dl>
  <div>
   <h5>Benefits</h5>
   <ul className="ev-list">{benefits.map(({name,completed},index)=>{
    const rowId='es-benefit-'+sponsorshipId+'-'+index;
    return <li className="ev-line" key={rowId}>
     <div className="ev-title" id={rowId}><strong>{name}</strong>
      <span className={'ev-badge'+(completed?' is-checked_in':'')}>{completed?'Completed':'Pending'}</span>
     </div>
     {organizationActive?<button type="button" className="prod-secondary" aria-describedby={rowId}
      onClick={()=>open({sponsor,action:'benefit',index})}>{completed?'Reopen benefit':'Mark complete'}</button>:null}
    </li>;
   })}</ul>
  </div>
  <div>
   <div className="ev-line"><h5>{terms.gift.singular} links</h5>
    {admin&&organizationActive&&outstanding>0?<button type="button" onClick={()=>open({sponsor,action:'link'})}>{`Link ${gift}`}</button>:null}
   </div>
   {organizationActive?<p>Available to link · {amount(currency,outstanding)}</p>:null}
   {!links.length?<p>No {gifts} linked yet.</p>:null}
   <ul className="ev-list">{links.map((link,index)=>{
    const rowId='es-gift-'+sponsorshipId+'-'+index;
    return <li className="ev-line" key={rowId}>
     <div className="ev-info" id={rowId}>
      <div className="ev-title">
       <strong>{amount(currency,link.amountCents)}</strong>
       <time dateTime={link.giftDate}>{link.giftDate}</time>
       <span className="ev-badge">{{posted:'Posted',voided:'Voided',refunded:'Refunded'}[link.status]}</span>
       <span>{link.linked?'Linked':'Unlinked'}</span>
      </div>
      <small>{terms.gift.singular} ID <code>{link.giftId}</code></small>
     </div>
     {admin&&link.linked?<button type="button" className="prod-secondary" aria-describedby={rowId}
      onClick={()=>open({sponsor,action:'unlink',link})}>{`Unlink ${gift}`}</button>:null}
    </li>;
   })}</ul>
   {links.length?<small>Amounts and dates reflect the {gift} when linked. Voided, refunded and unlinked {gifts} do not count toward this agreement.</small>:null}
  </div>
 </article>;
}

function message(status,terms){
 if(status===401||status===403)return 'Sign out and sign in again. If access is still unavailable, check your permissions.';
 if(status===409||status===404)return `The agreement, ${lower(terms.gift.singular)} or ${lower(terms.organization.singular)} may have changed. Refresh the event and check the title, available balance and ${lower(terms.gift.singular)} status before trying again.`;
 return 'Could not verify the current agreements. Refresh sponsorships to check the latest details.';
}

export function EventSponsorships({event,access,client,onChanged}){
 const {terms}=useWording();
 const [view,setView]=useState({loading:true}),[dialog,setDialog]=useState(null),[pending,setPending]=useState(null);
 const flight=useRef(null),feedback=useRef(null);
 const hold=useLoadFocus();
 const enabled=access.write&&!client?.synthetic;
 async function load(saved=null){
  flight.current?.abort();hold.start(!saved||saved===view.saved);
  const controller=new AbortController(),{signal}=controller;
  flight.current=controller;setView({loading:true,saved});setDialog(null);setPending(null);
  try{
   const data=await createSponsorApi(client).list(event,signal);
   if(signal.aborted)return;
   hold.settle();
   const notice=saved?verifySponsorSave(data,saved.command,saved.result,terms):'';
   setView({data,notice});
  }catch(err){
   if(signal.aborted)return;
   hold.settle();setView({error:(saved?'Change accepted. ':'')+message(err?.status,terms),saved});
  }finally{if(flight.current===controller)flight.current=null;}
 }
 useEffect(()=>{
  if(enabled)load();
  return ()=>flight.current?.abort();
 },[client,event.eventId,enabled]);
 useEffect(()=>{if(hold.claim())feedback.current?.focus();},[view,pending]);
 if(!enabled)return null;
 function close(request){
  setPending(request?{...dialog,recovery:request}:null);setDialog(null);
 }
 function refuse(status){
  setView({error:message(status,terms)});setDialog(null);setPending(null);
 }
 const currency=view.data?.currency;
 return <section className="ev-panel ev-stack es-panel" aria-label="Sponsorships">
  <div className="ev-line">
   <h3>Sponsorships</h3>
   <div className="ev-actions">
    <button type="button" className="prod-secondary" disabled={Boolean(pending)} onClick={()=>load(view.saved)}>Refresh sponsorships</button>
    {currency&&!pending&&event.status==='open'&&access.admin?<button type="button" onClick={()=>setDialog({action:'create'})}>New sponsorship</button>:null}
   </div>
  </div>
  {view.loading?<p role="status">Loading sponsorships…</p>:null}
  {view.error?<p className="prod-inline-error" role="alert" tabIndex={-1} ref={feedback}>{view.error}</p>:null}
  {view.notice&&!pending?<p role="status" className="ev-notice" tabIndex={-1} ref={feedback}>{view.notice}</p>:null}
  {pending?<div className="ev-info fr-note" role="alert" ref={feedback} tabIndex={-1}>
   Save unconfirmed. Resume this request before leaving the event.
   <button type="button" onClick={()=>setDialog(pending)}>Resume save</button>
  </div>:view.data?!currency?<p>Sponsorships need a Fundraising base currency with two decimal places.</p>:<>
   {!view.data.sponsorships.length?<p>No sponsorships for this event.</p>:<>
    <p>Received includes posted {lower(terms.gift.plural)} through today in UTC. Balance is the commitment less receipts. Future {lower(terms.gift.plural)} reserve part of the balance until their {lower(terms.gift.singular)} date.</p>
    {view.data.sponsorships.map(sponsor=><SponsorCard key={sponsor.sponsorshipId} {...{sponsor,currency}} admin={access.admin} open={setDialog}/>)}
   </>}
  </>:null}
  {dialog?<SponsorDialog {...dialog} {...{client,event,currency,access}} onClose={close} onRefused={refuse}
   onSaved={(command,result)=>{const reload=load({command,result});onChanged?.();return reload;}}/>:null}
 </section>;
}
