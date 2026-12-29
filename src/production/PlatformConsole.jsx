import React,{useCallback,useEffect,useRef,useState} from 'react';
import {productionApi} from './productionApi.js';
import './production.css';
import './PlatformConsole.css';

export const STATUS={active:'Active',suspended:'Suspended',legal_hold:'Legal hold',export_pending:'Export pending',deletion_scheduled:'Deletion scheduled',closed:'Closed'};
// Mirrors the transitions the database function allows; it refuses anything else whatever this shows.
export const CHANGES={
 active:[['suspended','Suspend'],['legal_hold','Place legal hold']],
 suspended:[['active','Reactivate'],['legal_hold','Place legal hold']],
 legal_hold:[['suspended','Release to suspended']]
};
const EFFECT={
 suspended:'Members are signed out and cannot sign in. Connections and background jobs stop.',
 legal_hold:'Members are signed out and cannot sign in. Connections and background jobs stop. A hold is released to Suspended first.',
 active:'Members can sign in again.'
};
export const MODES={on:'On',read_only:'Read-only',off:'Off'};
const ACTIONS={'platform.function.control':'Function switched','platform.workspace.status':'Workspace status changed','platform.sign_in':'Operator signed in','platform.sign_out':'Operator signed out',
 'platform.sign_in_failed':'Operator sign-in failed','platform.operator.granted':'Operator added','platform.operator.revoked':'Operator removed',
 'tenant.provisioned':'Workspace created','production.bootstrap':'First workspace created'};
const when=value=>new Date(value).toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'});
const day=value=>new Date(value).toLocaleDateString(undefined,{dateStyle:'medium'});

function SignIn({client,onSignedIn,message}){
 const [challenge,setChallenge]=useState(''),[email,setEmail]=useState(''),[password,setPassword]=useState(''),[code,setCode]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState('');
 async function submit(event){
  event.preventDefault();setBusy(true);setError('');
  try{
   if(challenge){onSignedIn(await client.request('/platform/verify',{method:'POST',body:{challengeToken:challenge,code:code.trim()}}));return;}
   setChallenge((await client.request('/platform/login',{method:'POST',body:{email,password}})).challengeToken);setPassword('');
  }catch(failure){setError(failure.status===401?'Email, password or code is not correct.':failure.status===429?(challenge?'Too many attempts. Wait a few minutes, then start again.':'Too many attempts. Wait a few minutes, then try again.'):failure.message);}
  finally{setBusy(false);}
 }
 return <main className="platform-sign-in"><form onSubmit={submit}>
  <h1>Wimblo platform console</h1>
  <p>For Wimblo operators. Workspace members sign in at <a href="/">the workspace page</a>.</p>
  {message||error?<p role="alert" className="prod-inline-error">{error||message}</p>:null}
  {challenge?<label key="code">Authenticator or recovery code<input autoFocus autoComplete="one-time-code" required maxLength={17} value={code} onChange={event=>setCode(event.target.value)}/></label>
   :<><label>Email address<input type="email" autoComplete="username" required value={email} onChange={event=>setEmail(event.target.value)}/></label>
     <label>Password<input type="password" autoComplete="current-password" required value={password} onChange={event=>setPassword(event.target.value)}/></label></>}
  <button className="platform-primary" disabled={busy}>{busy?'Checking…':challenge?'Verify and open console':'Continue'}</button>
  {challenge?<button type="button" className="platform-quiet" disabled={busy} onClick={()=>{setChallenge('');setCode('');setError('');}}>Start again</button>:null}
 </form></main>;
}

function StatusForm({client,workspace,target,label,onDone,onCancel}){
 const [reason,setReason]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState('');
 async function submit(event){
  event.preventDefault();setBusy(true);setError('');
  try{
   await client.request(`/platform/workspaces/${workspace.tenantId}/status`,{method:'POST',body:{status:target,expectedVersion:workspace.lifecycleVersion,reason}});
   onDone(`${workspace.name} is now ${STATUS[target]}.`);
  }catch(failure){setError(failure.message);setBusy(false);}
 }
 return <form className="platform-change" onSubmit={submit} onKeyDown={event=>{if(event.key==='Escape'&&!busy)onCancel();}} aria-label={`${label}: ${workspace.name}`}>
  <p><strong>{label}: {workspace.name}.</strong> {EFFECT[target]}</p>
  <label>Reason, kept in the activity log<textarea autoFocus required minLength={3} maxLength={500} value={reason} onChange={event=>setReason(event.target.value)}/></label>
  {error?<p role="alert" className="prod-inline-error">{error}</p>:null}
  <div className="platform-actions">
   <button className="platform-primary" disabled={busy||reason.trim().length<3}>{busy?'Saving…':label}</button>
   <button type="button" className="platform-quiet" disabled={busy} onClick={onCancel}>Cancel</button>
  </div>
 </form>;
}

