import React,{useEffect,useRef,useState} from 'react';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';
import {dayOf,zonedTime} from './workspaceTime.js';

// Five fixed questions across two modules. The server says which are open, checks every run and export again, and
// works out every total; this screen only asks and shows. It is mounted anew when the role, membership or a module
// state changes, so rows never outlive the access that read them.

const PERSON=['personName','Name'];
const spaced=value=>String(value??'').replaceAll('_',' ');
// The five questions in the workspace's words. Keys and column names never change.
function questionsFor({person,member,gift,volunteer},timeZone,locale){
  const stamp=value=>value?zonedTime(value,timeZone,locale):'';
  const gifts=lower(gift.plural);
  const columns=[['giftCount',gift.plural,true],['cashTotalText','Cash total',true],['inKindText','In-kind value',true]];
  const note=`${gift.plural} count posted ${gifts} and leave out fee payments, voided ${gifts} and refunds. Cash total leaves out ${gifts} in kind, which have their own column. Each currency has its own row.`;
  return {
    members_giving:{sentence:`Which ${lower(member.plural)} also gave in this period?`,heading:`${member.plural} who gave`,empty:`No ${lower(member.plural)} gave in this period.`,note,
      columns:[PERSON,['plans','Membership plans'],['memberSince',`${member.singular} since`],['membershipEnds','Membership ends'],...columns]},
    event_then_giving:{sentence:'Who came to this event and gave within the days you choose?',heading:'Gave after attending',empty:'No one who attended gave in this window.',
      note:`Counts ${lower(person.plural)} checked in to the event, and their ${gifts} from the day of the event to the number of days after it that also fall between your two dates. ${note}`,
      columns:[PERSON,['eventName','Event'],['eventStartsAt','Event starts',false,stamp],['checkedInAt','Checked in',false,stamp],...columns]},
    volunteers_giving:{sentence:`Who had approved ${lower(volunteer.singular)} hours in this period and also gave?`,heading:`${volunteer.plural} who gave`,empty:`No ${lower(volunteer.plural)} gave in this period.`,note,
      columns:[PERSON,['approvedMinutes','Approved minutes',true],['approvedShifts','Approved shifts',true],...columns]},
    dues_settled:{sentence:'Which assessed dues have a posted, linked settlement or a payment recorded by hand?',heading:'Assessed dues with a settlement or a recorded payment',empty:'No dues with a settlement or a recorded payment in this period.',
      note:'Dues assessed between your two dates. Settlement rows are entered by staff and are test only: no money moved. Net settled takes off refunds and losses made after posting. Dues with an open dispute are left out. Rows recorded by hand are money staff received and still hold, less money returned; void payments are left out. Money held for dues that are now void, or in another currency, is not listed here; see Payments recorded by hand. Amounts stand side by side and no balance is worked out.',
      columns:[PERSON,['assessedAt','Assessed on',false,stamp],['assessedText','Assessed',true],['netSettledText','Net settled or held',true],
        ['settlementSource','Source'],['recordType','Record type'],['settlementStatus','Status']]},
    tickets_paid:{sentence:'What was charged for tickets, and what was paid?',heading:'Priced tickets that owe something or hold money',empty:'No priced ticket owes something or holds money in this period.',
      note:'Registrations made between your two dates on tickets with a price. Owed is the price less credits for a confirmed or checked-in registration. Held is money staff recorded by hand and still hold, less money returned; void payments are left out. Owed and held stand side by side. No total or balance is worked out, and currencies are never added together.',
      columns:[PERSON,['eventName','Event'],['ticketName','Ticket'],['registrationStatus','Registration',false,spaced],['priceText','Price',true],['creditText','Credits',true],
        ['dueText','Owed',true],['heldText','Held',true],['recordType','Record type']]}
  };
}
const SIGN_IN_RUN='Sign in again to run this report. It uses records that need a recent sign-in.';
const CLOSED="You can't open one of the records this report uses.";
const RANGE='Choose dates no more than 366 days apart.';
const BUSY='Too many requests. Try again shortly; it may take up to five minutes.';

