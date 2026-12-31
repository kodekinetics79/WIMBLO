import React,{lazy,useEffect,useMemo,useRef,useState} from 'react';
import WorkspaceIcon from './WorkspaceIcon.jsx';
import ScreenSuspense from './ScreenBoundary.jsx';
import InvitationAcceptance from './InvitationAcceptance.jsx';
import RelationshipCreate from './RelationshipCreate.jsx';
import RelationshipWorkspace from './RelationshipWorkspace.jsx';
import {linkPath,readLink} from './recordLink.js';
import PartyRowLabel from './PartyRowLabel.jsx';
import OperatingBrief from './OperatingBrief.jsx';
import {useWording} from './wording.jsx';
import {lower,resolveTerms} from '../../shared/organizationWording.js';
import ScreenGuide from './ScreenGuide.jsx';
import CopyRecordId from './CopyRecordId.jsx';
import MenuHint from './MenuHint.jsx';
import InstallHint from './InstallHint.jsx';

const ConstituentImport=lazy(()=>import('./ConstituentImport.jsx'));
const DirectoryWorkspace=lazy(()=>import('./DirectoryWorkspace.jsx'));
const WorkspaceInvitations=lazy(()=>import('./WorkspaceInvitations.jsx'));
const WorkspaceAccess=lazy(()=>import('./WorkspaceAccess.jsx'));
const WorkspaceTeams=lazy(()=>import('./WorkspaceTeams.jsx'));
const WorkspaceConnection=lazy(()=>import('./WorkspaceConnection.jsx'));
const DeveloperAccess=lazy(()=>import('./DeveloperAccess.jsx'));
const SingleSignOn=lazy(()=>import('./SingleSignOn.jsx'));
const WorkspaceSettings=lazy(()=>import('./WorkspaceSettings.jsx'));
const WorkspaceModules=lazy(()=>import('./WorkspaceModules.jsx'));
const AutomationSettings=lazy(()=>import('./AutomationSettings.jsx'));
const TextingSettings=lazy(()=>import('./TextingSettings.jsx'));
const TextingWorkspace=lazy(()=>import('./TextingWorkspace.jsx'));
const AiHelpWorkspace=lazy(()=>import('./AiHelpWorkspace.jsx'));
const AiPersonAssist=lazy(()=>import('./AiPersonAssist.jsx'));
const AccountSecurity=lazy(()=>import('./AccountSecurity.jsx'));
const AuditWorkspace=lazy(()=>import('./AuditWorkspace.jsx'));
const SalesTargets=lazy(()=>import('./SalesTargets.jsx'));
const SalesCatalog=lazy(()=>import('./SalesCatalog.jsx'));
const PipelineBoard=lazy(()=>import('./PipelineBoard.jsx'));
const RecordTimeline=lazy(()=>import('./RecordTimeline.jsx'));
const WorkTasks=lazy(()=>import('./WorkTasks.jsx'));
const ReportsWorkspace=lazy(()=>import('./ReportsWorkspace.jsx'));
const FundraisingWorkspace=lazy(()=>import('./FundraisingWorkspace.jsx'));
const ServiceWorkspace=lazy(()=>import('./ServiceWorkspace.jsx'));
const IntelligenceWorkspace=lazy(()=>import('./IntelligenceWorkspace.jsx'));
const PaymentsWorkspace=lazy(()=>import('./PaymentsWorkspace.jsx'));
const OnlineGiving=lazy(()=>import('./OnlineGiving.jsx'));
const MembershipWorkspace=lazy(()=>import('./MembershipWorkspace.jsx'));
const MarketingWorkspace=lazy(()=>import('./MarketingWorkspace.jsx'));
const VolunteerWorkspace=lazy(()=>import('./VolunteerWorkspace.jsx'));
import FunctionNotice from './FunctionNotice.jsx';
const EventsWorkspace=lazy(()=>import('./EventsWorkspace.jsx'));
const GrantsWorkspace=lazy(()=>import('./GrantsWorkspace.jsx'));

const moduleAllows=(module,action)=>Array.isArray(module?.capabilities)?module.capabilities.includes(action):module?.capabilities?.[action]===true;
const PARTY_PAGE_SIZE=100,PARTY_DIRECTORY_LIMIT=1000;
const partyKindLabel=(party,terms)=>(terms[party.partyType]?lower(terms[party.partyType].singular):party.partyType)+(party.importRetiredAt?' · Import reversed':'');
const FOCUSABLE='a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),summary,[tabindex]:not([tabindex="-1"])';

