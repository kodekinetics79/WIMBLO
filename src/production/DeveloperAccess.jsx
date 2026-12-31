// Settings for owners and administrators: API keys and outgoing webhooks, in plain words.
import React, {useEffect, useRef, useState} from 'react';
import {signInAgain} from '../../shared/signInAgain.js';
import {zonedTime} from './workspaceTime.js';
import './WorkspaceConnection.css';
import './DeveloperAccess.css';

const AREAS = [
  ['people','People'], ['organisations','Organisations'], ['households','Households'], ['memberships','Memberships'],
  ['events','Events and registrations'], ['volunteers','Volunteers and shifts'], ['pledges','Pledges'], ['gifts','Gifts'],
];
const EVENTS = [
  ['person.created','A person is added'], ['person.updated','A person changes'],
  ['organisation.created','An organisation is added'], ['organisation.updated','An organisation changes'],
  ['household.changed','A household changes'], ['membership.changed','A membership changes'],
  ['event.changed','An event changes'], ['registration.changed','An event registration changes'],
  ['volunteer_shift.changed','A volunteer shift changes'], ['volunteer_signup.changed','A volunteer sign-up changes'],
  ['pledge.changed','A pledge changes'], ['gift.recorded','A gift is recorded'], ['gift.changed','A gift changes'],
];
const EXPIRY = [['90','After 90 days'], ['365','After one year'], ['730','After two years'], ['','Never']];
const DELIVERY = {pending:'Waiting', delivered:'Delivered', failed:'Failed', cancelled:'Cancelled'};
const REASONS = {HTTP_STATUS:'The other system answered with an error', NETWORK:'No answer', DNS:'The web address could not be found',
  BLOCKED_ADDRESS:'The web address points somewhere private'};
const reviews = {
  revoke:['Turn off this key?','Anything using it stops working at once. This cannot be undone.'],
  remove:['Remove this webhook?','Nothing more is sent to this address, and messages still waiting are cancelled.'],
  rotate:['Replace the signing secret?','The old secret stops matching at once, so update the other system straight away.'],
};

function failure(cause) {
  if(signInAgain(cause))return signInAgain(cause);
  if([401,403,428].includes(cause?.status))return cause?.message||'Sign in again, then try once more.';
  return cause?.status===400?'Check what you entered and try again.':cause?.message||'That did not work. Refresh and try again.';
}
const expired = key => key.expiresAt!==null && Date.parse(key.expiresAt)<=Date.now();
const keyState = key => key.revokedAt?'Turned off':expired(key)?'Expired':'Working';
const scopeWords = scopes => AREAS.flatMap(([area,label])=>scopes.includes(area+'.write')?[label+' (read and change)']:scopes.includes(area+'.read')?[label+' (read)']:[]).join(', ');

