import React,{useEffect,useRef,useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import {signInAgain,unconfirmedSignIn} from '../../shared/signInAgain.js';
import {isSalesCurrency,salesScale,salesScaleFields,parseSalesAmount,formatSalesAmount} from '../../shared/salesMoney.js';
import {useWording} from './wording.jsx';
import './SalesTargets.css';
import {lower} from '../../shared/organizationWording.js';

const path='/crm/sales-targets';
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const count=n=>Number.isSafeInteger(n)&&n>=0;
const positive=n=>count(n)&&n>0;
const name=s=>typeof s==='string'&&s.trim()&&s.length<=160;
const list=rows=>Array.isArray(rows)&&rows.length<=100&&rows.every(row=>uuid.test(row?.teamId)&&positive(row.version)&&count(row.memberCount))
 &&new Set(rows.map(row=>row.teamId)).size===rows.length;
const cents=s=>typeof s==='string'&&/^(0|[1-9][0-9]{0,39})$/.test(s);

function validReport(result,month,currency){
 return result?.month===month&&result.currency===currency&&isSalesCurrency(currency,result.currencyScale)&&list(result.teams)&&list(result.targets)
  &&result.teams.every(t=>name(t.name)&&/^[0-9a-f]{64}$/.test(t.rosterToken))
  &&result.targets.every(t=>name(t.teamName)&&positive(t.teamVersion)&&positive(t.targetCents)&&positive(t.memberCount)
   &&count(t.wonCount)&&count(t.openCount)&&[t.wonCents,t.openCents,t.weightedCents].every(cents)
   &&BigInt(t.weightedCents)<=BigInt(t.openCents));
}
function Quota({target,currency,active}){
 const won=BigInt(target.wonCents),goal=BigInt(target.targetCents);
 const tenths=(won*1000n+goal/2n)/goal;
 const attainment=tenths===1000n&&won!==goal?(won<goal?'<100%':'>100%'):
  String(tenths/10n)+'.'+String(tenths%10n)+'%';
 const money=(field,label,value)=><div><dt>{label}</dt><dd data-target-total={field}>{currency+' '+formatSalesAmount(value,currency)}</dd></div>;
 return <div className="quota" data-target-team={target.teamId}>
  <h3>{target.teamName}</h3>
  <p>{target.memberCount} {target.memberCount===1?'member':'members'} at first save · Revision {target.version}
   {!active?' · Archived team':active.name!==target.teamName?' · Now '+active.name:''}</p>
  <dl>
   {money('target','Target',goal)}
   {money('won','Won ('+target.wonCount+')',won)}
   <div><dt>Attainment</dt><dd>{attainment}</dd></div>
   {money('remaining','Remaining',goal>won?goal-won:0n)}
   {money('open','Open ('+target.openCount+')',target.openCents)}
   {money('weighted','Weighted forecast',target.weightedCents)}
  </dl>
 </div>;
}

export default function SalesTargets({client,readOnly=false}){
 const [open,setOpen]=useState(false),[month,setMonth]=useState(()=>new Date().toISOString().slice(0,7)),[chosen,setCurrency]=useState(null);
 const {terms,defaultCurrency,settingsFailed,reloadSettings}=useWording(),currency=chosen??defaultCurrency??'';
 const awaiting=chosen===null&&defaultCurrency===undefined;
 const [data,setData]=useState(null),[teamId,setTeamId]=useState(''),[value,setValue]=useState('');
 const [busy,setBusy]=useState(''),[retry,setRetry]=useState(null),[stale,setStale]=useState(false);
 const [error,setError]=useState(''),[notice,setNotice]=useState('');
 const current=useRef(null),feedback=useRef(null);
 const hold=useLoadFocus();
 const report=data?.client===client&&data.month===month&&data.currency===currency?data:null;
 const team=report?.teams.find(t=>t.teamId===teamId),prior=report?.targets.find(t=>t.teamId===teamId);
 const locked=Boolean(busy||retry||stale);
 useEffect(()=>{
  setOpen(false);setData(null);setRetry(null);setStale(false);setBusy('');setNotice('');setError('');setTeamId('');setValue('');
  return ()=>{current.current?.abort();current.current=null;};
 },[client,readOnly]);
 useEffect(()=>{const free=hold.claim();if(free&&open&&error)feedback.current?.focus();},[open,error]);
 // Loads the report that was waiting for the workspace currency.
 useEffect(()=>{if(open&&defaultCurrency&&chosen===null&&!data)load();},[defaultCurrency]);
 if(!client||client.synthetic)return null;

 async function load(message=''){
  if(current.current||(retry&&!message))return;
  setData(null);setValue('');setTeamId('');setError('');setNotice(message);setStale(false);
  if(!/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(month))return setError('Choose a target month.');
  if(awaiting)return;
  if(salesScale(currency)===null)return setError('Enter a supported currency code.');
  hold.start(!message);
  const controller=new AbortController();
  current.current=controller;setBusy('Loading targets…');
  try{
   const result=await client.request(path+'?month='+month+'&currency='+currency+(salesScale(currency)===2?'':'&currencyScale='+salesScale(currency)),{signal:controller.signal});
   if(controller.signal.aborted)return;
   if(!validReport(result,month,currency))throw new Error('Invalid target report.');
   setData({...result,client});
  }catch(e){
   if(controller.signal.aborted)return;
   hold.settle();setError(signInAgain(e)||([401,403].includes(e.status)?'Check your access to Sales targets.':'Could not verify the report. Load targets again.'));
  }finally{
   if(current.current===controller){current.current=null;setBusy('');}
  }
 }
 function choose(id){
  setTeamId(id);setError('');setNotice('');
  const target=report.targets.find(t=>t.teamId===id);
  setValue(target?formatSalesAmount(target.targetCents,currency):'');
 }
 async function save(replay=null){
  if(readOnly||current.current||!team||stale||retry!==replay)return;
  setError('');setNotice('');
  const targetCents=parseSalesAmount(value,currency);
  if(!positive(targetCents))return setError('Enter a positive '+currency+' amount with up to '+salesScale(currency)+' decimal places.');
  if(prior?.targetCents===targetCents)return setError('Change the target amount before saving.');
  const body=replay??{month,currency,...salesScaleFields(currency),teamId,teamVersion:prior?.teamVersion??team.version,
   ...(prior?{}:{rosterToken:team.rosterToken}),expectedVersion:prior?.version??0,targetCents,requestId:crypto.randomUUID()};
  const controller=new AbortController();
  current.current=controller;setBusy('Saving target…');
  try{
   const saved=await client.request(path,{method:'POST',body,signal:controller.signal});
   if(controller.signal.aborted)return;
   if(saved?.currencyScale!==body.currencyScale||saved?.version!==body.expectedVersion+1||!['month','currency','teamId','requestId','targetCents'].every(key=>saved[key]===body[key]))
    throw new Error('Target receipt unavailable.');
  }catch(e){
   if(controller.signal.aborted)return;
   if(signInAgain(e)){
    // The server refused before doing anything, so the report and what was typed stay.
    setRetry(replay?body:null);setError(replay?unconfirmedSignIn(e):signInAgain(e));
   }else if(e.status===409){
    setRetry(null);setStale(true);setError('This target or team changed. Reload targets and review the latest values.');
   }else if(e.status===401||e.status===403){
    setData(null);setRetry(null);setError('Access changed. Verify your access and reload the report before trying again.');
   }else if(replay||!e.status||e.status>=500||e.status===408||e.code==='UNREADABLE_RESPONSE'){
    setRetry(body);setError('Save unconfirmed. Retry the same request before changing the target.');
   }else setError('Could not save the target. Check the team and amount.');
   return;
  }finally{
   if(current.current===controller){current.current=null;setBusy('');}
  }
  setRetry(null);
  return load('Target saved.');
 }

 return <section className="sales-targets" aria-label="Team targets">
  <h2><button type="button" aria-expanded={open} onClick={()=>{
   setOpen(!open);
   if(!open&&!report&&!busy)return load();
  }}>Team targets</button></h2>
  {open?<div className="target-panel">
   <p>All sales pipelines · Monthly targets by currency</p>
   <form aria-label="Target report" onSubmit={e=>{e.preventDefault();return load();}}>
    <label>Target month<input type="month" name="targetMonth" required value={month} disabled={locked} onChange={e=>{setMonth(e.target.value);setData(null);setNotice('');setError('');}}/></label>
    <label>Target currency<input name="targetCurrency" autoCapitalize="characters" autoCorrect="off" required maxLength={3} value={currency} disabled={locked} onChange={e=>{setCurrency(e.target.value.toUpperCase());setData(null);setNotice('');setError('');}}/></label>
    <button type="submit" disabled={locked}>Load targets</button>
   </form>
   {awaiting&&!settingsFailed?<p role="status">Reading workspace settings…</p>:null}
   {awaiting&&settingsFailed?<div role="alert" className="prod-inline-error">Could not read the workspace settings. Retry, or enter a currency.
    <button type="button" onClick={()=>reloadSettings()}>Retry settings</button>
   </div>:null}
   {busy||notice?<p role="status">{notice} {busy}</p>:null}
   {error?<div tabIndex={-1} role="alert" ref={feedback} className="prod-inline-error">{error}
    {retry?<button type="button" disabled={Boolean(busy)} onClick={()=>save(retry)}>Retry save</button>:null}
    {stale?<button type="button" disabled={Boolean(busy)} onClick={()=>load()}>Reload targets</button>:null}
   </div>:null}
   {report?<React.Fragment>
    {!readOnly&&report.teams.length?<form aria-label="Monthly team target" onSubmit={e=>{e.preventDefault();return save();}}>
     <label>Team<select aria-label="Team" name="targetTeam" required value={teamId} disabled={locked} onChange={e=>choose(e.target.value)}>
      <option value="">Choose a team</option>
      {report.teams.map(t=><option key={t.teamId} value={t.teamId} disabled={!t.memberCount&&!report.targets.some(row=>row.teamId===t.teamId)}>{t.name}</option>)}
     </select></label>
     <label>Target amount<input name="targetAmount" inputMode="decimal" maxLength={20} required value={value} disabled={!team||locked}
      onChange={e=>{setValue(e.target.value);setError('');}}/></label>
     <button type="submit" disabled={!team||locked}>Save target</button>
    </form>:null}
    {!readOnly&&!report.teams.some(t=>t.memberCount)?<p>To set a new target, add active staff or administrators to a team in workspace settings.</p>:null}
    {team?<p>{prior?'This revision keeps the original roster of '+prior.memberCount+'.':'Saving fixes the roster at '+team.memberCount+' eligible members for this month and currency.'}</p>:null}
    <p>Snapshot of all sales pipelines. Select Load targets after moving or assigning {lower(terms.opportunity.plural)} to refresh the figures.</p>
    <p>Deals count toward their current owner’s teams using the roster saved with each target. Teams can overlap. Do not add their totals.</p>
    <p>Won deals use the latest move to won in UTC. Open deals use the expected close month. The forecast weights each open deal by its probability. These figures do not show payments.</p>
    {!report.targets.length?<p role="status">No targets for {month} in {currency}.</p>:null}
    {report.targets.map(t=><Quota key={t.teamId} target={t} currency={currency} active={report.teams.find(row=>row.teamId===t.teamId)}/>)}
   </React.Fragment>:null}
  </div>:null}
 </section>;
}