// What the operator has picked but not saved, as [key, mode] pairs.
export const changedFunctions=(functions,picked)=>functions.filter(item=>picked[item.key]&&picked[item.key]!==item.mode).map(item=>[item.key,picked[item.key]]);

function FunctionsPanel({client,workspace,onDone,onClose}){
 const [functions,setFunctions]=useState(null),[picked,setPicked]=useState({}),[reason,setReason]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const load=useCallback(async()=>{
  try{setFunctions((await client.request(`/platform/workspaces/${workspace.tenantId}/functions`)).functions);setError('');}
  catch(failure){setError(failure.message);}
 },[client,workspace.tenantId]);
 useEffect(()=>{load();},[load]);
 const changes=functions?changedFunctions(functions,picked):[];
 // Only modules the workspace has; a switch elsewhere would change nothing it can see.
 const modules=[...new Set((functions||[]).map(item=>item.module))].filter(module=>workspace.modules.includes(module));
 async function submit(event){
  event.preventDefault();setBusy(true);setError('');
  let saved=0;
  try{
   for(const [key,mode] of changes){await client.request(`/platform/workspaces/${workspace.tenantId}/functions/${key}`,{method:'POST',body:{mode,reason}});saved+=1;}
   setPicked({});setReason('');await load();
   onDone(`${saved} function${saved===1?'':'s'} changed for ${workspace.name}.`);
  }catch(failure){await load();setError(`${saved} of ${changes.length} saved. ${failure.message}`);}
  finally{setBusy(false);}
 }
 return <form className="platform-change platform-functions" onSubmit={submit} onKeyDown={event=>{if(event.key==='Escape'&&!busy&&!changes.length)onClose();}} aria-label={`Functions: ${workspace.name}`}>
  <p><strong>Functions: {workspace.name}.</strong> Off refuses the function. Read-only lets members look but not change. A change applies to their next action.</p>
  {!functions&&!error?<p role="status">Loading functions…</p>:null}
  {modules.map(module=><fieldset key={module}>
   <legend>{module[0].toUpperCase()+module.slice(1)}</legend>
   {functions.filter(item=>item.module===module).map(item=>{const mode=picked[item.key]||item.mode;return <label key={item.key} className={`is-${mode}${mode===item.mode?'':' is-changed'}`}>
    <span>{item.label}{mode===item.mode?null:<em> (not saved)</em>}</span>
    <select value={mode} disabled={busy} onChange={event=>setPicked(current=>({...current,[item.key]:event.target.value}))}>
     {Object.entries(MODES).map(([value,text])=><option key={value} value={value}>{text}</option>)}
    </select>
   </label>;})}
  </fieldset>)}
  {changes.length?<label>Reason, kept in the activity log<textarea required minLength={3} maxLength={500} value={reason} onChange={event=>setReason(event.target.value)}/></label>:null}
  {error?<div role="alert" className="prod-inline-error">{error} {functions?null:<button type="button" className="platform-quiet" onClick={load}>Try again</button>}</div>:null}
  <div className="platform-actions">
   <button className="platform-primary" disabled={busy||!changes.length||reason.trim().length<3}>{busy?'Saving…':changes.length?`Save ${changes.length} change${changes.length===1?'':'s'}`:'No changes to save'}</button>
   <button type="button" className="platform-quiet" disabled={busy} onClick={onClose}>{changes.length?'Discard and close':'Close'}</button>
  </div>
 </form>;
}

