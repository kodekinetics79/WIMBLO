import React,{useEffect,useRef,useState} from 'react';
import {signInAgain} from '../../shared/signInAgain.js';
import {zonedTime} from './workspaceTime.js';

const MAX_BYTES=1048576;
const types={'application/pdf':'application/pdf','image/png':'image/png','image/jpeg':'image/jpeg','text/plain':'text/plain;charset=utf-8','text/csv':'text/csv;charset=utf-8'};
const errorText=error=>signInAgain(error)||(error.status===409?'This document changed elsewhere. Your selected file is preserved. Reload and review before retrying.':error.status===403?'You do not have permission for this document action.':error.status===503?'Private document storage or scanning is unavailable. No document was published.':error.message||'The document request failed. Try again.');

export default function RelationshipDocuments(props){return <Documents key={props.subjectId} {...props}/>;}
function Documents({client,subjectId,writable=false,administrator=false,timeZone,locale}){
 const [documents,setDocuments]=useState([]),[status,setStatus]=useState('loading'),[error,setError]=useState(''),[saved,setSaved]=useState(''),[busy,setBusy]=useState(false),[available,setAvailable]=useState(false),[unavailableReason,setUnavailableReason]=useState(''),[hasMore,setHasMore]=useState(false);
 const [selected,setSelected]=useState(''),[revisions,setRevisions]=useState([]),[revisionMore,setRevisionMore]=useState(false),[file,setFile]=useState(null),[scope,setScope]=useState('tenant'),[policy,setPolicy]=useState({accessScope:'tenant',legalHold:false,retainUntil:'',reason:''}),[quarantine,setQuarantine]=useState([]),[quarantineMore,setQuarantineMore]=useState(false);
 const alive=useRef(true),generation=useRef(0),fileInput=useRef(null),selection=useRef('');
 const base=`/crm/subjects/${subjectId}/documents`,document=documents.find(row=>row.documentId===selected);
 useEffect(()=>{alive.current=true;load();return()=>{alive.current=false;generation.current++;};},[client,subjectId]);
 async function load(more=false){
  const token=++generation.current;setError('');if(!more)setStatus('loading');
  try{const page=await client.request(`${base}?limit=25&offset=${more?documents.length:0}`);if(!alive.current||token!==generation.current)return;setDocuments(rows=>more?[...rows,...page.documents]:page.documents);setHasMore(page.hasMore);setAvailable(page.uploadAvailable);setUnavailableReason(page.unavailableReason||'');setStatus('ready');if(!more){setSelected('');selection.current='';setRevisions([]);}}
  catch(e){if(alive.current&&token===generation.current){setError(errorText(e));setStatus('error');}}
 }
 async function run(action){setBusy(true);setError('');setSaved('');try{await action();}catch(e){if(alive.current)setError(errorText(e));}finally{if(alive.current)setBusy(false);}}
 async function open(id,more=false){
  setSelected(id);selection.current=id;setRevisions(more?revisions:[]);setRevisionMore(false);
  const row=documents.find(item=>item.documentId===id);if(row&&!more)setPolicy({accessScope:row.accessScope,legalHold:row.legalHold,retainUntil:row.retainUntil||'',reason:''});
  if(!id)return;
  await run(async()=>{const page=await client.request(`${base}/${id}/revisions?limit=25&offset=${more?revisions.length:0}`);if(!alive.current||selection.current!==id)return;setRevisions(items=>more?[...items,...page.revisions]:page.revisions);setRevisionMore(page.hasMore);});
 }
 async function upload(event){
  event.preventDefault();if(!file)return;
  await run(async()=>{
   if(!file.size||file.size>MAX_BYTES)throw new Error('Choose a nonempty file no larger than 1 MiB.');
   const contentType=types[file.type];if(!contentType)throw new Error('Choose a PDF, PNG, JPEG, UTF-8 text or CSV file.');
   if(typeof client.upload!=='function')throw new Error('Private document uploads are unavailable.');
   const bytes=await file.arrayBuffer();if(!alive.current)return;
   const query={fileName:file.name,contentType,...(document?{expectedVersion:document.version}:{accessScope:scope})};
   const result=await client.upload(document?`${base}/${document.documentId}/revisions`:base,{bytes,query});if(!alive.current)return;
   setDocuments(rows=>[result.document,...rows.filter(row=>row.documentId!==result.document.documentId)]);setSelected('');selection.current='';setRevisions([]);setFile(null);if(fileInput.current)fileInput.current.value='';setSaved(document?'Document revision saved and scanned.':'Private document saved and scanned.');
  });
 }
 async function download(revision){await run(async()=>{
  if(typeof client.download!=='function')throw new Error('Private document downloads are unavailable.');
  const blob=await client.download(`${base}/${selected}/revisions/${revision.revision}/content`);if(!alive.current)return;
  const url=URL.createObjectURL(blob),anchor=globalThis.document.createElement('a');anchor.href=url;anchor.download=revision.fileName;globalThis.document.body.append(anchor);anchor.click();anchor.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);setSaved('Private download prepared.');
 });}
 async function savePolicy(event){event.preventDefault();await run(async()=>{
  const result=await client.request(`${base}/${document.documentId}/policy`,{method:'PATCH',body:{...policy,retainUntil:policy.retainUntil||null,expectedVersion:document.version}});if(!alive.current)return;
  setDocuments(rows=>rows.map(row=>row.documentId===result.document.documentId?result.document:row));setPolicy(current=>({...current,reason:''}));setSaved('Access, legal hold and retention saved with an audit reason.');setRevisions([]);setSelected('');selection.current='';
 });}
 async function reviewQuarantine(more=false){await run(async()=>{const result=await client.request(`${base}/quarantine?limit=25&offset=${more?quarantine.length:0}`);if(alive.current){setQuarantine(rows=>more?[...rows,...result.uploads]:result.uploads);setQuarantineMore(result.hasMore);setSaved(result.uploads.length?'Quarantine review loaded.':'No quarantined or unpublished uploads found.');}});}
 return <section className="relationship-saved-work" aria-label="Private documents"><h3>Private documents</h3>
  {error?<p role="alert">{error}</p>:null}{saved?<p role="status">{saved}</p>:null}{busy?<p role="status">Processing private document…</p>:null}
  {status==='loading'?<p role="status">Loading private documents…</p>:null}
  {status==='error'?<button type="button" disabled={busy} onClick={()=>load()}>Retry documents</button>:null}
  {status==='ready'?<>
   {!available?<p role="status">{unavailableReason||'File uploads are not available yet.'} Saved files can still be downloaded.</p>:null}
   {!available?<button type="button" disabled={busy} onClick={()=>load()}>Retry</button>:null}
   {!writable?<p>Documents are read-only for your role.</p>:null}
   {documents.length?<label>Saved document<select value={selected} disabled={busy} onChange={event=>open(event.target.value)}><option value="">New document</option>{documents.map(row=><option key={row.documentId} value={row.documentId}>{row.fileName} · revision {row.currentRevision}</option>)}</select></label>:<p>No private documents saved.</p>}
   {hasMore?<button type="button" disabled={busy} onClick={()=>load(true)}>Load more documents</button>:null}
   <button type="button" disabled={busy} onClick={()=>load()}>Reload documents</button>
   {document?<p>Version {document.version} · {document.accessScope==='administrators'?'Administrators only':'Everyone in this workspace'} · {document.legalHold?'Legal hold active':'No legal hold'}{document.retainUntil?` · Retained until ${document.retainUntil}`:''}</p>:null}
   {revisions.length?<ul aria-label="Document revisions">{revisions.map(revision=><li key={revision.revision}>Revision {revision.revision}: {revision.fileName} · {revision.sizeBytes} bytes <button type="button" disabled={busy} onClick={()=>download(revision)}>Download revision {revision.revision}</button></li>)}</ul>:null}
   {revisionMore?<button type="button" disabled={busy} onClick={()=>open(selected,true)}>Load more revisions</button>:null}
   {writable?<form aria-label={document?'Upload document revision':'Upload private document'} onSubmit={upload}><fieldset disabled={busy||!available}><legend>{document?'Add revision':'Upload private document'}</legend><label>Document file<input ref={fileInput} type="file" required={!file} accept=".pdf,.png,.jpg,.jpeg,.txt,.csv" onChange={event=>setFile(event.target.files?.[0]||null)}/></label>{file?<p>Selected file: {file.name} ({file.size} bytes)</p>:null}<p>PDF, PNG, JPEG, UTF-8 text or CSV. Maximum 1 MiB. Files are quarantined until scanning succeeds.</p>{administrator&&!document?<label>Document access<select value={scope} onChange={event=>setScope(event.target.value)}><option value="tenant">Everyone in this workspace</option><option value="administrators">Administrators only</option></select></label>:null}<button disabled={!file}>{document?'Upload revision':'Upload document'}</button></fieldset></form>:null}
   {administrator&&writable&&document?<form aria-label="Document policy" onSubmit={savePolicy}><fieldset disabled={busy}><legend>Access and retention</legend><label>Document access<select value={policy.accessScope} onChange={event=>setPolicy(value=>({...value,accessScope:event.target.value}))}><option value="tenant">Everyone in this workspace</option><option value="administrators">Administrators only</option></select></label><p>Previously restricted revisions stay restricted when access is broadened.</p><label><input type="checkbox" checked={policy.legalHold} onChange={event=>setPolicy(value=>({...value,legalHold:event.target.checked}))}/> Legal hold</label><label>Retain until<input type="date" value={policy.retainUntil} min={document.retainUntil||undefined} onChange={event=>setPolicy(value=>({...value,retainUntil:event.target.value}))}/></label><label>Reason for policy change<textarea required minLength={10} maxLength={500} value={policy.reason} onChange={event=>setPolicy(value=>({...value,reason:event.target.value}))}/></label><p>Retention can be extended but cannot be shortened or removed.</p><button>Save document policy</button></fieldset></form>:null}
   {administrator?<><button type="button" disabled={busy} onClick={()=>reviewQuarantine()}>Review quarantined or unpublished uploads</button>{quarantine.length?<ul aria-label="Quarantined or unpublished uploads">{quarantine.map((row,index)=><li key={`${row.createdAt}-${index}`}>{row.fileName} · {row.status} · {zonedTime(row.createdAt,timeZone,locale)}</li>)}</ul>:null}{quarantineMore?<button type="button" disabled={busy} onClick={()=>reviewQuarantine(true)}>Load more uploads for review</button>:null}</>:null}
  </>:null}
 </section>;
}
