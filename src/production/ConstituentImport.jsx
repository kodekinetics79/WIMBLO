import React,{useEffect,useRef,useState} from 'react';

const MAX_BYTES=1024*1024;
const TYPES=Object.freeze({
 people:{label:'People',columns:'external_key,display_name,first_name,last_name',help:'Use stable person identifiers from the source system. Optional existing_party_id links an exact matching active person in this organization by record ID, without overwriting it.'},
 organizations:{label:'Organizations',columns:'external_key,display_name,legal_name',help:'Use stable organization identifiers from the source system. Optional existing_party_id links an exact matching active organization in this organization by record ID, without overwriting it.'},
 contacts:{label:'Contact points',columns:'external_key,party_type,party_external_key,type,value',help:'Import people and organizations first. Use the same source system and their external keys. party_type: people or organizations. type: email, phone, address or website. Contact preferences, verification and consent are not imported.'},
 relationships:{label:'Relationships',columns:'external_key,from_party_type,from_party_external_key,to_party_type,to_party_external_key,type,effective_from',help:'Both parties must already be imported in the same source system. Party types: people or organizations. type: employee, owner, member, parent, partner or other. effective_from: YYYY-MM-DD.'}
});
const SOURCE=/^[\x20-\x7e]{1,120}$/;
const SHA=/^[a-f0-9]{64}$/;
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const COUNT_KEYS=['rowCount','validCount','invalidCount','insertedCount','updatedCount','unchangedCount'];
const ISSUE_LABELS={
 COLUMN_COUNT:'Incorrect number of columns',REQUIRED:'Required value is missing',MAX_LENGTH:'Value exceeds its field limit',
 DUPLICATE_EXTERNAL_KEY:'External key appears more than once',INVALID_PARTY_TYPE:'Invalid party type',INVALID_CONTACT_TYPE:'Invalid contact type',
 INVALID_RELATIONSHIP_TYPE:'Invalid relationship type',INVALID_DATE:'Invalid calendar date',INVALID_VALUE:'Invalid value',
 MISSING_PARTY:'Referenced party was not found',DUPLICATE_CONTACT:'Contact conflicts with an existing record',
 DUPLICATE_RELATIONSHIP:'Relationship conflicts with an existing record',SELF_RELATIONSHIP:'A party cannot be related to itself',
 CONFLICT:'Conflicting saved data'
};
const validSource=value=>SOURCE.test(value.trim());
const newKey=()=>globalThis.crypto.randomUUID();
const issueLabel=code=>ISSUE_LABELS[code]||'Review the value in the indicated field';
const safeField=value=>typeof value==='string'&&/^[a-z_]{1,64}$/.test(value)?value:'row';
const safeCode=value=>typeof value==='string'&&/^[A-Z_]{1,64}$/.test(value)?value:'REVIEW_REQUIRED';
const validBatchId=value=>typeof value==='string'&&UUID.test(value);
const validTime=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)&&Number.isFinite(Date.parse(value));
const validReversalCount=value=>Number.isSafeInteger(value)&&value>0&&value<=1000;
const usableReceipt=(receipt,batchId,entityType,count)=>Boolean(receipt&&receipt.batchId===batchId&&
 Object.hasOwn(TYPES,receipt.entityType)&&(!entityType||receipt.entityType===entityType)&&
 validReversalCount(receipt.reversedCount)&&(count===undefined||receipt.reversedCount===count)&&validTime(receipt.reversedAt));
const usableReversalReview=(review,batchId)=>Boolean(review&&review.batchId===batchId&&Object.hasOwn(TYPES,review.entityType)&&
 validReversalCount(review.reversedCount)&&(review.reversal!==undefined
  ?usableReceipt(review.reversal,batchId,review.entityType,review.reversedCount)
  :typeof review.reviewedToken==='string'&&review.reviewedToken.length>0&&review.reviewedToken.length<=8192&&validTime(review.expiresAt)&&Date.parse(review.expiresAt)>Date.now()));
