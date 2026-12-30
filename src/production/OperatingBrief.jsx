import React from 'react';
import {useResource} from './FundraisingStates.jsx';
import {formatMoney} from './fundraisingMoney.js';
import {dayOf,zoneOf} from './workspaceTime.js';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';
import {createFundraisingApi} from './fundraisingApi.js';
import {GIFT_TYPES,labelOf} from './fundraisingLabels.js';
import {createDonorDirectory} from './fundraisingDonors.js';
import {loadCampaigns,loadFunds,loadGiving,pipelineStages} from './performanceData.js';
import {CampaignGoals,GivingTrend,GrantPipeline} from './PerformanceDashboard.jsx';
import {bars,monthColumns} from './AtAGlance.jsx';
import {GUIDE_EVENT,guideTasks} from './screenGuide.js';

const SHOWN=5,OPEN_STAGES=['prospect','preparing','submitted'];
// The jobs offered first, most usual first. Only the ones this person's menu allows are shown.
const JOBS=['record-gift','add-person','new-case','new-grant','register','record-pledge','add-note','find-person'],JOBS_SHOWN=4;
const MEMBERSHIP_STATUSES=[['active','Active'],['grace','In grace period'],['scheduled','Scheduled'],['lapsed','Lapsed'],['cancelled','Cancelled']];
export const plusDays=(day,days)=>new Date(Date.parse(`${day}T00:00:00Z`)+days*86_400_000).toISOString().slice(0,10);
export {dayOf};
const sum=(items,value)=>items.reduce((total,item)=>total+value(item),0);
// A calendar date is formatted as written; only instants are moved into the workspace's zone first.
export function dateText(day,locale){
 const format={day:'numeric',month:'short',year:'numeric',timeZone:'UTC'},date=new Date(`${day}T00:00:00Z`);
 try{return new Intl.DateTimeFormat(locale||undefined,format).format(date);}catch{return new Intl.DateTimeFormat(undefined,format).format(date);}
}

// Every panel is a plain function of one loaded resource, so a failure or retry stays inside its panel.
export function block(title,resource,content,Heading='h3'){
 const name=title[0].toLowerCase()+title.slice(1);
 return <div className="brief-block" key={title}>
  <Heading>{title}</Heading>
  {resource.status==='loading'?<p role="status" className="brief-note">Loading {name}…</p>
   :resource.status==='error'?<div role="alert" className="brief-failed">
     <p>Couldn’t load {name}. {resource.error?.kind==='forbidden'?'You do not have access.':resource.error?.kind==='unavailable'?'Not available for this organization.':resource.error?.message}</p>
     <button type="button" className="prod-secondary" aria-label={`Try again: ${name}`} onClick={resource.reload}>Try again</button>
    </div>
   :content(resource.data)}
 </div>;
}

// Two loads shown as one panel: it waits for both, and Try again repeats only the one that failed.
function both(first,second){
 const failed=[first,second].filter(resource=>resource.status==='error');
 return {status:failed.length?'error':first.status==='loading'||second.status==='loading'?'loading':'ready',
  error:failed[0]?.error,data:[first.data,second.data],reload:()=>failed.forEach(resource=>resource.reload())};
}

// Running totals for this year and last, drawn small; the chart below carries the figures.
function trend(series){
 const running=key=>series.reduce((line,row)=>row[key]===null?line:[...line,(line.at(-1)??0)+row[key]],[]);
 const prior=running('prior'),current=running('current'),top=Math.max(1,...prior,...current);
 const points=line=>line.map((value,index)=>`${index*300/11},${52-value/top*48}`).join(' ');
 return <svg className="home-trend" viewBox="0 0 300 56" preserveAspectRatio="none" aria-hidden="true" focusable="false">
  <polyline className="home-trend-prior" points={points(prior)}/><polyline className="home-trend-current" points={points(current)}/>
 </svg>;
}
const pace=change=>change===0?'Level with the same date last year':`${Math.abs(change)}% ${change>0?'more':'less'} than by the same date last year`;

