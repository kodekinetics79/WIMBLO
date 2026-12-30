import React,{useMemo,useState} from 'react';
import {errorState,loadingState,useResource} from './FundraisingStates.jsx';
import {createFundraisingApi} from './fundraisingApi.js';
import {createGrantsApi} from './grantsApi.js';
import {labelOf} from './fundraisingLabels.js';
import {GRANT_STAGES} from './grantsLabels.js';
import {formatMoney} from './fundraisingMoney.js';
import {loadCampaigns,loadGiving,niceCeiling,pipelineStages,running} from './performanceData.js';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';
import './PerformanceDashboard.css';

// Charts for the home screen. Each panel loads on its own, so one failure never hides the others.
const share=(part,whole)=>whole>0?Math.min(100,part/whole*100):0;

const panel=(id,title,hint,children)=><section className="perf-panel" aria-labelledby={id}>
  <header><h2 id={id}>{title}</h2>{hint?<p>{hint}</p>:null}</header>{children}
</section>;

const paceText=change=>change===null?null:change===0?'Level with the same date last year.'
  :`${Math.abs(change)}% ${change>0?'more':'less'} than by the same date last year.`;

// A row's name becomes a button that covers the whole row when the row can open its area.
const rowName=(text,onOpen)=><strong>{onOpen?<button type="button" className="perf-link" onClick={onOpen}>{text}</button>:text}</strong>;

const VIEWS=[['month','By month'],['running','Running total']];
export function GivingTrend({giving,locale,view}){
  const words=useWording().terms.gift,[chosen,choose]=useState(view??'month');
  if(!giving.configured)return <p className="perf-note">Set up fundraising to chart {lower(words.plural)} by month.</p>;
  const {window,currency,change,hasGifts}=giving,series=chosen==='running'?running(giving.series):giving.series;
  if(!hasGifts)return <p className="perf-note">No cash {lower(words.plural)} posted in {window.priorLabel} or {window.label}.</p>;
  const money=cents=>formatMoney(cents,currency,locale);
  const ceiling=niceCeiling(Math.max(...series.flatMap(row=>[row.current??0,row.prior])));
  // The axis shows round, short values; cents are hundredths, as in formatMoney.
  const short=new Intl.NumberFormat(locale,{style:'currency',currency,notation:'compact',minimumFractionDigits:0,maximumFractionDigits:1});
  const tick=cents=>short.format(cents/100);
  const sentence=row=>row.current===null?`${row.label}: not yet reached in ${window.label}, ${money(row.prior)} in ${window.priorLabel}`
    :`${row.label}: ${money(row.current)} in ${window.label}, ${money(row.prior)} in ${window.priorLabel}`;
  return <>
    {change!==null?<p className="perf-takeaway">{paceText(change)}</p>:null}
    <ul className="perf-legend"><li><span className="perf-key perf-current" aria-hidden="true"/>{window.label}</li>
      <li><span className="perf-key perf-prior" aria-hidden="true"/>{window.priorLabel}</li></ul>
    <div className="perf-views" role="group" aria-label="Chart view">{VIEWS.map(([key,name])=><button type="button" key={key} aria-pressed={chosen===key} onClick={()=>choose(key)}>{name}</button>)}</div>
    <div className="perf-plot">
      <div className="perf-axis" aria-hidden="true"><span>{tick(ceiling)}</span><span>{tick(ceiling/2)}</span><span>{tick(0)}</span></div>
      <ol className="perf-months">{series.map(row=><li className="perf-month" key={row.key} tabIndex={0}>
        <span className="perf-bars" aria-hidden="true">
          <span className="perf-bar perf-prior" style={{height:`${share(row.prior,ceiling)}%`}}/>
          <span className="perf-bar perf-current" style={{height:`${share(row.current??0,ceiling)}%`}}/>
        </span>
        <span className="perf-month-label" aria-hidden="true">{row.label}</span>
        <span className="perf-tip">{sentence(row)}</span>
      </li>)}</ol>
    </div>
    <details className="perf-table"><summary>Show as a table</summary>
      <table><thead><tr><th scope="col">Month</th><th scope="col">{window.label}</th><th scope="col">{window.priorLabel}</th></tr></thead>
        <tbody>{series.map(row=><tr key={row.key}><th scope="row">{row.label}</th><td>{row.current===null?'Not yet':money(row.current)}</td><td>{money(row.prior)}</td></tr>)}</tbody></table>
    </details>
  </>;
}

