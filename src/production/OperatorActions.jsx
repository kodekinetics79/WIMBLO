import React,{useEffect,useState} from 'react';
import {zonedTime} from './workspaceTime.js';

export const MEMBER_ACTIONS={'platform.members.viewed':'Viewed the list of users','platform.member.reset_requested':'Asked for a password reset link',
 'platform.member.deactivated':'Deactivated a user','platform.member.reactivated':'Reactivated a user','platform.member.sessions_ended':'Signed a user out'};

export function OperatorActionList({actions,timeZone,locale}){
 if(!actions.length)return null;
 return <section aria-labelledby="operator-actions-title">
  <div className="audit-summary"><h2 id="operator-actions-title">Actions by Wimblo operators</h2><span>Changes to your users, and the latest times they were listed</span></div>
  <ol role="list">{actions.map(item=><li key={item.id}>
   <time dateTime={item.at}>{zonedTime(item.at,timeZone,locale,'medium')}</time>
   <strong>{MEMBER_ACTIONS[item.action]||'Operator action'}{item.member?`: ${item.member}`:''}</strong>
   <span><span className="sr-only">Reason </span>{item.reason}</span>
  </li>)}</ol>
 </section>;
}

// What Wimblo's own operators did to this workspace's users. Most workspaces have nothing here, and then nothing shows.
export default function OperatorActions({client,timeZone,locale,refresh}){
 const [actions,setActions]=useState([]),[failed,setFailed]=useState(false);
 useEffect(()=>{
  const controller=new AbortController();
  setFailed(false);
  client.listPlatformActions({signal:controller.signal}).then(result=>setActions(result.actions),error=>{
   // A refusal is already explained by the log above.
   if(!controller.signal.aborted&&![401,403].includes(error?.status))setFailed(true);
  });
  return ()=>controller.abort();
 },[client,refresh]);
 if(failed)return <p role="alert" className="prod-inline-error">We couldn’t load the actions by Wimblo operators. Refresh to try again.</p>;
 return <OperatorActionList actions={actions} timeZone={timeZone} locale={locale}/>;
}