export default function CrossReports({client,modules=[],timeZone,locale}){
  const QUESTIONS=questionsFor(useWording().terms,timeZone,locale);
  const [list,setList]=useState({status:'loading',reports:[],events:[]});
  const [picked,setPicked]=useState(''),[values,setValues]=useState(()=>{const today=new Date().toISOString().slice(0,10);return {from:`${today.slice(0,4)}-01-01`,to:today,eventId:'',days:'30'};});
  const [problem,setProblem]=useState(null),[result,setResult]=useState(null),[busy,setBusy]=useState('');
  const run=useRef(0),summary=useRef(null);

  async function load(){
    const reply=await client.request('/crm/cross-reports');
    const next={status:'ready',reports:(reply?.reports??[]).filter(report=>Object.hasOwn(QUESTIONS,report.key)),events:reply?.events??[],eventsTruncated:Boolean(reply?.eventsTruncated)};
    setList(next);
    return next;
  }
  const open=()=>{setList({status:'loading',reports:[],events:[]});load().catch(()=>setList({status:'error',reports:[],events:[]}));};
  useEffect(()=>{open();return()=>{run.current++;};},[client]);
  useEffect(()=>{if(problem)summary.current?.focus();},[problem]);

  const report=list.reports.find(item=>item.key===picked)??list.reports[0],key=report?.key,question=key?QUESTIONS[key]:null,withEvent=key==='event_then_giving';

  // Anything that changes the question clears the answer to the old one.
  function reset(){run.current++;setResult(null);setProblem(null);setBusy('');}
  const change=name=>event=>{reset();setValues({...values,[name]:event.target.value});};

  function body(){
    const fields={},{from,to,eventId,days}=values,withinDays=Number(days);
    if(!from)fields.from='Enter a from date.';
    if(!to)fields.to='Enter a to date.';
    else if(from&&from>to)fields.from='From date must be on or before the to date.';
    else if(from&&Date.parse(to)-Date.parse(from)>366*86400000)fields.to=RANGE;
    if(withEvent&&!eventId)fields.eventId='Choose an event.';
    if(withEvent&&!(Number.isInteger(withinDays)&&withinDays>=1&&withinDays<=366))fields.days='Enter a number of days from 1 to 366.';
    if(Object.keys(fields).length){setProblem({messages:Object.values(fields),fields});return null;}
    setProblem(null);
    return withEvent?{from,to,eventId,withinDays}:{from,to};
  }

  // A refusal carries no reason, so the list is read again to tell a closed report from an old sign-in.
  async function refused(error,action,ticket){
    if(error?.status!==403||error.code==='SIGN_IN_AGAIN'){setProblem({messages:[error?.status===429?BUSY:error.message],fields:{}});return;}
    // The list may no longer offer the question that was asked, so the refusal names it.
    const closed=`${QUESTIONS[key].sentence} ${CLOSED}`;
    let next;
    try{next=await load();}catch{next=null;}
    if(ticket!==run.current)return;
    const still=next?.reports.find(item=>item.key===key);
    if(!still){setPicked('');setProblem({messages:[closed],fields:{}});}
    else if(action==='export'&&still.canExport)setProblem({messages:['Sign in again to export this report.'],fields:{}});
    else if(!still.signInNeeded)setProblem({messages:[closed],fields:{}});
  }

  async function show(event){
    event?.preventDefault?.();
    const request=body();
    if(!request)return;
    const ticket=++run.current;
    setResult(null);setBusy('run');
    try{
      const reply=await client.request(`/crm/cross-reports/${key}/run`,{method:'POST',body:request});
      if(ticket===run.current)setResult({key,rows:reply.rows??[],truncated:Boolean(reply.truncated),sourceStates:reply.sourceStates??{}});
    }catch(error){if(ticket===run.current)await refused(error,'run',ticket);}
    if(ticket===run.current)setBusy('');
  }

  async function exportCsv(){
    const request=body();
    if(!request)return;
    const ticket=run.current;
    setBusy('export');
    try{
      const csv=await client.request(`/crm/cross-reports/${key}/export`,{method:'POST',body:request,response:'text'});
      if(ticket!==run.current)return;
      const url=URL.createObjectURL(new Blob([csv],{type:'text/csv;charset=utf-8'})),anchor=document.createElement('a');
      anchor.href=url;anchor.download=`wimblo-${key}.csv`;anchor.click();URL.revokeObjectURL(url);
    }catch(error){if(ticket===run.current)await refused(error,'export',ticket);}
    if(ticket===run.current)setBusy('');
  }

  const states=(result?.key===key&&result?.sourceStates)||report?.sourceStates||{};
  const paused=Object.entries(states).filter(([,state])=>state&&state!=='enabled').map(([code])=>modules.find(item=>item.code===code)?.name??code);
  const shown=result?.key===key?result:null;
  // One region, always present while there is a question, so that running and finished are each announced once.
  const announcement=busy==='run'?'Running the report…':!shown?'':`Report finished. ${!shown.rows.length?question.empty
    :shown.truncated?`Only the first ${shown.rows.length} rows are shown. ${report.canExport?'Export the file for the rest, or shorten the dates.':'Shorten the dates to see the rest.'}`
    :`${shown.rows.length} ${shown.rows.length===1?'row':'rows'}.`}`;
  const invalid=name=>problem?.fields?.[name]?{'aria-invalid':'true','aria-describedby':'cross-problem'}:{};

  return <section className="report-builder" aria-labelledby="cross-title">
    <h2 id="cross-title">Across modules</h2>
    {list.status==='loading'?<p role="status">Loading cross-module reports…</p>:list.status==='error'?<>
      <p className="prod-inline-error" role="alert">Cross-module reports could not be loaded.</p>
      <div className="prod-actions"><button type="button" onClick={open}>Try again</button></div>
    </>:null}
    {problem?<div id="cross-problem" className="prod-inline-error" role="alert" tabIndex={-1} ref={summary}>{problem.messages.map(message=><p key={message} className="report-hint">{message}</p>)}</div>:null}
    {list.status==='ready'&&!report?<p>No cross-module reports are open to you.</p>:null}
    {report?<form className="report-builder" aria-labelledby="cross-title" noValidate onSubmit={show}>
      <fieldset><legend>Question</legend>
        {list.reports.map(item=><label key={item.key} className="report-check">
          <input type="radio" name="cross-question" value={item.key} checked={item.key===key} onChange={()=>{reset();setPicked(item.key);}}/> {QUESTIONS[item.key].sentence}</label>)}
      </fieldset>
      <div className="report-filter-row">
        <div className="report-field"><label htmlFor="cross-from">From date (UTC)</label>
          <input id="cross-from" name="cross-from" type="date" value={values.from} onChange={change('from')} {...invalid('from')}/></div>
        <div className="report-field"><label htmlFor="cross-to">To date (UTC)</label>
          <input id="cross-to" name="cross-to" type="date" value={values.to} onChange={change('to')} {...invalid('to')}/></div>
        {withEvent?<div className="report-field"><label htmlFor="cross-event">Event</label>
          <select id="cross-event" name="cross-event" value={values.eventId} onChange={change('eventId')} {...invalid('eventId')}>
            <option value="">Choose an event</option>
            {list.events.map(item=><option key={item.eventId} value={item.eventId}>{`${item.name} (${dayOf(item.startsAt,timeZone)})`}</option>)}
          </select></div>:null}
        {withEvent?<div className="report-field"><label htmlFor="cross-days">Days after the event (1 to 366)</label>
          <input id="cross-days" name="cross-days" type="number" inputMode="numeric" min="1" max="366" value={values.days} onChange={change('days')} {...invalid('days')}/></div>:null}
      </div>
      <p className="report-hint">Choose dates up to 366 days apart.</p>
      {withEvent&&!list.events.length?<p role="status">No events are recorded yet.</p>:null}
      {withEvent&&list.eventsTruncated?<p className="report-hint">Only the 500 most recent events are listed.</p>:null}
      <p className="report-hint">{question.note}</p>
      {paused.map(name=><p key={name} role="status">{name} is paused. These figures include only what was recorded before the pause.</p>)}
      {report.signInNeeded?<p role="status">{SIGN_IN_RUN}</p>:null}
      <div className="prod-actions">
        <button type="submit" disabled={report.signInNeeded||busy!==''}>{busy==='run'?'Running…':'Run report'}</button>
        {report.canExport?<button type="button" className="prod-secondary" disabled={report.signInNeeded||busy!==''} onClick={exportCsv}>{busy==='export'?'Exporting…':'Export CSV'}</button>:null}
      </div>
      <p role="status">{announcement}</p>
      {shown?.rows.length?<>
        <div className="report-table-wrap" role="region" aria-label={question.heading} tabIndex={0}>
          <table className="report-table"><caption>{question.heading}</caption>
            <thead><tr>{question.columns.map(([name,label,number])=><th key={name} scope="col" className={number?'report-num':undefined}>{label}</th>)}</tr></thead>
            <tbody>{shown.rows.map((row,index)=><tr key={index}>{question.columns.map(([name,,number,format],at)=>{
              const value=format?format(row[name]):row[name]??'';
              return at===0?<th key={name} scope="row">{value}</th>:<td key={name} className={number?'report-num':undefined}>{value}</td>;
            })}</tr>)}</tbody>
          </table>
        </div>
      </>:null}
    </form>:null}
  </section>;
}
