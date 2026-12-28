import React from 'react';
import {useResource} from './FundraisingStates.jsx';
import {formatMoney} from './fundraisingMoney.js';
import {toLocal,zoneOf} from './workspaceTime.js';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';

const SHOWN=5,OPEN_STAGES=['prospect','preparing','submitted'];
const plusDays=(day,days)=>new Date(Date.parse(`${day}T00:00:00Z`)+days*86_400_000).toISOString().slice(0,10);
const dayOf=(instant,zone)=>toLocal(instant,zone).slice(0,10);
const sum=(items,value)=>items.reduce((total,item)=>total+value(item),0);
// A calendar date is formatted as written; only instants are moved into the workspace's zone first.
function dateText(day,locale){
 const format={day:'numeric',month:'short',year:'numeric',timeZone:'UTC'},date=new Date(`${day}T00:00:00Z`);
 try{return new Intl.DateTimeFormat(locale||undefined,format).format(date);}catch{return new Intl.DateTimeFormat(undefined,format).format(date);}
}

// Every panel is a plain function of one loaded resource, so a failure or retry stays inside its panel.
function block(title,resource,content){
 const name=title[0].toLowerCase()+title.slice(1);
 return <div className="brief-block" key={title}>
  <h3>{title}</h3>
  {resource.status==='loading'?<p role="status" className="brief-note">Loading {name}…</p>
   :resource.status==='error'?<div role="alert" className="brief-failed">
     <p>Couldn’t load {name}. {resource.error?.kind==='forbidden'?'You do not have access.':resource.error?.kind==='unavailable'?'Not available for this organization.':resource.error?.message}</p>
     <button type="button" className="prod-secondary" aria-label={`Try again: ${name}`} onClick={resource.reload}>Try again</button>
    </div>
   :content(resource.data)}
 </div>;
}

// A row is a button only when it can open that record. A list without record links gets one footer button instead.
function rows(items,empty,more,footer){
 if(!items.length)return <p className="brief-note">{empty}</p>;
 const hidden=items.length-SHOWN;
 return <>
  <ul className="brief-list">{items.slice(0,SHOWN).map(item=>{
   const Row=item.open?'button':'div';
   return <li key={item.key}>
    <Row {...(item.open?{type:'button',onClick:item.open}:{})} className="brief-row">
     <span className="brief-what"><strong>{item.name}</strong>{item.detail?<small>{item.detail}</small>:null}</span>
     <span className="brief-when">{item.when}</span>
    </Row>
   </li>;
  })}</ul>
  {hidden>0||more?<p className="brief-note">{hidden>0?`${more?'At least ':''}${hidden} more not shown.`:'More not shown.'}</p>:null}
  {footer}
 </>;
}

const figures=entries=><dl className="brief-figures">{entries.map(([label,value,detail])=><div key={label}>
 <dt>{label}</dt><dd>{value}{detail?<small>{detail}</small>:null}</dd>
</div>)}</dl>;