export function navigationForModules(modules,role,terms=resolveTerms()){
 const byCode=new Map((modules||[]).map(item=>[item.code,item])),core=byCode.get('core'),sales=byCode.get('sales'),fundraising=byCode.get('fundraising'),grants=byCode.get('grants'),roleWrites=['owner','admin','staff'].includes(role);
 const intelligence=byCode.get('intelligence'),payments=byCode.get('payments'),service=byCode.get('service'),membership=byCode.get('membership'),marketing=byCode.get('marketing'),events=byCode.get('events'),volunteer=byCode.get('volunteer');
 const items=[];
 if(moduleAllows(core,'read'))items.push(
  {key:'home',label:'Home',writable:roleWrites&&moduleAllows(core,'write')},
  {key:'people',label:`${terms.person.plural} & ${lower(terms.organization.plural)}`,writable:roleWrites&&moduleAllows(core,'write')},
  {key:'work',label:'Tasks & history',writable:roleWrites&&moduleAllows(core,'write')},
  {key:'reports',label:'Reports & data',writable:roleWrites&&moduleAllows(core,'write')}
 );
 if(moduleAllows(sales,'read')&&sales.state!=='disabled'){
  const writable=roleWrites&&sales.state==='enabled'&&moduleAllows(sales,'write');
  items.splice(2,0,{key:'sales',label:'Sales',readOnly:!writable,writable,state:sales.state});
 }
 if(moduleAllows(core,'read')&&moduleAllows(fundraising,'read')){
  const frWrites=roleWrites&&moduleAllows(fundraising,'write')&&!['suspended','retiring'].includes(fundraising.state);
  items.splice(items.findIndex(item=>item.key==='work'),0,{key:'fundraising',label:'Fundraising',readOnly:!frWrites,writable:frWrites,state:fundraising.state});
 }
 if(moduleAllows(core,'read')&&moduleAllows(grants,'read')&&grants.state!=='disabled'){
  const grWrites=roleWrites&&moduleAllows(grants,'write')&&moduleAllows(core,'write')&&!['suspended','retiring'].includes(grants.state);
  items.splice(items.findIndex(item=>item.key==='work'),0,{key:'grants',label:'Grants',readOnly:!grWrites,writable:grWrites,state:grants.state});
 }
 if(roleWrites&&core?.state==='enabled'&&moduleAllows(core,'read')&&moduleAllows(service,'read')&&service.state!=='disabled'){
  const writable=service.state==='enabled'&&moduleAllows(core,'write')&&moduleAllows(service,'write');
  items.splice(items.findIndex(item=>item.key==='work'),0,{key:'service',label:'Service',readOnly:!writable,writable,state:service.state});
 }
 if(['owner','admin'].includes(role)&&core?.state==='enabled'&&moduleAllows(core,'read')&&moduleAllows(payments,'read')&&payments.state!=='disabled'){
  const writable=payments.state==='enabled'&&moduleAllows(core,'write')&&moduleAllows(payments,'write');
  items.splice(items.findIndex(item=>item.key==='work'),0,{key:'payments',label:'Payments',readOnly:!writable,writable,state:payments.state});
 }
 if(roleWrites&&core?.state==='enabled'&&moduleAllows(core,'read')&&intelligence?.state==='enabled'&&moduleAllows(intelligence,'read')){
  const writable=['owner','admin'].includes(role)&&moduleAllows(core,'write')&&moduleAllows(intelligence,'write');
  items.splice(items.findIndex(item=>item.key==='work'),0,{key:'intelligence',label:'Intelligence',readOnly:!writable,writable,state:intelligence.state});
 }
 if(roleWrites&&core?.state==='enabled'&&moduleAllows(core,'read')&&moduleAllows(membership,'read')&&membership.state!=='disabled'){
  const writable=membership.state==='enabled'&&moduleAllows(core,'write')&&moduleAllows(membership,'write');
  items.splice(items.findIndex(item=>item.key==='work'),0,{key:'membership',label:'Membership',readOnly:!writable,writable,state:membership.state});
 }
 if(roleWrites&&core?.state==='enabled'&&moduleAllows(core,'read')&&moduleAllows(marketing,'read')&&marketing.state!=='disabled'){
  const writable=['owner','admin'].includes(role)&&marketing.state==='enabled'&&moduleAllows(core,'write')&&moduleAllows(marketing,'write');
  items.splice(items.findIndex(item=>item.key==='work'),0,{key:'marketing',label:'Marketing',readOnly:!writable,writable,state:marketing.state});
 }
 if(['owner','admin','staff','viewer'].includes(role)&&core?.state==='enabled'&&moduleAllows(core,'read')&&moduleAllows(events,'read')&&events.state!=='disabled'){
  const writable=roleWrites&&events.state==='enabled'&&core.state==='enabled'&&moduleAllows(core,'write')&&moduleAllows(events,'write');
  const fundraisingEnabled=writable&&fundraising?.state==='enabled'&&moduleAllows(fundraising,'read')&&moduleAllows(fundraising,'write');
  items.splice(items.findIndex(item=>item.key==='work'),0,{key:'events',label:'Events',readOnly:!writable,writable,state:events.state,fundraisingEnabled});
 }
 if(['owner','admin','staff','viewer'].includes(role)&&core?.state==='enabled'&&moduleAllows(core,'read')&&moduleAllows(volunteer,'read')&&volunteer.state!=='disabled'){
  const writable=roleWrites&&volunteer.state==='enabled'&&moduleAllows(core,'write')&&moduleAllows(volunteer,'write');
  items.splice(items.findIndex(item=>item.key==='work'),0,{key:'volunteer',label:terms.volunteer.singular,readOnly:!writable,writable,state:volunteer.state});
 }
 // Gifts and pledges on an opportunity need Sales and Fundraising both on. Staff read; owners and admins also link.
 const board=items.find(item=>item.key==='sales');
 if(board&&roleWrites&&sales.state==='enabled'&&fundraising?.state==='enabled'&&moduleAllows(fundraising,'read'))board.gifts={admin:role!=='staff'};
 return items;
}

// Group the already-admitted navigation, never grant or synthesize routes here.
const navigationSections=[
 ['Workspace',['home','people','directory','texts','work']],
 ['Giving & growth',['sales','fundraising','grants','marketing']],
 ['Community',['membership','events','volunteer']],
 ['Operations',['service','payments','intelligence']],
 ['Management',['reports','audit','settings','ai-help','security','accept-invitation']]
];
export function groupNavigation(items){
 const known=new Set(navigationSections.flatMap(([,keys])=>keys));
 return [...navigationSections.map(([label,keys])=>({label,items:items.filter(item=>keys.includes(item.key))})),{label:'Other',items:items.filter(item=>!known.has(item.key))}].filter(group=>group.items.length);
}

// Measures the active item so one indicator can slide between rows with transform only.
function useActiveIndicator(navRef,route,layoutKey){
 const [box,setBox]=useState(null);
 useEffect(()=>{
  const nav=navRef.current;
  if(!nav)return undefined;
  const measure=()=>{
   const active=nav.querySelector('button[aria-current="page"]');
   if(!active||!active.offsetHeight){setBox(null);return;}
   setBox(previous=>previous&&previous.y===active.offsetTop&&previous.h===active.offsetHeight?previous:{y:active.offsetTop,h:active.offsetHeight});
  };
  measure();
  const observer=typeof ResizeObserver==='function'?new ResizeObserver(measure):null;
  observer?.observe(nav);
  return()=>observer?.disconnect();
 },[navRef,route,layoutKey]);
 return box;
}

