import React,{useEffect,useRef,useState} from 'react';
import FundraisingDialog from './FundraisingDialog.jsx';
import {PeopleSearch} from './EventsDialog.jsx';
import {LoadMore,usePages} from './VolunteerPages.jsx';

const base='/volunteer';
const STATE={pending:['Waiting','is-waitlisted'],approved:['Approved','is-confirmed'],declined:['Declined','is-cancelled']};
const Badge=({words,tone})=><span className={'ev-badge '+tone}>{words}</span>;

function standing({state,daysLeft}){
 if(state==='revoked')return ['Revoked','is-cancelled'];
 if(state==='expired')return ['Expired','is-cancelled'];
 if(state==='upcoming')return ['Not yet valid','is-waitlisted'];
 if(daysLeft===null||daysLeft>30)return ['Current','is-confirmed'];
 return [daysLeft===0?'Expires today':`Expires in ${daysLeft} ${daysLeft===1?'day':'days'}`,'is-waitlisted'];
}

const trimmed=value=>String(value??'').trim();
// Each action: dialog title, button, fields it asks for, and the request it sends.
const actions={
 apply:{title:'New volunteer application',button:'Submit application',path:()=>base+'/applications',body:v=>({partyId:v.person.partyId})},
 approve:{title:'Approve application',button:'Approve application',path:item=>`${base}/applications/${item.applicationId}/approve`,
  body:(v,item)=>({expectedVersion:item.version})},
 decline:{title:'Decline application',button:'Decline application',danger:true,reason:true,path:item=>`${base}/applications/${item.applicationId}/decline`,
  body:(v,item)=>({expectedVersion:item.version,reason:trimmed(v.reason)})},
 addType:{title:'New qualification type',button:'Save type',name:true,path:()=>base+'/qualification-types',body:v=>({name:trimmed(v.name)})},
 editType:{title:'Edit qualification type',button:'Save type',name:true,active:true,method:'PUT',path:item=>`${base}/qualification-types/${item.typeId}`,
  body:(v,item)=>({expectedVersion:item.version,name:trimmed(v.name),active:v.active})},
 verify:{title:'Record qualification',button:'Save qualification',type:true,dates:true,path:item=>`${base}/people/${item.partyId}/qualifications`,
  body:v=>({typeId:v.typeId,validFrom:v.validFrom,expiresOn:v.expiresOn||null})},
 renew:{title:'Renew qualification',button:'Save renewal',dates:true,path:item=>`${base}/qualifications/${item.qualificationId}/renew`,
  body:(v,item)=>({expectedVersion:item.version,validFrom:v.validFrom,expiresOn:v.expiresOn||null})},
 revoke:{title:'Revoke qualification',button:'Revoke qualification',danger:true,reason:true,path:item=>`${base}/qualifications/${item.qualificationId}/revoke`,
  body:(v,item)=>({expectedVersion:item.version,reason:trimmed(v.reason)})}
};
export function qualificationRequest(action,values,item){
 const {path,method='POST',body}=actions[action];
 return {path:path(item),method,body:{requestId:crypto.randomUUID(),...body(values,item)}};
}

function refusal(status){
 if(status===401||status===403)return 'Sign out and sign in again, then check your access to Volunteer.';
 if(status===404)return 'This record is unavailable. Close and refresh.';
 if(status===409)return 'This could not be saved. The record may have changed or already exist, or the person may be inactive. Close, refresh and check.';
 return 'Check the dates, names and reason entered.';
}

