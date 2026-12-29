import React,{useEffect,useState} from 'react';
import {signInAgain} from '../../shared/signInAgain.js';

// Owners and administrators open the page where donors sign in to see their own giving, and close it again.
const refusal=error=>signInAgain(error)||(error?.code==='CONFLICT_REFUSED'?error.message
 :error?.status===403?'You do not have access to the donor portal settings.':'The donor portal could not be reached. Try again.');

export default function DonorPortalSettings({client,canWrite}){
 const [portal,setPortal]=useState(null),[problem,setProblem]=useState(''),[busy,setBusy]=useState(false),[attempt,setAttempt]=useState(0);
 useEffect(()=>{
  let live=true;
  client.request('/donor-portal').then(next=>{if(live){setPortal(next);setProblem('');}},error=>{if(live)setProblem(refusal(error));});
  return ()=>{live=false;};
 },[client,attempt]);
 async function save(status){
  if(busy)return;
  setBusy(true);setProblem('');
  try{setPortal(await client.request('/donor-portal',{method:'PUT',body:{status,expectedVersion:portal.version}}));}
  catch(error){setProblem(refusal(error));}
  finally{setBusy(false);}
 }
 const open=portal?.status==='open';
 return <section className="fr-settings" aria-labelledby="fr-portal-title">
  <h2 id="fr-portal-title">Donor portal</h2>
  <p>Donors sign in with a one-time emailed link to see their own giving, download their receipts, stop a monthly gift and choose whether you may email them.</p>
  {problem?<p role="alert" className="prod-inline-error">{problem}</p>:null}
  {portal?<>
   {open?<p>Open. Share this address with donors: <a href={portal.url} target="_blank" rel="noreferrer">{portal.url}</a></p>:<p className="fr-help">Closed. No one can sign in.</p>}
   {!open&&!portal.emailReady?<p className="fr-note">It cannot be opened because email delivery is not set up.</p>
    :canWrite?<div className="fr-actions"><button type="button" disabled={busy} onClick={()=>save(open?'closed':'open')}>{open?'Close the donor portal':'Open the donor portal'}</button></div>
    :<p className="fr-help">Read-only while fundraising is suspended.</p>}
  </>:problem?<div className="fr-actions"><button type="button" onClick={()=>{setProblem('');setAttempt(attempt+1);}}>Try again</button></div>:<p role="status">Loading…</p>}
 </section>;
}
