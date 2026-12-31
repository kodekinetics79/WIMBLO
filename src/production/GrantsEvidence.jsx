import React,{useEffect,useRef,useState} from 'react';
import {signInAgain,unconfirmedSignIn} from '../../shared/signInAgain.js';
import FundraisingDialog from './FundraisingDialog.jsx';
import {createGrantsApi} from './grantsApi.js';
import {DOCUMENT_CATEGORIES,DOCUMENT_STATUSES,VISIBILITIES} from './grantsLabels.js';
import './GrantsEvidence.css';

const MAX_BYTES=1048576;
const types={'application/pdf':'application/pdf','image/png':'image/png','image/jpeg':'image/jpeg','text/plain':'text/plain;charset=utf-8','text/csv':'text/csv;charset=utf-8'};
const plainName=name=>typeof name==='string'&&name.length>0&&name.length<=180&&name.trim()===name&&name!=='.'&&name!=='..'&&!/[\x00-\x1f\x7f-\x9f/\\\u202a-\u202e\u2066-\u2069]/u.test(name);
const id=value=>typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
const options=items=>items.map(({label,value})=><option key={value} value={value}>{label}</option>);
const admin=access=>access.admin&&['owner','admin'].includes(access.role);
const writer=(client,access)=>!client.synthetic&&access.writable&&['owner','admin','staff'].includes(access.role);
export const canUploadEvidence=(client,access)=>writer(client,access)&&typeof client.upload==='function';

async function checksum(bytes){
 const digest=await crypto.subtle.digest('SHA-256',bytes);
 return Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,'0')).join('');
}

function refusal(status){
 if(status===401||status===403)return 'Sign in again with permission to use this evidence.';
 if(status===404)return 'The grant or document is no longer available to you.';
 if(status===409)return 'The evidence changed. Close this dialog and refresh the grant before uploading again.';
 if(status===422)return 'The file did not pass scanning. Choose a different file.';
 if(status===400||status===413)return 'Check the evidence date, file name, file format and size.';
 if(status===503)return 'Private storage or scanning is unavailable. Try again later.';
 return '';
}

function validate({title,evidenceDate,visibility},file,today,access){
 if(!title||title.length>250||/[\x00-\x1f\x7f-\x9f]/.test(title))return 'Enter a document title up to 250 characters.';
 if(!/^\d{4}-\d{2}-\d{2}$/.test(evidenceDate)||evidenceDate>today)return 'Use an evidence date through today.';
 if(visibility!=='staff'&&!(visibility==='admin'&&admin(access)))return 'Select a visibility allowed for your role.';
 if(!file?.size||file.size>MAX_BYTES)return 'Choose a nonempty file up to 1 MiB.';
 if(!plainName(file.name))return 'Use a plain file name up to 180 characters without paths or control characters.';
 if(!Object.hasOwn(types,file.type))return 'Choose a PDF, PNG, JPEG, UTF-8 text or CSV file.';
}

