import React,{useEffect,useRef,useState} from 'react';
import FundraisingDialog from './FundraisingDialog.jsx';
import FundraisingDonorPicker from './FundraisingDonorPicker.jsx';
import RelationshipCreate from './RelationshipCreate.jsx';
import {selectField,textField} from './FundraisingFields.jsx';
import {useFocusFirstError} from './FundraisingStates.jsx';
import {createFundraisingApi} from './fundraisingApi.js';
import {designationOptions} from './fundraisingLabels.js';
import {centsToDecimal,formatMoney,parseMoneyToCents} from './fundraisingMoney.js';
import {accessFor} from './PaymentsApi.js';
import {signInAgain} from '../../shared/signInAgain.js';
import './WorkspaceSystem.css';
import './Payments.css';

// Online giving for owners and administrators: the Stripe account, the organization's PayPal app, the public giving pages
// and the donations that still need to be recorded as gifts. Without either on the server, only what other systems
// reported is left to show.

const STRIPE='https://connect.stripe.com/';
const STRIPE_LINES={
 none:['Connect your organization’s Stripe account to take gifts online.','Connect Stripe'],
 unfinished:['Stripe still needs your details before it can take payments.','Finish Stripe setup'],
 pending:['Stripe is checking your details. Payments start when it finishes.','Review Stripe setup'],
 unknown:['Stripe could not be checked just now.','Open Stripe setup'],
 finished:['Stripe is connected and can take payments.',null]
};
const MONTHLY_STATES={failing:'Payment failing since',active:'Active since',stopped:'Stopped'};
const METHODS={credit_card:'Card',ach:'Bank transfer (ACH)',check:'Check',cash:'Cash'};
const goTo=url=>window.location.assign(url);
const providerName=provider=>provider==='paypal'?'PayPal':'Stripe';

function failure(error){
 if(error?.status===403||signInAgain(error))return signInAgain(error)||'You do not have access to online giving.';
 // The server writes these refusals for the person reading them.
 if(error?.status===400||error?.code==='CONFLICT_REFUSED')return error.message;
 if(error?.status===404)return 'That record is no longer available. Reload online giving.';
 return 'Online giving could not be reached. Try again.';
}

const blankPage={slug:'',title:'',designationId:'',minimum:'5.00',maximum:'10000.00',dailyLimit:'100',status:'open'};
const draftOf=page=>page?{slug:page.slug,title:page.title,designationId:page.designationId||'',minimum:centsToDecimal(page.minimumMinor),
 maximum:centsToDecimal(page.maximumMinor),dailyLimit:String(page.dailyLimit),status:page.status}:blankPage;
const settingsOf=page=>({title:page.title,designationId:page.designationId,minimumMinor:page.minimumMinor,maximumMinor:page.maximumMinor,dailyLimit:page.dailyLimit,status:page.status});

// The server and the database check the same rules; these name the field that is wrong.
function checkPage(draft,creating){
 const errors={},minimum=parseMoneyToCents(draft.minimum),maximum=parseMoneyToCents(draft.maximum),title=draft.title.trim(),limit=Number(draft.dailyLimit);
 if(!title||title.length>120)errors.title='Enter a title of up to 120 characters.';
 if(creating&&!(/^[a-z0-9]+(-[a-z0-9]+)*$/.test(draft.slug)&&draft.slug.length>=3&&draft.slug.length<=80))errors.slug='Use 3 to 80 lowercase letters and digits, with single hyphens between words.';
 const inRange=money=>money.ok&&money.cents>=100&&money.cents<=99999999;
 if(!inRange(minimum))errors.minimum='Enter an amount from 1.00 to 999,999.99.';
 if(!inRange(maximum))errors.maximum='Enter an amount from 1.00 to 999,999.99.';
 else if(inRange(minimum)&&maximum.cents<minimum.cents)errors.maximum='The largest gift must be at least the smallest.';
 if(!/^\d+$/.test(draft.dailyLimit)||limit<1||limit>10000)errors.dailyLimit='Enter a whole number from 1 to 10000.';
 const body={...(creating?{slug:draft.slug}:{}),title,designationId:draft.designationId||null,minimumMinor:minimum.cents,maximumMinor:maximum.cents,dailyLimit:limit,status:draft.status};
 return {errors,ok:!Object.keys(errors).length,body};
}

