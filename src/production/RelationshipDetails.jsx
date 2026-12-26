import {signInAgain} from '../../shared/signInAgain.js';
import {STALE_RECORD} from '../../shared/staleRecord.js';
import React,{useEffect,useRef,useState} from 'react';
import {survivorLink} from './recordLink.js';
import './RelationshipDetails.css';

// Correcting saved details and contacts. The server keeps only the names of changed fields and the reason,
// so the reason must not repeat an old value.
const FIELDS={
  person:[['firstName','First name',120,'Enter a first name.'],['middleName','Middle name',120],['lastName','Last name',160,'Enter a last name.'],
    ['preferredName','Preferred name',160],['birthDate','Birth date'],['deceased','This person has died']],
  organization:[['legalName','Legal name',240,'Enter a legal name.'],['domain','Domain',253],['industry','Industry',120]]
};
export const SHORT_REASON='Give a reason of at least 10 characters.';

export function failure(error){
  if(signInAgain(error))return signInAgain(error);
  if(error?.status===409)return error.message;
  if([401,403].includes(error?.status))return 'Check your access and sign in again before editing.';
  if([400,404,422].includes(error?.status))return 'Check your entries and try again.';
  return 'We could not confirm the change. Check your connection and try again.';
}

// One place for the focus rules: the first field on open, the opening button on cancel,
// the first invalid field on an error, and the notice after a save.
// Reload is offered only when reading again can help.
export const isStale=error=>error?.status===409&&error.message===STALE_RECORD;

export function useFocus(){
  const root=useRef(null),target=useRef(null);
  useEffect(()=>{
    const selector=target.current;if(!selector)return;
    const found=root.current?.querySelector(selector);
    if(found){target.current=null;found.focus();}
  });
  return [root,selector=>{target.current=selector;}];
}

// Called as functions, so their controls are part of the form's own tree.
export function reasonField({id,value,invalid,onChange}){
  return <div className="details-field">
    <label htmlFor={id}>Why are you changing this?</label>
    <p id={id+'-hint'}>Do not type the old value here.</p>
    <textarea id={id} name="reason" value={value} maxLength={1000} onChange={onChange} aria-invalid={invalid||undefined} aria-describedby={id+'-hint'}/>
  </div>;
}

export function problems({errors,message,onReload}){
  const list=Object.values(errors);
  if(!list.length&&!message)return null;
  return <div role="alert" className="prod-inline-error" tabIndex={-1}>
    {message?<p>{message}</p>:null}
    {list.length?<ul>{list.map(text=><li key={text}>{text}</li>)}</ul>:null}
    {onReload?<button type="button" onClick={onReload}>Reload saved details</button>:null}
  </div>;
}

const draftOf=party=>{
  const saved=party.person||party.organization;
  return {...Object.fromEntries(FIELDS[party.partyType].map(([name])=>
    [name,name==='deceased'?saved.isDeceased:saved[name]??''])),alsoName:true,reason:''};
};
const listName=(party,values)=>party.partyType==='person'
  ?[String(values.preferredName||'').trim()||String(values.firstName||'').trim(),String(values.lastName||'').trim()].filter(Boolean).join(' ')
  :String(values.legalName||'').trim();