function NavigationRail({brandingName,organizationName,synthetic,groups,route,navigate,onSignOut,identity,roleLabel,mobile,drawer,navRef,closeDrawer,onDrawerKeyDown,collapsed=false,onToggleRail}){
 const [tip,setTip]=useState(null);
 const listRef=useRef(null);
 const indicator=useActiveIndicator(listRef,route,`${collapsed}|${mobile}|${drawer}|${groups.length}`);
 const showTip=(event,text)=>{
  if(!collapsed||mobile)return;
  const box=event.currentTarget.getBoundingClientRect();
  setTip({text,top:box.top+box.height/2,left:box.right+8});
 };
 const hideTip=()=>setTip(null);
 useEffect(()=>{if(!collapsed)setTip(null);},[collapsed]);
 return <aside aria-label="Workspace navigation" aria-hidden={mobile&&!drawer} inert={mobile&&!drawer} className={drawer?'prod-rail is-open':'prod-rail'} ref={navRef} tabIndex={mobile?-1:undefined}
  onKeyDown={event=>{if(event.key==='Escape'&&tip){hideTip();return;}if(mobile&&event.key==='Escape'){event.preventDefault();closeDrawer();}}}>
  {mobile?<div className="prod-drawer-heading"><strong>Workspace navigation</strong><button type="button" aria-label="Close navigation" onClick={closeDrawer}><span>Close</span><WorkspaceIcon name="close" size={18}/></button></div>:null}
  <button className="prod-wordmark" onClick={()=>navigate('home')}><img src="/brand/wimblo-gather-48.webp" width="32" height="32" alt=""/>Wimblo</button>
  {brandingName||organizationName!=='Current workspace'||synthetic?<div className="prod-tenant"><strong className="settings-brand">{brandingName||organizationName}</strong>{synthetic?<small>Synthetic evaluation</small>:null}</div>:null}
  <nav aria-label="Workspace sections" id="prod-rail-nav" ref={listRef} onScroll={hideTip}>
   {indicator?<span className="prod-nav-indicator" aria-hidden="true" style={{'--indicator-y':`${indicator.y}px`,'--indicator-h':`${indicator.h}px`}}/>:null}
   {groups.map(group=><div key={group.label} className="prod-nav-group" role="group" aria-label={group.label}>
    <span className="prod-nav-label" aria-hidden="true">{group.label}</span>
    {group.items.map(item=><button key={item.key} aria-current={route===item.key?'page':undefined} className={route===item.key?'active':''}
     onMouseEnter={event=>{if(item.key==='sales')import('./PipelineBoard.jsx');if(item.key==='reports')import('./ReportsWorkspace.jsx');showTip(event,item.readOnly?`${item.label} · Read-only`:item.label);}}
     onMouseLeave={hideTip}
     onBlur={hideTip}
     onFocus={event=>{if(item.key==='sales')import('./PipelineBoard.jsx');showTip(event,item.readOnly?`${item.label} · Read-only`:item.label);}}
     aria-describedby={`nav-hint-${item.key}`} onClick={()=>navigate(item.key)}>
     <span>{item.label}<MenuHint screen={item.key} id={`nav-hint-${item.key}`}/></span><WorkspaceIcon name={item.key}/>{item.readOnly?<small>Read-only</small>:null}
    </button>)}
   </div>)}
  </nav>
  {!mobile&&onToggleRail?<button type="button" className="prod-rail-toggle" aria-expanded={!collapsed} aria-controls="prod-rail-nav" title={collapsed?'Expand navigation':'Collapse navigation'} onClick={()=>{hideTip();onToggleRail();}}>
   <WorkspaceIcon name={collapsed?'expand':'collapse'}/><span>Sidebar</span>
  </button>:null}
  {mobile&&drawer?<><span className="prod-focus-sentinel" tabIndex={0} onFocus={onDrawerKeyDown}/><button type="button" className="prod-drawer-done" onClick={closeDrawer}>Done</button><span className="prod-focus-sentinel" tabIndex={0} onFocus={onDrawerKeyDown}/></>:null}
  <footer>
   <span className="prod-avatar" aria-hidden="true">{identity.displayName?.split(' ').map(value=>value[0]).slice(0,2).join('')}</span>
   <div className="prod-identity"><strong>{identity.displayName}</strong><small>{roleLabel==='owner'?'Owner':roleLabel==='admin'?'Administrator':roleLabel}</small></div>
   <button onClick={onSignOut}>Sign out</button>
  </footer>
  {tip?<div className="prod-rail-tip" aria-hidden="true" style={{top:tip.top,left:tip.left}}>{tip.text}</div>:null}
 </aside>;
}

function WorkspaceTopbar({drawer,menuRef,closeDrawer,setDrawer,query,setQuery,searchState,searchResults,clearSearch,selectParty,navigate,labels,memberships,membershipId,onSwitchTenant,synthetic,onReset,routeLabel,groupLabel}){
 const {terms}=useWording(),both=`${lower(terms.person.plural)} and ${lower(terms.organization.plural)}`;
 const searchRef=useRef(null);
 useEffect(()=>{
  const focusSearch=event=>{
   if(!(event.metaKey||event.ctrlKey)||event.altKey||event.shiftKey||event.key?.toLowerCase()!=='k')return;
   event.preventDefault();
   searchRef.current?.focus();
  };
  window.addEventListener('keydown',focusSearch);
  return()=>window.removeEventListener('keydown',focusSearch);
 },[]);
 return <header className="prod-topbar">
  <button ref={menuRef} className="prod-menu" aria-label={drawer?'Menu, close navigation':'Menu, open navigation'} aria-expanded={drawer} onClick={()=>drawer?closeDrawer():setDrawer(true)}><WorkspaceIcon name="menu" size={20}/><span className="sr-only">Menu</span></button>
  <div className="prod-topbar-context" aria-label={`Current workspace: ${routeLabel}`}>
   <span>Current workspace</span><strong>{routeLabel}</strong>{groupLabel?<small>{groupLabel}</small>:null}
  </div>
  <div role="search" aria-label="Directory" className="prod-search"
   onBlur={event=>{if(!event.currentTarget.contains(event.relatedTarget))clearSearch();}}
   onKeyDown={event=>{if(event.key!=='Escape')return;event.preventDefault();clearSearch();event.currentTarget.querySelector('input')?.focus();}}>
   <WorkspaceIcon name="search" size={18}/>
   <input ref={searchRef} enterKeyHint="search" aria-label={`Search ${both}`} aria-keyshortcuts="Control+K Meta+K" value={query} maxLength={100} onChange={event=>setQuery(event.target.value)} placeholder={`Search ${both}`}/>
   {searchState==='loading'?<small role="status">Searching…</small>:query?null:<kbd aria-hidden="true">{/Mac|iPhone|iPad/.test(globalThis.navigator?.platform||'')?'⌘K':'Ctrl K'}</kbd>}
   {query.trim().length>=2&&searchState==='ready'?<div className="prod-search-results">
    {!searchResults.length?<p>No matching {lower(terms.person.plural)} or {lower(terms.organization.plural)}.</p>:searchResults.map(result=><button key={result.partyId} onMouseDown={event=>event.preventDefault()} onClick={()=>{selectParty(result);navigate('people');}}><strong>{result.displayName}</strong><small>{partyKindLabel(result,terms)}</small></button>)}
   </div>:null}
  </div>
  <label className="prod-org-switch"><WorkspaceIcon name="organization"/><span className="sr-only">Organization</span><select value={membershipId} onChange={event=>onSwitchTenant?.(event.target.value)}>{memberships.map((item,index)=><option value={item.membershipId} key={item.membershipId}>{labels[index]}</option>)}</select></label>
  {synthetic?<div className="synthetic-banner"><strong>Synthetic evaluation</strong><button onClick={onReset}>Reset sample data</button></div>:null}
 </header>;
}

