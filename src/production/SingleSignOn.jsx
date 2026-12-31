// The owner's single sign-on setup: provider details, domain proof, a test, then turning it on.
import React,{useEffect,useRef,useState} from 'react';
import {signInAgain} from '../../shared/signInAgain.js';
import {SSO_MESSAGES} from './SsoSignIn.jsx';
import './WorkspaceConnection.css';
import './WorkspaceSystem.css';

const path='/crm/sso';
const PROVIDERS={
 google:{label:'Google Workspace',issuer:'https://accounts.google.com',steps:['In the Google Cloud console, open APIs and Services, then Credentials.','Create an OAuth client ID of type Web application.','Add the redirect address below to Authorized redirect URIs.','Copy the client ID and client secret into the fields here.']},
 microsoft:{label:'Microsoft Entra ID',issuer:'https://login.microsoftonline.com/YOUR-TENANT-ID/v2.0',steps:['In the Entra admin center, open App registrations and register a new application for your directory only.','Add the redirect address below as a Web redirect URI.','Under Token configuration, add the optional ID token claims email and xms_edov.','Create a client secret, then copy the Application (client) ID and the secret value here.','Replace YOUR-TENANT-ID in the issuer with your Directory (tenant) ID.']},
 okta:{label:'Okta',issuer:'https://YOUR-COMPANY.okta.com',steps:['In Okta Admin, create an app integration: OIDC, Web Application.','Add the redirect address below to Sign-in redirect URIs.','Assign the people who should sign in.','Copy the client ID and client secret here, and use your Okta address as the issuer.']},
 other:{label:'Another OpenID Connect provider',issuer:'https://',steps:['Register a confidential web application with the authorization code flow.','Add the redirect address below.','It must return the email and email_verified claims.']},
};
// Which provider's instructions to show for a saved issuer address.
const providerOf=issuer=>{
 let host='';try{host=new URL(issuer).hostname;}catch{return 'other';}
 if(host==='accounts.google.com')return 'google';
 if(host==='login.microsoftonline.com')return 'microsoft';
 return /\.(okta|oktapreview)\.com$/.test(host)?'okta':'other';
};
const testResult=()=>{
 if(typeof window==='undefined')return '';
 const found=new URLSearchParams(window.location?.hash?.slice(1)).get('sso-test');
 if(found)window.history.replaceState(window.history.state,'',window.location.pathname+(window.location.search||''));
 return found||'';
};
const failure=error=>signInAgain(error)||(error?.status===409?error.message:'That did not work. Refresh and try again.');