// Null when the server does not have the route.
const ifOffered=request=>request.catch(error=>{if(error?.status===404)return null;throw error;});

const supporter=name=>{
 const [first,...rest]=name.split(/\s+/);
 return {displayName:name,firstName:first,lastName:rest.join(' '),legalName:name};
};

function donationList({title,note,list,empty,detail}){
 return <section className="pay-stack" aria-label={title}>
  <h3>{title}</h3>
  {note?<p className="pay-guidance">{note}</p>:null}
  {list.items.length?<ul className="pay-list">{list.items.map(item=><li key={item.donationId} className="pay-stack">
   <div className="pay-headline"><strong id={'og-'+item.donationId}>{item.donorName}</strong><strong>{formatMoney(item.amountCents,item.currency)}</strong></div>
   <div className="pay-meta"><small>{item.donorEmail}</small>{item.pageTitle?<small>{item.pageTitle}</small>:null}
    {item.reportedBy?<><small>Reported by {item.reportedBy}, not checked by Wimblo</small><small>Their ID <code>{item.reportedId}</code></small><small>{METHODS[item.paymentMethod]}</small></>:null}
    {item.monthly?<small>Monthly gift</small>:null}
    {item.paidOn?<small>{item.reportedBy?'Dated':'Paid'} <time dateTime={item.paidOn}>{item.paidOn}</time></small>:null}
    {item.reference?<small>{providerName(item.provider)} reference <code>{item.reference}</code></small>:null}</div>
   {detail(item)}
  </li>)}</ul>:<p>{empty}</p>}
  {list.more?<p>Only the first {list.items.length} are shown.</p>:null}
 </section>;
}

