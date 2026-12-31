import {signInAgain} from '../../shared/signInAgain.js';
import React,{useEffect,useRef,useState} from 'react';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';
import {repeatOffset,timeCheck,timeField,toLocal,utcWall,zoneOf} from './workspaceTime.js';

const path='/crm/report-schedules';
const rowActions={display:'flex',flexWrap:'wrap',gap:'.6rem',marginTop:'.6rem'};
const statuses={pending:'Pending',ready:'Ready',cancelled:'Cancelled',failed:'Failed'};
const positive=value=>Number.isSafeInteger(value)&&value>0;
const frequencies={daily:'Daily',weekly:'Weekly',monthly:'Monthly'};
const validSeries=item=>item.seriesId==null
  ?item.frequency==null&&item.seriesIndex==null&&item.seriesCount==null
  :typeof item.seriesId==='string'&&item.seriesId.length>0&&Object.hasOwn(frequencies,item.frequency)
    &&positive(item.seriesCount)&&item.seriesCount>=2&&item.seriesCount<=12&&positive(item.seriesIndex)&&item.seriesIndex<=item.seriesCount;
const validSchedule=item=>item&&typeof item.scheduleId==='string'&&item.scheduleId&&typeof item.reportId==='string'&&item.reportId
  &&validSeries(item)&&positive(item.reportVersion)&&Object.hasOwn(statuses,item.status)&&typeof item.dueAt==='string'&&Number.isFinite(Date.parse(item.dueAt));
const sameSchedule=(row,expected)=>validSchedule(row)&&row.scheduleId===expected.scheduleId&&row.reportId===expected.reportId&&row.reportVersion===expected.reportVersion;
const displayIn=(value,zone)=>toLocal(value,zone).slice(0,16).replace('T',' ')+' '+zone+repeatOffset(value,zone);
function futureMinute(local,zone){
  let value;
  try{value=utcWall(local,zone);}catch{return null;}
  if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value))return null;
  const iso=value+':00.000Z',time=Date.parse(iso);
  return time>Date.now()&&new Date(time).toISOString()===iso?iso:null;
}

function runDates(dueAt,frequency,count){
  const anchor=new Date(dueAt),dates=[];
  for(let i=0;i<count;i++){
    const date=new Date(anchor);
    if(frequency==='monthly'){
      // Measure each target month from the original day so February cannot shift March.
      date.setUTCMonth(anchor.getUTCMonth()+i+1,0);
      date.setUTCDate(Math.min(anchor.getUTCDate(),date.getUTCDate()));
    }else date.setUTCDate(anchor.getUTCDate()+i*(frequency==='weekly'?7:1));
    if(date.getUTCFullYear()>9999)return null;
    dates.push(date.toISOString());
  }
  return dates;
}

function confirmedSeries({schedule,schedules},body,dates){
  const {count,frequency}=body.recurrence;
  if(!Array.isArray(schedules)||schedules.length!==count||!validSchedule(schedule)||!schedule.seriesId
    ||!sameSchedule(schedules[0],schedule)||schedule.seriesIndex!==1||schedule.seriesCount!==count||schedule.frequency!==frequency
    ||schedule.status!==schedules[0].status||Date.parse(schedule.dueAt)!==Date.parse(body.dueAt)
    ||!schedules.every((row,i)=>validSchedule(row)&&row.reportId===body.reportId&&row.reportVersion===body.reportVersion
      &&row.seriesId===schedule.seriesId&&row.seriesIndex===i+1&&row.seriesCount===count&&row.frequency===frequency
      &&Date.parse(row.dueAt)===Date.parse(dates[i]))
    ||new Set(schedules.map(row=>row.scheduleId)).size!==count)throw new Error();
  return schedules;
}

function workScope(result,{person,organization,opportunity}){
  if(!['tasks','activities'].includes(result.dataset))return null;
  const organizations=lower(organization.plural);
  const label=result.workScope==='party'?`${person.plural} and ${organizations} only`:
    result.workScope==='sales'?`${person.plural}, ${organizations}, leads and ${lower(opportunity.plural)}`:
    'Original work scope unavailable for this older report';
  return <p className="report-hint">Scope at preparation · {label}</p>;
}

