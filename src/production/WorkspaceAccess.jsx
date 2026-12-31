import React,{useEffect,useRef,useState} from 'react';
import {signInAgain} from '../../shared/signInAgain.js';

const roles={admin:'Admin',staff:'Staff',viewer:'Viewer'};
const identifier=value=>typeof value==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
const valid=row=>identifier(row?.identityId)&&typeof row.displayName==='string'&&row.displayName.trim()
  &&Object.hasOwn(roles,row.role)&&['active','suspended'].includes(row.status)&&Number.isSafeInteger(row.version)&&row.version>0;
const initial={members:[],nextCursor:null,loaded:false,busy:'',choice:null,review:null,error:'',notice:''};
const denied='Managing access requires an active owner and a recent sign-in. Sign in again and refresh members.';

export default function WorkspaceAccess({client,role,identityId}){
  const [state,setState]=useState(initial);
  const session=useRef(null),heading=useRef(null),message=useRef(null),trigger=useRef(null);
  const allowed=role==='owner'&&identifier(identityId);
  const current=token=>allowed&&token&&session.current===token&&token.client===client&&token.identityId===identityId;
  function update(token,patch){
    if(!current(token))return;
    token.state={...token.state,...patch};
    setState(token.state);
  }

  async function load(cursor=null,notice=''){
    const token=session.current;
    if(!current(token)||token.state.busy||token.state.review||cursor&&cursor!==token.state.nextCursor)return;
    const previous=cursor?token.state.members:[];
    update(token,{...initial,members:previous,busy:'Loading members…'});
    try{
      const data=await client.request('/auth/members?limit=25'+(cursor?'&cursor='+encodeURIComponent(cursor):''),{signal:token.controller.signal});
      if(!current(token))return;
      if(!Array.isArray(data?.members)||data.members.length>25||!(data.nextCursor===null||identifier(data.nextCursor)&&data.nextCursor!==cursor))throw new Error();
      const rows=data.members.filter(row=>row?.identityId!==identityId&&row?.role!=='owner'&&row?.status!=='revoked');
      const members=[...previous,...rows];
      if(!rows.every(valid)||new Set(members.map(row=>row.identityId)).size!==members.length)throw new Error();
      update(token,{members,nextCursor:data.nextCursor,loaded:true,busy:'',notice});
    }catch(e){
      update(token,{...initial,error:signInAgain(e)||([401,403].includes(e?.status)?denied:'Members are unavailable. Refresh members to try again.')});
    }
  }
  useEffect(()=>{
    if(!allowed)return;
    const token={client,identityId,controller:new AbortController(),state:initial};
    session.current=token;load();
    return()=>{session.current=null;token.controller.abort();};
  },[client,role,identityId]);
  useEffect(()=>{
    if(state.review)heading.current?.focus();
    else if(state.error||state.notice)message.current?.focus();
    else if(!state.busy&&trigger.current)trigger.current.focus();
    if(!state.review)trigger.current=null;
  },[state.review,state.error,state.notice,state.busy]);

  function edit(row,choice){
    const token=session.current;
    if(!current(token)||token.state.busy||token.state.review||!token.state.members.includes(row))return;
    update(token,{choice:choice!==row.role&&Object.hasOwn(roles,choice)?{row,value:choice}:null,notice:''});
  }
  function review(row,field,source){
    const token=session.current;
    if(!current(token)||token.state.busy||token.state.review||!token.state.members.includes(row))return;
    const choice=token.state.choice;
    const value=field==='status'?(row.status==='active'?'suspended':'active'):choice?.row===row?choice.value:null;
    if(!value)return;
    trigger.current=source;
    update(token,{review:{row,field,value},notice:''});
  }
  function cancel(change){
    const token=session.current;
    if(current(token)&&!token.state.busy&&token.state.review===change)update(token,{review:null});
  }
  async function confirm(change){
    const token=session.current;
    if(!current(token)||token.state.busy||token.state.review!==change)return;
    const {row,field,value}=change,other=field==='role'?'status':'role';
    update(token,{busy:'Updating access…'});
    try{
      const {member}=await client.request('/auth/members/'+row.identityId,{method:'PATCH',signal:token.controller.signal,body:{expectedVersion:row.version,[field]:value}});
      if(!current(token))return;
      if(!valid(member)||member.identityId!==row.identityId||member.version!==row.version+1||member[field]!==value||member[other]!==row[other])throw new Error();
      update(token,{members:token.state.members.map(item=>item===row?member:item),choice:null,review:null,busy:'',
        notice:field==='role'?`${member.displayName} now has the ${roles[value]} role.`:`Access ${value==='active'?'reactivated':'suspended'} for ${member.displayName}.`});
    }catch(e){
      if(!current(token))return;
      // Refused for an old sign-in, so nothing changed: the members and the choice stay.
      if(signInAgain(e))return update(token,{busy:'',review:null,error:signInAgain(e)});
      update(token,{...initial});
      if(e?.status===409)return load(null,'Member access changed. Review the latest members before making another change.');
      update(token,{error:[401,403].includes(e?.status)?denied:'We could not confirm the change. Refresh members to check current access.'});
    }
  }
  if(!allowed)return null;
  const visible=current(session.current)&&session.current.state===state?state:initial;
  const {members,nextCursor,loaded,busy,choice,review:change,error,notice}=visible;
  const locked=!!busy||!!change;
  const actions={display:'flex',gap:'.6rem',alignItems:'end',flexWrap:'wrap'};
  return <section className="workspace-settings" aria-labelledby="access-heading" style={{minWidth:0,overflowWrap:'anywhere',marginBlockStart:'1.5rem'}}>
    <h2 id="access-heading">Workspace access</h2>
    <p>Review changes to admins, staff and viewers before applying them.</p>
    <button type="button" disabled={locked} onClick={()=>load(null,'Member list refreshed.')}>Refresh members</button>
    {busy?<p role="status">{busy}</p>:null}
    {error?<p tabIndex={-1} ref={message} role="alert" className="prod-inline-error">{error}</p>:null}
    {notice?<p tabIndex={-1} ref={message} role="status">{notice}</p>:null}
    {loaded&&!members.length&&!nextCursor?<p role="status">No other members to manage.</p>:null}
    {members.length?<ul aria-label="Workspace members" style={{listStyle:'none',padding:0}}>
      {members.map(row=>{
        const id='member-'+row.identityId,selected=choice?.row===row?choice.value:row.role;
        return <li key={row.identityId} style={{borderTop:'1px solid var(--line)',paddingBlock:'1rem'}}>
          <div id={id}><strong>{row.displayName}</strong> · {roles[row.role]} · {row.status==='active'?'Active':'Suspended'}<br/>
            <small>Member ID {row.identityId}</small></div>
          <div style={{...actions,marginBlockStart:'.75rem'}}>
            <div className="report-field" style={{minWidth:0}}>
              <label htmlFor={id+'-role'}>Role for {row.displayName}</label>
              <select style={{minWidth:0,maxWidth:'100%',padding:'.5rem',borderRadius:7,border:'1px solid var(--river)',background:'var(--paper)',color:'var(--ink)'}} id={id+'-role'} aria-describedby={id} value={selected} disabled={locked} onChange={event=>edit(row,event.target.value)}>
                {Object.entries(roles).map(([value,label])=><option key={value} value={value}>{label}</option>)}
              </select>
            </div>
            <button type="button" aria-describedby={id} style={selected===row.role?{opacity:.65,cursor:'not-allowed'}:undefined} disabled={locked||selected===row.role} onClick={event=>review(row,'role',event.currentTarget)}>Change role</button>
            <button type="button" className="prod-secondary" aria-describedby={id} disabled={locked} onClick={event=>review(row,'status',event.currentTarget)}>
              {row.status==='active'?'Suspend access':'Reactivate access'}
            </button>
          </div>
          {change?.row===row?<div role="group" aria-labelledby="access-review">
            <h3 tabIndex={-1} ref={heading} id="access-review">Review access for {row.displayName}</h3>
            <p id="access-impact">{change.field==='role'?`Change the role from ${roles[row.role]} to ${roles[change.value]}?`
              :change.value==='suspended'?'Suspend access to this workspace? This member will lose access until reactivated.'
                :`Restore access to this workspace with the ${roles[row.role]} role?`} This change ends this member’s active sessions in this workspace.</p>
            <div style={actions}>
              <button type="button" aria-describedby={id+' access-impact'} disabled={!!busy} onClick={()=>confirm(change)}>Confirm change</button>
              <button type="button" className="prod-secondary" disabled={!!busy} onClick={()=>cancel(change)}>Cancel</button>
            </div>
          </div>:null}
        </li>;
      })}
    </ul>:null}
    {nextCursor?<button type="button" disabled={locked} onClick={()=>load(nextCursor)}>Load more members</button>:null}
  </section>;
}