function renderWorkspaceRoute({route,navigation,modules,session,client,membershipId,config,writable,synthetic,paymentRecovery,paymentSources}){
 const access={role:session.membership.role,admin:['owner','admin'].includes(session.membership.role),writable:Boolean(writable),timeZone:config?.displayTimezone,locale:config?.locale};
 const admitted=key=>navigation.some(item=>item.key===key);
 if(route==='fundraising')return <FundraisingWorkspace batchOwner={synthetic?null:`${session.identity.identityId}|${session.membership.tenantId}`} client={client} modules={modules} role={session.membership.role} synthetic={synthetic} timeZone={config?.displayTimezone}/>;
 if(route==='service'&&admitted('service'))return <ServiceWorkspace key={membershipId} client={client} access={access}/>;
 if(route==='payments'&&admitted('payments'))return <><PaymentsWorkspace key={membershipId} client={client} recoveryRef={paymentRecovery} sources={paymentSources} access={access}/><ScreenSuspense fallback={null}><OnlineGiving key={'giving-'+membershipId} client={client} access={access} canStop={navigation.some(item=>item.key==='people'&&item.writable)}/></ScreenSuspense></>;
 if(route==='intelligence'&&admitted('intelligence'))return <IntelligenceWorkspace key={membershipId} client={client} access={access}/>;
 if(route==='membership'&&admitted('membership'))return <MembershipWorkspace key={membershipId} client={client} access={access}/>;
 if(route==='texts'&&admitted('texts'))return <TextingWorkspace key={membershipId} client={client} timeZone={access.timeZone} admin={access.admin} writable={access.writable} campaigns={admitted('marketing')}/>;
 if(route==='marketing'&&admitted('marketing'))return <MarketingWorkspace key={membershipId} client={client} access={access}/>;
 if(route==='volunteer'&&admitted('volunteer'))return <VolunteerWorkspace timeZone={config?.displayTimezone} key={membershipId} client={client} session={session} locale={config?.locale} readOnly={!writable}/>;
 if(route==='events'&&admitted('events'))return <EventsWorkspace timeZone={config?.displayTimezone} key={membershipId} fundraisingEnabled={navigation.find(item=>item.key==='events')?.fundraisingEnabled===true} client={client} session={session} locale={config?.locale} readOnly={!writable}/>;
 if(route==='grants'&&admitted('grants'))return <GrantsWorkspace client={client} modules={modules} role={session.membership.role} identityId={session.identity.identityId} synthetic={synthetic} timeZone={config?.displayTimezone} locale={config?.locale}/>;
 return <section className="prod-state"><h1>This area is not available</h1></section>;
}

function organizationLabels(memberships,current,brand){
 const labels=memberships.map(item=>{
  const name=item.tenantName?.trim()||(item.membershipId===current&&brand);
  if(name)return name;
  if(memberships.length===1)return 'Current workspace';
  return 'Workspace '+item.tenantId.slice(0,4)+'…'+item.tenantId.slice(-4);
 });
 // Ambiguous names must not hide which organization a switch would open.
 const unique=new Set(),duplicates=new Set();
 for(const label of labels){
  const key=label.normalize('NFKC').toLowerCase();
  if(unique.has(key))duplicates.add(key);
  unique.add(key);
 }
 return labels.map((label,index)=>duplicates.has(label.normalize('NFKC').toLowerCase())?memberships[index].tenantId:label);
}

// Today in the workspace's own language and time zone; a value the browser rejects falls back to its defaults.
function todayLine(config){
 const format={weekday:'long',day:'numeric',month:'long',year:'numeric'},now=new Date();
 try{return new Intl.DateTimeFormat(config?.locale||undefined,{...format,timeZone:config?.displayTimezone||undefined}).format(now);}
 catch{return new Intl.DateTimeFormat(undefined,format).format(now);}
}

const UNAVAILABLE='This area is not switched on for your organization.';
const NOT_FOR_YOU='This area is not available to you.';
const ALL_ON=['core','sales','marketing','service','events','membership','fundraising','grants','volunteer','intelligence','payments']
 .map(code=>({code,state:'enabled',capabilities:{read:true,write:true}}));
const Loading=()=> <section className="prod-loading" role="status"><span className="sr-only">Opening this workspace…</span><span className="prod-loading-title" aria-hidden="true"/>
 {[1,2,3,4].map(row=><span className="prod-loading-row" aria-hidden="true" key={row}/>)}</section>;

// One screen for a missing record, another workspace's record and a record this role may not open, so it never says which.
function RecordUnavailable({onHome}){
 const heading=useRef(null);
 useEffect(()=>{heading.current?.focus();},[]);
 return <section className="prod-state"><h1 ref={heading} tabIndex={-1}>Record not available</h1><p>This record is not available to you, or it no longer exists.</p><button type="button" onClick={onHome}>Go to Home</button></section>;
}

function workspaceNavigation(modules,role,synthetic,terms){
 const items=navigationForModules(modules,role,terms);
 const core=modules.find(item=>item.code==='core');
 if(['owner','admin','staff','viewer'].includes(role)&&core?.state==='enabled'&&moduleAllows(core,'read')){
  items.splice(items.findIndex(item=>item.key==='people')+1,0,{key:'directory',label:'Lists & views',writable:moduleAllows(core,'write')});
 }
 if(['owner','admin'].includes(role)&&core?.state!=='disabled'&&moduleAllows(core,'read')){
  items.push({key:'audit',label:'Audit log',writable:false});
  items.push({key:'settings',label:'Workspace settings',writable:core.state==='enabled'&&moduleAllows(core,'write')});
 }
 if(!synthetic&&['owner','admin','staff'].includes(role)&&core?.state==='enabled'&&moduleAllows(core,'read')){
  items.splice(items.findIndex(item=>item.key==='work'),0,{key:'texts',label:'Texts',writable:moduleAllows(core,'write')});
 }
 if(!synthetic&&['owner','admin','staff','viewer'].includes(role)&&core?.state==='enabled'&&moduleAllows(core,'read'))items.push({key:'ai-help',label:'AI help',writable:false});
 if(!synthetic)items.push({key:'security',label:'Account security',writable:false});
 items.push({key:'accept-invitation',label:'Accept invitation',writable:false});
 return items;
}