export default function SingleSignOn({client}){
 const [settings,setSettings]=useState(null),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState(''),[provider,setProvider]=useState('google'),[form,setForm]=useState({issuer:PROVIDERS.google.issuer,clientId:'',clientSecret:''}),[domain,setDomain]=useState(''),[open,setOpen]=useState(false);
 const alive=useRef(true);
 const adopt=next=>{
  setSettings(next);
  if(!next.connection)return;
  setProvider(providerOf(next.connection.issuer));setForm({issuer:next.connection.issuer,clientId:next.connection.clientId,clientSecret:''});
 };
 async function load(){
  setError('');
  try{const next=await client.request(path);if(alive.current)adopt(next);}
  catch(cause){if(alive.current)setError(signInAgain(cause)||'Single sign-on settings are unavailable. Refresh to try again.');}
 }
 useEffect(()=>{
  alive.current=true;
  const tested=testResult();
  if(tested==='ok')setNotice('The test sign-in worked. You can now turn single sign-on on.');
  else if(tested)setError(SSO_MESSAGES[tested]||'The test sign-in did not work.');
  if(tested)setOpen(true);
  load();
  return()=>{alive.current=false;};
 },[client]);
 async function send(route,body,done){
  setBusy(true);setError('');setNotice('');
  try{
   const result=await client.request(path+route,{method:'POST',body});
   if(!alive.current)return false;
   if(result.redirect){window.location.assign(result.redirect);return true;}
   adopt(result);setNotice(done);return true;
  }catch(cause){if(alive.current)setError(failure(cause));return false;}
  finally{if(alive.current)setBusy(false);}
 }
 if(!settings)return <section className="workspace-connection" aria-labelledby="sso-title"><h2 id="sso-title">Single sign-on</h2>
  {error?<><p className="prod-inline-error" role="alert">{error}</p><button type="button" onClick={load}>Refresh single sign-on</button></>:<p role="status">Loading…</p>}</section>;
 const {connection,domains,links,redirectUri}=settings,version=connection?.version??0,verified=domains.some(item=>item.verified);
 const status=connection?.enabled?(connection.required?'On and required':'On'):'Off';
 const choose=event=>{const next=event.target.value;setProvider(next);if(!connection)setForm(current=>({...current,issuer:PROVIDERS[next].issuer}));};
 const field=name=>event=>setForm(current=>({...current,[name]:event.target.value}));
 return <section className="workspace-connection" aria-labelledby="sso-title">
  <div className="connection-actions">
   <h2 id="sso-title">Single sign-on</h2>
   <button type="button" aria-expanded={open} onClick={()=>setOpen(value=>!value)}>{open?'Close setup':'Set up single sign-on'}</button>
  </div>
  <p>Let your team sign in with their work account from Google, Microsoft or Okta. Status: <strong>{status}</strong>.</p>
  {error?<p className="prod-inline-error" role="alert">{error}</p>:null}
  {notice?<p role="status">{notice}</p>:null}
  {open?<>
   <div className="connection-panel">
    <h3>1. Connect your provider</h3>
    <label>Provider<select value={provider} onChange={choose}>{Object.entries(PROVIDERS).map(([key,item])=><option key={key} value={key}>{item.label}</option>)}</select></label>
    <ol>{PROVIDERS[provider].steps.map(step=><li key={step}>{step}</li>)}</ol>
    <label>Redirect address<input readOnly value={redirectUri}/></label>
    <p>This address belongs to your workspace only. Copy all of it into your provider.</p>
    <form className="connection-panel" onSubmit={event=>{event.preventDefault();send('/connection',{issuer:form.issuer.trim(),clientId:form.clientId.trim(),...(form.clientSecret?{clientSecret:form.clientSecret}:{}),expectedVersion:version},'Saved. Single sign-on stays off until you test it and turn it on.');}}>
     <label>Issuer address<input required value={form.issuer} onChange={field('issuer')}/></label>
     <label>Client ID<input required autoComplete="off" value={form.clientId} onChange={field('clientId')}/></label>
     <label>{connection?'Client secret (leave empty to keep the saved one)':'Client secret'}<input type="password" autoComplete="new-password" required={!connection} value={form.clientSecret} onChange={field('clientSecret')}/></label>
     <button type="submit" disabled={busy}>Save provider details</button>
    </form>
   </div>
   <div className="connection-panel">
    <h3>2. Prove you own your email domain</h3>
    <p>Add the TXT record shown to your domain’s DNS, then choose Verify. Only people with an address on a verified domain can use single sign-on.</p>
    <ul>{domains.map(item=><li key={item.domain}>
     <div><strong>{item.domain}</strong> — {item.verified?'Verified':'Waiting for the DNS record'}
      {item.verified?null:<dl><dt>Name</dt><dd>{item.recordName}</dd><dt>Value</dt><dd>{item.recordValue}</dd></dl>}</div>
     {item.verified?null:<button type="button" disabled={busy} onClick={()=>send('/domains/verify',{domain:item.domain},`${item.domain} is verified.`)}>Verify {item.domain}</button>}
     <button type="button" disabled={busy} onClick={()=>{if(window.confirm(`Remove ${item.domain}? People on this domain will no longer sign in with single sign-on.`))send('/domains/remove',{domain:item.domain},`${item.domain} removed.`);}}>Remove {item.domain}</button>
    </li>)}</ul>
    <form className="connection-actions" onSubmit={async event=>{event.preventDefault();if(await send('/domains',{domain:domain.trim()},'Domain added. Add its TXT record, then verify it.'))setDomain('');}}>
     <label>Email domain<input required placeholder="example.org" value={domain} onChange={event=>setDomain(event.target.value)}/></label>
     <button type="submit" disabled={busy}>Add domain</button>
    </form>
   </div>
   <div className="connection-panel">
    <h3>3. Test, then turn on</h3>
    <p>The test takes you to your provider and back. It changes nothing about who is signed in.</p>
    <button type="button" disabled={busy||!connection||!verified} onClick={()=>send('/test',{},'')}>Test sign-in</button>
    <div className="connection-actions">
     {connection?.enabled
      ?<button type="button" disabled={busy} onClick={()=>{if(window.confirm('Turn single sign-on off? People signed in with it are signed out.'))send('/policy',{enabled:false,required:false,expectedVersion:version},'Single sign-on is off.');}}>Turn single sign-on off</button>
      :<button type="button" disabled={busy||!connection?.tested||!verified} onClick={()=>send('/policy',{enabled:true,required:false,expectedVersion:version},'Single sign-on is on.')}>Turn single sign-on on</button>}
     {connection?.enabled&&!connection.required?<button type="button" disabled={busy} onClick={()=>{if(window.confirm('Require single sign-on? Everyone except owners whose address is on a verified domain can no longer sign in with a password, and is signed out now. Owners keep password sign-in so you cannot be locked out.'))send('/policy',{enabled:true,required:true,expectedVersion:version},'Single sign-on is now required.');}}>Require single sign-on</button>:null}
     {connection?.required?<button type="button" disabled={busy} onClick={()=>send('/policy',{enabled:true,required:false,expectedVersion:version},'Passwords are allowed again.')}>Stop requiring it</button>:null}
    </div>
    <p>Owners can always sign in with their password and two-step code, in case your provider is unavailable. Wimblo’s two-step verification still applies after single sign-on. People still need an invitation: signing in never creates an account.</p>
   </div>
   {links.length?<div className="connection-panel">
    <h3>Linked accounts</h3>
    <ul>{links.map(item=><li key={item.identityId}><div>{item.email}</div><button type="button" disabled={busy} onClick={()=>{if(window.confirm(`Unlink ${item.email}? Their next single sign-on links the account again.`))send('/unlink',{identityId:item.identityId},`${item.email} unlinked.`);}}>Unlink {item.email}</button></li>)}</ul>
   </div>:null}
   {connection?<button type="button" disabled={busy} onClick={()=>{if(window.confirm('Remove the provider details? Single sign-on stops and people signed in with it are signed out.'))send('/connection/remove',{expectedVersion:version},'Provider details removed.');}}>Remove provider details</button>:null}
  </>:null}
 </section>;
}