export function RecordDialog({action,item,types=[],client,onClose,onSaved}){
 const config=actions[action];
 const [values,setValues]=useState(()=>({person:null,reason:'',name:item?.name??'',active:item?.active??true,typeId:'',
  validFrom:item?.validFrom??'',expiresOn:item?.expiresOn??''}));
 // Kept after an unconfirmed save, so that the retry is the same request.
 const [pending,setPending]=useState(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const feedback=useRef(null),flight=useRef(false);
 useEffect(()=>{if(error)feedback.current?.focus();},[error]);
 const set=(name,value)=>{setValues(old=>({...old,[name]:value}));setError('');};
 const bind=name=>({name,value:values[name],onChange:e=>set(name,e.target.value)});
 async function submit(e){
  e.preventDefault();
  if(flight.current)return;
  const request=pending??qualificationRequest(action,values,item);
  flight.current=true;setBusy(true);setError('');
  try{
   await client.request(request.path,{method:request.method,body:request.body});
   onSaved();
  }catch(err){
   const known=[400,401,403,404,409].includes(err?.status);
   setPending(known?null:request);
   setError(err?.code==='PARTY_MERGED'?err.message:known?refusal(err.status):'Save unconfirmed. Retry this exact request to check the result.');
  }finally{flight.current=false;setBusy(false);}
 }
 return <FundraisingDialog title={config.title} idPrefix="volunteer-record" onClose={onClose}>
  <form className="ev-form" aria-label={config.title} onSubmit={submit}>
   {item?.displayName?<div className="ev-info"><strong>{item.displayName}</strong></div>:null}
   <fieldset disabled={Boolean(pending||busy)}>
    {action==='apply'?<PeopleSearch client={client} person={values.person} choose={person=>set('person',person)}/>:null}
    {action==='approve'?<p>Approving records your decision. It does not sign the person up for a shift or send a message.</p>:null}
    {config.name?<label>Type name<input data-autofocus="" required maxLength={160} {...bind('name')}/></label>:null}
    {config.active?<label><input type="checkbox" checked={values.active} onChange={e=>set('active',e.target.checked)}/>In use</label>:null}
    {config.type?<label>Qualification type<select data-autofocus="" required {...bind('typeId')}>
     <option value="">Choose a type</option>
     {types.filter(type=>type.active).map(type=><option key={type.typeId} value={type.typeId}>{type.name}</option>)}
    </select></label>:null}
    {config.dates?<>
     <label>Valid from<input type="date" required {...bind('validFrom')}/></label>
     <label>Expires on (leave empty if it does not expire)<input type="date" min={values.validFrom||undefined} {...bind('expiresOn')}/></label>
     <p>Record only the dates you checked. Do not enter card numbers or health details.</p>
    </>:null}
    {config.reason?<label>Reason<input data-autofocus="" required minLength={3} maxLength={500} {...bind('reason')}/></label>:null}
   </fieldset>
   {busy?<p role="status">Saving…</p>:null}
   {error?<p role="alert" className="prod-inline-error" ref={feedback} tabIndex={-1}>{error}</p>:null}
   <div className="fr-actions">
    <button type="submit" className={config.danger?'prod-danger':''} disabled={busy||action==='apply'&&!values.person}>{pending?'Retry save':config.button}</button>
    <button type="button" className="prod-secondary" onClick={onClose}>Go back</button>
   </div>
  </form>
 </FundraisingDialog>;
}

export function ApplicationList({items,act}){
 return <ul className="ev-list" aria-label="Volunteer applications">{items.map(item=>{
  const [words,tone]=STATE[item.state],row='vol-application-'+item.applicationId;
  return <li className="ev-line" key={item.applicationId}>
   <div className="ev-info" id={row}>
    <div className="ev-title"><strong>{item.displayName}</strong><Badge {...{words,tone}}/></div>
    <small>Submitted {item.submittedAt.slice(0,10)}</small>
    {item.reason?<small>Reason: {item.reason}</small>:null}
   </div>
   {item.state==='pending'?<div className="ev-actions">
    <button type="button" aria-describedby={row} onClick={()=>act('approve',item)}>Approve</button>
    <button type="button" className="prod-secondary" aria-describedby={row} onClick={()=>act('decline',item)}>Decline</button>
   </div>:null}
  </li>;
 })}</ul>;
}

export function QualificationList({items,act}){
 return <ul className="ev-list" aria-label="Qualifications">{items.map(item=>{
  const [words,tone]=standing(item),row='vol-qualification-'+item.qualificationId;
  return <li className="ev-line" key={item.qualificationId}>
   <div className="ev-info" id={row}>
    <div className="ev-title"><strong>{item.name}</strong><Badge {...{words,tone}}/></div>
    <span>Valid from {item.validFrom}{item.expiresOn?' to '+item.expiresOn:', no expiry'}</span>
    {item.state==='revoked'&&item.reason?<small>Reason: {item.reason}</small>:null}
   </div>
   <div className="ev-actions">
    <button type="button" className="prod-secondary" aria-describedby={row} onClick={()=>act('renew',item)}>Renew</button>
    {item.state!=='revoked'?<button type="button" className="prod-secondary" aria-describedby={row} onClick={()=>act('revoke',item)}>Revoke</button>:null}
   </div>
  </li>;
 })}</ul>;
}

export function RequirementList({items,admin,change}){
 return <ul className="ev-list" aria-label="Required qualifications">{items.map(item=><li key={item.typeId}>
  <label><input type="checkbox" checked={item.required} disabled={!admin} onChange={()=>change(item)}/>{item.name}</label>
 </li>)}</ul>;
}

// Loads one unpaged resource; `reload` reads it again.
function useResource(client,path){
 const [state,setState]=useState({data:null,failed:false}),[revision,setRevision]=useState(0);
 useEffect(()=>{
  const controller=new AbortController();
  setState({data:null,failed:false});
  if(path)client.request(path,{signal:controller.signal}).then(
   data=>{if(!controller.signal.aborted)setState({data,failed:false});},
   ()=>{if(!controller.signal.aborted)setState({data:null,failed:true});});
  return ()=>controller.abort();
 },[client,path,revision]);
 return {...state,reload:()=>setRevision(value=>value+1)};
}
function Loading({resource,noun}){
 if(resource.failed)return <div className="prod-inline-error" role="alert">Could not load {noun}. <button type="button" onClick={resource.reload}>Retry</button></div>;
 return resource.data?null:<p role="status">Loading {noun}…</p>;
}

export function OpportunityRequirements({client,opportunityId,admin,onChanged}){
 const resource=useResource(client,`${base}/opportunities/${opportunityId}/requirements`);
 const [error,setError]=useState(''),flight=useRef(false);
 async function change(item){
  if(flight.current)return;
  flight.current=true;setError('');
  try{
   await client.request(`${base}/opportunities/${opportunityId}/requirements/${item.typeId}`,
    {method:'PUT',body:{requestId:crypto.randomUUID(),expectedVersion:item.version,required:!item.required}});
   onChanged?.();
  }catch(err){setError([401,403].includes(err?.status)?refusal(err.status):'Could not confirm the change. Check the list below.');}
  finally{flight.current=false;resource.reload();}
 }
 const items=resource.data?.items;
 return <section className="ev-panel ev-stack" aria-label="Qualification requirements">
  <h3>Required qualifications</h3>
  <p>A volunteer needs every ticked qualification, current for the whole shift, to sign up or move off the waitlist. Existing assignments are kept and marked.</p>
  <Loading resource={resource} noun="requirements"/>
  {error?<p role="alert" className="prod-inline-error">{error}</p>:null}
  {items&&!items.length?<p>No qualification types yet. An administrator can add them from the opportunities list.</p>:null}
  {items?<RequirementList {...{items,admin,change}}/>:null}
 </section>;
}

export function VolunteerRecords({client,admin}){
 const [filter,setFilter]=useState(''),[person,setPerson]=useState(null),[dialog,setDialog]=useState(null);
 const applications=usePages((cursor,signal)=>client.request(base+'/applications?'+new URLSearchParams({...(filter?{state:filter}:{}),...(cursor?{cursor}:{})}),{signal}),row=>row.applicationId);
 useEffect(()=>{applications.reload();return applications.stop;},[client,filter]);
 const types=useResource(client,base+'/qualification-types');
 const held=useResource(client,person?`${base}/people/${person.partyId}/qualifications`:null);
 const act=(action,item)=>setDialog({action,item});
 const saved=()=>{setDialog(null);applications.reload();types.reload();held.reload();};
 return <>
  <section className="ev-panel ev-stack" aria-label="Volunteer applications">
   <div className="ev-line"><h2>Applications</h2><button type="button" onClick={()=>act('apply')}>New application</button></div>
   <label>Application status<select value={filter} onChange={e=>setFilter(e.target.value)}>
    <option value="">All statuses</option>
    {Object.entries(STATE).map(([value,[words]])=><option key={value} value={value}>{words}</option>)}
   </select></label>
   <ApplicationList items={applications.items} act={act}/>
   <LoadMore pages={applications} noun="applications" one="application" summary={applications.loaded&&!applications.items.length?'No applications.':''}/>
  </section>
  <section className="ev-panel ev-stack" aria-label="Volunteer qualifications">
   <h2>Qualifications</h2>
   {dialog?.action==='apply'?null:<PeopleSearch client={client} person={person} choose={setPerson}/>}
   {person?<>
    <Loading resource={held} noun="qualifications"/>
    {held.data&&!held.data.items.length?<p>No qualifications recorded.</p>:null}
    {held.data?<QualificationList items={held.data.items} act={act}/>:null}
    <div className="ev-actions"><button type="button" onClick={()=>act('verify',{partyId:person.partyId,displayName:person.displayName})}>Record qualification</button></div>
   </>:null}
  </section>
  <section className="ev-panel ev-stack" aria-label="Qualification types">
   <div className="ev-line"><h2>Qualification types</h2>{admin?<button type="button" onClick={()=>act('addType')}>New type</button>:null}</div>
   <Loading resource={types} noun="qualification types"/>
   {types.data&&!types.data.items.length?<p>No qualification types. Nothing is required until an administrator adds one and ticks it on an opportunity.</p>:null}
   <ul className="ev-list" aria-label="Qualification types">{(types.data?.items??[]).map(type=><li className="ev-line" key={type.typeId}>
    <div className="ev-title"><strong>{type.name}</strong>{type.active?null:<Badge words="Not in use" tone="is-cancelled"/>}</div>
    {admin?<button type="button" className="prod-secondary" aria-label={'Edit '+type.name} onClick={()=>act('editType',type)}>Edit</button>:null}
   </li>)}</ul>
  </section>
  {dialog?<RecordDialog {...dialog} client={client} types={types.data?.items??[]} onClose={saved} onSaved={saved}/>:null}
 </>;
}
