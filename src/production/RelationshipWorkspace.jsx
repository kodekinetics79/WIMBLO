import {localToIso, timeField, validInstant, zoneOf} from './taskDateTime.js';
import TaskDetailsEditor from './TaskDetailsEditor.jsx';
import RelationshipLinks from './RelationshipLinks.jsx';
import RelationshipMerge from './RelationshipMerge.jsx';
import ContactControls from './ContactControls.jsx';
import RelationshipDetails from './RelationshipDetails.jsx';
import {survivorLink} from './recordLink.js';
import RelationshipProfile from './RelationshipProfile.jsx';
import ContactPermissions from './ContactPermissions.jsx';
import RelationshipDocuments from './RelationshipDocuments.jsx';
import React,{useEffect,useRef,useState} from 'react';
import DonorGivingPanel from './DonorGivingPanel.jsx';
import Household from './Household.jsx';
import PersonSections from './PersonSection.jsx';
import TextingPanel from './TextingPanel.jsx';
import PartyAvatar from './PartyAvatar.jsx';
import PartyKind from './PartyKind.jsx';
import './RecordWorkspace.css';

const emptyWork={activitySummary:'',taskTitle:'',taskOwner:'',taskDetails:'',taskDueAt:'',taskReminderAt:'',noteTitle:'',noteBody:'',ownerId:''};
const emptyContact={type:'email',value:'',isPrimary:false};
const taskStatus={open:'Open',in_progress:'In progress',completed:'Completed',cancelled:'Cancelled'};