export default function ReportSchedules({client,savedReports,options,canWrite,display,datasets,renderResult,refreshReports}){
  const {terms}=useWording();
  const zone=zoneOf(display?.zone),shown=value=>displayIn(value,zone);
  const badTime=()=>timeCheck(time,zone)||`Enter a valid future date and time in ${zone}.`;
  const [page,setPage]=useState(null),[choice,setChoice]=useState(null),[time,setTime]=useState('');
  const [busy,setBusy]=useState(''),[error,setError]=useState(''),[notice,setNotice]=useState(''),[prepared,setPrepared]=useState(null);
  const [frequency,setFrequency]=useState('once'),[runCount,setRunCount]=useState('3');
  const [review,setReview]=useState(null),[cancelId,setCancelId]=useState(null);
  const current=useRef(null),countInput=useRef(null),reviewHeading=useRef(null),keepButton=useRef(null);
  const scope=useRef(null),resultHeading=useRef(null),opener=useRef(null),feedback=useRef(null),dateInput=useRef(null);
  const reports=savedReports.status==='ready'?savedReports.reports:[];
  const writable=reports.filter(report=>positive(report.version)&&options.some(item=>item.dataset===report.definition?.dataset&&item.canSave));
  const selected=writable.find(report=>report.reportId===choice?.reportId&&report.version===choice.version);
  const list=page?.client===client?page:null;
  const reportName=row=>reports.find(report=>report.reportId===row.reportId)?.name||`Saved report ${row.reportId}`;
  const repeating=frequency!=='once',count=Number(runCount);
  const validCount=/^(?:[2-9]|1[0-2])$/.test(runCount);
  const dueAt=futureMinute(time,zone);
  const dates=repeating&&dueAt&&validCount&&Object.hasOwn(frequencies,frequency)?runDates(dueAt,frequency,count):null;
  const reviewing=!!review&&!!list&&canWrite&&review.reportId===selected?.reportId&&review.reportVersion===selected.version;
  current.current={review:reviewing?review:null,cancelId:canWrite&&list?cancelId:null};
  const invalidTime=!!error&&!!selected&&!futureMinute(time,zone);
  const prepare=timeField('schedule-time-note',time,zone,{describedBy:invalidTime?'schedule-error':undefined,invalid:invalidTime});
  const active=()=>scope.current?.client===client&&!scope.current.controller;
  useEffect(()=>{
    const session={client};scope.current=session;
    setChoice(null);setTime('');setFrequency('once');setRunCount('3');setPage(null);load();
    return()=>{session.controller?.abort();scope.current=null;};
  },[client]);
  useEffect(()=>{
    if(reviewing)reviewHeading.current?.focus();
  },[review,reviewing]);
  useEffect(()=>{if(cancelId)keepButton.current?.focus();},[cancelId]);
  useEffect(()=>{
    if(prepared)resultHeading.current?.focus();
    else if(notice)feedback.current?.focus();
  },[prepared,notice]);

  async function request(label,url,options,accept){
    if(!active())return;
    const session=scope.current,controller=new AbortController();
    setReview(null);setCancelId(null);
    session.controller=controller;setBusy(label);setNotice('');setError('');setPrepared(null);
    try{
      const data=await client.request(url,{...options,signal:controller.signal});
      if(scope.current===session)accept(data);
    }catch(e){
      if(scope.current!==session)return;
      // A change refused for an old sign-in did nothing: the form and the list stay as they are.
      if(signInAgain(e)&&options.method==='POST')setError(signInAgain(e));
      else if(e?.status===403||e?.status===401){setPage(null);setError(signInAgain(e)||(options.method==='POST'
        ?'This change was refused. Sign in again, then check your access and refresh schedules before retrying.'
        :'Access to scheduled reports changed. Refresh schedules to check your access.'));}
      else if(e?.status===409){setError('The report or schedule changed. Refresh schedules and check the saved version.');setChoice(null);refreshReports();}
      else if(options.method==='POST'){
        setChoice(null);setPage(null);setError('The change could not be confirmed. Refresh schedules before trying again.');
      }else setError(url.endsWith('/result')?'The prepared report is unavailable. Try again.':'Schedules are unavailable. Refresh schedules to try again.');
    }finally{
      if(scope.current===session){session.controller=null;setBusy('');}
    }
  }
  function load(message='',history=[]){
    if(!active())return;
    const cursor=history.at(-1);
    if(!history.length&&!message)setPage(null);
    return request('Loading schedules…',path+'?limit=100'+(cursor?'&cursor='+encodeURIComponent(cursor):''),{},data=>{
      if(!Array.isArray(data?.schedules)||data.schedules.length>100||!data.schedules.every(validSchedule)||typeof data.hasMore!=='boolean'
        ||data.hasMore&&(!data.nextCursor||data.nextCursor!==data.schedules.at(-1)?.scheduleId||history.includes(data.nextCursor)))throw new Error();
      setPage({client,schedules:data.schedules,nextCursor:data.hasMore?data.nextCursor:null,history});setNotice(message);
    });
  }
  function showPage(history){
    return load('Schedule page '+(history.length+1)+'.',history);
  }
  async function saveRuns(label,body,confirm){
    let refresh='';
    await request(label,path,{method:'POST',body},data=>{
      const {rows,message}=confirm(data),ids=new Set(rows.map(row=>row.scheduleId));
      const schedules=[...rows,...list.schedules.filter(item=>!ids.has(item.scheduleId))];
      setChoice(null);setTime('');
      // Re-read the server order when a new run or replay can move a page boundary.
      if(list.history.length||list.nextCursor||schedules.length>100)refresh=message;
      else {setPage({...list,schedules});setNotice(message);}
    });
    if(refresh&&active())await load(refresh);
  }
  function edit(){
    setReview(null);setError('');setNotice('');setCancelId(null);
  }
  function schedule(event){
    event.preventDefault();
    if(!active()||!canWrite||!list)return;
    const dueAt=futureMinute(time,zone);
    if(!selected){setError('Choose a saved report.');return;}
    if(!dueAt){setError(badTime());dateInput.current?.focus();return;}
    const body={reportId:selected.reportId,reportVersion:selected.version,dueAt};
    if(repeating){
      if(!validCount){setError('Enter a whole number between 2 and 12.');countInput.current?.focus();return;}
      if(!dates){setError('Choose an earlier start or fewer runs. The final run must be in year 9999 or earlier.');dateInput.current?.focus();return;}
      edit();setPrepared(null);setReview({...body,recurrence:{frequency,count},dates});return;
    }
    return saveRuns('Scheduling report…',body,({schedule:row})=>{
      if(!validSchedule(row)||row.reportId!==body.reportId||row.reportVersion!==body.reportVersion||Date.parse(row.dueAt)!==Date.parse(dueAt))throw new Error();
      return {rows:[row],message:row.status==='pending'?'Report scheduled for '+shown(row.dueAt)+'.'
        :row.status==='ready'?'The existing result is ready. Open the prepared report below.'
          :`This preparation is marked ${row.status}. Choose another time to schedule it again.`};
    });
  }
  function confirmSeries(){
    if(!active()||!reviewing||current.current.review!==review)return;
    if(!futureMinute(time,zone)){
      setReview(null);setError(badTime());dateInput.current?.focus();return;
    }
    const {dates,...body}=review;
    return saveRuns('Scheduling reports…',body,data=>{
      const rows=confirmedSeries(data,body,dates);
      setFrequency('once');setRunCount('3');
      return {rows,message:rows.every(row=>row.status==='pending')?'Report series saved.':'This series already exists. Check each run’s status below.'};
    });
  }
  async function cancelSeries(item){
    if(!active()||!canWrite||!item.seriesId||item.status!=='pending'||current.current.cancelId!==item.scheduleId)return;
    let message;
    await request('Cancelling series…',path+'/'+encodeURIComponent(item.scheduleId)+'/cancel-series',{method:'POST',body:{}},({cancelledCount})=>{
      if(!Number.isInteger(cancelledCount)||cancelledCount<0||cancelledCount>item.seriesCount)throw new Error();
      message=cancelledCount===1?'Cancelled 1 pending run.':'Cancelled '+cancelledCount+' pending runs.';
    });
    if(message&&active())await load(message,list.history);
  }
  function cancel(item){
    if(!canWrite||item.status!=='pending')return;
    return request('Cancelling preparation…',path+'/'+encodeURIComponent(item.scheduleId)+'/cancel',{method:'POST',body:{}},({schedule:row})=>{
      if(!sameSchedule(row,item)||row.status!=='cancelled')throw new Error();
      setPage({...list,schedules:list.schedules.map(entry=>entry.scheduleId===row.scheduleId?row:entry)});
      setNotice('Report preparation cancelled.');
    });
  }
  function open(item,trigger){
    if(item.status!=='ready'||!active())return;
    opener.current=trigger;
    return request('Opening prepared report…',path+'/'+encodeURIComponent(item.scheduleId)+'/result',{},({schedule:row,result})=>{
      const saved=reports.find(report=>report.reportId===item.reportId&&report.version===item.reportVersion)?.definition;
      const spec=options.some(option=>option.dataset===result?.dataset)&&datasets[result.dataset];
      if(!sameSchedule(row,item)||row.status!=='ready'||!spec||!Array.isArray(result.columns)||!result.columns.length
        ||(saved&&(saved.dataset!==result.dataset||saved.columns.length!==result.columns.length||saved.columns.some((name,i)=>name!==result.columns[i])))
        ||new Set(result.columns).size!==result.columns.length||!result.columns.every(column=>Object.hasOwn(spec.fields,column))
        ||typeof result.truncated!=='boolean'||!Array.isArray(result.rows)||result.rows.length>1000
        ||!result.rows.every(record=>record&&result.columns.every(column=>Object.hasOwn(record,column)&&(record[column]===null||['string','number','boolean'].includes(typeof record[column])))))throw new Error();
      setPrepared({client,row,result});
    });
  }
  return <section className="report-builder" aria-label="Scheduled reports" style={{minWidth:0,gridTemplateColumns:'minmax(0,1fr)',overflowWrap:'anywhere',background:'var(--paper)',border:'1px solid var(--line)',padding:'1rem'}}>
    <h2>Scheduled reports</h2>
    <p className="report-hint">Prepare a saved report once or up to 12 times. Only you can open the results in your private workspace inbox below. Nothing is emailed or sent outside the workspace.</p>
    {canWrite?<form aria-label="Schedule report preparation" noValidate onSubmit={schedule}>
      <div className="report-filter-row" style={{gridTemplateColumns:'repeat(auto-fit,minmax(min(100%,13rem),1fr))'}}>
        <div className="report-field"><label htmlFor="schedule-report">Saved report</label>
          <select style={{minWidth:0,width:'100%'}} id="schedule-report" name="scheduledReport" required disabled={!!busy||!list||!writable.length} value={selected?.reportId||''}
            onChange={event=>{edit();setChoice(writable.find(report=>report.reportId===event.target.value));}}>
            <option value="">Choose a saved report</option>
            {writable.map(report=><option key={report.reportId} value={report.reportId}>{report.name} · version {report.version}</option>)}
          </select></div>
        <div className="report-field"><label htmlFor="schedule-time">Preparation time ({zone})</label>
          <input style={{minWidth:0,width:'100%'}} id="schedule-time" ref={dateInput} {...prepare.input} name="prepareAt" type="datetime-local" required step="60" value={time} disabled={!!busy||!list||!writable.length}
            onChange={event=>{edit();setTime(event.target.value);}}/>{prepare.note}</div>
        <div className="report-field"><label htmlFor="schedule-frequency">Repeat</label>
          <select id="schedule-frequency" name="frequency" value={frequency} disabled={!!busy||!list||!writable.length}
            onChange={event=>{edit();setFrequency(event.target.value);}}>
            <option value="once">Once</option>
            {Object.entries(frequencies).map(([value,label])=><option key={value} value={value}>{label}</option>)}
          </select></div>
        {repeating?<div className="report-field"><label htmlFor="schedule-count">Number of runs</label>
          <input id="schedule-count" name="runCount" ref={countInput} type="number" inputMode="numeric" min="2" max="12" required value={runCount}
            aria-invalid={!!error&&!validCount||undefined} aria-describedby={error&&!validCount?'schedule-count-hint schedule-error':'schedule-count-hint'}
            disabled={!!busy||!list||!writable.length} onChange={event=>{edit();setRunCount(event.target.value);}}/>
        </div>:null}
      </div>
      {repeating?<p className="report-hint" id="schedule-count-hint" style={{marginTop:'.6rem'}}>Choose 2–12 runs, including the first.
        {frequency==='monthly'?' In shorter months, the report runs on the last day if the chosen day is missing.':''}
        {dates?<strong> Final run · {shown(dates.at(-1))}</strong>:null}
        {zone==='UTC'?'':' Runs repeat on the UTC calendar at the same UTC time, so the date or time shown here can differ between runs.'}
      </p>:null}
      {reviewing?<div style={{background:'var(--mineral)',padding:'.9rem',marginTop:'.75rem'}}>
        <h3 tabIndex={-1} ref={reviewHeading}>Review {review.dates.length} runs for {selected.name}</h3>
        <p>{frequencies[frequency]} · version {selected.version} · {zone}</p>
        <ol aria-label={`Run dates (${zone})`} style={{display:'grid',gridTemplateColumns:'repeat(auto-fit,minmax(min(100%,15rem),1fr))',gap:'.5rem 1.8rem',paddingLeft:'1.6rem'}}>
          {review.dates.map(date=><li key={date}><time dateTime={date}>{shown(date)}</time></li>)}
        </ol>
        <div style={rowActions}>
          <button type="button" disabled={!!busy} onClick={confirmSeries}>Confirm schedule</button>
          <button type="button" className="prod-secondary" disabled={!!busy} onClick={()=>{setReview(null);dateInput.current?.focus();}}>Edit dates</button>
        </div>
      </div>:<button style={{marginTop:'.75rem'}} type="submit" disabled={!!busy||!list||!selected||!time}>{repeating?'Review dates':'Schedule report'}</button>}
      {savedReports.status==='ready'&&!writable.length?<p className="report-hint">Save a report in a dataset you can edit to schedule it here.</p>:null}
      {savedReports.status==='error'?<p className="report-hint">Retry loading saved reports to schedule a preparation.</p>:null}
    </form>:<p className="report-hint">Read-only access. You can view prepared reports.</p>}
    <div><button type="button" className="prod-secondary" disabled={!!busy} onClick={()=>load('',list?.history)}>Refresh schedules</button></div>
    {busy?<p role="status">{busy}</p>:null}
    {error?<p id="schedule-error" className="prod-inline-error" role="alert">{error}</p>:null}
    {notice?<p role="status" ref={feedback} tabIndex={-1}>{notice}</p>:null}
    {list&&!list.schedules.length?<p role="status">No scheduled reports yet.</p>:null}
    {list?.schedules.length?<ul aria-label="Report preparations" style={{listStyle:'none',margin:0,padding:0}}>
      {list.schedules.map(item=>{
        const description='schedule-'+item.scheduleId;
        return <li key={item.scheduleId} style={{borderTop:'1px solid var(--line)',paddingBlock:'.75rem'}}>
          <div id={description}><strong>{reportName(item)}</strong> · version {item.reportVersion} · <time dateTime={item.dueAt}>{zone==='UTC'?shown(item.dueAt):`${display.clock.format(new Date(item.dueAt))} (${zone})${repeatOffset(item.dueAt,zone)}`}</time> · <strong>{statuses[item.status]}</strong>
            {item.seriesId?<div>{frequencies[item.frequency]} · run {item.seriesIndex} of {item.seriesCount}</div>:null}
          </div>
          {item.status==='pending'&&canWrite?<div style={rowActions}>
            <button type="button" className="prod-secondary" aria-describedby={description} disabled={!!busy} onClick={()=>cancel(item)}>Cancel preparation</button>
            {item.seriesId?<button type="button" className="prod-secondary" aria-describedby={description} aria-expanded={cancelId===item.scheduleId}
              disabled={!!busy} onClick={event=>{opener.current=event.currentTarget;edit();setPrepared(null);setCancelId(item.scheduleId);}}>Cancel series</button>:null}
          </div>:null}
          {item.status==='pending'&&canWrite&&cancelId===item.scheduleId?<div role="group" aria-labelledby={description}>
            <p id={description+'-confirm'}>Cancel every pending run in this series? Prepared reports will stay available.</p>
            <div style={rowActions}>
              <button type="button" className="prod-secondary" ref={keepButton} aria-describedby={description+'-confirm'} disabled={!!busy} onClick={()=>{setCancelId(null);opener.current?.focus();}}>Keep series</button>
              <button type="button" aria-describedby={description+'-confirm'} disabled={!!busy} onClick={()=>cancelSeries(item)}>Confirm cancellation</button>
            </div>
          </div>:null}
          {item.status==='ready'?<button type="button" aria-describedby={description} disabled={!!busy} onClick={event=>open(item,event.currentTarget)}>View prepared report</button>:null}
          {item.status==='failed'?<p className="report-hint">No result is available. Review the saved report before scheduling it again.</p>:null}
        </li>;
      })}
    </ul>:null}
    {list&&(list.nextCursor||list.history.length>0)?<nav aria-label="Schedule pages" style={rowActions}>
      {list.history.length>0?<button type="button" className="prod-secondary" disabled={!!busy} onClick={()=>showPage(list.history.slice(0,-1))}>Newer schedules</button>:null}
      {list.nextCursor?<button type="button" className="prod-secondary" disabled={!!busy} onClick={()=>showPage([...list.history,list.nextCursor])}>Older schedules</button>:null}
    </nav>:null}
    {prepared&&prepared.client===client?<div style={{minWidth:0}}>
      <h3 tabIndex={-1} ref={resultHeading}>{reportName(prepared.row)} · version {prepared.row.reportVersion}</h3>
      <button type="button" className="prod-secondary" onClick={()=>{setPrepared(null);opener.current?.focus();}}>Close prepared report</button>
      {workScope(prepared.result,terms)}
      {renderResult(prepared.result)}
    </div>:null}
  </section>;
}
