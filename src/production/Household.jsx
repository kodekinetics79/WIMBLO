import React,{useEffect,useRef,useState} from 'react';
import {signInAgain} from '../../shared/signInAgain.js';
import {formatMoney} from './fundraisingMoney.js';
import {useLoadFocus} from './loadFocus.js';
import './Household.css';

const LABELS={name:'Household name',salutation:'Joint greeting'};
const LIMIT=20;
const initial={data:null,loading:true,failed:false,totals:null,totalsFailed:false,form:null,values:{},found:null,leaving:null,busy:false,error:'',invalid:'',conflict:false,notice:''};
const wrong=text=>!text||text.length>200||/[<>\u0000-\u001f\u007f]/.test(text);

export default function Household({client,party,writable=false,giving=false,onOpenParty}){
  const {partyId,status,version}=party;
  const path='/crm/parties/'+encodeURIComponent(partyId)+'/household';
  const [state,setState]=useState(initial);
  const scope=useRef(null),section=useRef(null),feedback=useRef(null),opener=useRef(null),sent=useRef(null),removing=useRef(null);
  const hold=useLoadFocus();
  const current=token=>token&&scope.current===token;
  function update(token,patch){
    if(!current(token))return;
    token.state={...token.state,...patch};setState(token.state);
  }
  async function load(token,asked=false){
    if(!current(token))return;
    if(asked)hold.start();
    update(token,{loading:true,failed:false,error:'',conflict:false});
    let data;
    try{
      data=await client.request(path,{signal:token.controller.signal});
      if(data?.partyId!==partyId||data.household&&!Array.isArray(data.household.members))throw new Error();
    }catch{
      if(asked&&current(token))hold.settle();
      update(token,{data:null,loading:false,failed:true});return;
    }
    if(asked&&current(token))hold.settle();
    update(token,{data,loading:false,totals:null,totalsFailed:false});
    if(!giving||!data.household)return;
    try{
      const totals=await client.request('/fundraising/households/'+encodeURIComponent(data.household.householdId)+'/giving',{signal:token.controller.signal});
      if(!Array.isArray(totals?.members))throw new Error();
      update(token,{totals});
    }catch{update(token,{totalsFailed:true});}
  }
  useEffect(()=>{
    const token={state:initial,controller:new AbortController()};
    scope.current=token;setState(token.state);load(token);
    return()=>{scope.current=null;token.controller.abort();};
  },[client,partyId,status,version,writable,giving]);

  const token=scope.current;
  const visible=current(token)&&token.state===state?state:initial;
  const {data,loading,failed,totals,totalsFailed,form,values,found,leaving,busy,error,invalid,conflict,notice}=visible;

  useEffect(()=>{if(form)section.current?.querySelector('form input')?.focus();},[form]);
  useEffect(()=>{
    if(leaving)section.current?.querySelector('[data-confirm]')?.focus();
    // Cancel: the Remove button was replaced by the question, so it is found again once it is back.
    else if(removing.current){section.current?.querySelector(`[data-remove="${removing.current}"]`)?.focus();removing.current=null;}
  },[leaving]);
  useEffect(()=>{
    if(!hold.claim())return;
    if(invalid)section.current?.querySelector('[aria-invalid="true"]')?.focus();
    else if(error||notice||found)feedback.current?.focus();
  },[error,invalid,notice,found]);

  const household=data?.household;
  const editable=writable&&!data?.survivorPartyId&&status!=='merged';
  const clear={form:null,values:{},found:null,leaving:null,error:'',invalid:'',conflict:false};

  function open(patch,event){
    if(busy)return;
    opener.current=event.currentTarget;
    update(token,{...clear,notice:'',...patch});
  }
  function cancel(){
    removing.current=leaving;
    update(token,clear);
    opener.current?.focus?.();
  }
  // Runs one request and says what went wrong in plain words. It returns nothing when the request failed.
  async function ask(url,options){
    update(token,{busy:true,error:'',invalid:'',conflict:false,notice:''});
    hold.start();
    try{return await client.request(url,{...options,signal:token.controller.signal});}
    catch(e){
      hold.settle();
      const refused=e?.code==='CONFLICT_REFUSED',changed=e?.status===409&&!refused;
      update(token,{busy:false,conflict:changed,error:signInAgain(e)||(refused?e.message
        :changed?'Someone changed this household. Reload to see it. What you typed stays here.'
          :[401,403].includes(e?.status)?'Check your access and sign in again.'
            :e?.status===400?'Check what you typed and try again.':'We could not confirm that. Try again.')});
    }
  }
  async function change(url,method,body,message){
    if(!await ask(url,{method,body}))return;
    sent.current=null; // only a retry of an unconfirmed create reuses its household ID
    await load(token);
    if(current(token))hold.settle();
    update(token,{busy:false,...clear,notice:message});
  }
  const home=household?'/crm/households/'+encodeURIComponent(household.householdId):'';

  async function submit(event){
    event.preventDefault();
    if(busy||!form)return;
    if(form==='add'){
      const search=(values.search??'').trim();
      if(wrong(search)){hold.start(false);update(token,{invalid:'search',error:'Type part of the person’s name.'});return;}
      const query=new URLSearchParams({search,type:'person',excludeMerged:'true',limit:String(LIMIT),offset:'0'});
      const page=await ask('/crm/parties?'+query);
      if(!page)return;
      if(current(token))hold.settle();
      update(token,{busy:false,found:(page.parties??[]).filter(row=>row.status!=='inactive'&&!household.members.some(member=>member.partyId===row.partyId))});
      return;
    }
    const text={name:(values.name??'').trim(),salutation:(values.salutation??'').trim()};
    const bad=Object.keys(text).find(key=>wrong(text[key]));
    if(bad){hold.start(false);update(token,{invalid:bad,error:LABELS[bad]+' needs 1 to 200 characters, without < or >.'});return;}
    if(form==='edit')return change(home,'PATCH',{...text,expectedVersion:household.version},'Household saved.');
    // The same details sent again keep the household ID, so one household is made.
    const key=JSON.stringify(text);
    if(sent.current?.key!==key)sent.current={key,householdId:crypto.randomUUID()};
    return change(path,'POST',{householdId:sent.current.householdId,...text},'Household created.');
  }
  // The workspace opens a whole record, so it is read first.
  async function visit(target){
    if(busy)return;
    const result=await ask('/crm/parties/'+encodeURIComponent(target));
    if(!result)return;
    if(current(token))hold.settle();
    update(token,{busy:false});
    onOpenParty?.(target,result.party);
  }
  const field=(name,label,hint)=><label>{label}
    <input type="text" name={name} maxLength={200} autoComplete="off" value={values[name]??''} readOnly={busy} aria-invalid={invalid===name||undefined}
      aria-describedby={invalid===name?'household-error':undefined}
      onChange={({target})=>update(token,{values:{...values,[name]:target.value},invalid:'',error:conflict?error:''})}/>
    {hint?<small>{hint}</small>:null}
  </label>;
  const money=cents=>formatMoney(cents,totals.currency);
  const line=row=>money(row.cashCents)+(row.noncashCents?' and '+money(row.noncashCents)+' in kind':'')+', '+row.giftCount+(row.giftCount===1?' gift':' gifts');

  return <section className="household" aria-label="Household" ref={section}>
    <h3>Household</h3>
    {loading&&!data?<p role="status">Loading household…</p>:null}
    {failed?<><p role="alert" className="prod-inline-error">The household could not be loaded.</p>
      <button type="button" onClick={()=>load(token,true)}>Try again</button></>:null}
    {notice?<p role="status" tabIndex={-1} ref={feedback}>{notice}</p>:null}
    {error?<p role="alert" id="household-error" className="prod-inline-error" tabIndex={-1} ref={feedback}>{error}</p>:null}
    {conflict?<button type="button" disabled={busy} onClick={async()=>{const kept={form,values};await load(token,true);update(token,kept);}}>Reload</button>:null}
    {data?.survivorPartyId?<><p>This record was merged, so it is read only.</p>
      <button type="button" disabled={busy} onClick={()=>visit(data.survivorPartyId)}>Open the current record</button></>:null}
    {data&&!household?<>
      <p>This person is not in a household.</p>
      {editable?<><p>To add them to an existing household, open a person who is already in it.</p>
        <div className="household-actions"><button type="button" aria-expanded={form==='create'} disabled={busy} onClick={event=>open({form:'create'},event)}>Create a household</button></div></>:null}
    </>:null}
    {household?<>
      <dl><div><dt>Name</dt><dd>{household.name}</dd></div><div><dt>Joint greeting</dt><dd>{household.salutation}</dd></div></dl>
      {household.members.some(member=>member.deceased)?<p className="household-check">Someone here has died. Check that the greeting is still right.</p>:null}
      <ul>{household.members.map(member=>{
        const total=totals?.currency?totals.members.find(row=>row.partyId===member.partyId):null;
        return <li key={member.partyId}>
          <p><strong>{member.displayName}</strong>{member.partyId===partyId?' (this record)':''}{member.deceased?' · Deceased':member.status==='inactive'?' · Inactive':''}</p>
          {total?<p>Gave {line(total)}</p>:null}
          <div className="household-actions">
            {member.partyId!==partyId?<button type="button" aria-label={'Open '+member.displayName} disabled={busy} onClick={()=>visit(member.partyId)}>Open</button>:null}
            {editable&&leaving!==member.partyId?<button type="button" className="quiet" data-remove={member.partyId} aria-label={'Remove '+member.displayName+' from the household'} disabled={busy}
              onClick={event=>open({leaving:member.partyId},event)}>Remove</button>:null}
          </div>
          {editable&&leaving===member.partyId?<div role="group" aria-label={'Remove '+member.displayName}>
            <p>Remove {member.displayName} from this household? Their gifts will no longer count in its total.{household.members.length===1?' Nobody else is in it, so the household will end.':''}</p>
            <div className="household-actions">
              <button type="button" data-confirm aria-label={'Yes, remove '+member.displayName} disabled={busy}
                onClick={()=>change(home+'/members/'+encodeURIComponent(member.partyId)+'/end','POST',{expectedVersion:household.version},member.displayName+' was removed from the household.')}>{busy?'Removing…':'Yes, remove'}</button>
              <button type="button" className="quiet" disabled={busy} onClick={cancel}>Cancel</button>
            </div></div>:null}
        </li>;
      })}</ul>
      {totals?.currency?<div className="household-total"><p><strong>Household giving: {line(totals)}</strong></p>
        <p>Each gift is counted once, for the person who gave it. Recognition credit is not counted. Fee payments are left out. Receipts stay in the name of the person who gave.</p></div>:null}
      {totals&&!totals.currency?<p>Fundraising setup is not finished, so there are no giving totals yet.</p>:null}
      {totalsFailed?<><p role="alert" className="prod-inline-error">Household giving could not be loaded.</p>
        <button type="button" onClick={()=>load(token,true)}>Try again</button></>:null}
      {editable?<div className="household-actions">
        <button type="button" aria-expanded={form==='add'} disabled={busy} onClick={event=>open({form:'add'},event)}>Add a person</button>
        <button type="button" className="quiet" aria-expanded={form==='edit'} disabled={busy}
          onClick={event=>open({form:'edit',values:{name:household.name,salutation:household.salutation}},event)}>Edit name and greeting</button>
      </div>:null}
    </>:null}
    {editable&&form?<form onSubmit={submit} noValidate>
      {form==='add'?field('search','Find a person by name'):<>{field('name',LABELS.name)}{field('salutation',LABELS.salutation,'How a joint letter starts, for example: Dear Ana and Omar')}</>}
      <div className="household-actions">
        <button type="submit" disabled={busy}>{form==='add'?(busy?'Searching…':'Search'):busy?'Saving…':'Save'}</button>
        <button type="button" className="quiet" disabled={busy} onClick={cancel}>Cancel</button>
      </div>
      {form==='add'&&found?<><p role="status" tabIndex={-1} ref={feedback}>{found.length?found.length+(found.length===1?' person found':' people found')+(found.length>=LIMIT-1?'. Type more of the name to narrow the list.':''):'Nobody else found with that name.'}</p>
        <ul>{found.map(row=><li key={row.partyId}><p>{row.displayName}</p><div className="household-actions"><button type="button" aria-label={'Add '+row.displayName} disabled={busy}
          onClick={()=>change(home+'/members','POST',{partyId:row.partyId,expectedVersion:household.version},row.displayName+' was added to the household.')}>Add</button></div></li>)}</ul></>:null}
    </form>:null}
  </section>;
}