export default function RelationshipWorkspace({mayText,client,party,writable:permissionToWrite=false,administrator=false,initialRecord=null,initialContacts=null,initialSubject=null,initialMembers=null,initialTasks=null,initialNotes=null,signedInIdentityId=null,fundraising=null,timeZone,onSaved,onOpenParty,focusAfterCreate=false,onCreationFocused,locale}){
 const seeded=Boolean(initialRecord&&initialContacts!==null&&initialSubject&&initialMembers!==null),chooseMember=list=>list.some(item=>item.identityId===signedInIdentityId)?signedInIdentityId:list[0]?.identityId||'',initialAssignments={...emptyWork,taskOwner:chooseMember(initialMembers||[]),ownerId:initialSubject?.ownerIdentityId||chooseMember(initialMembers||[])};
 const [record,setRecord]=useState(initialRecord||party),[contacts,setContacts]=useState(initialContacts||[]),[subject,setSubject]=useState(initialSubject),[members,setMembers]=useState(initialMembers||[]),[taskOptions,setTaskOptions]=useState(initialTasks||[]),[noteOptions,setNoteOptions]=useState(initialNotes||[]),[taskCursor,setTaskCursor]=useState(null),[noteCursor,setNoteCursor]=useState(null),[status,setStatus]=useState(seeded?'ready':'loading'),[saving,setSaving]=useState(''),[error,setError]=useState(''),[conflict,setConflict]=useState(false),[edit,setEdit]=useState({displayName:(initialRecord||party).displayName,status:(initialRecord||party).status||'active'}),[contact,setContact]=useState(emptyContact),[work,setWork]=useState(initialAssignments),[task,setTask]=useState(null),[note,setNote]=useState(null),[saved,setSaved]=useState(''),[survivor,setSurvivor]=useState(null);
 const retired=Boolean(party.importRetiredAt||record.importRetiredAt);
 const writable=permissionToWrite&&!retired&&party.status!=='merged'&&record.status!=='merged';
 const [taskCreation,setTaskCreation]=useState({busy:'',attempt:null,retryAllowed:false,error:''});
 const taskCreationRef=useRef(taskCreation),taskScope=useRef({active:true,client,partyId:party.partyId,controller:null}),taskDraftScope=useRef({client,partyId:party.partyId}),taskLive=useRef(null);
 taskLive.current={client,partyId:party.partyId,writable,members,status,saving,work};
 const taskZone=zoneOf(timeZone);
 const taskMembers=members.filter(member=>!member.status||member.status==='active');
 const taskCreationUpdate=changes=>{taskCreationRef.current={...taskCreationRef.current,...changes};setTaskCreation(taskCreationRef.current);};
 const taskCreationCurrent=token=>token.active&&taskScope.current===token&&taskLive.current.client===client&&taskLive.current.partyId===party.partyId;
 const taskCreationWritable=()=>taskCreationCurrent(taskScope.current)&&taskLive.current.writable&&taskLive.current.status==='ready'&&!taskLive.current.saving&&!taskCreationRef.current.busy;
 useEffect(()=>{
  const token={active:true,client,partyId:party.partyId,controller:null};taskScope.current=token;
  taskCreationUpdate({busy:'',attempt:null,retryAllowed:false,error:''});
  return()=>{token.active=false;token.controller?.abort();};
 },[client,party.partyId]);
 const headingRef=useRef(null);
 // Each action's form is shown only after its button is pressed. Drafts live in state, so closing a section of the page never drops them.
 const [open,setOpen]=useState({}),focusTarget=useRef(null);
 const openForm=key=>{setOpen(current=>({...current,[key]:true}));focusTarget.current=`#relationship-actions form[data-form="${key}"] :is(input:not([type=checkbox]),select,textarea):not(:disabled)`;};
 const closeForm=key=>{setOpen(current=>({...current,[key]:false}));focusTarget.current=`#relationship-actions [data-action="${key}"]`;};
 useEffect(()=>{
  const selector=focusTarget.current,found=selector&&globalThis.document?.querySelector?.(selector);
  if(!found||found.matches?.(':disabled'))return;
  focusTarget.current=null;
  // A save that finishes late must not pull the user out of another form.
  if(selector.includes('data-action')&&document.activeElement?.closest?.('.relationship-workflows form'))return;
  found.focus();
 });
 const generation=useRef(0),activeParty=useRef(party.partyId);activeParty.current=party.partyId;
 const current=(token,partyId)=>generation.current===token&&activeParty.current===partyId;
 async function load(signal,token=generation.current,partyId=party.partyId){if(current(token,partyId)){setStatus('loading');setError('');}const selectedTaskId=task?.taskId||null,selectedNoteId=note?.noteId||null;try{const [detail,points,currentSubject,catalog,savedTasks,savedNotes,loadedTask,loadedNote]=await Promise.all([client.request(`/crm/parties/${partyId}`,{signal}),client.request(`/crm/parties/${partyId}/contacts?limit=100`,{signal}),client.request(`/crm/subjects/${partyId}`,{signal}),client.request('/crm/members',{signal}),client.request(`/crm/subjects/${partyId}/tasks?limit=50`,{signal}),client.request(`/crm/subjects/${partyId}/notes?limit=50`,{signal}),selectedTaskId?client.request(`/crm/tasks/${selectedTaskId}`,{signal}):Promise.resolve(null),selectedNoteId?client.request(`/crm/notes/${selectedNoteId}`,{signal}):Promise.resolve(null)]);if(!current(token,partyId))return;const available=catalog.members||[],loadedSubject=currentSubject.subject,currentTask=loadedTask?.task||null,currentNote=loadedNote?.note||null,mergeCurrent=(list,item,key)=>item?(list.some(value=>value[key]===item[key])?list.map(value=>value[key]===item[key]?item:value):[item,...list]):list;setRecord(detail.party);setEdit({displayName:detail.party.displayName,status:detail.party.status});setContacts(points.contacts||[]);setSubject(loadedSubject);setMembers(available);setTaskOptions(mergeCurrent(savedTasks.tasks||[],currentTask,'taskId'));setNoteOptions(mergeCurrent(savedNotes.notes||[],currentNote,'noteId'));setTaskCursor(savedTasks.nextCursor||null);setNoteCursor(savedNotes.nextCursor||null);if(currentTask)setTask(currentTask);if(currentNote)setNote(currentNote);setWork(assignments=>{const availableIds=new Set(available.map(item=>item.identityId)),fallback=availableIds.has(signedInIdentityId)?signedInIdentityId:available[0]?.identityId||'',preferredTaskOwner=assignments.taskOwner;return {...assignments,taskOwner:preferredTaskOwner||fallback,ownerId:availableIds.has(assignments.ownerId)?assignments.ownerId:loadedSubject.ownerIdentityId||fallback};});setConflict(false);setStatus('ready');}catch(e){if(e.name!=='AbortError'&&current(token,partyId)){setError(e.message);setStatus('error');}}}
 useEffect(()=>{const keepTaskDraft=taskDraftScope.current.client===client&&taskDraftScope.current.partyId===party.partyId;taskDraftScope.current={client,partyId:party.partyId};const token=++generation.current,partyId=party.partyId;setSurvivor(null);setRecord(initialRecord||party);setEdit({displayName:(initialRecord||party).displayName,status:(initialRecord||party).status||'active'});setContacts(initialContacts||[]);setSubject(initialSubject);setMembers(initialMembers||[]);setTaskOptions(initialTasks||[]);setNoteOptions(initialNotes||[]);setTaskCursor(null);setNoteCursor(null);setStatus(seeded?'ready':'loading');setSaving('');setError('');setConflict(false);setContact(emptyContact);if(!keepTaskDraft)setOpen({});setWork(current=>({...initialAssignments,...(keepTaskDraft?{taskTitle:current.taskTitle,taskOwner:current.taskOwner,taskDetails:current.taskDetails,taskDueAt:current.taskDueAt,taskReminderAt:current.taskReminderAt}:{})}));setTask(null);setNote(null);setSaved('');if(seeded)return()=>{if(generation.current===token)generation.current++;};const controller=new AbortController();load(controller.signal,token,partyId);return()=>{controller.abort();if(generation.current===token)generation.current++;};},[client,party.partyId,initialRecord,initialContacts,initialSubject,initialMembers,initialTasks,initialNotes,signedInIdentityId,seeded]);
 useEffect(()=>{
  if(status!=='ready'||!focusAfterCreate||!headingRef.current)return;
  // Nowhere in particular, or the page's own landing spot: anywhere else, the user has moved on.
  const active=globalThis.document?.activeElement;
  if(!active||active===document.body||active.id==='production-main')headingRef.current.focus();
  onCreationFocused?.();
 },[status,focusAfterCreate,onCreationFocused]);
 const mutate=async(path,body,onSuccess,method='POST')=>{const token=generation.current,partyId=party.partyId;if(!current(token,partyId)||(method!=='GET'&&!taskLive.current.writable))return null;setError('');if(method!=='GET')setSurvivor(null);setSaved('');setSaving(path);try{const result=await client.request(path,method==='GET'?{}:{method,body});if(!current(token,partyId))return null;setConflict(false);onSuccess?.(result);return result;}catch(e){if(!current(token,partyId))return null;if(e.code==='PARTY_MERGED'){setSurvivor(e.survivorPartyId);setConflict(false);setError(e.message);}else if(e.status===409){setConflict(true);setError('This record changed elsewhere. Your input is preserved. Reload and review before trying again.');}else setError(e.message);return null;}finally{if(current(token,partyId))setSaving('');}};
 async function loadMoreTasks(){if(!taskCursor)return;await mutate(`/crm/subjects/${party.partyId}/tasks?limit=50&cursor=${encodeURIComponent(taskCursor)}`,null,result=>{setTaskOptions(current=>{const known=new Set(current.map(item=>item.taskId));return [...current,...(result.tasks||[]).filter(item=>!known.has(item.taskId))];});setTaskCursor(result.nextCursor||null);},'GET');}
 async function loadMoreNotes(){if(!noteCursor)return;await mutate(`/crm/subjects/${party.partyId}/notes?limit=50&cursor=${encodeURIComponent(noteCursor)}`,null,result=>{setNoteOptions(current=>{const known=new Set(current.map(item=>item.noteId));return [...current,...(result.notes||[]).filter(item=>!known.has(item.noteId))];});setNoteCursor(result.nextCursor||null);},'GET');}
 async function updateParty(event){event.preventDefault();const token=generation.current,partyId=party.partyId;if(!current(token,partyId)||!taskLive.current.writable)return;setError('');setSurvivor(null);setSaved('');setSaving('party');const result=await client.request(`/crm/parties/${partyId}`,{method:'PATCH',body:{displayName:edit.displayName,status:edit.status,expectedVersion:record.version}}).then(value=>{if(current(token,partyId))setConflict(false);return value;}).catch(e=>{if(!current(token,partyId))return null;if(e.code==='PARTY_MERGED'){setSurvivor(e.survivorPartyId);setConflict(false);setError(e.message);}else if(e.status===409){setConflict(true);setError('This record changed elsewhere. Your input is preserved. Reload and review before trying again.');}else setError(e.message);return null;}).finally(()=>{if(current(token,partyId))setSaving('');});if(result&&current(token,partyId)){setRecord(previous=>({...previous,...result.party}));setEdit({displayName:result.party.displayName,status:result.party.status});closeForm('edit');setSaved('Relationship updated.');onSaved?.(result.party);}}
 async function addContact(event){event.preventDefault();const token=generation.current,partyId=party.partyId;const added=await mutate(`/crm/parties/${partyId}/contacts`,contact,result=>{setContacts(current=>[...current,result.contact]);setContact(emptyContact);closeForm('contact');setSaved('Contact added.');});
  // Adding a main contact changes the old one too, so the list is read again. If that fails, the appended row stays.
  if(!added||!current(token,partyId))return;const result=await client.request(`/crm/parties/${partyId}/contacts?limit=100`).catch(()=>null);if(result?.contacts&&current(token,partyId))setContacts(result.contacts);}
 async function createActivity(event){event.preventDefault();await mutate(`/crm/subjects/${party.partyId}/activities`,{activityType:'other',summary:work.activitySummary},()=>{setWork(current=>({...current,activitySummary:''}));closeForm('activity');setSaved('Activity recorded.');});}
 function taskDraftChange(event){
  if(!taskCreationWritable()||taskCreationRef.current.attempt)return;
  const {name,value}=event.target;
  if(!['taskTitle','taskOwner','taskDetails','taskDueAt','taskReminderAt'].includes(name))return;
  setWork(current=>({...current,[name]:value}));taskCreationUpdate({error:''});setSaved('');
 }
 function confirmTaskCreation(result,body){
  const row=result?.task,sameInstant=(value,expected)=>validInstant(value)&&(value===null?expected===null:new Date(value).toISOString()===expected);
  if(!row||row.taskId!==body.taskId||row.subjectId!==party.partyId||!Number.isSafeInteger(row.version)||row.version<1
   ||!['open','in_progress','completed','cancelled'].includes(row.status)||row.title!==body.title||row.details!==body.details
   ||row.ownerIdentityId!==body.ownerIdentityId||!sameInstant(row.dueAt,body.dueAt)||!sameInstant(row.reminderAt,body.reminderAt))throw new Error('The saved task could not be matched to this request. Check saved tasks before creating another.');
  if(!taskLive.current.writable)throw new Error('Your access changed. Check task creation when your access permits it.');
  setTask(row);setTaskOptions(current=>[row,...current.filter(item=>item.taskId!==row.taskId)]);
  setWork(current=>({...current,taskTitle:'',taskDetails:'',taskDueAt:'',taskReminderAt:''}));
  taskCreationUpdate({attempt:null,retryAllowed:false,error:''});closeForm('task');setSaved('Task created.');
 }
 async function sendTaskCreation(body,retry=false){
  const token=taskScope.current,controller=new AbortController();token.controller=controller;
  taskCreationUpdate({busy:'create',attempt:body,retryAllowed:false,error:''});setSaved('');
  try{
   const result=await client.request(`/crm/subjects/${encodeURIComponent(party.partyId)}/tasks`,{method:'POST',body,signal:controller.signal});
   if(taskCreationCurrent(token))confirmTaskCreation(result,body);
  }catch(error){if(taskCreationCurrent(token)){
   const refused=!retry&&[400,401,403,404,422,440].includes(error.status);
   taskCreationUpdate({attempt:refused?null:body,error:refused?(error.message||'Task creation was refused. Your draft is preserved.'):`We could not confirm task creation. Your draft is preserved. Check this task before retrying. ${error.message||''}`});
  }}finally{if(taskCreationCurrent(token)){token.controller=null;taskCreationUpdate({busy:''});}}
 }
 async function createTask(event){
  event.preventDefault();if(!taskCreationWritable()||taskCreationRef.current.attempt)return;
  const draft=taskLive.current.work;taskCreationUpdate({error:''});setSaved('');
  let body;
  try{
   if(!draft.taskTitle.trim()||draft.taskTitle.trim().length>300)throw new Error('Enter a task title of 1 to 300 characters.');
   if(draft.taskDetails.trim().length>4000)throw new Error('Task details must be at most 4000 characters.');
   if(!taskLive.current.members.some(member=>member.identityId===draft.taskOwner&&(!member.status||member.status==='active')))throw new Error('Choose a current member as the task owner.');
   body=Object.freeze({taskId:crypto.randomUUID(),title:draft.taskTitle.trim(),details:draft.taskDetails.trim()||null,ownerIdentityId:draft.taskOwner,
    dueAt:localToIso(draft.taskDueAt,null,'Due date',taskZone),reminderAt:localToIso(draft.taskReminderAt,null,'Reminder',taskZone)});
  }catch(error){taskCreationUpdate({error:error.message});return;}
  await sendTaskCreation(body);
 }
 async function checkTaskCreation(){
  const body=taskCreationRef.current.attempt;if(!body||!taskCreationWritable())return;
  const token=taskScope.current,controller=new AbortController();token.controller=controller;
  taskCreationUpdate({busy:'check',retryAllowed:false,error:''});
  try{
   const result=await client.request(`/crm/tasks/${encodeURIComponent(body.taskId)}`,{signal:controller.signal});
   if(taskCreationCurrent(token))confirmTaskCreation(result,body);
  }catch(error){if(taskCreationCurrent(token))taskCreationUpdate({retryAllowed:error.status===404,error:error.status===404
   ?'This task was not found yet. The original request may still be processing. Check again or explicitly retry the same task.'
   :(error.message||'Task creation could not be checked. Your draft is preserved.')});
  }finally{if(taskCreationCurrent(token)){token.controller=null;taskCreationUpdate({busy:''});}}
 }
 async function retryTaskCreation(){
  const {attempt,retryAllowed}=taskCreationRef.current;if(!taskCreationWritable()||!attempt||!retryAllowed)return;
  if(!taskLive.current.members.some(member=>member.identityId===attempt.ownerIdentityId&&(!member.status||member.status==='active'))){taskCreationUpdate({retryAllowed:false,error:'The task owner is no longer a current member. Check the original creation before making another task.'});return;}
  // The server inserts a unique taskId; it does not replay successful responses.
  // Reuse the frozen ID/body only after explicit GET/review, never automatic retry.
  await sendTaskCreation(attempt,true);
 }

 async function openTask(taskId){if(!taskId){setTask(null);return;}const result=await mutate(`/crm/tasks/${taskId}`,null,null,'GET');if(result)setTask(result.task);}
 async function updateTask(next){if(!task)return;await mutate(`/crm/tasks/${task.taskId}`,{status:next,expectedVersion:task.version},result=>{setTask(result.task);setTaskOptions(current=>current.map(item=>item.taskId===result.task.taskId?result.task:item));setSaved('Task updated.');},'PATCH');}
 async function createNote(event){event.preventDefault();await mutate(`/crm/subjects/${party.partyId}/notes`,{title:work.noteTitle,body:work.noteBody},result=>{const loaded={...result.note,body:work.noteBody};setNote(loaded);setNoteOptions(current=>[result.note,...current.filter(item=>item.noteId!==result.note.noteId)]);closeForm('note');setSaved('Note saved.');});}
 async function openNote(noteId){if(!noteId){setNote(null);setWork(current=>({...current,noteTitle:'',noteBody:''}));return;}const result=await mutate(`/crm/notes/${noteId}`,null,null,'GET');if(result){setNote(result.note);setWork(current=>({...current,noteTitle:result.note.title,noteBody:result.note.body}));}}
 async function reviseNote(){if(!note)return;await mutate(`/crm/notes/${note.noteId}/revisions`,{body:work.noteBody,expectedVersion:note.version},result=>{const loaded={...result.note,body:work.noteBody};setNote(loaded);setNoteOptions(current=>current.map(item=>item.noteId===result.note.noteId?result.note:item));closeForm('note');setSaved('Note changes saved.');});}
 async function changeOwner(event){event.preventDefault();if(!subject)return;await mutate(`/crm/subjects/${party.partyId}/owner`,{newOwnerIdentityId:work.ownerId||null,expectedVersion:subject.version},result=>{setSubject(result.subject);closeForm('owner');setSaved('Owner changed.');},'PATCH');}
 const ownerName=members.find(member=>member.identityId===subject?.ownerIdentityId)?.displayName||'';
 const jumpToActions=()=>{const actions=globalThis.document?.getElementById('relationship-actions');actions?.scrollIntoView?.({block:'start'});actions?.querySelector('[data-action="task"]')?.focus();};
 // Cancel puts the fields back to what is saved.
 const cancelForm=key=>{
  if(key==='edit')setEdit({displayName:record.displayName,status:record.status||'active'});
  if(key==='contact')setContact(emptyContact);
  if(key==='activity')setWork(current=>({...current,activitySummary:''}));
  if(key==='task'){setWork(current=>({...current,taskTitle:'',taskOwner:chooseMember(members),taskDetails:'',taskDueAt:'',taskReminderAt:''}));taskCreationUpdate({error:''});}
  if(key==='note')setWork(current=>({...current,noteTitle:note?.title||'',noteBody:note?.body||''}));
  if(key==='owner')setWork(current=>({...current,ownerId:subject?.ownerIdentityId||chooseMember(members)}));
  closeForm(key);
 };
 const cancelButton=key=><button type="button" className="record-cancel" onClick={()=>cancelForm(key)}>Cancel</button>;
 const workChange=event=>setWork(current=>({...current,[event.target.name]:event.target.value}));
 // Sections whose module is paused: their figures are not shown. Null until the list of sections has arrived.
 const [paused,setPaused]=useState(null);
 // One reload of the section lists per successful save; `saved` itself changes twice (cleared, then set).
 const revision=useRef({message:'',count:0});
 if(saved!==revision.current.message)revision.current={message:saved,count:revision.current.count+(saved?1:0)};
 if(status==='loading')return <section className="prod-state" role="status">Opening relationship details…</section>;
 if(status==='error')return <section className="prod-state prod-error"><p role="alert">{error}</p><button onClick={()=>load()}>Try again</button></section>;
 const taskShown=open.task||Boolean(taskCreation.attempt||taskCreation.busy);
 const actions=[['edit','Edit relationship'],['contact','Add contact'],['activity','Record activity'],['task','Create task'],['note',note?'Revise note':'Write note'],['owner','Change owner']];
 const taskDue=timeField('new-task-due-note',work.taskDueAt,taskZone),taskReminder=timeField('new-task-reminder-note',work.taskReminderAt,taskZone);
 return <article className="relationship-workspace records-record"><header className="record-head"><PartyAvatar party={record} size="large"/><div className="record-head-main"><h2 ref={headingRef} tabIndex={-1}>{record.displayName}</h2><p className="record-meta"><PartyKind partyType={record.partyType}/><span>{record.status==='inactive'?'Inactive':record.status==='merged'?'Merged':'Active'}</span>{ownerName?<span>Owner {ownerName}</span>:null}</p></div>{writable?<button type="button" className="record-jump" onClick={jumpToActions}>Add a task or note</button>:null}</header>{retired?<p className="record-note">Import reversed. This record is retained for its history.</p>:null}{writable?null:<p className="record-note">This relationship is read-only.</p>}{saving?<p role="status" className="record-status">Saving your changes…</p>:null}{error?<p role="alert" className="prod-inline-error">{error}</p>:null}{survivor?survivorLink(survivor):null}{conflict?<button className="prod-secondary" onClick={()=>load()}>Reload current record</button>:null}{saved?<p role="status" className="record-status">{saved}</p>:null}{client.synthetic!==true&&record.partyId===party.partyId?<RelationshipDetails key={'details-'+party.partyId} client={client} party={record} writable={writable} onSaved={next=>{setRecord(next);setEdit({displayName:next.displayName,status:next.status});onSaved?.(next);}}/>:null}{fundraising?.readable&&(client.synthetic===true||paused&&!paused.includes('giving'))?<DonorGivingPanel client={client} partyId={party.partyId}/>:null}<section className="record-section record-contacts" aria-labelledby="record-contacts-title"><h3 id="record-contacts-title">Contacts</h3>{contacts.length?<ul aria-label="Saved contacts">{contacts.map(item=><li key={item.contactId}><span>{item.displayValue||item.value}</span>{client.synthetic!==true&&item.isPrimary?' · Main':''}{item.importRetiredAt?' · Retired contact':client.synthetic!==true&&item.status==='retired'?' · Retired':''}{item.type?<small>{item.type}{client.synthetic===true&&item.isPrimary?' · primary':''}</small>:null}{client.synthetic!==true?<ContactControls client={client} partyId={party.partyId} contact={item} writable={writable} onChanged={setContacts}/>:null}</li>)}</ul>:<p className="record-empty">{writable?'No contacts yet. Use “Add contact” below to add an email, phone number or address.':'No contacts saved.'}</p>}</section>{client.synthetic!==true?<PersonSections key={'sections-'+party.partyId} client={client} partyId={party.partyId} locale={locale} timeZone={timeZone} revision={revision.current.count} onSections={sections=>setPaused(sections.filter(item=>item.state==='unavailable').map(item=>item.key))}/>:null}{writable&&!members.length?<p className="prod-inline-error" role="status">No active members are available for assignment.</p>:null}{taskOptions.length||noteOptions.length?<section className="relationship-saved-work" aria-label="Saved work"><h3>Tasks and notes</h3>{taskOptions.length?<label>Saved task<select name="savedTask" value={task?.taskId||''} onChange={event=>openTask(event.target.value)}><option value="">Select saved task</option>{taskOptions.map(item=><option key={item.taskId} value={item.taskId}>{item.title} · {taskStatus[item.status]||item.status}</option>)}</select></label>:null}{taskCursor?<button type="button" disabled={Boolean(saving)} onClick={loadMoreTasks}>Load more saved tasks</button>:null}{task?<article><strong>{task.title} · {taskStatus[task.status]||task.status}</strong>{task.details?<p>{task.details}</p>:null}{writable?<div className="relationship-form-buttons"><button type="button" disabled={Boolean(saving)} onClick={()=>updateTask('in_progress')}>Start task</button><button type="button" disabled={Boolean(saving)} onClick={()=>updateTask('completed')}>Complete task</button></div>:null}<TaskDetailsEditor timeZone={timeZone} client={client} task={task} members={members} writable={writable} onSaved={updated=>{setTask(updated);setTaskOptions(current=>current.map(item=>item.taskId===updated.taskId?updated:item));}}/></article>:null}{noteOptions.length?<label>Saved note<select name="savedNote" value={note?.noteId||''} onChange={event=>openNote(event.target.value)}><option value="">Select saved note</option>{noteOptions.map(item=><option key={item.noteId} value={item.noteId}>{item.title} · version {item.currentRevision}</option>)}</select></label>:null}{noteCursor?<button type="button" disabled={Boolean(saving)} onClick={loadMoreNotes}>Load more saved notes</button>:null}{note?<article><strong>{note.title} · version {note.currentRevision}</strong><p>{note.body}</p></article>:null}</section>:<section className="relationship-saved-work record-section" aria-label="Saved work"><h3>Tasks and notes</h3><p className="record-empty">{writable?'No tasks or notes yet. Use “Create task” or “Write note” below.':'No tasks or notes saved.'}</p></section>}{writable?<fieldset id="relationship-actions" disabled={Boolean(saving)} className="relationship-workflows"><legend className="sr-only">Relationship actions</legend><div className="relationship-action-buttons">{actions.map(([key,label])=><button key={key} type="button" data-action={key} aria-expanded={key==='task'?taskShown:Boolean(open[key])} onClick={()=>openForm(key)}>{label}</button>)}</div>{open.edit?<form data-form="edit" aria-label="Edit relationship" onSubmit={updateParty}><h3>Edit relationship</h3><label>Display name<input name="displayName" required value={edit.displayName} onChange={event=>setEdit(current=>({...current,displayName:event.target.value}))}/></label><label>Status<select name="status" value={edit.status} onChange={event=>setEdit(current=>({...current,status:event.target.value}))}><option value="active">Active</option><option value="inactive">Inactive</option></select></label><div className="relationship-form-buttons"><button>Save relationship</button>{cancelButton('edit')}</div></form>:null}{open.contact?<form data-form="contact" aria-label="Add contact" onSubmit={addContact}><h3>Add contact</h3><label>Contact type<select value={contact.type} onChange={event=>setContact(current=>({...current,type:event.target.value}))}><option value="email">Email</option><option value="phone">Phone</option><option value="website">Website</option><option value="address">Address</option></select></label><label>Contact value<input required inputMode={{email:'email',phone:'tel',website:'url'}[contact.type]} autoCapitalize={/^(email|website)$/.test(contact.type)?'none':undefined} value={contact.value} onChange={event=>setContact(current=>({...current,value:event.target.value}))}/></label><label><input type="checkbox" checked={contact.isPrimary} onChange={event=>setContact(current=>({...current,isPrimary:event.target.checked}))}/> Primary contact</label><div className="relationship-form-buttons"><button>Add contact</button>{cancelButton('contact')}</div></form>:null}{open.activity?<form data-form="activity" aria-label="Record activity" onSubmit={createActivity}><h3>Record activity</h3><label>What happened?<input name="activitySummary" required value={work.activitySummary} onChange={workChange}/></label><div className="relationship-form-buttons"><button>Record activity</button>{cancelButton('activity')}</div></form>:null}{taskShown?<form data-form="task" aria-label="Create task" onSubmit={createTask}><h3>Create task</h3>
 <p>Dates and times use the workspace time zone: {taskZone}. Leave optional dates blank. A time skipped by a clock change is not accepted.</p><p>Reminders appear in this record’s timeline.</p>
 {taskCreation.error?<p role="alert" className="prod-inline-error">{taskCreation.error}</p>:null}
 {taskCreation.busy?<p role="status">{taskCreation.busy==='check'?'Checking task creation…':'Creating task…'}</p>:null}
 <fieldset disabled={Boolean(taskCreation.busy||taskCreation.attempt)} style={{display:'grid',gap:'.75rem',minInlineSize:0,border:0,padding:0,margin:0}}><legend className="sr-only">New task details</legend>
 <label>Task title<input name="taskTitle" required maxLength={300} value={work.taskTitle} onChange={taskDraftChange}/></label>
 <label>Task owner<select name="taskOwner" required disabled={!taskMembers.length} value={work.taskOwner} onChange={taskDraftChange}>
 {!taskMembers.some(member=>member.identityId===work.taskOwner)?<option value={work.taskOwner} disabled>Choose a current member</option>:null}
 {taskMembers.map(member=><option key={member.identityId} value={member.identityId}>{member.displayName} · {member.role}</option>)}</select></label>
 <label>Task details<textarea name="taskDetails" maxLength={4000} rows={4} value={work.taskDetails} onChange={taskDraftChange}/></label>
 <label>Due date and time ({taskZone})<input name="taskDueAt" type="datetime-local" step="0.001" value={work.taskDueAt} onChange={taskDraftChange} {...taskDue.input}/></label>
 {taskDue.note}
 <label>Reminder date and time ({taskZone})<input name="taskReminderAt" type="datetime-local" step="0.001" value={work.taskReminderAt} onChange={taskDraftChange} {...taskReminder.input}/></label>
 {taskReminder.note}
 <div className="relationship-form-buttons"><button disabled={!taskMembers.some(member=>member.identityId===work.taskOwner)||status!=='ready'}>Create task</button>{cancelButton('task')}</div></fieldset>
 {taskCreation.attempt&&!taskCreation.busy?<div><p>Check whether this task was saved before you leave this record. Once you leave, this check is no longer available.</p>
 <button type="button" onClick={checkTaskCreation}>Check task creation</button>{taskCreation.retryAllowed?<button type="button" onClick={retryTaskCreation}>Retry same task creation</button>:null}</div>:null}</form>:null}{open.note?<form data-form="note" aria-label={note?'Revise note':'Write note'} onSubmit={note?event=>{event.preventDefault();reviseNote();}:createNote}><h3>{note?'Revise saved note':'Write note'}</h3><label>Note title<input name="noteTitle" required disabled={Boolean(note)} value={work.noteTitle} onChange={workChange}/></label><label>Note body<textarea name="noteBody" required value={work.noteBody} onChange={workChange}/></label><div className="relationship-form-buttons">{note?<><button>Save note changes</button><button type="button" onClick={()=>openNote('')}>Start new note</button></>:<button>Save note</button>}{cancelButton('note')}</div></form>:null}{open.owner?<form data-form="owner" aria-label="Change owner" onSubmit={changeOwner}><h3>Change owner</h3><label>Relationship owner<select name="ownerId" disabled={!members.length} value={work.ownerId} onChange={workChange}><option value="">Unassigned</option>{members.map(member=><option key={member.identityId} value={member.identityId}>{member.displayName} · {member.role}</option>)}</select></label><div className="relationship-form-buttons"><button disabled={!members.length||!subject}>Change owner</button>{cancelButton('owner')}</div></form>:null}</fieldset>:null}{client.synthetic!==true&&record.partyId===party.partyId&&record.partyType==='person'?<Household key={'household-'+party.partyId} client={client} party={record} writable={writable} giving={Boolean(fundraising?.readable&&paused&&!paused.includes('giving'))} onOpenParty={onOpenParty}/>:null}{client.synthetic!==true&&record.partyId===party.partyId&&record.partyType==='person'&&mayText?<TextingPanel key={'texts-'+party.partyId} client={client} partyId={party.partyId} timeZone={timeZone} writable={writable}/>:null}{client.synthetic!==true&&record.partyId===party.partyId?<ContactPermissions key={'permissions-'+party.partyId} client={client} timeZone={timeZone} party={record} contacts={contacts} allowed={permissionToWrite} writable={writable} administrator={administrator} onOpenParty={onOpenParty}/>:null}{client.synthetic!==true&&record.partyId===party.partyId?<RelationshipProfile key={'profile-'+party.partyId} client={client} party={record} writable={writable} administrator={administrator} disabled={Boolean(saving)}/>:null}
 <RelationshipMerge client={client} timeZone={timeZone} locale={locale} party={record} writable={Boolean(writable&&!saving)} administrator={administrator} onOpenParty={onOpenParty} onMerged={receipt=>{if(receipt.source.partyId!==party.partyId)return;setRecord(receipt.source);setSaved('Merge recorded. This source is retained as read-only history.');onSaved?.(receipt.source);}}/><RelationshipLinks key={party.partyId} client={client} party={record} writable={writable}/><RelationshipDocuments client={client} timeZone={timeZone} locale={locale} subjectId={party.partyId} writable={writable} administrator={administrator}/></article>;
}