const SHOWN_CAMPAIGNS=5;
export function CampaignGoals({data,locale,onOpen}){
  const {campaigns,currency}=data;
  if(!campaigns.length)return <p className="perf-note">Add a goal to an active campaign in {currency} to follow its progress here.</p>;
  const money=cents=>formatMoney(cents,currency,locale);
  return <><ul className="perf-rows">{campaigns.slice(0,SHOWN_CAMPAIGNS).map(item=><li key={item.id}>
    <div className="perf-row-head">{rowName(item.name,onOpen)}<span>{item.met?'✓ Goal met':`${money(item.remainingCents)} to go`}</span></div>
    <div className="perf-track" role="progressbar" aria-label={`${item.name} goal progress`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100,item.percent)}>
      <span className="perf-fill" style={{width:`${share(item.raisedCents,item.goalCents)}%`}}/></div>
    <p>{money(item.raisedCents)} of {money(item.goalCents)} · {item.percent}%</p>
  </li>)}</ul>
  {campaigns.length>SHOWN_CAMPAIGNS?<p className="perf-note">{campaigns.length-SHOWN_CAMPAIGNS} more in Fundraising.</p>:null}</>;
}

export function GrantPipeline({groups,locale,onOpen}){
  if(!groups.length)return <p className="perf-note">No grants in the pipeline yet.</p>;
  return groups.map(({currency,stages})=>{
    const largest=Math.max(...stages.map(stage=>stage.requestedCents));
    return <div key={currency}>{groups.length>1?<h3>{currency}</h3>:null}<ul className="perf-rows">{stages.map(row=><li key={row.stage}>
      <div className="perf-row-head">{rowName(labelOf(GRANT_STAGES,row.stage),onOpen)}
        <span>{formatMoney(row.requestedCents,currency,locale)} · {row.count} {row.count===1?'grant':'grants'}</span></div>
      <div className="perf-track" aria-hidden="true"><span className="perf-fill" style={{width:`${share(row.requestedCents,largest)}%`}}/></div>
    </li>)}</ul></div>;
  });
}

// The shared loader words refusals for fundraising; these panels also serve grants.
const neutral=error=>error?.kind==='unavailable'?{...error,message:'This area is not available for this organization.'}:error;

// Shows what is already on screen while reloading; an error always offers another try.
const resourceView=(resource,title,render)=>resource.data!==null?render(resource.data)
  :resource.status==='error'?errorState(neutral(resource.error),{title,onRetry:resource.reload}):loadingState(`Loading ${lower(title)}…`);

export function GivingPanel({client,locale,today}){
  const words=useWording().terms.gift,api=useMemo(()=>createFundraisingApi(client),[client]);
  const resource=useResource(signal=>loadGiving(api,today,{locale,signal}),[api,today,locale]);
  return panel('perf-giving',`${words.plural} by month`,'Posted cash by fiscal year. In-kind and fee payments are left out.',
    resourceView(resource,'This chart could not load',giving=><GivingTrend giving={giving} locale={locale}/>));
}

export function GoalsPanel({client,locale}){
  const api=useMemo(()=>createFundraisingApi(client),[client]);
  const resource=useResource(signal=>loadCampaigns(api,{signal}),[api]);
  return panel('perf-goals','Campaign goals','Cash raised to date against each active goal.',
    resourceView(resource,'Campaign goals could not load',data=><CampaignGoals data={data} locale={locale}/>));
}

export function PipelinePanel({client,locale}){
  const api=useMemo(()=>createGrantsApi(client),[client]);
  const resource=useResource(async signal=>pipelineStages((await api.getSummary({},{signal})).pipeline),[api]);
  return panel('perf-pipeline','Grant pipeline','Amount requested at each stage.',
    resourceView(resource,'The grant pipeline could not load',groups=><GrantPipeline groups={groups} locale={locale}/>));
}

// `navigation` holds only the areas this role can open; a chart is never shown for any other.
export default function PerformanceDashboard({client,navigation=[],locale='en-US',today=new Date().toISOString().slice(0,10)}){
  const can=key=>navigation.some(item=>item.key===key),fundraising=can('fundraising'),grants=can('grants');
  if(!fundraising&&!grants)return null;
  return <div className="perf-dashboard">
    {fundraising?<><div className="perf-wide"><GivingPanel client={client} locale={locale} today={today}/></div><GoalsPanel client={client} locale={locale}/></>:null}
    {grants?<PipelinePanel client={client} locale={locale}/>:null}
  </div>;
}
