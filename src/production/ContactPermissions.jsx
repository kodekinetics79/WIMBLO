import React,{useEffect,useRef,useState} from 'react';
import {signInAgain} from '../../shared/signInAgain.js';
import {useLoadFocus} from './loadFocus.js';
import {zoneOf} from './workspaceTime.js';
import './ContactPermissions.css';

const day=(value,timeZone)=>new Date(value).toLocaleDateString(undefined,{dateStyle:'medium',timeZone:zoneOf(timeZone)});
const answers={
  held:()=>'Do not contact',
  inactive:()=>'Do not contact. This record is inactive.',
  suppressed:()=>'Blocked in Marketing',
  allowed:(at,timeZone)=>'Yes, they agreed on '+day(at,timeZone),
  withdrawn:(at,timeZone)=>'No, they asked us to stop on '+day(at,timeZone),
  withdrawn_earlier:(at,timeZone)=>'No, they asked us to stop on an earlier record on '+day(at,timeZone),
  unknown:()=>'No answer yet. Do not contact.',
  changed:()=>'The address changed after they agreed. Ask again.'
};
const kinds={email:'Email',phone:'Phone',address:'Address'};
const events={grant:'They said yes',withdraw:'They said no',suppress:'Blocked in Marketing',release:'Block released in Marketing',hold:'Marked do not contact',hold_removed:'Contact allowed again'};
const saved={grant:'Recorded that they said yes.',withdraw:'Recorded that they said no.',hold:'Recorded: do not contact at all.',unhold:'Contact is allowed again. Each answer below still applies.'};
const initial={data:null,loading:true,failed:false,denied:false,form:null,reason:'',busy:false,error:'',invalid:false,conflict:false,notice:''};