export default function RelationshipDetails({client,party,writable=false,onSaved}){
  const [state,setState]=useState({draft:null,errors:{},message:'',conflict:false,busy:false,notice:''});
  const [root,focus]=useFocus();
  const saved=party.person||party.organization;
  if(!writable||party.status==='merged'||!saved||!FIELDS[party.partyType])return null;
  const {draft,errors,message,conflict,busy,notice,survivor}=state;
  const update=patch=>setState(current=>({...current,...patch}));
  const closed={draft:null,errors:{},message:'',conflict:false,busy:false,survivor:null};
  const id='details-'+party.partyId;

  function open(){update({draft:draftOf(party),notice:''});focus('input');}
  function cancel(){update(closed);focus('[data-open]');}
  function change({target}){
    const {name,type,checked,value}=target;
    update({draft:{...draft,[name]:name==='deceased'||name==='alsoName'||type==='checkbox'?checked:value},message:''});
  }
  const newName=draft?listName(party,draft):'';
  const offerName=Boolean(draft&&newName&&newName!==listName(party,draftOf(party))&&newName!==party.displayName);

  async function submit(event){
    event.preventDefault();
    if(busy)return;
    const changes={},found={},before=draftOf(party);
    for(const [name,label,max,missing] of FIELDS[party.partyType]){
      const value=typeof draft[name]==='string'?draft[name].trim():draft[name];
      if(missing&&!value)found[name]=missing;
      else if(max&&value.length>max)found[name]=`${label} is too long. Use at most ${max} characters.`;
      if(value!==before[name])changes[name]=value===''?null:value;
    }
    if(changes.birthDate&&changes.birthDate>new Date().toISOString().slice(0,10))found.birthDate='Birth date cannot be in the future.';
    const nothing=!Object.keys(changes).length;
    if(!nothing&&draft.reason.trim().length<10)found.reason=SHORT_REASON;
    if(nothing||Object.keys(found).length){
      update({errors:found,message:nothing?'Nothing changed.':''});
      focus(Object.keys(found).length?`[name="${Object.keys(found)[0]}"]`:'[role="alert"]');
      return;
    }
    update({busy:true,errors:{},message:'',conflict:false,survivor:null});
    try{
      const result=await client.request(`/crm/parties/${party.partyId}/details`,{method:'PATCH',body:{
        expectedVersion:party.version,reason:draft.reason.trim(),changes,...(offerName&&draft.alsoName?{displayName:newName}:{})}});
      update({...closed,notice:'Changes saved.'});focus('[data-notice]');
      onSaved?.(result.party);
    }catch(error){
      update({busy:false,message:failure(error),conflict:isStale(error),survivor:error.survivorPartyId});focus('[role="alert"]');
    }
  }
  async function reload(){
    try{
      const {party:fresh}=await client.request(`/crm/parties/${party.partyId}`);
      onSaved?.(fresh);
      update({draft:{...draftOf(fresh),reason:draft.reason},errors:{},message:'',conflict:false});focus('input');
    }catch(error){update({message:failure(error)});}
  }
  const props=name=>({id:id+'-'+name,name,onChange:change,'aria-invalid':Boolean(errors[name])||undefined});

  return <section className="relationship-details" aria-label="Saved details" ref={root}>
    {notice?<p role="status" tabIndex={-1} data-notice="">{notice}</p>:null}
    {!draft?<button type="button" data-open="" onClick={open}>Edit details</button>:
    <form aria-label="Edit details" onSubmit={submit} noValidate>
      <h3>Edit details</h3>
      {problems({errors,message,onReload:conflict?reload:null})}
      {survivorLink(survivor)}
      <fieldset disabled={busy}>
        <legend className="sr-only">Saved details</legend>
        {FIELDS[party.partyType].map(([name,label,max])=>name==='deceased'
          ?<div className="details-field" key={name}>
            <label className="details-check"><input type="checkbox" {...props(name)} checked={draft.deceased} aria-describedby={id+'-deceased-hint'}/>{label}</label>
            <p id={id+'-deceased-hint'}>We will stop all marketing to this person.</p>
          </div>
          :<div className="details-field" key={name}>
            <label htmlFor={id+'-'+name}>{label}</label>
            <input type={name==='birthDate'?'date':'text'} {...props(name)} value={draft[name]} maxLength={max}/>
          </div>)}
        {offerName?<label className="details-check"><input type="checkbox" {...props('alsoName')} checked={draft.alsoName}/>Also change the name shown in lists to “{newName}”</label>:null}
        {reasonField({id:id+'-reason',value:draft.reason,invalid:Boolean(errors.reason),onChange:change})}
        <div className="details-actions">
          <button type="submit">Save changes</button>
          <button type="button" onClick={cancel}>Cancel</button>
        </div>
      </fieldset>
      {busy?<p role="status">Saving changes…</p>:null}
    </form>}
  </section>;
}