function Console({client,operator,onSignOut}){
 const [data,setData]=useState(null),[error,setError]=useState(''),[notice,setNotice]=useState(''),[change,setChange]=useState(null);
 const trigger=useRef(null);
 const load=useCallback(async()=>{
  setError('');
  try{
   const [list,activity]=await Promise.all([client.request('/platform/workspaces'),client.request('/platform/activity')]);
   setData({workspaces:list.workspaces,events:activity.events});
  }catch(failure){setError(failure.message);}
 },[client]);
 useEffect(()=>{load();},[load]);
 const close=()=>{setChange(null);requestAnimationFrame(()=>trigger.current?.focus());};
 const names=new Map((data?.workspaces||[]).map(item=>[item.tenantId,item.name]));
 return <div className="platform-shell">
  <header><strong>Wimblo platform console</strong><span>{operator.displayName}</span><button type="button" className="platform-quiet" onClick={onSignOut}>Sign out</button></header>
  <main>
   <h1>Workspaces</h1>
   <p className="platform-lead">Status and size only. Records inside a workspace are not visible here.</p>
   <p role="status" className={notice?'prod-notice':'sr-only'}>{notice}</p>
   {error?<div role="alert" className="prod-inline-error">{error} <button type="button" className="platform-quiet" onClick={load}>Try again</button></div>:null}
   {!data&&!error?<p role="status">Loading workspaces…</p>:null}
   {data&&!data.workspaces.length?<p>No workspaces yet. Create one with the <code>provision:tenant</code> command.</p>:null}
   {data?.workspaces.length?<table className="platform-table">
    <caption className="sr-only">Workspaces</caption>
    <thead><tr><th scope="col">Workspace</th><th scope="col">Status</th><th scope="col" className="platform-number">Members</th><th scope="col">Modules</th><th scope="col">Created</th><th scope="col">Manage</th></tr></thead>
    <tbody>{data.workspaces.map(workspace=><React.Fragment key={workspace.tenantId}>
     <tr>
      <th scope="row">{workspace.name}</th>
      <td data-label="Status"><span className={`platform-status is-${workspace.status}`}>{STATUS[workspace.status]||workspace.status}</span></td>
      <td data-label="Members" className="platform-number">{workspace.members}</td>
      <td data-label="Modules">{workspace.modules.join(', ')||'None'}</td>
      <td data-label="Created">{day(workspace.createdAt)}</td>
      <td data-label="Manage"><div className="platform-actions"><button type="button" className="platform-quiet" aria-label={`Functions of ${workspace.name}`} aria-expanded={change?.tenantId===workspace.tenantId&&change.target==='functions'}
       onClick={event=>{trigger.current=event.currentTarget;setNotice('');setChange({tenantId:workspace.tenantId,target:'functions'});}}>Functions</button>{(CHANGES[workspace.status]||[]).map(([target,label])=>
       <button key={target} type="button" className="platform-quiet" aria-label={`${label} ${workspace.name}`} aria-expanded={change?.tenantId===workspace.tenantId&&change.target===target}
        onClick={event=>{trigger.current=event.currentTarget;setNotice('');setChange({tenantId:workspace.tenantId,target,label});}}>{label}</button>)}</div></td>
     </tr>
     {change?.tenantId===workspace.tenantId?<tr className="platform-change-row"><td colSpan={6}>
      {change.target==='functions'?<FunctionsPanel client={client} workspace={workspace} onClose={close} onDone={message=>{setNotice(message);load();}}/>
      :<StatusForm key={change.target} client={client} workspace={workspace} target={change.target} label={change.label} onCancel={close}
       onDone={message=>{setChange(null);setNotice(message);load();}}/>}
     </td></tr>:null}
    </React.Fragment>)}</tbody>
   </table>:null}
   {data?<section aria-labelledby="platform-activity">
    <h2 id="platform-activity">Activity</h2>
    <p className="platform-lead">The 100 most recent operator actions and workspace creations.</p>
    {data.events.length?<table className="platform-table">
     <caption className="sr-only">Platform activity</caption>
     <thead><tr><th scope="col">When</th><th scope="col">What happened</th><th scope="col">By</th><th scope="col">Reason</th></tr></thead>
     <tbody>{data.events.map(item=><tr key={item.id}>
      <th scope="row">{when(item.at)}</th>
      <td data-label="What happened">{ACTIONS[item.action]||item.action}{names.has(item.tenantId)?`: ${names.get(item.tenantId)}`:item.subject?`: ${item.subject}`:''}{item.function?`, ${item.functionLabel||item.function}`:''}{item.to?` (${MODES[item.from]||STATUS[item.from]||item.from} to ${MODES[item.to]||STATUS[item.to]||item.to})`:''}</td>
      <td data-label="By">{item.actor||(item.action==='platform.sign_in_failed'?'Not signed in':'Command line')}</td>
      <td data-label="Reason">{item.reason||'None given'}</td>
     </tr>)}</tbody>
    </table>:<p>Nothing recorded yet.</p>}
   </section>:null}
  </main>
 </div>;
}

export default function PlatformConsole({client=productionApi}){
 const [session,setSession]=useState(undefined),[message,setMessage]=useState('');
 useEffect(()=>{
  document.title='Wimblo platform console';
  client.request('/platform/me').then(setSession).catch(failure=>{setSession(null);if(failure.status!==401)setMessage(failure.message);});
  return client.subscribeSession(()=>setSession(current=>{if(current)setMessage('Your session ended. Sign in again.');return current?null:current;}));
 },[client]);
 async function signOut(){
  setMessage('');
  try{await client.request('/platform/logout',{method:'POST',body:{}});client.clear();setSession(null);}
  catch(failure){if(failure.status!==401)setMessage(`Sign-out not confirmed. ${failure.message}`);}
 }
 if(session===undefined)return <main className="prod-state" role="status">Checking your session…</main>;
 if(!session)return <SignIn client={client} message={message} onSignedIn={value=>{setMessage('');setSession(value);}}/>;
 return <>{message?<p role="alert" className="prod-inline-error">{message}</p>:null}<Console client={client} operator={session.operator} onSignOut={signOut}/></>;
}
