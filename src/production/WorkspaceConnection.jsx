import React, {useEffect, useRef, useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import {signInAgain} from '../../shared/signInAgain.js';
import {zonedTime} from './workspaceTime.js';
import './WorkspaceConnection.css';
import './WorkspaceSystem.css';

const path = '/crm/connection';
const emptyPage = {notices:[],cursors:[],nextCursor:null};
const initial = {...emptyPage,ready:false, connection:null, receiver:false, notices:null, review:null, busy:'', notice:'', error:'', focus:''};
const labels = {
  issue:'Issue credential', rotate:'Rotate credential', revoke:'Revoke credential',
  enableNotices:'Enable notices', disableNotices:'Disable notices', enableDonations:'Allow donations', disableDonations:'Stop donations', dispatch:'Dispatch notices', retry:'Retry notice',
};
const effects = {
  issue:'Anyone with this credential can read active relationship summaries for 90 days. It cannot send donations until you allow it. It appears only once.',
  rotate:'The current credential stops working immediately. Rotation turns off notices and cancels pending and failed notices. The new credential cannot send donations until you allow it.',
  revoke:'The credential stops working immediately. Pending and failed notices are cancelled.',
  enableNotices:'Queue ID-only notices for the configured local receiver. This does not send any notices now.',
  disableNotices:'Stop queuing notices and cancel pending and failed notices. This leaves the credential’s expiry date unchanged.',
  enableDonations:'The system that holds this credential can then send donations for staff to review. Rotating the credential turns this off again.',
  disableDonations:'Donations from this credential are refused from now on. The ones already sent stay, and the credential can still read relationship summaries.',
  dispatch:'Attempt up to 10 due notices for the configured local receiver. A processed notice can still fail.',
  retry:'Return this failed notice to the pending queue with the same event ID. Dispatch separately to attempt delivery.',
};
// Used while no receiver exists, so these reviews do not mention notices.
const plainEffects = {
  rotate:'The current credential stops working immediately. The new one cannot send donations until you allow it.',
  revoke:'The credential stops working immediately.',
};
const done = {revoke:'Credential revoked.', enableNotices:'Notices enabled.', disableNotices:'Notices disabled.',
  enableDonations:'Donations allowed.', disableDonations:'Donations stopped.'};
const statuses = {pending:'Pending', failed:'Failed', sent:'Sent', cancelled:'Cancelled'};
const id = value => typeof value==='string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value);
const version = value => Number.isSafeInteger(value) && value>0;
const instant = value => typeof value==='string' && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(value) && Number.isFinite(Date.parse(value));
const validConnection = item => id(item?.credentialId) && version(item.version) && typeof item.enabled==='boolean'
  && typeof item.noticesEnabled==='boolean' && typeof item.donationsEnabled==='boolean' && (item.enabled || !item.noticesEnabled && !item.donationsEnabled) && instant(item.updatedAt) && instant(item.expiresAt);
const validNotice = row => id(row?.eventId) && id(row.partyId) && version(row.version) && Object.hasOwn(statuses,row.status)
  && Number.isSafeInteger(row.attempts) && row.attempts>=0 && instant(row.occurredAt)
  && (row.status==='pending' ? instant(row.nextAt) : row.nextAt===null);
const expired = item => Date.parse(item.expiresAt)<=Date.now();
function permitted({connection,receiver,notices},action,row) {
  if(action==='issue')return !connection?.enabled;
  if(!connection?.enabled)return false;
  if(action==='revoke'||action==='rotate')return true;
  if(action==='disableNotices')return connection.noticesEnabled;
  if(action==='disableDonations')return connection.donationsEnabled;
  if(action==='enableDonations')return !connection.donationsEnabled&&!expired(connection);
  if(!receiver||expired(connection))return false;
  if(action==='enableNotices')return !connection.noticesEnabled;
  return connection.noticesEnabled && notices!==null && (action==='dispatch'||action==='retry'&&row?.status==='failed'&&notices.includes(row));
}
const expected = (was,action,on,off) => action===on || was && action!==off && action!=='revoke';
function verifyChange(before,action,result) {
  const row=result?.connection;
  if(!validConnection(row)||row.version!==(before?.version??0)+1)throw new Error();
  if(action==='issue'||action==='rotate'){
    if(!row.enabled||row.noticesEnabled||row.donationsEnabled||expired(row)||row.credentialId===before?.credentialId
      ||typeof result.credential!=='string'||!result.credential||/\s/.test(result.credential))throw new Error();
  }else if(row.credentialId!==before.credentialId||row.enabled!==(action!=='revoke')
    ||row.noticesEnabled!==expected(before.noticesEnabled,action,'enableNotices','disableNotices')
    ||row.donationsEnabled!==expected(before.donationsEnabled,action,'enableDonations','disableDonations')||result.credential!==undefined)throw new Error();
}
function failure(cause,writing) {
  if(signInAgain(cause))return signInAgain(cause);
  if([401,403,428].includes(cause?.status))return 'Owners need a recent sign-in. Check your access and sign in again.';
  if(cause?.status===409)return 'The connection or notice changed. Refresh the connection and review it again.';
  if(cause?.status===503)return 'The service is unavailable. Refresh the connection to check the latest status.';
  return writing?'We could not confirm the change. Refresh the connection before trying again.':'Connection details are unavailable. Refresh the connection to try again.';
}

export default function WorkspaceConnection({client,role,timeZone,locale}) {
  const when=value=>zonedTime(value,timeZone,locale);
  const [state,setState]=useState(initial);
  const session=useRef(null),destination=useRef(null),credential=useRef('');
  const hold=useLoadFocus();
  const current=token=>token && token===session.current && !token.signal.aborted;
  function update(token,patch) {
    if(!current(token))return;
    token.state={...token.state,busy:'',review:null,error:'',notice:'',focus:'',...patch};
    setState(token.state);
  }
  async function history(token,cursors=[]) {
    const cursor=cursors.at(-1);
    const query=cursor?'?cursor='+encodeURIComponent(cursor):'';
    const {notices,nextCursor}=await client.request(path+'/notices'+query,{signal:token.signal});
    if(!Array.isArray(notices)||notices.length>50||!notices.every(validNotice)
      ||new Set(notices.map(row=>row.eventId)).size!==notices.length
      ||(cursor&&(!notices.length||notices.some(row=>cursors.includes(row.eventId))))
      ||(nextCursor!==null&&(notices.length!==50||nextCursor!==notices.at(-1).eventId)))throw new Error();
    return {notices,nextCursor,cursors};
  }
  async function changePage(cursors) {
    if(!current(token)||token.state!==state||locked||!ready)return;
    hold.start();
    update(token,{busy:'Loading notices…'});
    try{
      const page=await history(token,cursors);
      update(token,{...page,focus:hold.settle()?'history':''});
    }catch(cause){update(token,{...initial,error:failure(cause,false),focus:hold.settle()?'message':''});}
  }
  async function load(token,manual=false) {
    if(!current(token)||token.state.busy||token.state.review||credential.current)return;
    if(manual)hold.start();
    update(token,{...initial,busy:'Checking connection…'});
    try{
      const {connection,receiverAvailable}=await client.request(path,{signal:token.signal});
      if(!current(token))return;
      if((connection!==null&&!validConnection(connection))||typeof receiverAvailable!=='boolean')throw new Error();
      const page=connection?await history(token):emptyPage;
      update(token,{ready:true,connection,receiver:receiverAvailable,...page,focus:manual&&hold.settle()?'heading':''});
    }catch(cause){update(token,{...initial,error:failure(cause,false),focus:manual&&hold.settle()?'message':''});}
  }
  useEffect(()=>{
    if(role!=='owner')return;
    const controller=new AbortController();
    const token={client,signal:controller.signal,state:initial};
    session.current=token;
    load(token);
    return()=>{session.current=null;credential.current='';controller.abort();};
  },[client,role]);
  useEffect(()=>{const free=hold.claim();if(free&&state.focus)destination.current?.focus();},[state]);

  if(role!=='owner')return null;
  const token=session.current;
  if(!token||token.client!==client||token.state!==state)return <p role="status">Checking connection…</p>;
  const {connection,receiver,notices,cursors,nextCursor,ready,busy,error,notice,review}=state;
  const locked=Boolean(busy||review||credential.current);
  const focus=name=>state.focus===name?{ref:destination,tabIndex:-1}:{};
  function start(action,row) {
    if(!current(token)||token.state!==state||locked||!ready||!permitted(state,action,row))return;
    update(token,{review:{action,row},focus:'review'});
  }
  function dismiss() {
    if(!current(token)||token.state!==state||!credential.current)return;
    credential.current='';
    update(token,{notice:'Credential dismissed. Rotate it if you need a new one.',focus:'message'});
  }
  async function confirm() {
    if(!current(token)||!review||token.state!==state||busy)return;
    const {action,row}=review;
    if(!permitted(state,action,row)){
      update(token,{error:'This action is no longer available. Refresh the connection.',focus:'message'});return;
    }
    update(token,{busy:'Applying change…'});
    const post=(url,body)=>client.request(url,{method:'POST',body,signal:token.signal});
    try{
      if(action==='dispatch'){
        const result=await post(path+'/notices/dispatch',{});
        if(!current(token))return;
        if(!Number.isSafeInteger(result?.processed)||result.processed<0||result.processed>10)throw new Error();
        const page=await history(token,cursors);
        update(token,{...page,notice:'Processed '+result.processed+(result.processed===1?' notice.':' notices.')+' Check each delivery status below.',focus:'message'});
      }else if(action==='retry'){
        const {notice:saved}=await post(path+'/notices/'+row.eventId+'/retry',{expectedVersion:row.version});
        if(!validNotice(saved)||saved.eventId!==row.eventId||saved.partyId!==row.partyId||saved.version!==row.version+1
          ||saved.status!=='pending'||saved.attempts!==0)throw new Error();
        update(token,{notices:notices.map(item=>item===row?saved:item),notice:'Notice queued for retry.',focus:'message'});
      }else{
        const result=await post(path,{action,expectedVersion:connection?.version??0});
        if(!current(token))return;
        verifyChange(connection,action,result);
        if(action==='issue'||action==='rotate'){
          credential.current=result.credential;
          update(token,{connection:result.connection,...emptyPage,focus:'secret'});
        }else{
          const page=await history(token);
          update(token,{connection:result.connection,...page,notice:done[action],focus:'message'});
        }
      }
    }catch(cause){
      // Refused for an old sign-in: nothing was changed, so the connection and the review stay.
      if(signInAgain(cause))update(token,{review,error:signInAgain(cause),focus:'message'});
      else update(token,{...initial,error:failure(cause,true),focus:'message'});
    }
  }
  function control(action,row) {
    const key=row?.eventId||action;
    return <button type="button" ref={state.focus===key?destination:undefined}
      aria-describedby={row?'event-'+row.eventId:undefined} disabled={locked||!permitted(state,action,row)}
      onClick={()=>start(action,row)}>{labels[action]}</button>;
  }
  return <section className="workspace-connection" aria-labelledby="connection-title">
    <div className="connection-actions">
      <h2 id="connection-title" {...focus('heading')}>Workspace connection</h2>
      <button type="button" disabled={locked} onClick={()=>load(token,true)}>Refresh connection</button>
    </div>
    <p>Owners need a recent sign-in to manage this connection. The credential lets another system read active relationship summaries through <code>GET /api/v1/relationships</code>. If you allow it below, it can also send donations through <code>POST /api/v1/donations</code>. It can change nothing else.</p>
    <p>Each summary contains the record ID, type, display name and status.</p>
    {busy?<p role="status">{busy}</p>:null}
    {error?<p className="prod-inline-error" role="alert" {...focus('message')}>{error}</p>:null}
    {notice?<p role="status" {...focus('message')}>{notice}</p>:null}
    {review?<div className="connection-review" role="group" aria-labelledby="connection-review-heading">
      <h3 id="connection-review-heading" {...focus('review')}>{labels[review.action]}?</h3>
      <p>{(!receiver&&plainEffects[review.action])||effects[review.action]}</p>
      {review.row?<p>Event ID {review.row.eventId} · Relationship ID {review.row.partyId}</p>:null}
      <div className="connection-actions">
        <button type="button" onClick={()=>{if(token.state===state)update(token,{focus:review.row?.eventId||review.action});}}>Cancel</button>
        <button type="button" onClick={confirm}>Confirm change</button>
      </div>
    </div>:null}
    {credential.current?<div className="connection-review">
      <h3 {...focus('secret')}>Save your credential now</h3>
      <p id="connection-once">Copy this value to a secure location. It cannot be shown again after you dismiss it or leave this page.</p>
      <label>Connection credential<input type="text" readOnly aria-label="Connection credential" aria-describedby="connection-once"
        autoComplete="off" spellCheck={false} value={credential.current} onFocus={event=>event.target.select()}/></label>
      <button type="button" onClick={dismiss}>Dismiss credential</button>
    </div>:null}
    {ready?<><div className="connection-panel">
      <h3>Credential</h3>
      {connection?<dl>
        <dt>Status</dt><dd>{!connection.enabled?'Revoked':expired(connection)?'Expired':'Active'}</dd>
        <dt>Expires</dt><dd><time dateTime={connection.expiresAt}>{when(connection.expiresAt)}</time></dd>
        <dt>Last updated</dt><dd><time dateTime={connection.updatedAt}>{when(connection.updatedAt)}</time></dd>
      </dl>:<p>No credential issued.</p>}
      <div className="connection-actions">{connection?.enabled?<>{control('rotate')}{control('revoke')}</>:control('issue')}</div>
    </div>
    <div className="connection-panel">
      <h3>Receive donations from another system</h3>
      <p>Another payment gateway, a form tool or your website can send each donation here. It waits under Payments, Online giving, marked as reported by that system. Wimblo does not check the payment, and nothing becomes a gift until a person records it. Payments and Fundraising must be on.</p>
      <p>{!connection?.enabled?'Issue a credential first, then allow it to send donations here.':connection.donationsEnabled?'This credential can send donations.':'This credential cannot send donations.'}</p>
      {connection?.enabled?<div className="connection-actions">{control(connection.donationsEnabled?'disableDonations':'enableDonations')}</div>:null}
      <p>Whoever looks after the other system needs the credential and these steps:</p>
      <ol>
        <li>Write the donation as JSON with exactly these fields: <code>id</code>, <code>source</code>, <code>donorName</code>, <code>donorEmail</code>, <code>amountMinor</code> (2500 is 25.00), <code>currency</code>, <code>paymentMethod</code> (<code>credit_card</code>, <code>ach</code>, <code>check</code> or <code>cash</code>) and <code>donatedAt</code> (such as <code>2026-12-28T15:04:05Z</code>).</li>
        <li>Join the current Unix time in seconds, a full stop and that exact text. Sign the result with HMAC-SHA256, using the whole credential as the key.</li>
        <li>Post the text to <code>{(globalThis.location?.origin??'')+'/api/v1/donations'}</code> with the headers <code>Wimblo-Key</code> (the credential without its last full stop and what follows it), <code>Wimblo-Timestamp</code> (the same time) and <code>Wimblo-Signature</code> (the signature in lowercase hexadecimal).</li>
        <li>If no answer comes, or it is 429 or 503, sign and send the same donation again later. The same <code>id</code> and <code>source</code> are kept only once.</li>
      </ol>
    </div>
    {receiver?<div className="connection-panel">
      <h3>Local notices</h3>
      <p>Notices contain IDs only. Dispatch sends up to 10 due notices to the local receiver.</p>
      {connection?.enabled?<><p>{connection.noticesEnabled?'Notices enabled':'Notices disabled'}{expired(connection)?' · Rotate the credential and enable notices again to resume delivery.':'.'}</p>
        <div className="connection-actions">
          {control(connection.noticesEnabled?'disableNotices':'enableNotices')}
          {connection.noticesEnabled?control('dispatch'):null}
        </div></>:null}
      {connection?<><h4 {...focus('history')}>Recent notices{cursors.length||nextCursor?' · Page '+(cursors.length+1):''}</h4>
        {cursors.length||nextCursor?<div className="connection-actions">
          {cursors.length?<button type="button" disabled={locked} onClick={()=>changePage(cursors.slice(0,-1))}>Newer notices</button>:null}
          {nextCursor?<button type="button" disabled={locked} onClick={()=>changePage([...cursors,nextCursor])}>Older notices</button>:null}
        </div>:null}
        {notices.length?<ul aria-label="Recent notices">{notices.map(row=><li key={row.eventId}>
          <div id={'event-'+row.eventId}>
            <strong>{statuses[row.status]}</strong> · Attempts {row.attempts} · <time dateTime={row.occurredAt}>{when(row.occurredAt)}</time>
            <div>Event ID {row.eventId}</div><div>Relationship ID {row.partyId}</div>
            {row.nextAt?<div>Next attempt <time dateTime={row.nextAt}>{when(row.nextAt)}</time></div>:null}
          </div>
          {row.status==='failed'?control('retry',row):null}
        </li>)}</ul>:<p>No recent notices for this credential.</p>}
      </>:null}
    </div>:connection?.enabled&&connection.noticesEnabled?<div className="connection-panel">
      <h3>Change notices</h3>
      <p>Change notices are not available. You can turn them off.</p>
      <div className="connection-actions">{control('disableNotices')}</div>
    </div>:null}</>:null}
  </section>;
}