export function EvidenceUploadDialog({client,access,grant,today,pending,onPending,onClose,onDone}){
 const initial=pending?.query;
 const [fields,setFields]=useState({title:initial?.title??'',category:initial?.category??'proposal',docStatus:initial?.docStatus??'draft',
  visibility:initial?.visibility??'staff',evidenceDate:initial?.evidenceDate??today});
 const [file,setFile]=useState(null),[error,setError]=useState(''),[busy,setBusy]=useState(false);
 const flight=useRef(null),feedback=useRef(null);
 useEffect(()=>()=>flight.current?.abort(),[client,grant.grantId]);
 useEffect(()=>{if(error)feedback.current?.focus();},[error]);
 if(!canUploadEvidence(client,access))return null;
 const locked=Boolean(busy||pending);
 const change=e=>{
  if(locked)return;
  const {name,value,files}=e.target;
  setError('');
  if(name==='file')setFile(files[0]);
  else setFields({...fields,[name]:value});
 };
 function close(){
  if(!flight.current)onClose();
 }
 async function submit(event){
  event.preventDefault();
  if(flight.current)return;
  const title=fields.title.trim();
  const invalid=pending?null:validate({...fields,title},file,today,access);
  if(invalid)return setError(invalid);
  const grantId=grant.grantId;
  if(pending&&(pending.grantId!==grantId||pending.query.visibility==='admin'&&!admin(access)))return setError('Check your access to this grant before retrying.');
  const controller=new AbortController(),{signal}=controller;
  flight.current=controller;setBusy(true);setError('');
  let attempt=pending,result;
  try{
   if(!attempt){
    const bytes=await file.arrayBuffer();
    if(bytes.byteLength!==file.size)throw new Error('Unreadable file');
    const query={...fields,title,fileName:file.name,contentType:types[file.type],requestId:crypto.randomUUID()};
    attempt={grantId,bytes,query,sha256:await checksum(bytes)};
   }
   if(signal.aborted)return;
   const response=await createGrantsApi(client).uploadEvidence(grantId,attempt.bytes,attempt.query,{signal});
   if(signal.aborted)return;
   if(response.grantId!==grantId||response.requestId!==attempt.query.requestId||response.sha256!==attempt.sha256||
      !id(response.documentId)||typeof response.replayed!=='boolean')throw new Error('Unconfirmed upload');
   result=response;
  }catch(e){
   if(signal.aborted)return;
   if(!attempt)setError('Could not read or verify the file. Choose the file again.');
   else if([400,404,409,413,422].includes(e.status)){
    // A definitive refusal lets the user start a new upload. Never reuse the failed request ID.
    onPending(null);
    if(pending)setFile(null);
    setError(signInAgain(e)||refusal(e.status));
   }else if(!pending&&(signInAgain(e)||[401,403].includes(e.status)))setError(signInAgain(e)||refusal(e.status));
   else{
    onPending(attempt);
    setError(unconfirmedSignIn(e,'The upload is still unconfirmed.')||(refusal(e.status)||'Upload unconfirmed.')+' Retry with the same file before leaving this grant.');
   }
  }finally{
   if(flight.current===controller){flight.current=null;setBusy(false);}
  }
  if(result){
   onPending(null);
   onDone(result.replayed?'Evidence already uploaded.':'Evidence uploaded.',result);
  }
 }
 return <FundraisingDialog title="Upload evidence" idPrefix="gr-upload" onClose={close}
  description="Files are scanned before they become available. Only final or submitted evidence can complete a milestone.">
  <form className="fr-form gr-evidence-form" onSubmit={submit} aria-label="Upload evidence">
   <div className="fr-field"><label htmlFor="gr-upload-title-field">Document title</label>
    <input id="gr-upload-title-field" data-autofocus="" name="title" value={fields.title} disabled={locked} required maxLength={250} onChange={change}/></div>
   <div className="fr-grid">
    <div className="fr-field"><label htmlFor="gr-upload-category">Category</label>
     <select id="gr-upload-category" name="category" value={fields.category} disabled={locked} onChange={change}>{options(DOCUMENT_CATEGORIES)}</select></div>
    <div className="fr-field"><label htmlFor="gr-upload-status">Document status</label>
     <select id="gr-upload-status" name="docStatus" value={fields.docStatus} disabled={locked} onChange={change}>{options(DOCUMENT_STATUSES)}</select></div>
    <div className="fr-field"><label htmlFor="gr-upload-date">Evidence date</label>
     <input id="gr-upload-date" name="evidenceDate" type="date" value={fields.evidenceDate} max={today} required disabled={locked} onChange={change}/></div>
    <div className="fr-field"><label htmlFor="gr-upload-visibility">Visibility</label>
     <select id="gr-upload-visibility" aria-describedby="gr-upload-access" name="visibility" value={fields.visibility} disabled={locked||!admin(access)} onChange={change}>
      {options(VISIBILITIES.filter(v=>v.value==='staff'||admin(access)))}</select></div>
   </div>
   <p className="fr-help" id="gr-upload-access">{fields.visibility==='admin'?'Only owners and administrators can see the details or download this file.':<>
    Viewers can see the document details, including the file name. Only staff, administrators and owners can download the file.
    {admin(access)?' Choose “Owner and admin only” to restrict the details as well.':null}
   </>}</p>
   {pending?<p className="fr-note">Pending file <strong>{pending.query.fileName}</strong> · {pending.bytes.byteLength} bytes. Retry checks the original upload.</p>:
    <div className="fr-field"><label htmlFor="gr-upload-file">Evidence file</label>
     <input id="gr-upload-file" type="file" name="file" required disabled={busy} aria-describedby="gr-file-types" accept=".pdf,.png,.jpg,.jpeg,.txt,.csv" onChange={change}/>
     <small className="fr-help" id="gr-file-types">PDF, PNG, JPEG, UTF-8 text or CSV · up to 1 MiB</small></div>}
   {busy?<p role="status">Uploading and checking evidence…</p>:null}
   {error?<div ref={feedback} role="alert" tabIndex={-1} className="prod-inline-error fr-inline-error">{error}</div>:null}
   <div className="fr-actions"><button type="submit" disabled={busy}>{pending?'Retry upload':'Upload file'}</button>
    <button type="button" className="prod-secondary" onClick={close} disabled={busy}>{pending?'Close and keep request':'Cancel'}</button></div>
  </form>
 </FundraisingDialog>;
}

export function EvidenceDownload({client,access,grantId,item}){
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 const flight=useRef(null);
 useEffect(()=>()=>flight.current?.abort(),[client,grantId,item.documentId,item.archived,access.writable,access.admin]);
 if(!writer(client,access)||typeof client.download!=='function'||item.uploaded!==true||item.archived||item.grantId!==grantId||
    !id(item.documentId)||item.source!=='object'||!(item.visibility==='staff'||item.visibility==='admin'&&admin(access)))return null;
 async function download(){
  if(flight.current)return;
  const request=new AbortController(),{signal}=request;
  flight.current=request;setBusy(true);setError('');setNotice('');
  try{
   const blob=await createGrantsApi(client).downloadEvidence(grantId,item.documentId,{signal});
   if(signal.aborted)return;
   if(!plainName(item.fileName)||!(blob instanceof Blob)||!blob.size||blob.size>MAX_BYTES||blob.size!==item.sizeBytes||
      await checksum(await blob.arrayBuffer())!==item.sha256)throw new Error('Unverified attachment');
   if(signal.aborted)return;
   const url=URL.createObjectURL(blob),anchor=document.createElement('a');
   try{
    anchor.href=url;anchor.download=item.fileName;document.body.append(anchor);anchor.click();
    setNotice('Download prepared.');
   }finally{
    anchor.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
   }
  }catch(e){
   if(!signal.aborted)setError(signInAgain(e)||refusal(e.status)||'Could not verify this file. Refresh the grant and try again.');
  }finally{if(flight.current===request){flight.current=null;setBusy(false);}}
 }
 return <div className="gr-evidence-file">
  <button type="button" className="prod-secondary" aria-label={'Download evidence '+item.title} disabled={busy} onClick={download}>Download</button>
  {busy||notice?<small role="status">{busy?'Checking file…':notice}</small>:null}
  {error?<span role="alert" className="fr-error">{error}</span>:null}
 </div>;
}