const validReason=value=>value.trim().length>=10&&value.trim().length<=300;
const usableBatch=(batch,review)=>Boolean(batch&&UUID.test(batch.batchId)&&SHA.test(batch.sourceSha256)&&
 Number.isSafeInteger(batch.version)&&batch.version>0&&['previewed','committed'].includes(batch.status)&&
 COUNT_KEYS.every(key=>Number.isSafeInteger(batch[key])&&batch[key]>=0)&&batch.rowCount<=1000&&
 batch.validCount+batch.invalidCount===batch.rowCount&&batch.insertedCount+batch.updatedCount+batch.unchangedCount===batch.validCount&&
 (batch.status!=='committed'||batch.invalidCount===0)&&
 (batch.entityType===undefined||batch.entityType===review.entityType)&&
 (batch.sourceSystem===undefined||batch.sourceSystem===review.sourceSystem)&&
 (batch.reversal===undefined||(batch.status==='committed'&&batch.updatedCount===0&&batch.unchangedCount===0&&usableReceipt(batch.reversal,batch.batchId,review.entityType,batch.insertedCount))));
const canApply=batch=>batch?.status==='previewed'&&batch.invalidCount===0&&batch.validCount>0;
const errorStatus=error=>error?.status??0;
const uncertainError=error=>errorStatus(error)===0||errorStatus(error)>=500||error?.code==='UNREADABLE_RESPONSE';
function requestError(error,stage){
 const status=errorStatus(error);
 if(status===401)return 'Your session expired. Sign in again before starting an import review.';
 if(status===403&&/recent authentication/i.test(error?.message??''))return 'Confirm your identity by signing in again, then retry.';
 if(status===403)return 'The import was not authorized. Check your role, or sign in again if your recent authentication expired.';
 if(status===409)return stage==='apply'?'The import review is stale. Preview the exact file again before applying.':'The import conflicts with saved source mappings or existing records. Review the source and its external keys before trying again.';
 if(status===400||status===422)return 'The file was not accepted. Verify the required columns, values, row limit and source system.';
 if(status===413)return 'The file exceeds the allowed size of 1 MiB.';
 if(status===429)return 'Too many requests. Wait a moment and retry.';
 return stage==='apply'?'The import was not confirmed. Retry the same reviewed file.':'Could not complete the preview. Retry the same file.';
}
function reversalError(error,stage){
 const status=errorStatus(error);
 if(status===401)return 'Your session expired. Sign in again, then review the batch.';
 if(status===403)return 'The reversal was not authorized. Verify your role or recent sign-in before retrying.';
 if(status===404)return 'The batch was not found in this organization.';
 if(status===409)return stage==='apply'?'The reviewed batch is no longer eligible, changed, or the review expired. Review the batch again before applying.':'This batch cannot be reversed now. Only unchanged records created by one eligible import, without later dependencies or changes, can be reversed.';
 if(status===429)return 'Too many requests. Wait a moment and retry.';
 if(status===400||status===422)return 'The reversal request was not accepted. Review the batch and your reason again.';
 return 'Could not confirm the reversal review. Try again.';
}