// A row is a button only when it can open that record. A list without record links gets one footer button instead.
export function rows(items,empty,more,footer,shown=SHOWN){
 if(!items.length)return <p className="brief-note">{empty}</p>;
 const hidden=Math.max(0,items.length-shown);
 return <>
  <ul className="brief-list">{items.slice(0,shown).map(item=>{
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

export default function OperatingBrief({client,navigation,role,timeZone,locale,parties,partyStatus,onRetryParties,canImport,navigate,openRecord,onAddRelationship,onImport,now=new Date(),browserZone=Intl.DateTimeFormat().resolvedOptions().timeZone}){
 const wording=useWording(),{terms}=wording,zone=zoneOf(timeZone),region=locale||wording.locale;
 const today=dayOf(now.toISOString(),zone);
 const has=key=>navigation.some(item=>item.key===key),writes=key=>navigation.some(item=>item.key===key&&item.writable);
 const fundraising=has('fundraising'),grants=has('grants'),service=has('service'),work=has('work'),events=has('events');
 // Membership and volunteer hours are for staff; hours are also closed while the volunteer area is paused.
 const staff=['owner','admin','staff'].includes(role),membership=staff&&has('membership');
 const hours=staff&&navigation.some(item=>item.key==='volunteer'&&(item.state??'enabled')==='enabled');
 const get=(wanted,path,pick)=>async signal=>wanted?pick(await client.request(path,{signal})):null;

 // Due dates compare by UTC day on the server, so ask one day further and keep what is due in the workspace's zone.
 const tasks=useResource(get(work,`/crm/due-tasks?through=${plusDays(today,1)}`,result=>result),[client,work,today]);
 const cases=useResource(get(service,'/service/cases?status=unresolved&attention=overdue',result=>result),[client,service]);
 const overview=useResource(get(service,'/service/overview',result=>result),[client,service]);
 const grantSummary=useResource(get(grants,`/grants/summary?asOf=${today}`,result=>result.summary??result),[client,grants,today]);
 const pledges=useResource(get(fundraising,`/fundraising/pledges?status=active&limit=100&asOf=${today}`,result=>result.pledges),[client,fundraising,today]);
 const giving=useResource(get(fundraising,'/fundraising/summary?groupBy=fiscal_year',result=>result.summary),[client,fundraising]);
 const designations=useResource(get(writes('fundraising'),'/fundraising/designations',result=>result.designations),[client,writes('fundraising')]);
 const members=useResource(get(role==='owner'&&has('settings'),'/crm/members',result=>result.members),[client,role]);
 const eventList=useResource(get(events,'/events',result=>result.events),[client,events]);
 const totals=useResource(get(membership||hours,'/home/totals',result=>result),[client,membership,hours]);
 const monthly=useResource(async signal=>fundraising?loadGiving(createFundraisingApi(client),today,{locale:region,signal}):null,[client,fundraising,today,region]);
 const campaigns=useResource(async signal=>fundraising?loadCampaigns(createFundraisingApi(client),{signal}):null,[client,fundraising]);
  const funds=useResource(async signal=>fundraising?loadFunds(createFundraisingApi(client),today,{signal}):null,[client,fundraising,today]);
 // Gift rows carry only the person's id, so their names are looked up before the list is shown.
 const latest=useResource(async signal=>{
  if(!fundraising)return null;
  const {gifts}=await createFundraisingApi(client).listGifts({status:'posted',limit:SHOWN},{signal}),directory=createDonorDirectory(client);
  const who=gift=>gift.personPartyId??gift.partyId;
  await directory.lookup(gifts.map(who),signal);
  return gifts.map(gift=>({...gift,donorId:who(gift),donor:directory.nameOf(who(gift))||terms.donor.singular}));
 },[client,fundraising]);

 const due=day=>day<today?`Overdue · ${dateText(day,region)}`:day===today?'Due today':`Due ${dateText(day,region)}`;
 // A milestone needs attention from the day its reminder window opens, not only on its due date.
 const pressing=item=>item.dueDate<=plusDays(today,item.reminderDaysBefore??0);
 const attention=[
  work?block('Tasks',tasks,data=>rows(data.rows.map((task,index)=>({...task,index,day:dayOf(task.dueAt,zone)})).filter(task=>task.day<=today)
   .map(task=>({key:task.index,name:task.title,detail:task.record?.name,when:due(task.day),
    open:task.record?()=>openRecord(task.record.id):undefined})),'No tasks due.',data.truncated,
   <button type="button" className="prod-quiet brief-link" onClick={()=>navigate('work')}>See all tasks</button>)):null,
  service?block(`Service ${lower(terms.case.plural)}`,cases,data=>rows(data.cases.map(item=>({key:item.caseId,name:item.subject,detail:item.partyName,
   when:item.dueAt?`Overdue · ${dateText(dayOf(item.dueAt,zone),region)}`:'Overdue',open:()=>navigate('service')})),`No overdue service ${lower(terms.case.plural)}.`,data.hasMore)):null,
  grants?block('Grant milestones',grantSummary,data=>rows(data.upcoming.filter(pressing).map(item=>({key:item.milestoneId,name:item.name,detail:item.grantName,
   when:due(item.dueDate),open:()=>navigate('grants')})),'No milestones due.',
   // The server returns at most ten milestones, those needing attention first, so a list full of them may hide more.
   data.milestones.overdue>data.upcoming.filter(item=>item.dueDate<today).length||(data.upcoming.length===10&&pressing(data.upcoming[9])))):null,
  fundraising?block('Pledges',pledges,data=>rows(data.filter(item=>item.overdueCents>0).map(item=>({key:item.pledgeId,name:item.name,detail:'Amount due',
   when:formatMoney(item.overdueCents,item.currency,region),open:()=>openRecord(item.partyId)})),data.length===100?'No overdue pledges among the 100 most recent active pledges.':'No overdue pledges.',data.length===100)):null
 ].filter(Boolean);

 const count=(number,one,many)=>`${number} ${lower(number===1?one:many)}`;
 const open=(label,route)=><button type="button" className="prod-quiet brief-link" onClick={()=>navigate(route)}>{label}</button>;
 const banner=[
  fundraising?<div className="home-cell home-raised" key="raised">{block('Giving',both(monthly,giving),([data,total])=>{
   if(!data.configured||!total.totals.giftCount)return <p className="brief-note">No {lower(terms.gift.plural)} recorded.</p>;
   // The headline is the figure Fundraising reports, which follows reviewed fiscal year changes. The comparison is worked
   // out from gift dates, so it is shown only when both ways give the same amount.
   const year=total.rows.find(row=>row.key===data.window.label),raised=year?.cashCents??0;
   const comparable=sum(data.series,row=>row.current??0)===raised;
   return <>
    <p className="home-label">Raised this fiscal year</p>
    <p className="home-big">{formatMoney(raised,data.currency,region)}</p>
    {comparable&&data.change!==null?<p className="home-pace">{pace(data.change)}</p>:null}
    {comparable?trend(data.series):null}
    {year?<p className="brief-note">{count(year.giftCount,terms.gift.singular,terms.gift.plural)} from {count(year.donorCount,terms.donor.singular,terms.donor.plural)}{year.noncashCents?`, plus ${formatMoney(year.noncashCents,data.currency,region)} in kind`:''}</p>:null}
   </>;
  })}</div>:null,
  fundraising&&campaigns.data?.campaigns.length?<div className="home-cell" key="campaign">{block('Campaign goal',campaigns,data=>{
   const [first]=data.campaigns,money=cents=>formatMoney(cents,data.currency,region);
   return <>
    <p className="home-name">{first.name}</p>
    <p className="home-sum">{money(first.raisedCents)} of {money(first.goalCents)}</p>
    <div className="home-bar" role="img" aria-label={`${first.percent}% of goal`}><span style={{width:`${Math.min(100,first.percent)}%`}}/></div>
    <p className="brief-note">{first.met?'Goal met':`${first.percent}% of goal`}</p>
    {open('Open fundraising','fundraising')}
   </>;
  })}</div>:null,
  grants?<div className="home-cell home-open" key="open">
   {block('Grant applications',grantSummary,data=>data.pipeline.length||data.decisionsLast365.length?<>
    {figures([...data.pipeline.map(({currency,stages})=>['Open applications',formatMoney(sum(OPEN_STAGES,stage=>stages[stage].requestedCents),currency,region),count(sum(OPEN_STAGES,stage=>stages[stage].count),'application','applications'),currency]),
     ...data.decisionsLast365.map(item=>['Awarded, last 365 days',formatMoney(item.awardedCents,item.currency,region),`${item.awardedCount} awarded`,item.currency])]
     .map(([label,value,detail,currency])=>[data.pipeline.length>1||data.decisionsLast365.length>1?`${label} (${currency})`:label,value,detail]))}
    {open('Open grants','grants')}
   </>:<p className="brief-note">No grant applications.</p>)}
  </div>:null
 ].filter(Boolean);

 const soon=grants&&grantSummary.status!=='error'?block('Grant milestones ahead',grantSummary,data=>{
  // The server sends only ten milestones, so a full list may stop short of the later ones.
  const later=data.upcoming.filter(item=>!pressing(item)),full=data.upcoming.length===10;
  if(full&&!later.length)return <><p className="brief-note">Open grants to see later milestones.</p>{open('Open grants','grants')}</>;
  return rows(later.map(item=>({key:item.milestoneId,name:item.name,detail:item.grantName,
   when:dateText(item.dueDate,region),open:()=>navigate('grants')})),data.upcoming.some(item=>item.dueDate>today)?'No other milestones coming up.':'No milestones coming up.',full);
 }):null;

 // At a glance: the other areas, drawn only from complete counts. An area with no records offers its first step instead.
 const nothing=(text,label,route,allowed=writes(route))=><><p className="brief-note">{text}</p>{allowed?open(label,route):null}</>;
 const number=new Intl.NumberFormat(region||undefined,{maximumFractionDigits:2}).format;
 const amount=minutes=>{const text=number(minutes/60);return `${text} ${text===number(1)?'hour':'hours'}`;};
 const monthName=(month,format)=>new Intl.DateTimeFormat(region||undefined,{...format,timeZone:'UTC'}).format(new Date(`${month}-01T00:00:00Z`));
 const chart=(key,title,resource,content)=><div className="home-card" key={key}>{block(title,resource,content)}</div>;
 // The server leaves out an area it will not count for this person, and then there is no panel.
 const counted=(wanted,part)=>wanted&&!(totals.status==='ready'&&!totals.data[part]);
 const glance=[
  fundraising?<div className="home-card perf-wide" key="monthly">{block(`${terms.gift.plural} by month`,monthly,data=><GivingTrend giving={data} locale={region}/>)}</div>:null,
  grants?chart('pipeline','Grant applications by stage',grantSummary,data=>data.pipeline.length
   ?<><GrantPipeline groups={pipelineStages(data.pipeline)} locale={region} onOpen={()=>navigate('grants')}/>{open('Open grants','grants')}</>
   :nothing('No applications to chart yet.','Add a grant application','grants')):null,
  fundraising?chart('goals','Campaign goals',campaigns,data=>data.campaigns.length
   ?<CampaignGoals data={data} locale={region} onOpen={()=>navigate('fundraising')}/>
   :nothing('No active campaign has a goal yet.','Set a campaign goal','fundraising')):null,
  fundraising?chart('funds',`${terms.gift.plural} by fund this fiscal year`,funds,data=>data.funds.length
   ?bars(data.funds.map(fund=>({key:fund.key,name:fund.name,value:formatMoney(fund.cashCents,data.currency,region),amount:fund.cashCents,open:()=>navigate('fundraising')})))
   :<p className="brief-note">{`No cash ${lower(terms.gift.plural)} this fiscal year.`}</p>):null,
  service?chart('cases',`${terms.case.plural} still to finish`,overview,({totals:{open:stillOpen,waiting,closed,overdue,mine,unassigned}})=>{
   if(!stillOpen&&!waiting)return closed?<><p className="brief-note">{`Nothing left to finish. ${closed} closed so far.`}</p>{open('Open service','service')}</>
    :nothing(`No ${lower(terms.case.plural)} yet.`,`Add your first ${lower(terms.case.singular)}`,'service');
   return <>
    {bars([['open','Open',stillOpen],['waiting','Waiting',waiting]].map(([key,name,value])=>({key,name,value,amount:value,open:()=>navigate('service')})))}
    <p className="brief-note">{`${overdue?`${overdue} overdue. `:''}${closed} closed so far.`}</p>
    <p className="brief-note">{`Assigned to you: ${mine}. Unassigned: ${unassigned}.`}</p>
    {open('Open service','service')}
   </>;
  }):null,
  counted(membership,'memberships')?chart('memberships','Memberships by status',totals,({memberships})=>{
   const present=MEMBERSHIP_STATUSES.filter(([status])=>status==='active'||memberships[status]>0);
   if(!MEMBERSHIP_STATUSES.some(([status])=>memberships[status]>0))return nothing('No memberships yet.','Add your first membership','membership');
   return <>{bars(present.map(([status,name])=>({key:status,name,value:number(memberships[status]),amount:memberships[status]})))}{open('Open membership','membership')}</>;
  }):null,
  events?chart('events','Sign-ups for upcoming events',eventList,list=>{
   if(!list.length)return nothing('No events yet.','Add your first event','events');
   const ahead=list.filter(event=>event.status==='open'&&Date.parse(event.endsAt)>=now.getTime()).sort((a,b)=>Date.parse(a.startsAt)-Date.parse(b.startsAt));
   if(!ahead.length)return nothing('No upcoming events are open for sign-up.','Add an event','events');
   return <>
    {bars(ahead.slice(0,SHOWN).map(event=>({key:event.eventId,name:event.name,value:`${event.confirmedCount} of ${event.capacity} places confirmed`,
     amount:event.confirmedCount,of:event.capacity,
     detail:[dateText(dayOf(event.startsAt,zone),region),event.waitlistedCount?`${event.waitlistedCount} on the waitlist`:null].filter(Boolean).join(' · ')})))}
    {ahead.length>SHOWN?<p className="brief-note">{`Showing the next ${SHOWN} of ${ahead.length} upcoming events.`}</p>:null}
    {open('Open events','events')}
   </>;
  }):null,
  counted(hours,'volunteerHours')?chart('hours',`${terms.volunteer.singular} hours approved by month`,totals,({volunteerHours})=>{
   const {months,pendingMinutes,hasRecords}=volunteerHours;
   if(!hasRecords)return nothing(`No ${lower(terms.volunteer.singular)} hours recorded yet.`,'Record the first hours','volunteer');
   return <>
    {months.some(row=>row.approvedMinutes>0)?monthColumns(months.map(row=>({key:row.month,amount:row.approvedMinutes/60,text:amount(row.approvedMinutes),
      label:monthName(row.month,{month:'short'}),full:monthName(row.month,{month:'long',year:'numeric'})})),'Hours approved',number)
     :<p className="brief-note">No hours approved in the last 12 months.</p>}
    {pendingMinutes?<p className="brief-note">{`${amount(pendingMinutes)} waiting for approval.`}</p>:null}
    {open(`Open ${lower(terms.volunteer.plural)}`,'volunteer')}
   </>;
  }):null
 ].filter(Boolean);

 const jobs=guideTasks(navigation,terms,{canImport}).filter(task=>JOBS.includes(task.id)).sort((a,b)=>JOBS.indexOf(a.id)-JOBS.indexOf(b.id)).slice(0,JOBS_SHOWN);
 const walk=id=>window.dispatchEvent(new CustomEvent(GUIDE_EVENT,{detail:id}));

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
  members.data?.length===1&&step('Invite a colleague',()=>navigate('settings')),
  // A saved UTC may only be the default written along with another setting, so it is asked about where the browser says otherwise.
  writes('settings')&&['owner','admin'].includes(role)&&zone==='UTC'&&!['UTC','Etc/UTC'].includes(browserZone)&&step('Choose your time zone (times show in UTC until you do)',()=>navigate('settings'))
 ].filter(Boolean);
 const failed=[[partyStatus==='error'&&writes('people'),'directory',onRetryParties],[designations.status==='error','designations',designations.reload],[members.status==='error','members',members.reload]].filter(([is])=>is);

 // Owners and admins run the organization, so they see its picture before the list of jobs.
 const leads=['owner','admin'].includes(role);
 const jobsPanel=jobs.length?<section className="home-jobs" aria-labelledby="home-jobs-heading">
   <h2 id="home-jobs-heading">What would you like to do?</h2>
   <ul>{jobs.map(task=><li key={task.id}><button type="button" className="home-job" onClick={()=>walk(task.id)}><strong>{task.label}</strong><small>Shows you each step</small></button></li>)}</ul>
  </section>:null;
 const setupPanel=steps.length||failed.length?<section className="brief-panel brief-setup" aria-labelledby="brief-setup-heading">
   <h2 id="brief-setup-heading">Getting started</h2>
   {steps.length?<ul className="brief-list">{steps.map(item=><li key={item.label}><button type="button" className="brief-row" onClick={item.open}><span className="brief-what">{item.label}</span></button></li>)}</ul>:null}
   {failed.map(([,name,retry])=><div role="alert" className="brief-failed" key={name}>
    <p>Couldn’t check {name} setup.</p>
    <button type="button" className="prod-secondary" aria-label={`Try again: ${name}`} onClick={retry}>Try again</button>
   </div>)}
  </section>:null;

 return <div className={`brief-panels${fundraising?'':' home-single'}`}>
  {leads?null:jobsPanel}
  {leads?null:setupPanel}
  {banner.length?<section className="home-banner" aria-label="Summary">{leads?<h2 className="sr-only">Summary</h2>:null}{banner}</section>:null}
  {glance.length?<section className="home-glance" aria-labelledby="home-glance-heading">
   <h2 id="home-glance-heading">At a glance</h2>
   <div className="home-glance-grid">{glance}</div>
  </section>:null}
  {leads?setupPanel:null}
  {leads?jobsPanel:null}
  {fundraising?<div className="home-main">
   <section className="home-card" aria-label={`Recent ${lower(terms.gift.plural)}`}>
    {block(`Recent ${lower(terms.gift.plural)}`,latest,data=>rows(data.map(gift=>({key:gift.giftId,name:gift.donor,
     // In-kind gifts and fee payments are not money raised, so the row says so.
     detail:[dateText(gift.giftDate,region),['in_kind','fee_payment'].includes(gift.giftType)&&labelOf(GIFT_TYPES,gift.giftType)].filter(Boolean).join(' · '),
     when:formatMoney(gift.amountCents,gift.currency,region),open:()=>openRecord(gift.donorId)})),`No ${lower(terms.gift.plural)} yet.`,false,open(`All ${lower(terms.gift.plural)}`,'fundraising')))}
   </section>
  </div>:null}
  {attention.length||soon?<div className="home-side">
   {attention.length?<section className="home-card brief-attention" aria-labelledby="brief-attention-heading">
    <h2 id="brief-attention-heading">Needs attention</h2>{attention}
   </section>:null}
   {soon?<section className="home-card" aria-labelledby="brief-soon-heading">
    <h2 id="brief-soon-heading">Coming up</h2>{soon}
   </section>:null}
  </div>:null}
 </div>;
}
