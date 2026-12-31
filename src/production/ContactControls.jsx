import React,{useState} from 'react';
import {failure,isStale,problems,reasonField,useFocus,SHORT_REASON} from './RelationshipDetails.jsx';
import {survivorLink} from './recordLink.js';

// Correcting one saved contact. The row text stays in the relationship record; this adds its actions.
const actions={
  correct:['Correct','Correct this contact'],make_primary:['Make main','Make this the main contact'],
  retire:['Retire','Retire this contact'],restore:['Use again','Use this contact again']
};
const offered=contact=>contact.importRetiredAt?[]:contact.status==='retired'?['restore']
  :['correct',...(contact.isPrimary||contact.status!=='active'?[]:['make_primary']),'retire'];

export default function ContactControls({client,partyId,contact,writable=false,onChanged}){
  const [state,setState]=useState({open:null,value:'',reason:'',errors:{},message:'',conflict:false,busy:false,notice:''});
  const [root,focus]=useFocus();
  const {open,value,reason,errors,message,conflict,busy,notice,survivor}=state;
  const update=patch=>setState(current=>({...current,...patch}));
  const closed={open:null,value:'',reason:'',errors:{},message:'',conflict:false,busy:false,survivor:null};
  const change=({target})=>update({[target.name]:target.value,message:''});
  const list=async()=>(await client.request(`/crm/parties/${partyId}/contacts?limit=100`)).contacts||[];
  const shown=contact.displayValue||contact.value,id='contact-'+contact.contactId;

  function start(action){
    update({...closed,open:{action,version:contact.version},value:shown||'',notice:''});
    focus('form input, form textarea');
  }
  function cancel(){
    const action=open.action;
    update(closed);focus(`[data-action="${action}"]`);
  }
  async function submit(event){
    event.preventDefault();
    if(busy)return;
    const correcting=open.action==='correct',typed=value.trim(),found={};
    if(correcting&&!typed)found.value='Enter the new value.';
    else if(correcting&&typed===shown){update({errors:{},message:'Nothing changed.'});focus('[role="alert"]');return;}
    if(reason.trim().length<10)found.reason=SHORT_REASON;
    if(Object.keys(found).length){update({errors:found,message:''});focus(`[name="${Object.keys(found)[0]}"]`);return;}
    update({busy:true,errors:{},message:'',conflict:false,survivor:null});
    try{
      const result=await client.request(`/crm/contacts/${contact.contactId}`,{method:'PATCH',body:{
        expectedVersion:open.version,reason:reason.trim(),action:open.action,...(correcting?{value:typed}:{})}});
      // Making one contact main changes another, so the whole list is read again.
      let next=null;try{next=await list();}catch{/* The change is saved; the old list stays until a reload. */}
      update({...closed,notice:'Changes saved.'+(result.consentWasGiven?' They agreed for the old one. Ask again for the new one.':'')
        +(next?'':' Reload the page to see the saved contacts.')});
      focus('[data-notice]');
      if(next)onChanged?.(next);
    }catch(error){
      update({busy:false,message:failure(error),conflict:isStale(error),survivor:error.survivorPartyId});focus('[role="alert"]');
    }
  }
  async function reload(){
    try{
      const next=await list(),fresh=next.find(item=>item.contactId===contact.contactId);
      // A contact that is gone takes its row with it, so focus moves to the record's name first.
      if(!fresh)root.current?.closest('article')?.querySelector('h2')?.focus();
      update({open:fresh?{...open,version:fresh.version}:null,message:'',conflict:false});
      if(fresh)focus('form input, form textarea');
      onChanged?.(next);
    }catch(error){update({message:failure(error)});}
  }
  if(!writable)return null;

  return <div className="relationship-details" ref={root}>
    {notice?<p role="status" tabIndex={-1} data-notice="">{notice}</p>:null}
    {!open?<div className="details-actions">{offered(contact).map(action=>
      <button type="button" key={action} data-action={action} aria-label={`${actions[action][0]} ${shown}`} onClick={()=>start(action)}>{actions[action][0]}</button>)}</div>:
    <form aria-label={`${actions[open.action][1]} ${shown}`} onSubmit={submit} noValidate>
      <h4>{actions[open.action][1]}</h4>
      {open.action==='make_primary'&&contact.type==='email'?<p>Marketing uses the main address. Permission given for the old main address ends.</p>:null}
      {problems({errors,message,onReload:conflict?reload:null})}
      {survivorLink(survivor)}
      <fieldset disabled={busy}>
        <legend className="sr-only">{actions[open.action][1]}</legend>
        {open.action==='correct'?<div className="details-field">
          <label htmlFor={id+'-value'}>New value</label>
          <input id={id+'-value'} name="value" inputMode={{email:'email',phone:'tel',website:'url'}[contact.type]} autoCapitalize={/^(email|website)$/.test(contact.type)?'none':undefined} value={value} maxLength={500} onChange={change} aria-invalid={Boolean(errors.value)||undefined} aria-describedby={contact.type==='email'?id+'-value-hint':undefined}/>
          {contact.type==='email'?<p id={id+'-value-hint'}>If they agreed to emails at the old address, ask again for the new one.</p>:null}
        </div>:null}
        {reasonField({id:id+'-reason',value:reason,invalid:Boolean(errors.reason),onChange:change})}
        <div className="details-actions">
          <button type="submit">Save changes</button>
          <button type="button" onClick={cancel}>Cancel</button>
        </div>
      </fieldset>
      {busy?<p role="status">Saving changes…</p>:null}
    </form>}
  </div>;
}