// Raw CSV and its idempotency key live only in the mounted, tenant-bound review.
// No upload, draft, or session storage is created on the client.
export default function ConstituentImport({client,permitted=false,onClose,onApplied,initialReversalBatchId=''}){
 const [entityType,setEntityType]=useState('people'),[sourceSystem,setSourceSystem]=useState(''),[fileName,setFileName]=useState(''),
  [preview,setPreview]=useState(null),[confirmed,setConfirmed]=useState(false),[busy,setBusy]=useState(''),
  [error,setError]=useState(''),[completed,setCompleted]=useState(null),[uncertain,setUncertain]=useState(false),
  [reviewable,setReviewable]=useState(false),[conflict,setConflict]=useState(null),[reason,setReason]=useState(''),[mappingNotice,setMappingNotice]=useState('');
 const [reversalBatchId,setReversalBatchId]=useState(()=>validBatchId(initialReversalBatchId)?initialReversalBatchId:''),[reversalReview,setReversalReview]=useState(null),
  [reversalReason,setReversalReason]=useState(''),[reversalConfirmed,setReversalConfirmed]=useState(false),
  [reversalUncertain,setReversalUncertain]=useState(false),[reversalReceipt,setReversalReceipt]=useState(null),[reversalNotice,setReversalNotice]=useState(''),[reversalErrorText,setReversalErrorText]=useState('');
 const review=useRef(null),operation=useRef(null),active=useRef(true),fileInput=useRef(null),pendingOutcome=useRef(false);
 const pendingReversal=useRef(null),reviewedReversal=useRef(null),reversalHeading=useRef(null);
 const allowed=permitted&&!client?.synthetic;
 useEffect(()=>{active.current=true;return()=>{active.current=false;operation.current?.abort();review.current=null;pendingOutcome.current=false;pendingReversal.current=null;reviewedReversal.current=null;};},[]);
 useEffect(()=>{if(allowed&&validBatchId(initialReversalBatchId))reversalHeading.current?.focus();},[allowed,initialReversalBatchId]);
 function resetFile(clearInput=true){
  review.current=null;pendingOutcome.current=false;setFileName('');setPreview(null);setConfirmed(false);setCompleted(null);setUncertain(false);setError('');setReviewable(false);setConflict(null);setReason('');setMappingNotice('');
  if(clearInput&&fileInput.current)fileInput.current.value='';
 }
 function changeEntity(event){if(!allowed||operation.current||pendingOutcome.current||pendingReversal.current)return;resetFile();setEntityType(event.target.value);}
 function changeSource(event){if(!allowed||operation.current||pendingOutcome.current||pendingReversal.current)return;resetFile();setSourceSystem(event.target.value);}
 function start(kind){if(!allowed||operation.current||(pendingReversal.current&&!['reversal-apply','reversal-status'].includes(kind))||(pendingOutcome.current&&kind!=='apply'))return null;const controller=new AbortController();operation.current=controller;setBusy(kind);if(kind.startsWith('reversal-'))setReversalErrorText('');else setError('');return controller;}
 function finish(controller){if(operation.current===controller){operation.current=null;if(active.current)setBusy('');}}
 const isCurrent=(controller,item)=>active.current&&!controller.signal.aborted&&operation.current===controller&&(item===undefined||review.current===item);
 function complete(batch){
  resetFile();setCompleted(batch);
  resetReversalReview();setReversalBatchId(batch.batchId);setReversalErrorText('');
  if(batch.reversal)setReversalReceipt(batch.reversal);
  // Refresh after commit; the outcome remains confirmed even if the directory refresh fails.
  onApplied?.(batch);
 }
 async function selectFile(event){
  if(!allowed||operation.current||pendingOutcome.current||pendingReversal.current)return;
  const file=event.target.files?.[0];
  resetFile(false);
  if(!file)return;
  if(!validSource(sourceSystem)){if(fileInput.current)fileInput.current.value='';setError('Enter a valid source system before selecting a file.');return;}
  if(!Number.isSafeInteger(file.size)||file.size<1||file.size>MAX_BYTES){if(fileInput.current)fileInput.current.value='';setError('Choose a nonempty CSV file no larger than 1 MiB.');return;}
  const controller=start('read');
  if(!controller)return;
  try{
   const bytes=await file.arrayBuffer();
   if(!isCurrent(controller))return;
   if(bytes.byteLength!==file.size||bytes.byteLength>MAX_BYTES)throw new Error('File size changed');
   // Preserve a UTF-8 BOM, if present, in the exact source body; parsing can trim the header.
   const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
   if(!text.trim())throw new Error('Empty file');
   review.current={text,idempotencyKey:newKey(),sourceSystem:sourceSystem.trim(),entityType,batch:null,confirmed:false};
   setFileName(file.name);
  }catch{if(isCurrent(controller)){if(fileInput.current)fileInput.current.value='';setError('Choose a readable, nonempty UTF-8 CSV file.');}}
  finally{finish(controller);}
 }
 function headers(item){return {'Content-Type':'text/csv','X-Entity-Type':item.entityType,'Idempotency-Key':item.idempotencyKey,'X-Source-System':item.sourceSystem};}
 async function previewFile(event){
  event.preventDefault();
  const item=review.current;
  if(!allowed||!item||pendingOutcome.current)return;
  const controller=start('preview');
  if(!controller)return;
  item.batch=null;item.confirmed=false;item.conflict=null;item.reviewable=false;setPreview(null);setConfirmed(false);setCompleted(null);setReviewable(false);setConflict(null);setReason('');setMappingNotice('');
  try{
   const result=await client.request('/crm/imports/preview',{method:'POST',body:item.text,headers:headers(item),signal:controller.signal});
   if(!isCurrent(controller,item))return;
   const batch=result?.batch;
   if(!usableBatch(batch,item))throw new Error('Invalid import response');
   if(batch.status==='committed'){complete(batch);return;}
   item.batch=batch;setPreview(batch);
  }catch(e){
   if(isCurrent(controller,item)){
    if(errorStatus(e)===409){item.idempotencyKey=newKey();item.reviewable=['people','organizations'].includes(item.entityType);setReviewable(item.reviewable);}
    setError(requestError(e,'preview'));
   }
  }finally{finish(controller);}
 }
 async function reviewMapping(){
  const item=review.current;
  if(!allowed||!item||!item.reviewable||!reviewable||!['people','organizations'].includes(item.entityType)||pendingOutcome.current)return;
  const controller=start('review');
  if(!controller)return;
  item.conflict=null;setConflict(null);setReason('');setMappingNotice('');
  try{
   const result=await client.request('/crm/imports/mappings/review',{method:'POST',body:item.text,signal:controller.signal,headers:{
    'Content-Type':'text/csv','X-Entity-Type':item.entityType,'X-Source-System':item.sourceSystem
   }});
   if(!isCurrent(controller,item))return;
   const found=result?.conflicts?.[0];
   if(found&&typeof found.reviewedToken==='string'&&typeof found.externalKey==='string'&&UUID.test(found.targetSubjectId)&&
    Number.isSafeInteger(found.mappingTargetVersion)&&Number.isSafeInteger(found.currentTargetVersion)){item.conflict=found;setConflict(found);}
   else setMappingNotice('No reviewable mapping conflict was found. Verify the source and any duplicate records, then preview again.');
  }catch(e){if(isCurrent(controller,item))setError(requestError(e,'preview'));}
  finally{finish(controller);}
 }
 async function reconcileMapping(){
  const item=review.current,current=conflict,trimmed=reason.trim();
  if(!allowed||!item||!current||item.conflict!==current||!reviewable||trimmed.length<10||trimmed.length>500||pendingOutcome.current)return;
  const controller=start('reconcile');
  if(!controller)return;
  try{
   await client.request('/crm/imports/mappings/reconcile',{method:'POST',signal:controller.signal,headers:{'X-Entity-Type':item.entityType},body:{reviewedToken:current.reviewedToken,reason:trimmed}});
   if(!isCurrent(controller,item))return;
   // A new reviewed import must be previewed, never apply against old facts.
   item.batch=null;item.confirmed=false;item.conflict=null;item.idempotencyKey=newKey();setPreview(null);setConfirmed(false);setConflict(null);setReason('');
   setMappingNotice('Reviewed mapping accepted. Preview the exact file again. More mapping conflicts may remain.');
  }catch(e){
   if(isCurrent(controller,item)){
    item.conflict=null;setConflict(null);setReason('');
    setError(errorStatus(e)===409||uncertainError(e)?'The mapping review could not be confirmed. Review current mappings again before continuing.':requestError(e,'preview'));
   }
  }finally{finish(controller);}
 }
 function acknowledge(event){
  const item=review.current;
  if(!allowed||operation.current||!canApply(item?.batch)||pendingOutcome.current||pendingReversal.current)return;
  item.confirmed=event.target.checked;setConfirmed(item.confirmed);
 }
 async function apply(){
  const item=review.current,prepared=item?.batch;
  if(!allowed||!item?.confirmed||!canApply(prepared))return;
  const controller=start('apply');
  if(!controller)return;
  let result;
  try{
   result=await client.request(`/crm/imports/${prepared.batchId}/commit`,{method:'POST',body:item.text,signal:controller.signal,headers:{
    ...headers(item),'If-Match':String(prepared.version),'X-Source-SHA256':prepared.sourceSha256
   }});
   if(!isCurrent(controller,item))return;
   const batch=result?.batch;
   if(!usableBatch(batch,item)||batch.status!=='committed'||batch.batchId!==prepared.batchId||
    batch.sourceSha256!==prepared.sourceSha256||COUNT_KEYS.some(key=>batch[key]!==prepared[key]))throw new Error('Unconfirmed commit response');
   complete(batch);
  }catch(e){
   if(isCurrent(controller,item)){
    if(uncertainError(e)||pendingOutcome.current){
     // The transaction may have committed even without a response. Never allocate
     // a second key until its outcome is known; replay this exact prepared batch.
     pendingOutcome.current=true;setUncertain(true);
     setError('Could not confirm the import outcome. Retry apply with the same reviewed file to check the result. Do not import it again with a different key.'+(errorStatus(e)===403?' Your import is not authorized; verify your role or recent sign-in.':''));
    }else{
     if(errorStatus(e)===409){
      item.batch=null;item.confirmed=false;item.idempotencyKey=newKey();setPreview(null);setConfirmed(false);item.reviewable=['people','organizations'].includes(item.entityType);setReviewable(item.reviewable);
     }
     setError(requestError(e,'apply'));
    }
   }
  }finally{finish(controller);}
 }
 function resetReversalReview(){reviewedReversal.current=null;setReversalReview(null);setReversalReason('');setReversalConfirmed(false);setReversalReceipt(null);setReversalNotice('');}
 function changeReversalBatch(event){
  if(!allowed||operation.current||pendingOutcome.current||pendingReversal.current)return;
  resetReversalReview();setReversalErrorText('');setReversalBatchId(event.target.value);
 }
 function recordReversal(saved){
  pendingReversal.current=null;setReversalUncertain(false);resetReversalReview();setReversalReceipt(saved);setReversalErrorText('');
  setCompleted(batch=>batch?.batchId===saved.batchId?{...batch,reversal:saved}:batch);
  onApplied?.(saved);
 }
 async function inspectReversal(batchId,{checking=false}={}){
  const requested=batchId.trim().toLowerCase(),pending=pendingReversal.current;
  if(!validBatchId(requested)||checking&&pending?.batchId!==requested||!checking&&pending)return;
  const controller=start(checking?'reversal-status':'reversal-review');
  if(!controller)return;
  if(!checking){resetReversalReview();setReversalBatchId(requested);}
  try{
   const {review:result}=await client.request(`/crm/imports/${requested}/reversal/review`,{method:'POST',body:{},signal:controller.signal});
   if(!isCurrent(controller))return;
   if(!usableReversalReview(result,requested)||checking&&(result.entityType!==pending.entityType||result.reversedCount!==pending.reversedCount))throw new Error('Invalid reversal review');
   if(completed?.batchId===requested&&(result.reversedCount!==completed.insertedCount||completed.updatedCount!==0||completed.unchangedCount!==0||completed.entityType&&result.entityType!==completed.entityType))throw new Error('Reversal does not match the committed import');
   if(result.reversal){recordReversal(result.reversal);}
   else if(checking){setReversalNotice('No confirmed reversal receipt was returned. Retry the same request to confirm its outcome. Do not start a second reversal.');}
   else {reviewedReversal.current=result;setReversalReview(result);}
   reversalHeading.current?.focus();
  }catch(e){if(isCurrent(controller))setReversalErrorText(checking?'Could not confirm reversal status. Keep the exact request and retry when access is restored.':reversalError(e,'review'));}
  finally{finish(controller);}
 }
 async function applyReversal(){
  const current=reversalReview,existing=pendingReversal.current;
  if(!existing&&(!current||reviewedReversal.current!==current||!reversalConfirmed||!validReason(reversalReason)))return;
  if(!existing&&Date.parse(current.expiresAt)<=Date.now()){
   resetReversalReview();setReversalErrorText('The review expired. Review the batch again before applying.');return;
  }
  const controller=start('reversal-apply');
  if(!controller)return;
  // Keep an exact token/key/reason after an uncertain mutation; never generate a replacement key on retry.
  const prepared=existing||{batchId:current.batchId,entityType:current.entityType,reversedCount:current.reversedCount,key:newKey(),body:{reviewedToken:current.reviewedToken,reason:reversalReason.trim()}};
  pendingReversal.current=prepared;setReversalNotice('');
  try{
   const {reversal:saved}=await client.request(`/crm/imports/${prepared.batchId}/reversal/apply`,{method:'POST',body:prepared.body,headers:{'Idempotency-Key':prepared.key},signal:controller.signal});
   if(!isCurrent(controller)||pendingReversal.current!==prepared)return;
   if(!usableReceipt(saved,prepared.batchId,prepared.entityType,prepared.reversedCount))throw new Error('Unconfirmed reversal');
   recordReversal(saved);
  }catch(e){if(isCurrent(controller)&&pendingReversal.current===prepared){
   if(existing||uncertainError(e)){
    setReversalUncertain(true);setReversalErrorText('Could not confirm the reversal outcome. Retry the same request or check the saved receipt. Do not start a new reversal.'+(errorStatus(e)===403?' Verify your role or recent sign-in.':''));
   }else{
    pendingReversal.current=null;setReversalConfirmed(false);
    if([400,404,409,422].includes(errorStatus(e)))resetReversalReview();
    setReversalErrorText(reversalError(e,'apply'));
   }
  }}finally{finish(controller);}
 }
 const locked=Boolean(busy)||uncertain||reversalUncertain,ready=canApply(preview),template=TYPES[entityType]||TYPES.people;
 const issues=Array.isArray(preview?.errors)?preview.errors.slice(0,100):[];
 if(!allowed)return <section className="prod-state"><h2>Import unavailable</h2><p>Only an authorized workspace owner or administrator may import production records.</p></section>;
 return <section className="constituent-import" aria-labelledby="constituent-import-heading" aria-busy={Boolean(busy)}>
  <header className="constituent-import-heading"><div><h2 id="constituent-import-heading">Import constituent records</h2><p>Review a CSV before adding or updating records in this organization.</p></div><button type="button" className="prod-secondary" disabled={locked} onClick={()=>{if(!operation.current&&!pendingOutcome.current&&!pendingReversal.current)onClose?.();}}>{completed?'Return to directory':'Close import'}</button></header>
  {completed?<section className="constituent-import-result"><div role="status"><h3>{completed.reversal?'Historical import':'Import complete'}</h3><p>{completed.reversal?<>This import originally added {completed.insertedCount} records and has since been reversed.</>:<>{completed.insertedCount} new, {completed.updatedCount} updated and {completed.unchangedCount} unchanged or linked. The confirmed batch is reconciled.</>}</p></div><p className="constituent-party-id">Batch ID: <code>{completed.batchId}</code></p>{!completed.reversal&&completed.insertedCount>0&&completed.updatedCount===0&&completed.unchangedCount===0?<div className="constituent-import-actions"><button type="button" className="prod-secondary" disabled={locked} onClick={()=>inspectReversal(completed.batchId)}>Review this batch for reversal</button></div>:!completed.reversal?<p>Only batches containing new records without updates or links are eligible for reversal.</p>:null}</section>:null}
  <form className="constituent-import-form" aria-label="Prepare constituent import" onSubmit={previewFile}>
   <div className="constituent-import-fields">
    <label>Record type<select name="entityType" value={entityType} onChange={changeEntity} disabled={locked}>{Object.entries(TYPES).map(([key,item])=><option key={key} value={key}>{item.label}</option>)}</select></label>
    <label>Source system<input name="sourceSystem" autoComplete="off" maxLength={120} required placeholder="e.g. legacy-crm" value={sourceSystem} onChange={changeSource} disabled={locked} aria-describedby="import-source-help"/><small id="import-source-help">Reuse the exact source identifier for related files and later imports.</small></label>
   </div>
   <div className="constituent-import-template"><h3>CSV template</h3><code>{template.columns}</code><p>{template.help}</p><p>UTF-8 CSV, up to 1 MiB and 1,000 data rows. Do not include other personal data in the file.</p></div>
   <label>CSV file<input ref={fileInput} name="csvFile" type="file" accept=".csv,text/csv" onChange={selectFile} disabled={locked||!validSource(sourceSystem)} aria-describedby="import-file-help"/></label><small id="import-file-help">The selected file stays in this review only. Wimblo sends the exact CSV for preview and apply.</small>
   {fileName?<p className="constituent-file-name">Selected file: <strong>{fileName}</strong></p>:null}
   <div className="constituent-import-actions"><button type="submit" disabled={locked||!review.current||!validSource(sourceSystem)}>{busy==='preview'?'Checking file…':'Preview file'}</button></div>
  </form>
  {busy==='read'?<p role="status">Reading CSV…</p>:busy==='preview'?<p role="status">Checking the selected file…</p>:busy==='apply'?<p role="status">Applying the reviewed file…</p>:null}
  {error?<p className="constituent-import-error" role="alert">{error}</p>:null}
  {reviewable?<section className="constituent-import-preview" aria-label="Review import mapping conflicts">
   <h3>Review saved source mapping</h3><p>Review a mapping whose saved record changed. Accept only the current record you have checked; this does not import or overwrite the file.</p>
   <div className="constituent-import-actions"><button type="button" className="prod-secondary" disabled={locked} onClick={reviewMapping}>{busy==='review'?'Checking mappings…':'Review mapping conflicts'}</button></div>
   {mappingNotice?<p role="status">{mappingNotice}</p>:null}
   {conflict?<><dl className="constituent-import-counts constituent-mapping-facts"><div><dt>External key</dt><dd>{conflict.externalKey}</dd></div><div><dt>Record ID</dt><dd>{conflict.targetSubjectId}</dd></div><div><dt>Mapped version</dt><dd>{conflict.mappingTargetVersion}</dd></div><div><dt>Current version</dt><dd>{conflict.currentTargetVersion}</dd></div></dl>
   <label>Reason for accepting this exact current record<input name="reconciliationReason" value={reason} maxLength={500} minLength={10} disabled={locked} onChange={event=>setReason(event.target.value)}/></label><small>Provide a reason of at least 10 characters for the audit history.</small>
   <div className="constituent-import-actions"><button type="button" disabled={locked||reason.trim().length<10} onClick={reconcileMapping}>{busy==='reconcile'?'Saving review…':'Accept reviewed target version'}</button></div></>:null}
  </section>:null}
  <section className="constituent-import-preview" aria-label="Import review">
   <h3>Review and apply</h3>
   {preview?<>
    <dl className="constituent-import-counts">{[['Rows',preview.rowCount],['Valid',preview.validCount],['Invalid',preview.invalidCount],['New records',preview.insertedCount],['Updates',preview.updatedCount],['Unchanged or linked',preview.unchangedCount]].map(([label,value])=><div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    {Number.isSafeInteger(preview.ignoredColumnCount)&&preview.ignoredColumnCount>0?<p className="constituent-import-warning">This file contains {preview.ignoredColumnCount} extra {preview.ignoredColumnCount===1?'column':'columns'} that will not be imported. Remove or review those columns before applying.</p>:null}
    {preview.invalidCount>0?<p className="constituent-import-error">Fix the invalid rows and preview a corrected file. No records can be applied from this review.</p>:!ready?<p>No data rows are ready to apply. Choose a file with at least one row.</p>:<p>Review the proposed counts. Unchanged includes explicitly linked existing records. Source mappings are preserved; this is not a duplicate merge or a deletion.</p>}
    {issues.length>0?<div className="constituent-import-table"><table><caption>File issues{preview.invalidCount>issues.length?' (first '+issues.length+')':''}</caption><thead><tr><th scope="col">Row</th><th scope="col">Field</th><th scope="col">Issue</th></tr></thead><tbody>{issues.map((issue,index)=><tr key={index}><td>{Number.isSafeInteger(issue?.rowNumber)?issue.rowNumber:'—'}</td><td>{safeField(issue?.field)}</td><td>{issueLabel(safeCode(issue?.code))}</td></tr>)}</tbody></table></div>:null}
    {ready?<label className="constituent-import-confirm"><input type="checkbox" name="confirmImport" checked={confirmed} disabled={locked} onChange={acknowledge}/> I reviewed the proposed counts and want to apply this exact file</label>:null}
   </>:completed?null:<p>No preview yet. Select a source and CSV file, then preview its proposed changes.</p>}
   {uncertain?<p className="constituent-import-warning">The previous apply may have succeeded. Keep this review open and retry it to confirm the saved batch. Leaving the review will discard its retry key.</p>:null}
   <div className="constituent-import-actions"><button type="button" disabled={Boolean(busy)||reversalUncertain||!ready||!confirmed} onClick={apply}>{busy==='apply'?'Applying…':uncertain?'Retry apply':'Apply reviewed import'}</button></div>
  </section>
  <section className="constituent-import-preview" aria-labelledby="constituent-reversal-heading">
   <h3 id="constituent-reversal-heading" tabIndex={-1} ref={reversalHeading}>Reverse a previous import</h3>
   <p>Review a committed batch before retiring records it created. Only eligible, unchanged records without later dependencies can be retired; records and audit history are not deleted.</p>
   <form className="constituent-reversal-form" aria-label="Review previous import" onSubmit={event=>{event.preventDefault();return inspectReversal(reversalBatchId);}}>
    <label>Import batch ID<input name="reversalBatchId" autoComplete="off" maxLength={36} required value={reversalBatchId} onChange={changeReversalBatch} disabled={locked} aria-describedby="reversal-batch-help"/></label>
    <small id="reversal-batch-help">Use the batch ID from the confirmed import. You can also check a completed reversal with this ID.</small>
    <div className="constituent-import-actions"><button type="submit" className="prod-secondary" disabled={locked||!validBatchId(reversalBatchId.trim())}>{busy==='reversal-review'?'Checking batch…':'Review previous import'}</button></div>
   </form>
   {reversalErrorText?<p className="constituent-import-error" role="alert">{reversalErrorText}</p>:null}
   {reversalReceipt?<div role="status" className="constituent-import-result"><h3>Reversal confirmed</h3><p>{reversalReceipt.reversedCount} records retired ({TYPES[reversalReceipt.entityType].label}). Original import history and source mappings are retained; records were not deleted.</p><p className="constituent-party-id">Batch ID: <code>{reversalReceipt.batchId}</code></p><p>Confirmed at <time dateTime={new Date(reversalReceipt.reversedAt).toISOString()}>{new Date(reversalReceipt.reversedAt).toISOString()}</time></p></div>:null}
   {reversalReview?<>
    <p role="status"><strong>{reversalReview.reversedCount} records</strong> eligible for retirement ({TYPES[reversalReview.entityType].label}).</p>
    <p>This action will {reversalReview.entityType==='relationships'?'end the reviewed relationships':reversalReview.entityType==='contacts'?'retire the reviewed contact points':'mark the reviewed records inactive'}. It does not remove records or reverse a later correction.</p>
    <p>Review expires at <time dateTime={new Date(reversalReview.expiresAt).toISOString()}>{new Date(reversalReview.expiresAt).toISOString()}</time></p>
    <label>Reason for reversal<textarea name="reversalReason" value={reversalReason} minLength={10} maxLength={300} rows={3} disabled={locked} onChange={event=>{if(!operation.current&&!pendingReversal.current)setReversalReason(event.target.value);}} aria-describedby="reversal-reason-help"/></label>
    <small id="reversal-reason-help">Enter a reason between 10 and 300 characters for the audit history. Do not include personal or sensitive information.</small>
    <label className="constituent-import-confirm"><input type="checkbox" name="confirmReversal" checked={reversalConfirmed} disabled={locked} onChange={event=>{if(!operation.current&&!pendingReversal.current)setReversalConfirmed(event.target.checked);}}/> I reviewed this batch and want to retire exactly these records, keeping the original import history</label>
    <div className="constituent-import-actions"><button type="button" disabled={Boolean(busy)||uncertain||!reversalConfirmed||!validReason(reversalReason)} onClick={applyReversal}>{busy==='reversal-apply'?'Applying reversal…':reversalUncertain?'Retry reversal':'Apply reviewed reversal'}</button>{reversalUncertain?<button type="button" className="prod-secondary" disabled={Boolean(busy)} onClick={()=>inspectReversal(pendingReversal.current?.batchId||'',{checking:true})}>{busy==='reversal-status'?'Checking status…':'Check reversal status'}</button>:null}</div>
   </>:null}
   {reversalUncertain?<p className="constituent-import-warning" role="status">The previous reversal may have succeeded. Keep this review open to retry the exact request or check its saved receipt. If the page is reloaded, review the same batch ID before beginning another reversal.</p>:null}
   {reversalNotice?<p role="status">{reversalNotice}</p>:null}
  </section>
 </section>;
}
