import React,{useEffect,useRef,useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import {createResultsApi} from './MarketingResultsApi.js';
import {formatMoney} from './fundraisingMoney.js';
import {hourDuration} from './VolunteerHourApi.js';

const plural=(n,one,many=one+'s')=>n+' '+(n===1?one:many);
const people=n=>plural(n,'person','people');
const rows=[
 ['events','Event registrations including waitlist, not cancelled',f=>plural(f.registrations,'registration')+' by '+people(f.people)],
 ['memberships','Membership joins and renewals',f=>plural(f.memberships,'join or renewal','joins and renewals')+' by '+people(f.people)],
 ['volunteerHours','Approved volunteer hours',f=>hourDuration(f.minutes)+' by '+people(f.people)],
 ['consentWithdrawn','Consent withdrawn or email blocked',f=>people(f.people)]
];
const Figure=({label,figure,text})=><div><dt>{label}</dt><dd>{figure.status==='available'?text(figure):'Unavailable'}</dd></div>;

function Money({gifts}){
 if(gifts.status!=='available'||!gifts.totals.length)return null;
 return <ul className="mk-list" aria-label="Gift totals by currency">{gifts.totals.map(row=><li key={row.currency} className="mk-identity">
  <strong>{row.currency} · {plural(row.gifts,'gift')}</strong>
  <span>Cash {formatMoney(row.cashMinor,row.currency)}</span>
  {row.inKindMinor?<span>In-kind {formatMoney(row.inKindMinor,row.currency)}</span>:null}
 </li>)}</ul>;
}

export default function MarketingResults({client,campaign,onRefused}){
 const [days,setDays]=useState(30),[view,setView]=useState({loading:true});
 const flight=useRef(null),alert=useRef(null);
 const hold=useLoadFocus();
 async function load(window,manual=false){
  flight.current?.abort();hold.start();
  const controller=new AbortController(),{signal}=controller;
  flight.current=controller;setView({loading:true});
  try{
   const data=await createResultsApi(client).results(campaign,window,signal);
   if(signal.aborted)return;
   hold.settle();setView({data});
  }catch(err){
   if(signal.aborted)return;
   if([401,403,404].includes(err?.status)){onRefused(err.status,err);return;}
   hold.settle();setView({error:'Could not load the results. Refresh to try again.',manual});
  }
 }
 useEffect(()=>{load(days);return ()=>flight.current?.abort();},[client,campaign.campaignId,campaign.version]);
 useEffect(()=>{const free=hold.claim();if(free&&view.error&&view.manual)alert.current?.focus();},[view]);
 const {data}=view,run=data?.basis==='test_run';
 return <section className="mk-recipient-review mk-stack" aria-label="Campaign results">
  <h3>{run?'After the test run. No email was sent.':'Results'}</h3>
  <div className="mk-form"><label>Days after the test run<select value={days} onChange={e=>{const next=Number(e.target.value);setDays(next);load(next,true);}}>
   {[7,14,30,60,90].map(n=><option key={n} value={n}>{n} days</option>)}
  </select></label></div>
  <div role="status" className="mk-stack">
   {view.loading?<p>Loading results…</p>:null}
   {data&&!run?<p>No email was sent, so there are no results.</p>:null}
   {run?<>
    <p>What the {people(data.recipientCount)} saved for this version did after the test run. It followed the run; this does not show why it happened.</p>
    <p>Days are UTC. Gifts dated after {data.startDay}, up to {data.endDay}. Other records from the time of the test run to the end of {data.endDay}.</p>
    <dl className="mk-counts">
     <Figure label="People with a posted gift" figure={data.gifts} text={f=>people(f.people)}/>
     {rows.map(([key,label,text])=><Figure key={key} label={label} figure={data[key]} text={text}/>)}
    </dl>
    <Money gifts={data.gifts}/>
    <p>Voided gifts, refunded gifts, fee payments, cancelled memberships and reversed hours are left out. A person in more than one campaign counts in each, so do not add figures across campaigns.</p>
   </>:null}
  </div>
  {view.error?<div role="alert" ref={alert} tabIndex={-1} className="prod-inline-error">{view.error}</div>:null}
  <div className="fr-actions"><button type="button" className="prod-secondary" aria-disabled={Boolean(view.loading)} onClick={()=>{if(!view.loading)load(days,true);}}>Refresh results</button></div>
 </section>;
}
