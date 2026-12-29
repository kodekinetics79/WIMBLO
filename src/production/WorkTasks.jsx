import React from 'react';
import {useResource} from './FundraisingStates.jsx';
import {useWording} from './wording.jsx';
import {zoneOf} from './workspaceTime.js';
import {block,dateText,dayOf,plusDays,rows} from './OperatingBrief.jsx';

const AHEAD=30;

// The whole organization's open tasks that have a due date, up to AHEAD days from today.
export default function WorkTasks({client,timeZone,locale,openRecord,now=new Date()}){
 const wording=useWording(),region=locale||wording.locale,zone=zoneOf(timeZone);
 const today=dayOf(now.toISOString(),zone),last=plusDays(today,AHEAD);
 // Due dates compare by UTC day on the server, so ask one day further and keep what is due in the workspace's zone.
 const tasks=useResource(signal=>client.request(`/crm/due-tasks?through=${plusDays(last,1)}`,{signal}),[client,last]);
 const item=task=>({key:task.index,name:task.title,detail:task.record?.name,
  when:task.day===today?'Due today':`${task.day<today?'Overdue · ':'Due '}${dateText(task.day,region)}`,
  open:task.record?()=>openRecord(task.record.id):undefined});
 return <section className="work-page" aria-labelledby="work-title">
  <header className="prod-page-head"><div><h1 id="work-title">Tasks and history</h1><p>Open tasks with a due date, for everyone in your organization.</p></div></header>
  <div className="home-card">{block('Tasks',tasks,data=>{
   const found=data.rows.map((task,index)=>({...task,index,day:dayOf(task.dueAt,zone)}));
   // The list is earliest first and may be cut short. Unless it reached past the last day shown, later tasks may be missing.
   const cut=data.truncated&&!found.some(task=>task.day>last);
   const pressing=found.filter(task=>task.day<=today),coming=found.filter(task=>task.day>today&&task.day<=last);
   return <>
    <h3>Overdue or due today</h3>
    {rows(pressing.map(item),'No tasks overdue or due today.',cut&&!coming.length,null,Infinity)}
    <h3>Due in the next {AHEAD} days</h3>
    {cut&&!coming.length?<p className="brief-note">More not shown.</p>:rows(coming.map(item),`No tasks due in the next ${AHEAD} days.`,cut,null,Infinity)}
   </>;
  },'h2')}</div>
 </section>;
}