export default function OperatingBrief({client,navigation,role,timeZone,locale,parties,partyStatus,onRetryParties,canImport,navigate,openRecord,onAddRelationship,onImport,now=new Date()}){
 const wording=useWording(),{terms}=wording,zone=zoneOf(timeZone),region=locale||wording.locale;
 const today=dayOf(now.toISOString(),zone);
 const has=key=>navigation.some(item=>item.key===key),writes=key=>navigation.some(item=>item.key===key&&item.writable);
 const fundraising=has('fundraising'),grants=has('grants'),service=has('service'),work=has('work');
 const get=(wanted,path,pick)=>async signal=>wanted?pick(await client.request(path,{signal})):null;

 // Due dates compare by UTC day on the server, so ask one day further and keep what is due in the workspace's zone.
 const tasks=useResource(async signal=>work?client.request('/crm/reports/execute',{method:'POST',signal,body:{definition:{dataset:'tasks',columns:['title','status','dueAt'],
  filters:[{field:'dueAt',operator:'lte',value:plusDays(today,1)},{field:'status',operator:'neq',value:'completed'},{field:'status',operator:'neq',value:'cancelled'}],
  sort:{field:'dueAt',direction:'asc'}}}}):null,[client,work,today]);
 const cases=useResource(get(service,'/service/cases?status=unresolved&attention=overdue',result=>result),[client,service]);
 const overview=useResource(get(service,'/service/overview',result=>result),[client,service]);
 const grantSummary=useResource(get(grants,`/grants/summary?asOf=${today}`,result=>result.summary??result),[client,grants,today]);
 const pledges=useResource(get(fundraising,`/fundraising/pledges?status=active&limit=100&asOf=${today}`,result=>result.pledges),[client,fundraising,today]);
 const giving=useResource(get(fundraising,'/fundraising/summary?groupBy=fiscal_year',result=>result.summary),[client,fundraising]);
 const designations=useResource(get(writes('fundraising'),'/fundraising/designations',result=>result.designations),[client,writes('fundraising')]);
 const members=useResource(get(role==='owner'&&has('settings'),'/crm/members',result=>result.members),[client,role]);

 const due=day=>day<today?`Overdue · ${dateText(day,region)}`:'Due today';
 const attention=[
  work?block('Tasks',tasks,data=>rows(data.rows.map((task,index)=>({...task,index,day:dayOf(task.dueAt,zone)})).filter(task=>task.day<=today)
   .map(task=>({key:task.index,name:task.title,when:due(task.day)})),'No tasks due.',data.truncated,
   <button type="button" className="prod-quiet brief-link" onClick={()=>navigate('work')}>Open work timeline</button>)):null,
  service?block(`Service ${lower(terms.case.plural)}`,cases,data=>rows(data.cases.map(item=>({key:item.caseId,name:item.subject,detail:item.partyName,
   when:item.dueAt?`Overdue · ${dateText(dayOf(item.dueAt,zone),region)}`:'Overdue',open:()=>navigate('service')})),`No overdue service ${lower(terms.case.plural)}.`,data.hasMore)):null,
  grants?block('Grant milestones',grantSummary,data=>rows(data.upcoming.filter(item=>item.dueDate<=today).map(item=>({key:item.milestoneId,name:item.name,detail:item.grantName,
   when:due(item.dueDate),open:()=>navigate('grants')})),'No milestones due.',
   // The server returns at most ten upcoming milestones, so a full list ending by today may hide more.
   data.milestones.overdue>data.upcoming.filter(item=>item.dueDate<today).length||(data.upcoming.length===10&&data.upcoming[9].dueDate<=today))):null,
  fundraising?block('Pledges',pledges,data=>rows(data.filter(item=>item.overdueCents>0).map(item=>({key:item.pledgeId,name:item.name,detail:'Amount due',
   when:formatMoney(item.overdueCents,item.currency,region),open:()=>openRecord(item.partyId)})),data.length===100?'No overdue pledges among the 100 most recent active pledges.':'No overdue pledges.',data.length===100)):null
 ].filter(Boolean);

 const count=(number,one,many)=>`${number} ${lower(number===1?one:many)}`;
 const snapshot=[
  fundraising?block('Giving',giving,data=>data.currency&&data.rows.length?<>
   {figures(data.rows.slice(-2).reverse().map(row=>[row.label,formatMoney(row.cashCents??row.totalCents,data.currency,region),
    `${count(row.giftCount,terms.gift.singular,terms.gift.plural)} from ${count(row.donorCount,terms.donor.singular,terms.donor.plural)}${row.noncashCents?`, plus ${formatMoney(row.noncashCents,data.currency,region)} in kind`:''}`]))}
   <button type="button" className="prod-quiet brief-link" onClick={()=>navigate('fundraising')}>Open fundraising</button>
  </>:<p className="brief-note">No {lower(terms.gift.plural)} recorded.</p>):null,
  grants?block('Grant applications',grantSummary,data=>data.pipeline.length||data.decisionsLast365.length?<>
   {figures([...data.pipeline.map(({currency,stages})=>['Open applications',formatMoney(sum(OPEN_STAGES,stage=>stages[stage].requestedCents),currency,region),count(sum(OPEN_STAGES,stage=>stages[stage].count),'application','applications'),currency]),
    ...data.decisionsLast365.map(item=>['Awarded, last 365 days',formatMoney(item.awardedCents,item.currency,region),`${item.awardedCount} awarded`,item.currency])]
    .map(([label,value,detail,currency])=>[data.pipeline.length>1||data.decisionsLast365.length>1?`${label} (${currency})`:label,value,detail]))}
   <button type="button" className="prod-quiet brief-link" onClick={()=>navigate('grants')}>Open grants</button>
  </>:<p className="brief-note">No grant applications.</p>):null,
  service?block(`${terms.case.singular} counts`,overview,data=><>
   {figures([['Open',data.totals.open],['Waiting',data.totals.waiting],['Overdue',data.totals.overdue],['Escalated',data.totals.escalated],['Unassigned',data.totals.unassigned],['Assigned to you',data.totals.mine]])}
   <button type="button" className="prod-quiet brief-link" onClick={()=>navigate('service')}>Open service</button>
  </>):null
 ].filter(Boolean);

 // Setup steps come from what the server holds; each one disappears once its record exists.
 const step=(label,open)=>({label,open});
 const summary=giving.data;
 const steps=[
  writes('people')&&partyStatus==='ready'&&!parties.length&&step(`Add your first ${lower(terms.person.singular)} or ${lower(terms.organization.singular)}`,onAddRelationship),
  writes('people')&&canImport&&partyStatus==='ready'&&!parties.length&&step('Import records from CSV',onImport),
  writes('fundraising')&&['owner','admin'].includes(role)&&summary&&!summary.currency&&step('Set the fundraising currency and fiscal year',()=>navigate('fundraising')),
  writes('fundraising')&&summary?.currency&&designations.data&&!designations.data.length&&step('Add a designation',()=>navigate('fundraising')),
  writes('fundraising')&&summary?.currency&&!summary.totals.giftCount&&step(`Record or import a ${lower(terms.gift.singular)}`,()=>navigate('fundraising')),
  writes('grants')&&grantSummary.data&&!grantSummary.data.pipeline.length&&step('Add a grant application',()=>navigate('grants')),
  writes('service')&&['owner','admin'].includes(role)&&overview.data&&!overview.data.queues.length&&step('Create a service queue',()=>navigate('service')),
  members.data?.length===1&&step('Invite a colleague',()=>navigate('settings'))
 ].filter(Boolean);
 const failed=[[partyStatus==='error'&&writes('people'),'directory',onRetryParties],[designations.status==='error','designations',designations.reload],[members.status==='error','members',members.reload]].filter(([is])=>is);

 return <div className="brief-panels">
  {steps.length||failed.length?<section className="brief-panel brief-setup" aria-labelledby="brief-setup-heading">
   <h2 id="brief-setup-heading">Getting started</h2>
   {steps.length?<ul className="brief-list">{steps.map(item=><li key={item.label}><button type="button" className="brief-row" onClick={item.open}><span className="brief-what">{item.label}</span></button></li>)}</ul>:null}
   {failed.map(([,name,retry])=><div role="alert" className="brief-failed" key={name}>
    <p>Couldn’t check {name} setup.</p>
    <button type="button" className="prod-secondary" aria-label={`Try again: ${name}`} onClick={retry}>Try again</button>
   </div>)}
  </section>:null}
  {attention.length?<section className="brief-panel brief-attention" aria-labelledby="brief-attention-heading">
   <h2 id="brief-attention-heading">Needs attention</h2>{attention}
  </section>:null}
  {snapshot.length?<section className="brief-panel brief-snapshot" aria-labelledby="brief-snapshot-heading">
   <h2 id="brief-snapshot-heading">Snapshot</h2>{snapshot}
  </section>:null}
 </div>;
}
