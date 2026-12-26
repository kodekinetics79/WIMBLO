import React,{useEffect,useRef,useState} from 'react';
import {signInAgain} from '../../shared/signInAgain.js';
import './SalesOwner.css';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function salesDirectory(members){
 const directory=new Map(),names=new Set(),duplicates=new Set();
 for(const {identityId,displayName,role,status} of members){
  if(!['owner','admin','staff'].includes(role)||(status!==undefined&&status!=='active'))continue;
  if(!uuid.test(identityId)||typeof displayName!=='string'||!displayName.trim()||directory.has(identityId))throw new Error('Invalid member list.');
  const name=displayName.trim(),key=name.toLowerCase();
  if(names.has(key))duplicates.add(key);
  names.add(key);
  directory.set(identityId,{name,role});
 }
 for(const [id,member] of directory){
  if(duplicates.has(member.name.toLowerCase()))member.name+=' · '+id.slice(-8);
  member.label=member.name+' ('+member.role+')';
 }
 return directory;
}

export async function saveOwner(client,record,newOwnerIdentityId){
 const subjectId=record.opportunityId??record.leadId,expectedVersion=record.ownerVersion;
 const {subject}=await client.request('/crm/subjects/'+subjectId+'/owner',{method:'PATCH',body:{expectedVersion,newOwnerIdentityId}});
 if(subject?.subjectId!==subjectId||subject.subjectType!==(record.opportunityId?'opportunity':'lead')||
    subject.tenantId!==record.tenantId||subject.ownerIdentityId!==newOwnerIdentityId||subject.version!==expectedVersion+1){
  throw new Error('Owner change unconfirmed.');
 }
 return {ownerIdentityId:subject.ownerIdentityId,ownerVersion:subject.version};
}

export default function SalesOwner({client,record,directory,writable,disabled,activeId,setActiveId,onSaved,onRefresh}){
 const id=record.opportunityId??record.leadId,owner=record.ownerIdentityId;
 const editable=writable&&uuid.test(id)&&Number.isSafeInteger(record.ownerVersion)&&record.ownerVersion>0&&record.status!=='converted';
 const editing=editable&&activeId===id;
 const [selection,setSelection]=useState(''),[saving,setSaving]=useState(false),[error,setError]=useState('');
 const action=useRef(null),select=useRef(null),check=useRef(null),restore=useRef(false),posting=useRef(false);
 useEffect(()=>{
  if(error)check.current?.focus();
  else if(editing)select.current?.focus();
  else if(restore.current){action.current?.focus();restore.current=false;}
 },[editing,error]);
 const existing=owner&&directory?.get(owner);
 const name=owner===null?'Unassigned':existing?.name??(directory?'Unavailable member':'Name unavailable');
 function close(){
  restore.current=true;
  setActiveId(null);
 }
 async function save(event){
  event.preventDefault();
  if(!editing||posting.current||error||selection===(owner??'')||(selection&&!directory.has(selection)))return;
  posting.current=true;
  setSaving(true);
  try{
   const change=await saveOwner(client,record,selection||null);
   onSaved(change);
   close();
  }catch(e){
   setError(signInAgain(e)||(e.status===409?'The record changed. Review the current owner before trying again.':
    [401,403].includes(e.status)?'Check your access and the selected member’s eligibility.':'We could not confirm the change. Check the current owner before trying again.'));
  }finally{
   posting.current=false;
   setSaving(false);
  }
 }
 return <div className="sales-owner">
  <span role="status">{'Owner: '+name}</span>
  {!editable?null:!editing?<button type="button" className="lead-secondary" ref={action} disabled={disabled||Boolean(activeId)||!directory}
   onClick={()=>{setSelection(owner??'');setError('');setActiveId(id);}}>{owner?'Change owner':'Assign owner'}</button>:
   error?<div className="prod-inline-error" role="alert">{error}
    <button type="button" ref={check} onClick={()=>{setError('');close();onRefresh();}}>Check current owner</button>
   </div>:<form aria-label={'Assign owner for '+(record.name||record.partyDisplayName||'lead')} onSubmit={save}>
    <label>Sales owner<select name="salesOwner" ref={select} value={selection} disabled={saving} onChange={event=>setSelection(event.target.value)}>
     <option value="">Unassigned</option>
     {owner&&!existing?<option value={owner} disabled>Unavailable member</option>:null}
     {Array.from(directory,([identityId,member])=><option key={identityId} value={identityId}>{member.label}</option>)}
    </select></label>
    <button type="submit" disabled={saving||selection===(owner??'')}>{saving?'Saving owner…':'Save owner'}</button>
    <button type="button" className="lead-secondary" disabled={saving} onClick={close}>Cancel</button>
   </form>}
 </div>;
}