export default function DeveloperAccess({client,role,timeZone,locale}) {
  const [data,setData]=useState(null),[busy,setBusy]=useState('Loading…'),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const [secret,setSecret]=useState(null),[review,setReview]=useState(null),[log,setLog]=useState(null),[editing,setEditing]=useState(null);
  const alive=useRef(true),focus=useRef(null),wanted=useRef(false);
  const allowed=role==='owner'||role==='admin';
  const when=value=>value?zonedTime(value,timeZone,locale):'Never';

  async function load() {
    const [keys,hooks]=await Promise.all([client.request('/crm/api-keys'),client.request('/crm/webhooks')]);
    if(alive.current)setData({keys:keys.keys,requests:keys.requests,webhooks:hooks.webhooks});
  }
  // One change at a time. The list is read again afterwards so it shows what was actually saved.
  async function run(work,done) {
    setBusy('Saving…');setError('');setNotice('');wanted.current=true;
    try{
      await work();
      await load();
      if(alive.current&&done)setNotice(done);
    }catch(cause){if(alive.current)setError(failure(cause));}
    if(alive.current){setBusy('');setReview(null);}
  }
  useEffect(()=>{
    alive.current=true;
    if(!allowed)return;
    load().catch(cause=>alive.current&&setError(failure(cause))).finally(()=>alive.current&&setBusy(''));
    return()=>{alive.current=false;};
  },[client,role]);
  // Where to look after a change: the question being asked, the secret to copy, or the outcome.
  useEffect(()=>{if(!busy&&wanted.current&&focus.current){focus.current.focus();wanted.current=false;}},[busy,review,secret,notice,error]);

  if(!allowed)return null;
  const locked=Boolean(busy||review||secret);
  const post=(url,body={})=>client.request(url,{method:'POST',body});
  const ask=next=>{wanted.current=true;setReview(next);};

  function createKey(event) {
    event.preventDefault();
    const form=new FormData(event.target);
    const scopes=AREAS.flatMap(([area])=>{const level=form.get(area);return level?[area+'.'+level]:[];});
    if(!scopes.length){setError('Choose what this key may see or change.');return;}
    const days=form.get('expiry'),element=event.target;
    run(async()=>{
      const result=await post('/crm/api-keys',{keyId:crypto.randomUUID(),name:form.get('name'),scopes,expiresInDays:days?Number(days):null});
      setSecret({title:'Copy your new key now',label:'API key',value:result.key});
      element.reset();
    });
  }
  function createHook(event) {
    event.preventDefault();
    const form=new FormData(event.target),events=form.getAll('event'),element=event.target;
    if(!events.length){setError('Choose at least one thing to be told about.');return;}
    run(async()=>{
      const result=await post('/crm/webhooks',{webhookId:crypto.randomUUID(),url:form.get('url'),events});
      setSecret({title:'Copy the signing secret now',label:'Signing secret',value:result.secret});
      element.reset();
    });
  }
  const change=(hook,action,extra,done)=>run(async()=>{
    const result=await post('/crm/webhooks/'+hook.webhookId,{action,expectedVersion:hook.version,...extra});
    if(result.secret)setSecret({title:'Copy the new signing secret now',label:'Signing secret',value:result.secret});
    if(action==='update')setEditing(null);
  },done);
  function saveHook(event,hook) {
    event.preventDefault();
    const form=new FormData(event.target),events=form.getAll('event');
    if(!events.length){setError('Choose at least one thing to be told about.');return;}
    change(hook,'update',{url:form.get('url'),events},'Webhook saved.');
  }
  async function showLog(hook) {
    setError('');
    try{
      const {deliveries}=await client.request('/crm/webhooks/'+hook.webhookId+'/deliveries');
      if(alive.current)setLog({webhookId:hook.webhookId,deliveries});
    }catch(cause){if(alive.current)setError(failure(cause));}
  }
  const confirmReview=()=>{
    const {action,item}=review;
    if(action==='revoke')run(()=>post('/crm/api-keys/'+item.keyId+'/revoke'),'Key turned off.');
    else change(item,action,{},action==='remove'?'Webhook removed.':'');
  };
  const eventChoices=chosen=><fieldset className="developer-choices"><legend>Tell the other system when</legend>
    {EVENTS.map(([value,label])=><label key={value}><input type="checkbox" name="event" value={value} defaultChecked={chosen.includes(value)}/>{label}</label>)}
  </fieldset>;

  return <section className="workspace-connection developer-access" aria-labelledby="developer-title">
    <div className="connection-actions">
      <h2 id="developer-title">Connect other software</h2>
      <button type="button" disabled={locked} onClick={()=>run(async()=>{},'Up to date.')}>Refresh developer access</button>
    </div>
    <p>Let a website, form tool or spreadsheet script read and change records, or be told when something changes. Ask whoever looks after that software for what it needs. The developer guide is in <code>docs/api</code>, and <a href="/api/v1/openapi.json" target="_blank" rel="noreferrer">the technical description of the API</a> can be given to them.</p>
    {busy?<p role="status">{busy}</p>:null}
    {error?<p className="prod-inline-error" role="alert" ref={focus} tabIndex={-1}>{error}</p>:null}
    {notice?<p role="status" ref={focus} tabIndex={-1}>{notice}</p>:null}
    {review?<div className="connection-review" role="group" aria-labelledby="developer-review">
      <h3 id="developer-review" ref={focus} tabIndex={-1}>{reviews[review.action][0]}</h3>
      <p>{reviews[review.action][1]}</p>
      <div className="connection-actions">
        <button type="button" onClick={()=>setReview(null)}>Cancel</button>
        <button type="button" disabled={Boolean(busy)} onClick={confirmReview}>Confirm</button>
      </div>
    </div>:null}
    {secret?<div className="connection-review">
      <h3 ref={focus} tabIndex={-1}>{secret.title}</h3>
      <p id="developer-once">Store it somewhere safe. It is shown only this once.</p>
      <label>{secret.label}<input type="text" readOnly aria-describedby="developer-once" autoComplete="off" spellCheck={false}
        value={secret.value} onFocus={event=>event.target.select()}/></label>
      <button type="button" onClick={()=>setSecret(null)}>I have saved it</button>
    </div>:null}

    {data?<>
    <div className="connection-panel">
      <h3>API keys</h3>
      <p>A key works like a password for one piece of software. It can do only what you tick, and it stops working if you stop being an owner or administrator.</p>
      {data.keys.length?<ul aria-label="API keys">{data.keys.map(key=><li key={key.keyId}>
        <div id={'key-'+key.keyId}>
          <strong>{key.name}</strong> · {keyState(key)}
          <div>{scopeWords(key.scopes)}</div>
          <div>Last used: {when(key.lastUsedAt)} · Stops working: {key.expiresAt?when(key.expiresAt):'Never'}</div>
          <div>Last 30 days: {key.requests30Days??0} {key.requests30Days===1?'request':'requests'}, {key.refused30Days??0} refused</div>
        </div>
        {key.revokedAt?null:<button type="button" aria-describedby={'key-'+key.keyId} disabled={locked} onClick={()=>ask({action:'revoke',item:key})}>Turn off key</button>}
      </li>)}</ul>:<p>No keys yet.</p>}
      <details>
        <summary>Make a new key</summary>
        <form onSubmit={createKey}>
          <label>What is it for?<input type="text" name="name" required maxLength={80} autoComplete="off"/></label>
          <fieldset className="developer-scopes"><legend>What may it see or change?</legend>
            {AREAS.map(([area,label])=><label key={area}>{label}<select name={area} defaultValue="">
              <option value="">No access</option><option value="read">Read</option>{area==='gifts'?null:<option value="write">Read and change</option>}
            </select></label>)}
          </fieldset>
          <label>When should it stop working?<select name="expiry" defaultValue="365">{EXPIRY.map(([value,label])=><option key={label} value={value}>{label}</option>)}</select></label>
          <button type="submit" disabled={locked}>Make key</button>
        </form>
      </details>
      {data.requests.length?<details>
        <summary>Recent requests</summary>
        <ul aria-label="Recent requests">{data.requests.map((row,index)=><li key={index}><div>
          <time dateTime={row.at}>{when(row.at)}</time> · {data.keys.find(key=>key.keyId===row.keyId)?.name??'A removed key'} · {row.method} {row.route} · {row.status<400?'Done':'Refused'} ({row.status})
        </div></li>)}</ul>
      </details>:null}
    </div>

    <div className="connection-panel">
      <h3>Webhooks</h3>
      <p>A webhook sends a short signed message to a web address when something changes. It carries record numbers, not names or contact details; the other system uses a key to read the record. Messages are sent by Wimblo’s background service, so they wait if it is not running.</p>
      {data.webhooks.length?<ul aria-label="Webhooks">{data.webhooks.map(hook=><li key={hook.webhookId}>
        <div id={'hook-'+hook.webhookId}>
          <strong>{hook.url}</strong> · {hook.enabled?'On':'Off'}
          <div>{hook.events.map(value=>EVENTS.find(item=>item[0]===value)?.[1]??value).join(', ')}</div>
          <div>{hook.waiting??0} waiting, {hook.failed??0} failed{!hook.enabled&&hook.consecutiveFailures>=20?' · Turned off after repeated failures':''}</div>
        </div>
        <div className="connection-actions">
          <button type="button" disabled={locked} onClick={()=>change(hook,hook.enabled?'disable':'enable',{},hook.enabled?'Webhook turned off.':'Webhook turned on.')}>{hook.enabled?'Turn off':'Turn on'}</button>
          <button type="button" disabled={locked||!hook.enabled} onClick={()=>change(hook,'test',{},'Test message queued. Check the delivery log in a minute.')}>Send test</button>
          <button type="button" disabled={locked} aria-expanded={editing===hook.webhookId} onClick={()=>setEditing(editing===hook.webhookId?null:hook.webhookId)}>Edit</button>
          <button type="button" disabled={locked} aria-expanded={log?.webhookId===hook.webhookId} onClick={()=>log?.webhookId===hook.webhookId?setLog(null):showLog(hook)}>Delivery log</button>
          <button type="button" disabled={locked} onClick={()=>ask({action:'rotate',item:hook})}>New secret</button>
          <button type="button" disabled={locked} onClick={()=>ask({action:'remove',item:hook})}>Remove</button>
        </div>
        {editing===hook.webhookId?<form onSubmit={event=>saveHook(event,hook)}>
          <label>Web address<input type="url" name="url" required maxLength={1000} defaultValue={hook.url}/></label>
          {eventChoices(hook.events)}
          <button type="submit" disabled={locked}>Save webhook</button>
        </form>:null}
        {log?.webhookId===hook.webhookId?<div className="developer-log">
          <button type="button" disabled={locked} onClick={()=>showLog(hook)}>Refresh log</button>
          {log.deliveries.length?<ul aria-label="Delivery log">{log.deliveries.map(row=><li key={row.deliveryId}>
            <div id={'delivery-'+row.deliveryId}>
              <strong>{DELIVERY[row.status]}</strong> · {row.type==='ping'?'Test message':EVENTS.find(item=>item[0]===row.type)?.[1]??row.type} · <time dateTime={row.createdAt}>{when(row.createdAt)}</time>
              <div>Attempts {row.attempts}{row.errorCode?' · '+(REASONS[row.errorCode]??'Not delivered'):''}{row.responseStatus?' ('+row.responseStatus+')':''}</div>
              {row.status==='pending'&&row.nextAt?<div>Next attempt {when(row.nextAt)}</div>:null}
            </div>
            {row.status==='pending'?null:<button type="button" aria-describedby={'delivery-'+row.deliveryId} disabled={locked||!hook.enabled}
              onClick={()=>run(async()=>{await post('/crm/webhooks/'+hook.webhookId+'/deliveries/'+row.deliveryId+'/retry');await showLog(hook);},'Queued to send again.')}>Send again</button>}
          </li>)}</ul>:<p>Nothing has been sent in the last 30 days.</p>}
        </div>:null}
      </li>)}</ul>:<p>No webhooks yet.</p>}
      <details>
        <summary>Add a webhook</summary>
        <form onSubmit={createHook}>
          <label>Web address (must start with https://)<input type="url" name="url" required maxLength={1000} placeholder="https://example.org/wimblo"/></label>
          {eventChoices([])}
          <button type="submit" disabled={locked}>Add webhook</button>
        </form>
      </details>
    </div>
    </>:null}
  </section>;
}