export default function CrmWorkspace({client,session,memberships=[],modules=[],onSwitchTenant,onSignOut,onRecoverySaved,onProfileSaved,onInvitationAccepted,invitationCode='',onModulesChanged,synthetic=false,onReset,initialRoute,initialParties=null,initialMobile,initialRailCollapsed,leaveGuard:sharedGuard,banner=null}){
 const {terms}=useWording();
 // Routing reads the list without the workspace's words: settings arrive later, and they must not reopen the link.
 const navigation=useMemo(()=>workspaceNavigation(modules,session.membership.role,synthetic),[modules,session.membership.role,synthetic]);
 const labelled=useMemo(()=>workspaceNavigation(modules,session.membership.role,synthetic,terms),[modules,session.membership.role,synthetic,terms]);
 const requested=initialRoute||(typeof window!=='undefined'?new URLSearchParams(window.location.search).get('view'):null)||'home';
 const [route,setRoute]=useState(navigation.some(item=>item.key===requested)?requested:'home'),[parties,setParties]=useState(initialParties||[]),[serverPartyCount,setServerPartyCount]=useState(initialParties?.length??0),[partyStatus,setPartyStatus]=useState(initialParties?'ready':'idle'),[partyHasMore,setPartyHasMore]=useState((initialParties?.length??0)===PARTY_PAGE_SIZE),[partyPaging,setPartyPaging]=useState(false),[selected,setSelected]=useState(initialParties?.[0]||null),[creating,setCreating]=useState(false),[query,setQuery]=useState(''),[searchResults,setSearchResults]=useState([]),[searchState,setSearchState]=useState('idle'),[drawer,setDrawer]=useState(false),[mobile,setMobile]=useState(initialMobile??(typeof window!=='undefined'&&window.matchMedia?.('(max-width: 700px)').matches)),[notice,setNotice]=useState('');
 // The record named by the address, until it is shown: null, or {id,status:'loading'|'unavailable'|'error'}.
 const [linked,setLinked]=useState(()=>initialRoute||typeof window==='undefined'?null:linkTarget(readLink(window.location.href)).linked);
 // Only the people view can open one record so far; see linkTarget.
 function linkTarget(link){
  const view=navigation.some(item=>item.key===link.view)?link.view:'home';
  if(link.id&&view!==link.view)return {view,linked:{status:'unavailable'}};
  return {view,id:view==='people'?link.id:null,linked:link.id&&view==='people'?{id:link.id,status:'loading'}:null,unsupported:Boolean(link.id)&&view!=='people'&&view!=='home'};
 }
 const [railCollapsed,setRailCollapsed]=useState(Boolean(initialRailCollapsed)),[railMoving,setRailMoving]=useState(false),railTimer=useRef(null);
 function toggleRail(){
  const next=!railCollapsed;
  setRailCollapsed(next);
  setRailMoving(true);clearTimeout(railTimer.current);railTimer.current=setTimeout(()=>setRailMoving(false),220);
 }
 const [creation,setCreation]=useState(null);
 const [importBatch,setImportBatch]=useState(null);
 const importButton=useRef(null);
 const searchGeneration=useRef(0),searchController=useRef(null),menuRef=useRef(null),navRef=useRef(null);
 const core=modules.find(item=>item.code==='core'),sales=navigation.find(item=>item.key==='sales'),viewer=session.membership.role==='viewer';
 const [applied,setApplied]=useState(null);
 const membershipId=session.membership.membershipId;
 // Keep an uncertain payment available when navigating between screens.
 // A different session, membership or module grant starts with a new slot.
 const paymentAccess=navigation.find(item=>item.key==='payments');
 const paymentVersion=modules.find(item=>item.code==='payments')?.version;
 const gifts=modules.find(item=>item.code==='fundraising');
 const membershipModule=modules.find(item=>item.code==='membership');
 const gift=gifts?.state==='enabled'&&moduleAllows(gifts,'read');
 const dues=membershipModule?.state==='enabled'&&moduleAllows(membershipModule,'read');
 const paymentSources=useMemo(()=>({gift,dues}),[gift,dues]);
 const paymentRecovery=useMemo(()=>({current:null}),[
  client,session.identity.identityId,session.membership.tenantId,membershipId,
  session.membership.role,session.membership.version,session.membership.status,
  core?.version,paymentVersion,paymentAccess?.state,paymentAccess?.writable,gift,dues,gifts?.version,membershipModule?.version
 ]);
 const applySettings=useMemo(()=>settings=>setApplied({settings,client,membershipId}),[client,membershipId]);
 const config=applied&&applied.client===client&&applied.membershipId===membershipId&&!(core?.version>applied.settings.version)?applied.settings:core?.config;
 const brandingName=typeof config?.brandingName==='string'&&config.brandingName.trim();
 const labels=organizationLabels(memberships,membershipId,brandingName);
 const organizationName=labels[memberships.findIndex(item=>item.membershipId===membershipId)]||'Current workspace';
 const writable=navigation.find(item=>item.key===route)?.writable;
 const canImport=!synthetic&&!client.synthetic&&core?.state==='enabled'&&['owner','admin'].includes(session.membership.role)
  &&(!session.membership.status||session.membership.status==='active')&&navigation.some(item=>item.key==='people'&&item.writable);
 const importing=canImport&&importBatch!==null;
 function closeImport(){
  setImportBatch(null);
  setTimeout(()=>importButton.current?.focus(),0);
 }
 function openImportReview(batchId){
  if(!canImport)return;
  navigate('people',false);
  setImportBatch(batchId);
 }
 function clearSearch(){
  searchGeneration.current++;
  searchController.current?.abort();
  setQuery('');setSearchResults([]);setSearchState('idle');
 }
 function showRoute(next,focus=true){setLinked(null);setFocusName(null);clearSearch();setImportBatch(null);setRoute(next);setDrawer(false);setNotice('');setCreating(false);setCreation(null);if(focus&&typeof document!=='undefined'){
   // Let the mobile drawer release inert. A user may already have moved
   // into the search field or another control by the time it does.
   const origin=document.activeElement;
   setTimeout(()=>{
    if(document.activeElement===origin||document.activeElement===document.body)document.getElementById('production-main')?.focus();
   },0);
  }
 }
 // Set by Account security while unsaved recovery codes are on screen. The app shares it, so a pasted link asks too.
 const ownGuard=useRef(null),leaveGuard=sharedGuard??ownGuard;
 function guarded(move){
  if(!leaveGuard.current)return move();
  if(!navRef.current?.classList.contains('is-open'))return leaveGuard.current(move);
  // The page behind an open mobile drawer is inert, so close it and let focus reach the menu button before asking.
  closeDrawer();setTimeout(()=>leaveGuard.current?.(move),0);
 }
 function pushRoute(next,id){if(typeof window!=='undefined')window.history.pushState({},'',linkPath(window.location.href,next,id));}
 function navigate(next,focus=true){if(!navigation.some(item=>item.key===next)){setNotice(UNAVAILABLE);return;}const move=()=>{pushRoute(next);showRoute(next,focus);};next==='security'?move():guarded(move);}
 useEffect(()=>{
  if(typeof window==='undefined'||initialRoute)return;
  function restore(traversal=false){
   const link=readLink(window.location.href),target=linkTarget(link),next=target.view;
   // A link to a record gets the record screen. Any other refused link says why on Home: the module is off, or the
   // address is unknown or closed to this role.
   const refused=next===link.view||link.id?'':workspaceNavigation(ALL_ON,session.membership.role,synthetic).some(item=>item.key===link.view)?UNAVAILABLE:NOT_FOR_YOU;
   // A refused record keeps its address, so reload and Back show the same screen.
   if(target.linked?.status!=='unavailable'&&(next!==link.view||link.invalid||link.id&&!target.id))window.history.replaceState({},'',linkPath(window.location.href,next,target.id));
   const show=()=>{
    traversal?showRoute(next):setRoute(next);
    setLinked(target.linked);
    if(refused)setNotice(refused);
    if(target.unsupported)setNotice('A link cannot open a single record in this area yet. Find the record in the list.');
   };
   if(traversal&&leaveGuard.current&&next!=='security'){
    const address=window.location.pathname+window.location.search;
    pushRoute('security');guarded(()=>{window.history.pushState({},'',address);show();});
   }else show();
  }
  const onPopState=()=>restore(true);restore();window.addEventListener('popstate',onPopState);
  return()=>window.removeEventListener('popstate',onPopState);
 },[navigation,initialRoute]);
 const pendingDirectory=useRef(null);
 function selectParty(party){
  if(pendingDirectory.current)pendingDirectory.current.choice=party;
  setSelected(party);
 }
 // A person the user picked, as opposed to one the page selected for them: it gets its own history entry.
 function choosePerson(party){
  if(typeof window!=='undefined'&&!initialRoute&&party.partyId!==selected?.partyId)pushRoute('people',party.partyId);
  setCreation(current=>current?.partyId===party.partyId?current:null);setFocusName(null);
  setLinked(null);selectParty(party);
 }
 // The record loads through the same path as a shared link, so a merged or closed record is handled there.
 function openRecord(id){
  guarded(()=>{pushRoute('people',id);showRoute('people');setLinked({id,status:'loading'});});
 }
 async function loadParties(){
  // A retry or an import keeps the person already on screen; a first load has nobody to keep.
  const request={choice:selected};
  pendingDirectory.current=request;
  setPartyStatus('loading');
  // The first load runs right after an old link is refused, so it keeps that notice.
  setNotice(current=>current===UNAVAILABLE||current===NOT_FOR_YOU?current:'');
  try{
   const result=await client.request(`/crm/parties?limit=${PARTY_PAGE_SIZE}&offset=0`);
   if(pendingDirectory.current!==request)return;
   const page=result.parties||[],choice=request.choice;
   // Search and creation can finish while this older directory page is in flight.
   const match=choice&&page.find(item=>item.partyId===choice.partyId);
   setParties(choice&&!match?[choice,...page]:page);
   setServerPartyCount(page.length);
   setPartyHasMore(page.length===PARTY_PAGE_SIZE);
   setSelected(match||choice||page[0]||null);
   setPartyStatus('ready');
  }catch(error){
   if(pendingDirectory.current!==request)return;
   setPartyStatus('error');
   setNotice(error.message);
  }finally{
   if(pendingDirectory.current===request)pendingDirectory.current=null;
  }
 }
 async function loadMoreParties(){if(partyPaging||!partyHasMore)return;if(serverPartyCount>=PARTY_DIRECTORY_LIMIT){setPartyHasMore(false);setNotice(`The directory display is limited to ${PARTY_DIRECTORY_LIMIT} relationships. Use search to narrow the list.`);return;}setPartyPaging(true);setNotice('');try{const result=await client.request(`/crm/parties?limit=${PARTY_PAGE_SIZE}&offset=${serverPartyCount}`),page=result.parties||[];setParties(current=>{const known=new Set(current.map(item=>item.partyId));return [...current,...page.filter(item=>!known.has(item.partyId))];});setServerPartyCount(current=>current+page.length);setPartyHasMore(page.length===PARTY_PAGE_SIZE);}catch(error){setNotice(error.message);}finally{setPartyPaging(false);}}
 useEffect(()=>{if((route==='people'||route==='home')&&!initialParties&&partyStatus==='idle')loadParties();},[route,initialParties,partyStatus]);
 useEffect(()=>{const needle=query.trim();searchGeneration.current++;const generation=searchGeneration.current;searchController.current?.abort();if(needle.length<2){setSearchResults([]);setSearchState('idle');return;}const controller=new AbortController();searchController.current=controller;setSearchResults([]);setSearchState('loading');const timer=setTimeout(async()=>{try{const result=await client.request(`/crm/parties?search=${encodeURIComponent(needle)}&limit=8`,{signal:controller.signal});if(generation===searchGeneration.current){setSearchResults(result.parties||[]);setSearchState('ready');}}catch(error){if(error.name!=='AbortError'&&generation===searchGeneration.current){setSearchState('error');setNotice(error.message);}}},250);return()=>{clearTimeout(timer);controller.abort();};},[client,query]);
 useEffect(()=>{const media=typeof window!=='undefined'?window.matchMedia?.('(max-width: 700px)'):null;if(!media||initialMobile!==undefined)return;const change=()=>{setMobile(media.matches);if(!media.matches)setDrawer(false);};media.addEventListener?.('change',change);return()=>media.removeEventListener?.('change',change);},[initialMobile]);
 useEffect(()=>{if(!mobile||!drawer)return;const rail=navRef.current;const first=rail?.querySelector(FOCUSABLE);if(first)first.focus();else rail?.focus();},[mobile,drawer]);
 useEffect(()=>{
  if(linked?.status!=='loading')return;
  const {id}=linked;
  if(selected?.partyId===id){setFocusName(id);setLinked(null);return;}
  const controller=new AbortController();
  (async()=>{
   try{
    let {party}=await client.request(`/crm/parties/${id}`,{signal:controller.signal});
    // A merged record's link opens the record that survived it.
    let merged=null;
    if(party.status==='merged'){
     const survivor=(await client.request(`/crm/parties/${id}/sections`,{signal:controller.signal})).party;
     if(survivor?.merged){merged=party;party=(await client.request(`/crm/parties/${survivor.partyId}`,{signal:controller.signal})).party;}
    }
    if(controller.signal.aborted)return;
    if(merged)setCreation({partyId:party.partyId,message:`You opened ${merged.displayName} (merged). Showing the current record.`,focus:true});
    setParties(current=>current.some(item=>item.partyId===party.partyId)?current.map(item=>item.partyId===party.partyId?party:item):[party,...current]);
    setFocusName(party.partyId);selectParty(party);setLinked(null);
   }catch(error){
    if(!controller.signal.aborted)setLinked({id,status:[400,403,404].includes(error.status)?'unavailable':'error'});
   }
  })();
  return()=>controller.abort();
 },[client,linked]);
 useEffect(()=>{
  if(typeof window==='undefined'||initialRoute||route!=='people'||linked||creating||!selected)return;
  const link=readLink(window.location.href),id=selected.partyId.toLowerCase();
  if(link.view==='people'&&link.id!==id)window.history.replaceState({},'',linkPath(window.location.href,'people',id));
 },[route,selected,linked,creating,initialRoute]);
 // A person opened from an address, whose name should take focus once it has loaded.
 const [focusName,setFocusName]=useState(null);
 useEffect(()=>()=>clearTimeout(railTimer.current),[]);
 function closeDrawer(){setDrawer(false);setTimeout(()=>menuRef.current?.focus(),0);}
 function trapDrawerFocus(event){
  if(!mobile||!drawer||event.key!=='Tab')return;
  const rail=navRef.current,focusable=[...(rail?.querySelectorAll(FOCUSABLE)||[])].filter(element=>!element.closest('[inert]')&&element.getClientRects().length);
  if(!focusable.length)return;
  const first=focusable[0],last=focusable.at(-1),active=document.activeElement;
  if(event.shiftKey&&(active===first||active?.classList.contains('prod-focus-sentinel'))){event.preventDefault();last.focus();}
  else if(!event.shiftKey&&(active===last||active?.classList.contains('prod-focus-sentinel'))){event.preventDefault();first.focus();}
 }
 const {role,coreProfile,coreTitle}=session.membership;
 const title=typeof coreTitle==='string'?coreTitle.trim().normalize('NFC'):'';
 const managerLabel=title&&title.length<=60&&!/[\u0000-\u001f\u007f]/.test(title)?'Manager · '+title:'Manager';
 const roleLabel=viewer?'Viewer · read-only':role==='staff'?(coreProfile==='manager'?managerLabel:'Member'):role;
 const suspended=sales&&['suspended','retiring'].includes(sales.state);
 // The record already on screen needs no loading state, which would discard anything typed into it.
 const pendingLink=linked&&!(linked.status==='loading'&&selected?.partyId===linked.id)?linked.status:null;
 const recordsUnavailable=<section className="prod-state prod-error"><h2>Records unavailable</h2><button onClick={loadParties}>Try again</button></section>;
 const groups=groupNavigation(labelled),currentItem=labelled.find(item=>item.key===route),currentGroup=groups.find(group=>group.items.some(item=>item.key===route));
 const compactRail=railCollapsed&&!mobile;
 return <div className={['production-shell',compactRail&&'prod-nav-collapsed',railMoving&&'prod-rail-animating'].filter(Boolean).join(' ')}><a className="prod-skip" href="#production-main">Skip to workspace</a>{mobile&&drawer?<button className="prod-scrim" aria-label="Close navigation" onClick={closeDrawer}/>:null}
 <NavigationRail brandingName={brandingName} organizationName={organizationName} synthetic={synthetic} groups={groups} route={route} navigate={navigate}
  onSignOut={()=>guarded(()=>onSignOut?.())} identity={session.identity} roleLabel={roleLabel} mobile={mobile} drawer={drawer} navRef={navRef} closeDrawer={closeDrawer} onDrawerKeyDown={trapDrawerFocus} collapsed={compactRail} onToggleRail={toggleRail}/>
 <div className="prod-main-shell" aria-hidden={mobile&&drawer||undefined} inert={mobile&&drawer} onKeyDown={trapDrawerFocus}>
  <div className="prod-sticky-head"><WorkspaceTopbar drawer={drawer} menuRef={menuRef} closeDrawer={closeDrawer} setDrawer={setDrawer} query={query} setQuery={setQuery}
   searchState={searchState} searchResults={searchResults} clearSearch={clearSearch} selectParty={selectParty} navigate={navigate}
   labels={labels} memberships={memberships} membershipId={membershipId} onSwitchTenant={id=>guarded(()=>onSwitchTenant?.(id))} synthetic={synthetic} onReset={onReset}
   routeLabel={currentItem?.label||'Workspace'} groupLabel={currentGroup?.label}/>{banner}</div>
  <main id="production-main" tabIndex={-1} className="production-main"><p role="status" aria-atomic="true" className={creation?'prod-notice':'sr-only'}>{creation?.message||''}</p>{notice?<div className="prod-notice" role="alert">{notice}<button onClick={()=>setNotice('')}>Dismiss</button></div>:null}{suspended&&route==='sales'?<div className="prod-readonly-banner" role="status"><strong>Sales is read-only.</strong> You can still view and export your Sales records.</div>:null}{synthetic?null:<FunctionNotice key={'limits-'+membershipId} client={client} route={route}/>}{pendingLink?null:<ScreenGuide key={membershipId} route={route} navigation={labelled} role={session.membership.role} canImport={canImport} navigate={navigate}/>}<div className="prod-route" key={`page-${route}`}><ScreenSuspense fallback={<Loading/>}>{pendingLink==='unavailable'?<RecordUnavailable onHome={()=>navigate('home')}/>:pendingLink==='error'?<section className="prod-state prod-error"><p role="alert">Could not load this record.</p><button type="button" onClick={()=>setLinked({id:linked.id,status:'loading'})}>Try again</button></section>:pendingLink?<Loading/>:route==='home'?<section className="operating-brief">
 <header className="prod-page-head">
  <div><h1>Welcome{session.identity.displayName?`, ${session.identity.displayName}`:''}</h1>
   <p>{todayLine(config)}{viewer?' · Read-only access':''}</p>
  </div>
  {navigation.some(item=>item.key==='people'&&item.writable)?<div className="brief-actions">
   {canImport?<button className="prod-secondary" onClick={()=>{navigate('people');setImportBatch('');}}>Import CSV</button>:null}
   <button className="brief-primary" onClick={()=>{navigate('people');setCreating(true);}}><WorkspaceIcon name="add"/>Add relationship</button>
  </div>:null}
 </header>
 <InstallHint/>
 <OperatingBrief key={membershipId} client={client} navigation={labelled} role={session.membership.role} timeZone={config?.displayTimezone} locale={config?.locale}
  parties={parties} partyStatus={partyStatus} onRetryParties={loadParties} canImport={canImport} navigate={navigate} openRecord={openRecord}
  onAddRelationship={()=>{navigate('people');setCreating(true);}} onImport={()=>openImportReview('')}/>
</section>:route==='people'?<section className="party-workspace"><header className="prod-page-head"><div><h1>{terms.person.plural} &amp; {lower(terms.organization.plural)}</h1></div>{!importing&&!creating&&writable?<div className="constituent-directory-actions">
  {canImport?<button type="button" className="prod-secondary" ref={importButton} onClick={()=>{setCreation(null);setImportBatch('');}}>Import CSV</button>:null}
  <button onClick={()=>{setCreation(null);setCreating(true);}}>Add relationship</button></div>:null}</header>
 {importing?<ConstituentImport key={membershipId} client={client} permitted={canImport} timeZone={config?.displayTimezone} locale={config?.locale} initialReversalBatchId={importBatch} onClose={closeImport} onApplied={loadParties}/>:creating?<RelationshipCreate client={client} writable={writable} onCancel={()=>setCreating(false)} onCreated={created=>{setParties(current=>[created,...current.filter(row=>row.partyId!==created.partyId)]);choosePerson(created);setCreation({partyId:created.partyId,message:`Relationship created: ${created.displayName}.`,focus:true});setCreating(false);}}/>:partyStatus==='loading'&&!selected?<Loading/>:partyStatus==='error'&&!selected?recordsUnavailable:!parties.length&&!selected?<section className="prod-empty"><h2>No relationships yet</h2><p>Create the first {lower(terms.person.singular)} or {lower(terms.organization.singular)} when you have confirmed details.</p></section>:<div className="party-layout"><div className="party-list">{partyStatus==='loading'?<Loading/>:partyStatus==='error'?recordsUnavailable:null}{parties.map(party=><button key={party.partyId} className={selected?.partyId===party.partyId?'active':''} onClick={()=>choosePerson(party)}><PartyRowLabel party={party} kind={partyKindLabel(party,terms)}/></button>)}{partyHasMore?<button type="button" disabled={partyPaging} onClick={loadMoreParties}>{partyPaging?'Loading…':'Load more relationships'}</button>:null}</div>{selected?<div className="constituent-directory-detail">
 {canImport&&selected.status==='active'&&!selected.importRetiredAt?<CopyRecordId key={selected.partyId} recordId={selected.partyId}/>:null}
 <RelationshipWorkspace key={selected.partyId} timeZone={config?.displayTimezone} administrator={['owner','admin'].includes(session.membership.role)} mayText={['owner','admin','staff'].includes(session.membership.role)} client={client} party={selected} fundraising={navigation.some(item=>item.key==='fundraising')?{readable:true}:null} writable={Boolean(writable)} signedInIdentityId={session.identity.identityId} locale={config?.locale} focusAfterCreate={focusName===selected.partyId||creation?.partyId===selected.partyId&&creation.focus} onCreationFocused={()=>{setFocusName(null);setCreation(current=>current?{...current,focus:false}:null);}} onOpenParty={(partyId,target)=>{if(target?.partyId!==partyId)return;choosePerson(target);setFocusName(partyId);setParties(current=>current.some(item=>item.partyId===partyId)?current.map(item=>item.partyId===partyId?target:item):[target,...current]);}} onSaved={updated=>{setSelected(current=>current?.partyId===updated.partyId?updated:current);setParties(current=>current.map(item=>item.partyId===updated.partyId?updated:item));}}/>{!synthetic&&selected.status==='active'?<ScreenSuspense fallback={null}><AiPersonAssist key={'ai-'+selected.partyId} client={client} partyId={selected.partyId} name={selected.displayName}/></ScreenSuspense>:null}</div>:null}</div>}</section>:route==='sales'&&sales?<>{!synthetic?<SalesCatalog client={client} readOnly={!writable}/>:null}{!synthetic&&['owner','admin'].includes(session.membership.role)?<SalesTargets key={membershipId} client={client} readOnly={!writable}/>:null}<PipelineBoard client={client} readOnly={!writable} canConfigure={['owner','admin'].includes(session.membership.role)} gifts={sales.gifts} timeZone={config?.displayTimezone} locale={config?.locale}/></>:route==='work'?<><WorkTasks client={client} timeZone={config?.displayTimezone} locale={config?.locale} openRecord={openRecord}/>{selected?<RecordTimeline client={client} subjectId={selected.partyId} name={selected.displayName} timeZone={config?.displayTimezone} locale={config?.locale}/>:<section className="prod-empty"><p>To see the history of one person or organization, open them first.</p><button onClick={()=>navigate('people')}>Open relationships</button></section>}</>:route==='accept-invitation'?<InvitationAcceptance key={membershipId} client={client} signedIn={true} email={session.identity.normalizedEmail} code={invitationCode} onAccepted={onInvitationAccepted}/>:route==='directory'&&navigation.some(item=>item.key==='directory')?<DirectoryWorkspace key={membershipId} membership={session.membership} client={client} role={session.membership.role} writable={Boolean(writable)} openRecord={openRecord} timeZone={config?.displayTimezone} locale={config?.locale}/>:route==='settings'&&navigation.some(item=>item.key==='settings')?<>
 <WorkspaceSettings key={membershipId} client={client} writable={Boolean(writable)} onApplied={applySettings}/>
 {!synthetic?<WorkspaceModules key={'modules-'+membershipId} client={client} onChanged={onModulesChanged}/>:null}
 {!synthetic&&['owner','admin'].includes(session.membership.role)?<AutomationSettings key={'automation-'+membershipId} client={client} canWrite={Boolean(writable)}/>:null}
 {!synthetic&&['owner','admin'].includes(session.membership.role)?<TextingSettings key={'texting-'+membershipId} client={client} canWrite={Boolean(writable)}/>:null}
 {session.membership.role==='owner'?<WorkspaceInvitations key={'invitations-'+membershipId} client={client} role={session.membership.role} timeZone={config?.displayTimezone} locale={config?.locale}/>:null}
 {session.membership.role==='owner'?<WorkspaceAccess key={'access-'+membershipId} client={client} role={session.membership.role} identityId={session.identity.identityId}/>:null}
 {session.membership.role==='owner'?<WorkspaceTeams key={'teams-'+membershipId} client={client} role={session.membership.role}/>:null}
 {!synthetic&&session.membership.role==='owner'?<SingleSignOn key={'sso-'+membershipId} client={client}/>:null}
 {session.membership.role==='owner'?<WorkspaceConnection key={'connection-'+membershipId} client={client} role={session.membership.role} timeZone={config?.displayTimezone} locale={config?.locale}/>:null}
{!synthetic&&['owner','admin'].includes(session.membership.role)?<DeveloperAccess key={'developer-'+membershipId} client={client} role={session.membership.role} timeZone={config?.displayTimezone} locale={config?.locale}/>:null}
</>:route==='ai-help'&&navigation.some(item=>item.key==='ai-help')?<AiHelpWorkspace key={membershipId} client={client}/>:route==='security'&&navigation.some(item=>item.key==='security')?<AccountSecurity key={session.membership.membershipId} client={client} timeZone={config?.displayTimezone||'UTC'} locale={config?.locale} workspaceName={organizationName} onProfileSaved={onProfileSaved} onRecoverySaved={onRecoverySaved} leaveGuard={leaveGuard}/>:route==='audit'&&navigation.some(item=>item.key==='audit')?<AuditWorkspace key={session.membership.membershipId} client={client} timeZone={config?.displayTimezone} locale={config?.locale}/>:route==='reports'?<ReportsWorkspace key={membershipId} synthetic={synthetic} onOpenImport={canImport?openImportReview:undefined} membership={session.membership} client={client} modules={modules} role={session.membership.role} locale={config?.locale||'en-US'} displayTimezone={config?.displayTimezone||'UTC'} defaultCurrency={config?.defaultCurrency||'USD'}/>:renderWorkspaceRoute({route,navigation,modules,session,client,membershipId,config,writable,synthetic,paymentRecovery,paymentSources})}</ScreenSuspense></div></main></div></div>;
}