export default function ContactPermissions({client,party,contacts=[],allowed=true,writable=false,administrator=false,onOpenParty,timeZone}){
  const {partyId,status,version}=party;
  const listed=contacts.map(row=>row.contactId+':'+row.version+':'+row.displayValue+':'+row.primary).join();
  const path='/crm/parties/'+encodeURIComponent(partyId);
  const [state,setState]=useState(initial);
  const scope=useRef(null),section=useRef(null),feedback=useRef(null),opener=useRef(null),sent=useRef(null);
  const hold=useLoadFocus();
  const current=token=>token&&scope.current===token;
  function update(token,patch){
    if(!current(token))return;
    token.state={...token.state,...patch};setState(token.state);
  }
  async function load(token,asked=false){
    if(!current(token))return;
    // The server refuses a read-only user, so it is not asked.
    if(!allowed)return update(token,{loading:false,denied:true});
    if(asked)hold.start();
    update(token,{loading:true,failed:false,error:'',conflict:false});
    try{
      const data=await client.request(path+'/contact-permissions',{signal:token.controller.signal});
      if(data?.partyId!==partyId||!Array.isArray(data.contacts)||!data.hold)throw new Error();
      if(asked&&current(token))hold.settle();
      update(token,{data,loading:false});
    }catch(e){
      if(asked&&current(token))hold.settle();
      update(token,{data:null,loading:false,failed:e?.status!==403,denied:e?.status===403});
    }
  }
  // A change to the record or to its contacts above can change the answers, so they are read again.
  useEffect(()=>{
    const token={state:initial,controller:new AbortController()};
    scope.current=token;setState(token.state);load(token);
    return()=>{scope.current=null;token.controller.abort();};
  },[client,partyId,status,version,listed,allowed,writable,administrator]);

  const token=scope.current;
  const visible=current(token)&&token.state===state?state:initial;
  const {data,loading,failed,denied,form,reason,busy,error,invalid,conflict,notice}=visible;

  useEffect(()=>{if(form)section.current?.querySelector('[name="reason"]')?.focus();},[form]);
  useEffect(()=>{
    if(!hold.claim())return;
    if(invalid)section.current?.querySelector('[aria-invalid="true"]')?.focus();
    else if(error||notice)feedback.current?.focus();
  },[error,invalid,notice]);

  const merged=Boolean(data?.survivorPartyId)||status==='merged';
  const editable=writable&&!merged;
  const held=data?.hold.held;

  function open(next,event){
    if(busy)return;
    opener.current=event.currentTarget;
    update(token,{form:next,reason:'',error:'',invalid:false,conflict:false,notice:''});
  }
  function cancel(){
    update(token,{form:null,reason:'',error:'',invalid:false,conflict:false});
    opener.current?.focus?.();
  }
  async function submit(event){
    event.preventDefault();
    if(busy||!form)return;
    const text=reason.trim();
    if(text.length<3||text.length>500||/[<>\u0000-\u001f\u007f]/.test(text)){
      hold.start(false);
      update(token,{invalid:true,error:'Say how they told you, in 3 to 500 characters, without < or >.'});return;
    }
    const contact=data.contacts.find(row=>row.contactId===form.contactId);
    const target=contact?'/crm/contacts/'+encodeURIComponent(contact.contactId)+'/permission':path+'/contact-hold';
    const command=contact?{expectedVersion:contact.version,contactVersion:contact.contactVersion,partyVersion:contact.partyVersion,action:form.kind,reason:text}
      :{expectedVersion:data.hold.version,held:form.kind==='hold',reason:text};
    // The same answer sent again keeps its request ID, so it is recorded once.
    const key=target+JSON.stringify(command);
    if(sent.current?.key!==key)sent.current={key,requestId:crypto.randomUUID()};
    update(token,{busy:true,error:'',invalid:false,conflict:false,notice:''});
    hold.start();
    try{
      await client.request(target,{method:'POST',body:{requestId:sent.current.requestId,...command},signal:token.controller.signal});
    }catch(e){
      hold.settle();
      const message=signInAgain(e)||(e?.code==='CONFLICT_REFUSED'?e.message:e?.status===409?'Someone changed this. Reload and check the new answer.'
        :[401,403].includes(e?.status)?'Check your access and sign in again.'
          :e?.status===400?'Check what you typed and try again.':'We could not confirm the change. Reload and check before you try again.');
      update(token,{busy:false,error:message,conflict:e?.status!==400&&!signInAgain(e)});return;
    }
    await load(token);
    if(current(token))hold.settle();
    update(token,{busy:false,form:null,reason:'',notice:saved[form.kind]});
  }

  // The workspace opens a whole record, so it is read first.
  async function visit(target){
    if(busy)return;
    update(token,{busy:true,error:'',invalid:false,conflict:false,notice:''});
    hold.start();
    let party;
    try{party=(await client.request('/crm/parties/'+encodeURIComponent(target),{signal:token.controller.signal}))?.party;if(!party)throw new Error();}
    catch(e){
      hold.settle();
      update(token,{busy:false,error:signInAgain(e)||([401,403].includes(e?.status)?'Check your access and sign in again.':'The current record could not be opened. Try again.')});return;
    }
    if(!current(token))return;
    hold.settle();
    update(token,{busy:false});
    onOpenParty?.(target,party);
  }

  function editor(){
    return <form className="contact-answer" onSubmit={submit} noValidate
      onKeyDown={event=>{if(event.key==='Escape'&&!reason&&!busy){event.preventDefault();cancel();}}}>
      <label>How did they tell you?
        <input type="text" name="reason" maxLength={500} value={reason} readOnly={busy} aria-invalid={invalid||undefined}
          aria-describedby={invalid?'contact-permission-error':undefined}
          onChange={({target})=>update(token,{reason:target.value,invalid:false,error:conflict?error:''})}/>
      </label>
      <div className="contact-actions">
        <button type="submit" disabled={busy}>{busy?'Saving…':'Save'}</button>
        <button type="button" disabled={busy} onClick={cancel}>Cancel</button>
      </div>
    </form>;
  }
  const choice=(kind,contactId,label,value)=><button type="button" key={kind} aria-label={value?label+': '+value:undefined}
    aria-expanded={form?.kind===kind&&form.contactId===contactId} disabled={busy} onClick={event=>open({kind,contactId},event)}>{label}</button>;

  return <section className="contact-permissions" aria-label="Contact permissions" ref={section}>
    <h3>Contact permissions</h3>
    <p>If there is no answer, do not contact.</p>
    {loading&&!data?<p role="status">Loading contact permissions…</p>:null}
    {failed?<><p role="alert" className="prod-inline-error">Contact permissions could not be loaded. Do not contact this person until they load.</p>
      <button type="button" onClick={()=>load(token,true)}>Try again</button></>:null}
    {denied?<p role="alert" className="prod-inline-error">You do not have access to contact permissions. Do not contact this person.</p>:null}
    {notice?<p role="status" tabIndex={-1} ref={feedback}>{notice}</p>:null}
    {error?<p role="alert" id="contact-permission-error" className="prod-inline-error" tabIndex={-1} ref={feedback}>{error}</p>:null}
    {conflict?<button type="button" disabled={busy} onClick={async()=>{const kept={form,reason};await load(token,true);update(token,kept);}}>Reload</button>:null}
    {data?<>
      {merged?<><p>This record was merged, so it is read only.</p>
        {data.survivorPartyId?<button type="button" disabled={busy} onClick={()=>visit(data.survivorPartyId)}>Open the current record</button>:null}</>:null}
      {held?<p className="contact-held">Do not contact. Set by {data.hold.setBy} on {day(data.hold.at,timeZone)}: {data.hold.reason}</p>:null}
      {data.contacts.length?<ul>{data.contacts.map(row=><li key={row.contactId}>
        <p><strong>{kinds[row.type]??row.type}:</strong> {row.value}</p>
        <p className="contact-state">{answers[row.state]?.(row.at,timeZone)??'Do not contact'}</p>
        {editable&&administrator&&!held&&row.type==='email'&&!row.primary?<p>A yes can be recorded only for the primary email address.</p>:null}
        {editable&&administrator&&row.noThenYes?<p>To record a new yes, first choose They said no and save, then choose They said yes.</p>:null}
        {editable?<div className="contact-actions">
          {administrator&&row.canAllow?choice('grant',row.contactId,'They said yes',row.value):null}
          {row.canRefuse?choice('withdraw',row.contactId,'They said no',row.value):null}
        </div>:null}
        {editable&&form?.contactId===row.contactId?editor():null}
      </li>)}</ul>:<p>There is no email, phone or address yet.</p>}
      {editable&&(!held||administrator)?<div className="contact-actions">
        {held?choice('unhold',undefined,'Allow contact again'):choice('hold',undefined,'Do not contact at all')}
      </div>:null}
      {editable&&form&&!form.contactId?editor():null}
      {data.history?.length?<details><summary>History of answers</summary><ol>{data.history.map((row,index)=><li key={index}>
        {day(row.at,timeZone)}: {events[row.action]??row.action}{row.value?' ('+row.value+')':''}, recorded by {row.by}. {row.reason}
      </li>)}</ol></details>:null}
    </>:null}
  </section>;
}