// canStop: Stripe goes on charging while Payments is suspended, so a monthly gift can be stopped when nothing else can be changed.
export default function OnlineGiving({client,access,canStop,assign=goTo}){
 const permitted=!client.synthetic&&accessFor(access).read,writable=Boolean(accessFor(access).write),stoppable=canStop??writable;
 const [view,setView]=useState(null),[problem,setProblem]=useState(''),[notice,setNotice]=useState(''),[busy,setBusy]=useState(false);
 const [leaving,setLeaving]=useState(null),[keys,setKeys]=useState(null),[editor,setEditor]=useState(null),[recording,setRecording]=useState(null),[stopping,setStopping]=useState(null),[dismissing,setDismissing]=useState(null),[arrived,setArrived]=useState(null);
 const [refusals,setRefusals]=useState(0),pageForm=useRef(null);
 const flight=useRef(false),latest=useRef(0),said=useRef(null);
 useFocusFirstError(pageForm,refusals);

 async function load(){
  const turn=++latest.current;
  try{
   const [account,donations]=await Promise.all([ifOffered(client.request('/giving/account')),ifOffered(client.request('/giving/donations'))]);
   if(!donations){if(turn===latest.current)setView({off:true});return;}
   const fundraising=createFundraisingApi(client);
   const [{pages},monthly,settings,designations]=await Promise.all([account?client.request('/giving/pages'):{pages:[]},account?client.request('/giving/monthly'):{items:[],next:null},
    fundraising.getSettings().catch(()=>null),fundraising.listAllDesignations().catch(()=>[])]);
   // Null when this server does not offer PayPal.
   const paypal=account?await ifOffered(client.request('/giving/paypal')):null;
   if(turn===latest.current)setView({account,paypal,pages,donations,monthly,settings,designations});
  }catch(error){
   if(turn===latest.current)setView({error:failure(error)});
  }
 }
 useEffect(()=>{if(permitted)load();return ()=>{latest.current++;};},[client,permitted]);
 useEffect(()=>{if(notice)said.current?.focus();},[notice]);
 // The button that was used may be gone, so focus moves to the first gift that it brought.
 useEffect(()=>{if(arrived)globalThis.document?.getElementById('og-'+arrived)?.focus();},[arrived]);
 // Swapping the dialog's form removes the focused control, so focus moves to the first field of the new one.
 useEffect(()=>{if(recording?.adding!==undefined)globalThis.document?.querySelector('.fr-dialog input,.fr-dialog select')?.focus();},[recording?.adding]);

 // One save at a time. A refusal stays beside what was being done.
 async function save(work,done,refused=setProblem){
  if(flight.current)return;
  flight.current=true;setBusy(true);setProblem('');setNotice('');
  try{
   await work();
   setLeaving(null);setKeys(null);setEditor(null);setRecording(null);setStopping(null);setDismissing(null);setNotice(done);
   await load();
  }catch(error){refused(failure(error),error);}
  finally{flight.current=false;setBusy(false);}
 }

 if(!permitted||!view||view.off)return null;
 const head=<header className="pay-line"><h2>Online giving</h2>{view.account?<small>{view.paypal?'Payments are in test mode: no real money is taken.':'Stripe is in test mode: no real money is taken.'}</small>:null}</header>;
 if(view.error)return <section className="pay-workspace pay-panel pay-stack" aria-label="Online giving">{head}
  <div role="alert" className="prod-inline-error">{view.error}</div>
  <div><button type="button" onClick={()=>{setView(null);return load();}}>Reload online giving</button></div>
 </section>;

 const {account,paypal,pages,donations,monthly,settings,designations}=view;
 const cards=account?.available!==false,providers=paypal?cards?'Stripe or PayPal':'PayPal':'Stripe';
 const [line,connectLabel]=STRIPE_LINES[account?.connected?account.onboarding:'none']||STRIPE_LINES.unknown;

 function connect(){
  if(flight.current)return;
  flight.current=true;setBusy(true);setProblem('');setNotice('');
  return client.request('/giving/account/onboarding',{method:'POST',body:{}}).then(({url})=>{
   if(!String(url).startsWith(STRIPE))throw new Error('Unexpected onboarding address');
   assign(url);
  }).catch(error=>setProblem(failure(error))).finally(()=>{flight.current=false;setBusy(false);});
 }
 function saveKeys(event){
  event.preventDefault();
  const clientId=keys.clientId.trim(),clientSecret=keys.clientSecret.trim();
  if(!clientId||!clientSecret)return setKeys({...keys,problem:'Enter the client ID and the secret.'});
  setKeys({...keys,problem:''});
  return save(()=>client.request('/giving/paypal',{method:'PUT',body:{clientId,clientSecret}}),'PayPal is connected.',
   (message,error)=>setKeys(current=>current&&{...current,problem:error?.status===503?'PayPal did not answer. Nothing was saved. Try again.':message}));
 }
 function disconnect(event){
  event.preventDefault();
  setLeaving({});
  return save(()=>client.request('/giving/paypal/disconnect',{method:'POST',body:{}}),'PayPal is disconnected.',message=>setLeaving({problem:message}));
 }
 const typedKey=event=>{const {name,value}=event.target;setKeys(current=>({...current,[name]:value}));};
 const toggle=page=>save(()=>client.request(`/giving/pages/${page.pageId}`,{method:'PUT',body:{...settingsOf(page),expectedVersion:page.version,status:page.status==='open'?'closed':'open'}}),
  page.status==='open'?`${page.title} is closed.`:`${page.title} is open.`,
  (message,error)=>setProblem(error?.status===409&&error.code!=='CONFLICT_REFUSED'?'The page changed. Reload online giving and try again.':message));

 const edit=(name,value)=>setEditor(current=>({...current,draft:{...current.draft,[name]:value}}));
 const typed=event=>edit(event.target.name,event.target.value);
 function savePage(event){
  event.preventDefault();
  const {page,draft}=editor,checked=checkPage(draft,!page);
  setEditor({...editor,errors:checked.errors,problem:''});
  if(!checked.ok)return setRefusals(count=>count+1);
  return save(()=>client.request(page?`/giving/pages/${page.pageId}`:'/giving/pages',{method:page?'PUT':'POST',
    body:page?{...checked.body,expectedVersion:page.version}:checked.body}),page?'Page saved.':'Page created.',
   (message,error)=>setEditor(current=>current&&{...current,problem:error?.status===409&&error.code!=='CONFLICT_REFUSED'
    ?'That address is taken, or the page changed. Close this and reload online giving.':message}));
 }

 const choose=changes=>setRecording(current=>current&&{...current,...changes});
 function recordGift(event){
  event.preventDefault();
  const {donation,donor,designationId}=recording;
  if(!donor||!designationId)return choose({problem:'Choose a donor and a designation.'});
  choose({problem:''});
  return save(()=>client.request(`/giving/donations/${donation.donationId}/record`,{method:'POST',body:{partyId:donor.partyId,designationId}}),
   'Gift recorded. You can find it under Fundraising.',
   (message,error)=>choose({problem:error?.status===409&&error.code!=='CONFLICT_REFUSED'
    ?'This donation was already recorded with other details, or it changed. Close this and reload online giving.':message}));
 }

 function dismissReport(event){
  event.preventDefault();
  const {donation}=dismissing;
  setDismissing({donation});
  return save(()=>client.request(`/giving/donations/${donation.donationId}/dismiss`,{method:'POST',body:{}}),`The report from ${donation.reportedBy} is dismissed.`,
   (message,error)=>setDismissing({donation,problem:error?.status===409?'This donation was already recorded, or it changed. Close this and refresh the donations.':message}));
 }

 async function moreMonthly(){
  if(flight.current)return;
  flight.current=true;setBusy(true);setProblem('');setNotice('');
  const turn=latest.current;
  try{
   const page=await client.request('/giving/monthly?after='+encodeURIComponent(monthly.next));
   if(turn!==latest.current)return;
   const added=page.items.filter(gift=>!monthly.items.some(known=>known.monthlyId===gift.monthlyId));
   setView(current=>({...current,monthly:{items:[...monthly.items,...added],next:page.next}}));
   setArrived(added[0]?.monthlyId??null);
  }catch(error){setProblem(failure(error));}
  finally{flight.current=false;setBusy(false);}
 }
 function stopMonthly(event){
  event.preventDefault();
  const {gift}=stopping;
  setStopping({gift});
  return save(()=>client.request(`/giving/monthly/${gift.monthlyId}/stop`,{method:'POST',body:{}}),`The monthly gift from ${gift.donorName} is stopped.`,
   (message,error)=>setStopping({gift,problem:error?.status>=500||!error?.status?`${providerName(gift.provider)} did not confirm this. The gift may already have stopped: try again, or check ${providerName(gift.provider)}.`:message}));
 }

 const designationSelect=(prefix,value,onChange,extra)=>selectField({prefix,name:'designationId',label:'Designation',value,onChange,
  options:designationOptions(designations,value?[value]:[]),...extra});
 const recordButton=item=>writable?<div className="fr-actions"><button type="button" disabled={busy} onClick={()=>setRecording({donation:item,donor:null,designationId:item.designationId||''})}>Record as gift</button>
  {item.status==='reported'?<button type="button" className="prod-secondary" disabled={busy} aria-describedby={'og-'+item.donationId} onClick={()=>setDismissing({donation:item})}>Dismiss</button>:null}</div>:null;
 const errors=editor?.errors||{};

 return <section className="pay-workspace pay-panel pay-stack" aria-label="Online giving">
  {head}
  {problem?<div role="alert" className="prod-inline-error">{problem}</div>:null}
  {notice?<p role="status" className="pay-saved" ref={said} tabIndex={-1}>{notice}</p>:null}
  {account?<>{cards?<div className="pay-line">
   <p>{line}</p>
   {connectLabel&&writable?<button type="button" disabled={busy} onClick={connect}>{connectLabel}</button>:null}
  </div>:null}

  {paypal?<section className="pay-stack" aria-label="PayPal">
   <div className="pay-line">
    <p>{paypal.ready?`PayPal is connected with the app whose client ID ends in ${paypal.clientIdEnding}.`:
     paypal.connected?'PayPal is not connected. Enter your PayPal keys again to use it.':'Connect your organization’s own PayPal app to take gifts with PayPal.'}</p>
    {writable?<div className="fr-actions"><button type="button" className="prod-secondary" disabled={busy} onClick={()=>setKeys({clientId:'',clientSecret:''})}>{paypal.connected?'Change PayPal keys':'Connect PayPal'}</button>
     {paypal.ready?<button type="button" className="prod-secondary" disabled={busy} onClick={()=>setLeaving({})}>Disconnect PayPal</button>:null}</div>:null}
   </div>
   {paypal.accepting===false?<p className="pay-guidance">PayPal is switched off for new gifts. Monthly gifts already running go on and can be stopped.</p>:null}
  </section>:null}

  <section className="pay-stack" aria-label="Giving pages">
   <div className="pay-line"><h3>Giving pages</h3>
    {writable&&settings?.configured?<button type="button" className="prod-secondary" disabled={busy} onClick={()=>setEditor({page:null,draft:draftOf(null)})}>New giving page</button>:null}
   </div>
   {!settings?.configured?<p>Set up Fundraising before opening a giving page.</p>:null}
   {!account.connected&&!paypal?.ready&&pages.length?<p>Pages are not public until {providers} is connected.</p>:null}
   {pages.length?<ul className="pay-list">{pages.map(page=><li key={page.pageId} className="pay-stack">
    <div className="pay-headline"><strong id={'og-'+page.pageId}>{page.title}</strong><span>{page.status==='open'?'Open':'Closed'}</span></div>
    <a href={page.url} target="_blank" rel="noreferrer">{page.url}</a>
    <div className="pay-meta"><small>{formatMoney(page.minimumMinor,page.currency)} to {formatMoney(page.maximumMinor,page.currency)}</small>
     <small>Up to {page.dailyLimit} gifts in 24 hours</small></div>
    {writable?<div className="fr-actions">
     <button type="button" className="prod-secondary" disabled={busy} aria-describedby={'og-'+page.pageId} onClick={()=>setEditor({page,draft:draftOf(page)})}>Edit</button>
     <button type="button" className="prod-secondary" disabled={busy} aria-describedby={'og-'+page.pageId} onClick={()=>toggle(page)}>{page.status==='open'?'Close page':'Reopen page'}</button>
    </div>:null}
   </li>)}</ul>:<p>No giving pages yet.</p>}
  </section></>:null}

  <div className="pay-line"><p>Online donations become gifts only when you record them.</p>
   <button type="button" className="prod-secondary" disabled={busy} onClick={()=>{setNotice('');setProblem('');return load();}}>Refresh donations</button></div>
  {account||donations.waiting.items.length?donationList({title:'Waiting to be recorded',list:donations.waiting,empty:'No paid donations are waiting.',detail:recordButton}):null}
  {donationList({title:'Reported by another system',list:donations.reported,empty:'No reported donations are waiting.',
   note:'Another system sent these through the workspace connection. Wimblo has not checked that any money arrived: find the payment in that system or at your bank before you record it. Dismiss one that is a test or a mistake.',
   detail:recordButton})}
  {account||donations.review.items.length?donationList({title:'Needing review',list:donations.review,empty:'Nothing needs review.',
   note:`${providers} reported a refund or dispute. Wimblo changes no gift for it: check ${providers}, then correct the gift under Fundraising if one was recorded.`,
   detail:item=><p>{item.giftId?`Recorded as a gift (${item.giftStatus}).`:'Not recorded as a gift.'}</p>}):null}
  {donationList({title:'Recorded',list:donations.recorded,empty:'No online donations have been recorded.',detail:item=><p>Gift {item.giftStatus}.</p>})}
  {donations.dismissed.items.length?donationList({title:'Dismissed',list:donations.dismissed,detail:()=>null,
   note:'Reports that staff chose not to record. They stay here, also when the other system sends them again.'}):null}

  {account?<section className="pay-stack" aria-label="Monthly gifts">
   <h3>Monthly gifts</h3>
   <p className="pay-guidance">{paypal?'Stripe or PayPal takes these every month. Each payment waits above to be recorded. If a payment fails, the provider may try again.':
    'Stripe takes these every month. Each payment waits above to be recorded. If a payment fails, Stripe may try again by the settings of your Stripe account.'}</p>
   {monthly.items.length?<ul className="pay-list">{monthly.items.map(gift=><li key={gift.monthlyId} className="pay-stack">
    <div className="pay-headline"><strong id={'og-'+gift.monthlyId} tabIndex={-1}>{gift.donorName}</strong><strong>{formatMoney(gift.amountCents,gift.currency)} a month</strong></div>
    <div className="pay-meta"><small>{gift.donorEmail}</small><small>{gift.pageTitle}</small>{paypal?<small>{providerName(gift.provider)}</small>:null}
     <small>{MONTHLY_STATES[gift.state]} <time dateTime={gift.since}>{gift.since}</time></small></div>
    {stoppable&&gift.state!=='stopped'?<div><button type="button" className="prod-secondary" disabled={busy} aria-describedby={'og-'+gift.monthlyId} onClick={()=>setStopping({gift})}>Stop monthly gift</button></div>:null}
   </li>)}</ul>:<p>No monthly gifts yet.</p>}
   {monthly.items.length?<p role="status">{monthly.items.length} monthly {monthly.items.length===1?'gift':'gifts'} shown{monthly.next?'; there are more.':', and there are no more.'}</p>:null}
   {monthly.next?<div><button type="button" className="prod-secondary" disabled={busy} onClick={moreMonthly}>{busy?'Loading…':'Load more monthly gifts'}</button></div>:null}
  </section>:null}

  {stopping?<FundraisingDialog title="Stop this monthly gift?" idPrefix="og-stop" onClose={()=>{if(!busy)setStopping(null);}}
    description={`${formatMoney(stopping.gift.amountCents,stopping.gift.currency)} a month from ${stopping.gift.donorName} (${stopping.gift.donorEmail}). ${providerName(stopping.gift.provider)} takes no more payments. Past payments are not refunded, and it cannot be started again: the supporter would give again on the giving page.`}>
   <form className="fr-form" onSubmit={stopMonthly}>
    {stopping.problem?<div role="alert" className="prod-inline-error">{stopping.problem}</div>:null}
    <div className="fr-actions">
     <button type="submit" className="prod-danger" disabled={busy}>{busy?'Stopping…':'Stop the gift'}</button>
     <button type="button" className="prod-secondary" disabled={busy} onClick={()=>setStopping(null)}>Keep it</button>
    </div>
   </form>
  </FundraisingDialog>:null}

  {dismissing?<FundraisingDialog title="Dismiss this report?" idPrefix="og-dismiss" onClose={()=>{if(!busy)setDismissing(null);}}
    description={`${formatMoney(dismissing.donation.amountCents,dismissing.donation.currency)} from ${dismissing.donation.donorName} (${dismissing.donation.donorEmail}), reported by ${dismissing.donation.reportedBy}. It leaves the waiting list and stays under Dismissed. This cannot be undone: if the money turns out to be real, enter the gift under Fundraising.`}>
   <form className="fr-form" onSubmit={dismissReport}>
    {dismissing.problem?<div role="alert" className="prod-inline-error">{dismissing.problem}</div>:null}
    <div className="fr-actions">
     <button type="submit" className="prod-danger" disabled={busy}>{busy?'Dismissing…':'Dismiss the report'}</button>
     <button type="button" className="prod-secondary" disabled={busy} onClick={()=>setDismissing(null)}>Keep it waiting</button>
    </div>
   </form>
  </FundraisingDialog>:null}

  {leaving?<FundraisingDialog title="Disconnect PayPal?" idPrefix="og-leave" onClose={()=>{if(!busy)setLeaving(null);}}
    description="Wimblo forgets the secret. Giving pages stop offering PayPal, and Wimblo no longer hears of refunds or disputes for gifts already made: check PayPal for those. Monthly gifts paid through PayPal must be stopped first.">
   <form className="fr-form" onSubmit={disconnect}>
    {leaving.problem?<div role="alert" className="prod-inline-error">{leaving.problem}</div>:null}
    <div className="fr-actions">
     <button type="submit" className="prod-danger" disabled={busy}>{busy?'Disconnecting…':'Disconnect'}</button>
     <button type="button" className="prod-secondary" disabled={busy} onClick={()=>setLeaving(null)}>Keep it</button>
    </div>
   </form>
  </FundraisingDialog>:null}

  {keys?<FundraisingDialog title="PayPal keys" idPrefix="og-paypal" onClose={()=>{if(!busy)setKeys(null);}}
    description={`Sign in at developer.paypal.com with the organization’s account, create a sandbox REST API app with subscriptions turned on, and copy its client ID and secret here. Wimblo keeps the secret encrypted, never shows it again, and asks PayPal to report to ${paypal.webhookUrl}. The app cannot be exchanged for another once money has been taken through it.`}>
   <form className="fr-form" noValidate onSubmit={saveKeys}>
    {keys.problem?<div role="alert" className="prod-inline-error">{keys.problem}</div>:null}
    {textField({prefix:'og-paypal',name:'clientId',label:'Client ID',value:keys.clientId,onChange:typedKey,required:true,maxLength:200,autoComplete:'off'})}
    {textField({prefix:'og-paypal',name:'clientSecret',label:'Secret',type:'password',value:keys.clientSecret,onChange:typedKey,required:true,maxLength:200,autoComplete:'off'})}
    <div className="fr-actions">
     <button type="submit" disabled={busy}>{busy?'Checking with PayPal…':'Save keys'}</button>
     <button type="button" className="prod-secondary" disabled={busy} onClick={()=>setKeys(null)}>Cancel</button>
    </div>
   </form>
  </FundraisingDialog>:null}

  {editor?<FundraisingDialog title={editor.page?'Edit giving page':'New giving page'} idPrefix="og-page" onClose={()=>{if(!busy)setEditor(null);}}>
   <form className="fr-form" noValidate ref={pageForm} onSubmit={savePage}>
    {editor.problem?<div role="alert" className="prod-inline-error">{editor.problem}</div>:null}
    {textField({prefix:'og',name:'title',label:'Title',value:editor.draft.title,onChange:typed,error:errors.title,required:true,maxLength:120})}
    {editor.page?null:textField({prefix:'og',name:'slug',label:'Page address',value:editor.draft.slug,onChange:typed,error:errors.slug,required:true,maxLength:80,
     help:'The end of the public link, for example winter-appeal. It cannot be changed later.'})}
    {designationSelect('og',editor.draft.designationId,typed,{placeholder:'Choose when recording'})}
    <div className="fr-grid">
     {textField({prefix:'og',name:'minimum',label:`Smallest gift (${settings.baseCurrency})`,inputMode:'decimal',value:editor.draft.minimum,onChange:typed,error:errors.minimum,required:true})}
     {textField({prefix:'og',name:'maximum',label:`Largest gift (${settings.baseCurrency})`,inputMode:'decimal',value:editor.draft.maximum,onChange:typed,error:errors.maximum,required:true})}
     {textField({prefix:'og',name:'dailyLimit',label:'Gifts allowed in 24 hours',inputMode:'numeric',value:editor.draft.dailyLimit,onChange:typed,error:errors.dailyLimit,required:true,
      help:'Slows down card testing. A gift that was started but not paid stops counting after an hour.'})}
     {selectField({prefix:'og',name:'status',label:'Status',value:editor.draft.status,onChange:typed,options:[{value:'open',label:'Open'},{value:'closed',label:'Closed'}]})}
    </div>
    <div className="fr-actions">
     <button type="submit" disabled={busy}>{busy?'Saving…':editor.page?'Save page':'Create page'}</button>
     <button type="button" className="prod-secondary" disabled={busy} onClick={()=>setEditor(null)}>Cancel</button>
    </div>
   </form>
  </FundraisingDialog>:null}

  {recording?<FundraisingDialog title="Record as gift" idPrefix="og-record" onClose={()=>{if(!busy)setRecording(null);}}
    description={`${formatMoney(recording.donation.amountCents,recording.donation.currency)} from ${recording.donation.donorName} (${recording.donation.donorEmail}), ${recording.donation.reportedBy?`dated ${recording.donation.paidOn}. ${recording.donation.reportedBy} reported it and Wimblo has not checked the payment. Record it only after you have found the money.`:`paid ${recording.donation.paidOn}.`} Check that you choose the right record: one email address can be shared.`}>
   {recording.adding?<RelationshipCreate client={client} writable={writable} initialDraft={supporter(recording.donation.donorName)}
     onCancel={()=>choose({adding:false})} onCreated={party=>choose({adding:false,donor:{partyId:party.partyId,displayName:party.displayName}})}/>:
    <form className="fr-form" noValidate onSubmit={recordGift}>
     {recording.problem?<div role="alert" className="prod-inline-error">{recording.problem}</div>:null}
     <FundraisingDonorPicker client={client} inputId="og-donor" value={recording.donor} onChange={donor=>choose({donor})}/>
     {recording.donor?null:<div><button type="button" className="prod-secondary" onClick={()=>choose({adding:true})}>Add a new record</button></div>}
     {designationSelect('og-record',recording.designationId,event=>choose({designationId:event.target.value}),{placeholder:'Choose a designation',required:true})}
     <div className="fr-actions">
      <button type="submit" disabled={busy}>{busy?'Saving…':'Record gift'}</button>
      <button type="button" className="prod-secondary" disabled={busy} onClick={()=>setRecording(null)}>Cancel</button>
     </div>
    </form>}
  </FundraisingDialog>:null}
 </section>;
}
