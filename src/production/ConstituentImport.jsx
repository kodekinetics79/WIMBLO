import React,{useEffect,useRef,useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import {signInAgain,unconfirmedSignIn} from '../../shared/signInAgain.js';
import {ENTITY_FIELD_LABELS,ENTITY_MAPPINGS,IMPORT_LIMITS,encodeColumnMapping,expectedMappingSha256,normalizeEntityMapping,readPeopleCsv,suggestColumns} from '../../shared/peopleCsvMapping.js';
import {useWording} from './wording.jsx';
import {lower,resolveTerms} from '../../shared/organizationWording.js';
import {zonedTime} from './workspaceTime.js';
import './ImportHistory.css';
import './ImportColumns.css';
import './WorkspaceSystem.css';

const MAX_BYTES=IMPORT_LIMITS.maxBytes,MAX_SIZE=`${MAX_BYTES/1024/1024} MiB`;
const rowLimit=type=>type==='people'?IMPORT_LIMITS.maxRows:IMPORT_LIMITS.maxOtherRows;
const rowLimitText=type=>rowLimit(type).toLocaleString('en-US');
const typesFor=({person,organization})=>({
 people:{label:person.plural,columns:'external_key,display_name,first_name,last_name',help:`Use stable ${lower(person.singular)} identifiers from the source system. Optional existing_party_id links an exact matching active ${lower(person.singular)} in this organization by record ID, without overwriting it.`},
 organizations:{label:organization.plural,columns:'external_key,display_name,legal_name',help:`Use stable ${lower(organization.singular)} identifiers from the source system. Optional existing_party_id links an exact matching active ${lower(organization.singular)} in this organization by record ID, without overwriting it.`},
 contacts:{label:'Contact points',columns:'external_key,party_type,party_external_key,type,value',help:`Import ${lower(person.plural)} and ${lower(organization.plural)} first. Use the same source system and their external keys. party_type: people or organizations. type: email, phone, address or website. Contact preferences, verification and consent are not imported.`},
 relationships:{label:'Relationships',columns:'external_key,from_party_type,from_party_external_key,to_party_type,to_party_external_key,type,effective_from',help:'Both parties must already be imported in the same source system. Party types: people or organizations. type: employee, owner, member, parent, partner or other. effective_from: YYYY-MM-DD.'}
});
// The kinds of import are fixed; only their words follow the workspace.
const TYPES=Object.freeze(typesFor(resolveTerms()));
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
const validReversalCount=value=>Number.isSafeInteger(value)&&value>0&&value<=IMPORT_LIMITS.maxRows;
const usableReceipt=(receipt,batchId,entityType,count)=>Boolean(receipt&&receipt.batchId===batchId&&
 Object.hasOwn(TYPES,receipt.entityType)&&(!entityType||receipt.entityType===entityType)&&
 validReversalCount(receipt.reversedCount)&&(count===undefined||receipt.reversedCount===count)&&validTime(receipt.reversedAt));
const usableReversalReview=(review,batchId)=>Boolean(review&&review.batchId===batchId&&Object.hasOwn(TYPES,review.entityType)&&
 validReversalCount(review.reversedCount)&&(review.reversal!==undefined
  ?usableReceipt(review.reversal,batchId,review.entityType,review.reversedCount)
  :typeof review.reviewedToken==='string'&&review.reviewedToken.length>0&&review.reviewedToken.length<=8192&&validTime(review.expiresAt)&&Date.parse(review.expiresAt)>Date.now()));
const validReason=value=>value.trim().length>=10&&value.trim().length<=300;
const matchesColumns=(result,review)=>!review.file.mapping||
 (SHA.test(review.mappingSha256)&&result?.mappingSha256===review.mappingSha256);
const columnMismatch='Could not verify the selected CSV columns. Check the mapping and preview the file again.';
const usableBatch=(batch,review)=>Boolean(batch&&matchesColumns(batch,review)&&UUID.test(batch.batchId)&&SHA.test(batch.sourceSha256)&&
 Number.isSafeInteger(batch.version)&&batch.version>0&&['previewed','committed'].includes(batch.status)&&
 COUNT_KEYS.every(key=>Number.isSafeInteger(batch[key])&&batch[key]>=0)&&batch.rowCount<=rowLimit(review.entityType)&&
 batch.validCount+batch.invalidCount===batch.rowCount&&batch.insertedCount+batch.updatedCount+batch.unchangedCount===batch.validCount&&
 (batch.status!=='committed'||batch.invalidCount===0)&&
 (batch.entityType===undefined||batch.entityType===review.entityType)&&
 (batch.sourceSystem===undefined||batch.sourceSystem===review.sourceSystem)&&
 (batch.reversal===undefined||(batch.status==='committed'&&batch.updatedCount===0&&batch.unchangedCount===0&&usableReceipt(batch.reversal,batch.batchId,review.entityType,batch.insertedCount))));
const canApply=batch=>batch?.status==='previewed'&&batch.invalidCount===0&&batch.validCount>0;
const errorStatus=error=>error?.status??0;
const uncertainError=error=>errorStatus(error)===0||errorStatus(error)>=500||error?.code==='UNREADABLE_RESPONSE';
const historyFields=['batchId','entityType','createdAt','committedAt','insertedCount','updatedCount','unchangedCount','reversedAt'];
const historyDate=value=>validTime(value)&&new Date(value).toISOString().slice(0,19)===value.slice(0,19);
function usableHistory(result,trail){
 const {batches,nextBefore}=result??{};
 if(!Array.isArray(batches)||batches.length>10||Object.keys(result).length!==2||
    !(nextBefore===null||validBatchId(nextBefore)&&nextBefore===batches.at(-1)?.batchId))return false;
 const seen=new Set(trail.map(id=>id.toLowerCase()));
 for(const [index,batch] of batches.entries()){
  if(!batch||Object.keys(batch).length!==historyFields.length||!historyFields.every(key=>Object.hasOwn(batch,key)))return false;
  const {batchId,entityType,createdAt,committedAt,insertedCount,updatedCount,unchangedCount,reversedAt}=batch;
  if(!validBatchId(batchId)||seen.has(batchId.toLowerCase())||typeof entityType!=='string'||!Object.hasOwn(TYPES,entityType)||
     !historyDate(createdAt)||!historyDate(committedAt)||Date.parse(createdAt)>Date.parse(committedAt)||
     ![insertedCount,updatedCount,unchangedCount].every(n=>Number.isSafeInteger(n)&&n>=0)||
     !validReversalCount(insertedCount+updatedCount+unchangedCount))return false;
  if(reversedAt!==null&&(!historyDate(reversedAt)||updatedCount||unchangedCount||Date.parse(reversedAt)<Date.parse(committedAt)))return false;
  const previous=batches[index-1];
  // The database may distinguish timestamps that serialize to the same millisecond.
  if(previous&&Date.parse(previous.createdAt)<Date.parse(createdAt))return false;
  seen.add(batchId.toLowerCase());
 }
 return true;
}
function historyError(error){
 if(signInAgain(error))return signInAgain(error);
 switch(errorStatus(error)){
  case 401:return 'Your session expired. Sign in again to browse imports.';
  case 403:return 'Import history is unavailable. Check your role and sign in again.';
  case 429:return 'Too many requests. Wait a moment before retrying.';
  default:return 'Could not load import history. Try again or enter a batch ID.';
 }
}
function requestError(error,stage){
 const status=errorStatus(error);
 if(status===401)return 'Your session expired. Sign in again before starting an import review.';
 if(signInAgain(error))return signInAgain(error);
 if(status===403)return 'The import was not authorized. Check your role, or confirm your identity by signing in again.';
 if(status===409)return stage==='apply'?'The import review is stale. Preview the exact file again before applying.':'The import conflicts with saved source mappings or existing records. Review the source and its external keys before trying again.';
 // Header refusals name the columns, so they are shown as sent.
 if(status===400&&/^CSV (required header|contains an unsupported header)/.test(error.message))return error.message;
 if(status===400||status===422)return 'The file was not accepted. Verify the required columns, values, row limit and source system.';
 if(status===413)return `The file exceeds the allowed size of ${MAX_SIZE}.`;
 if(status===429)return 'Too many requests. Wait a moment and retry.';
 return stage==='apply'?'The import was not confirmed. Retry the same reviewed file.':'Could not complete the preview. Retry the same file.';
}
function reversalError(error,stage){
 if(signInAgain(error))return signInAgain(error);
 const status=errorStatus(error);
 if(status===401)return 'Your session expired. Sign in again, then review the batch.';
 if(status===403)return 'The reversal was not authorized. Verify your role or recent sign-in before retrying.';
 if(status===404)return 'The batch was not found in this organization.';
 if(status===409)return stage==='apply'?'The reviewed batch is no longer eligible, changed, or the review expired. Review the batch again before applying.':'This batch cannot be reversed now. Only unchanged records created by one eligible import, without later dependencies or changes, can be reversed.';
 if(status===429)return 'Too many requests. Wait a moment and retry.';
 if(status===400||status===422)return 'The reversal request was not accepted. Review the batch and your reason again.';
 return 'Could not confirm the reversal review. Try again.';
}

// Open the mapping only when the template cannot be used and another system's names were recognized.
// A file with record links stays on the template, the only mode that reads them.
function recognizedColumns(entityType,headers){
 const names=Object.values(ENTITY_MAPPINGS[entityType]);
 if(headers.includes('existing_party_id')||names.every(name=>headers.includes(name)))return null;
 const found=suggestColumns(entityType,headers);
 return Object.values(found).some(name=>name&&!names.includes(name))?found:null;
}
function mappedFile(entityType,file,mapping){
 if(!mapping)return {...file,mapping:null,encoded:null};
 try{
  const complete=normalizeEntityMapping(entityType,mapping,file.headers);
  return {...file,mapping:complete,encoded:encodeColumnMapping(complete)};
 }
 catch{return {...file,mapping,encoded:null}; /* Keep incomplete selections editable and block preview. */}
}
function csvHeaders(item){
 const headers={'Content-Type':'text/csv','X-Entity-Type':item.entityType,'X-Source-System':item.sourceSystem};
 if(item.file.mapping)headers['X-Column-Mapping']=item.file.encoded;
 return headers;
}
function headers(item){return {...csvHeaders(item),'Idempotency-Key':item.idempotencyKey};}

// Raw CSV and its idempotency key live only in the mounted, tenant-bound review.
// No upload, draft, or session storage is created on the client.
export default function ConstituentImport({client,permitted=false,onClose,onApplied,initialReversalBatchId='',timeZone,locale}){
 const historyTime=value=>zonedTime(value,timeZone,locale,'medium');
 const {terms}=useWording(),types=typesFor(terms);
 const [entityType,setEntityType]=useState('people'),[sourceSystem,setSourceSystem]=useState(''),[selectedFile,setSelectedFile]=useState(null),
  [preview,setPreview]=useState(null),[confirmed,setConfirmed]=useState(false),[busy,setBusy]=useState(''),
  [error,setError]=useState(''),[completed,setCompleted]=useState(null),[uncertain,setUncertain]=useState(false),
  [reviewable,setReviewable]=useState(false),[conflict,setConflict]=useState(null),[reason,setReason]=useState(''),[mappingNotice,setMappingNotice]=useState('');
 const [reversalBatchId,setReversalBatchId]=useState(()=>validBatchId(initialReversalBatchId)?initialReversalBatchId:''),[reversalReview,setReversalReview]=useState(null),
  [reversalReason,setReversalReason]=useState(''),[reversalConfirmed,setReversalConfirmed]=useState(false),
  [reversalUncertain,setReversalUncertain]=useState(false),[reversalReceipt,setReversalReceipt]=useState(null),[reversalNotice,setReversalNotice]=useState(''),[reversalErrorText,setReversalErrorText]=useState('');
 const review=useRef(null),operation=useRef(null),active=useRef(true),fileInput=useRef(null),pendingOutcome=useRef(false);
 const heading=useRef(null),pendingReversal=useRef(null),reviewedReversal=useRef(null),reversalHeading=useRef(null);
 const [historyPage,setHistoryPage]=useState(null);
 const [historySearch,setHistorySearch]=useState('');
 const historyControl=useRef(null),historyHeading=useRef(null),historyRequest=useRef(null);
 const allowed=permitted&&!client?.synthetic;
 const hold=useLoadFocus();
 useEffect(()=>{active.current=true;return()=>{active.current=false;operation.current?.abort();review.current=null;pendingOutcome.current=false;pendingReversal.current=null;reviewedReversal.current=null;};},[]);
 useEffect(()=>{if(allowed)(validBatchId(initialReversalBatchId)?reversalHeading:heading).current?.focus();},[allowed,initialReversalBatchId]);
 useEffect(()=>{
  setHistoryPage(null);
  return ()=>{
   const controller=historyRequest.current;
   if(controller){controller.abort();historyRequest.current=null;finish(controller);}
  };
 },[client,allowed]);
 useEffect(()=>{
  // The wait is shown on the history control; what the person does from there counts as moving.
  if(busy==='history'){historyControl.current?.focus();hold.start();return;}
  const free=hold.claim();
  if(free&&historyPage)historyHeading.current?.focus();
 },[busy,historyPage]);
 function clearApproval(){
  setPreview(null);setConfirmed(false);setCompleted(null);setError('');setReviewable(false);setConflict(null);setReason('');setMappingNotice('');
 }
 function resetFile(clearInput=true){
  review.current=null;pendingOutcome.current=false;setSelectedFile(null);setUncertain(false);clearApproval();
  if(clearInput&&fileInput.current)fileInput.current.value='';
 }
 function changeEntity(event){if(!allowed||operation.current||pendingOutcome.current||pendingReversal.current)return;resetFile();setEntityType(event.target.value);}
 function changeSource(event){if(!allowed||operation.current||pendingOutcome.current||pendingReversal.current)return;resetFile();setSourceSystem(event.target.value);}
 function start(kind){
  if(!active.current||!allowed||operation.current||(pendingReversal.current&&!['reversal-apply','reversal-status'].includes(kind))||(pendingOutcome.current&&kind!=='apply'))return null;
  const controller=new AbortController();
  operation.current=controller;setBusy(kind);
  if(kind!=='history'){
   setHistoryPage(null);
   if(kind.startsWith('reversal-'))setReversalErrorText('');else setError('');
  }
  return controller;
 }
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
  if(!Number.isSafeInteger(file.size)||file.size<1||file.size>MAX_BYTES){if(fileInput.current)fileInput.current.value='';setError(`Choose a nonempty CSV file no larger than ${MAX_SIZE}.`);return;}
  const controller=start('read');
  if(!controller)return;
  try{
   const bytes=await file.arrayBuffer();
   if(!isCurrent(controller))return;
   if(bytes.byteLength!==file.size||bytes.byteLength>MAX_BYTES)throw new Error('File size changed');
   // Preserve a UTF-8 BOM, if present, in the exact source body; parsing can trim the header.
   const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
   if(!text.trim())throw new Error('Empty file');
   const {headers,matrix}=readPeopleCsv(text);
   if(matrix.length-1>rowLimit(entityType))throw new Error('Too many rows');
   const selected=mappedFile(entityType,{name:file.name,headers},recognizedColumns(entityType,headers));
   review.current={text,file:selected,idempotencyKey:newKey(),sourceSystem:sourceSystem.trim(),entityType,batch:null,confirmed:false};
   setSelectedFile(selected);
  }catch{if(isCurrent(controller)){
   if(fileInput.current)fileInput.current.value='';
   setError(`Choose a readable, nonempty UTF-8 CSV file with distinct column names and no more than ${rowLimitText(entityType)} data rows. Check the quotes and column lengths.`);
  }}
  finally{finish(controller);}
 }
 function changeColumns(mapping){
  const item=review.current;
  if(!allowed||!item||item.file!==selectedFile||operation.current||pendingOutcome.current||pendingReversal.current)return;
  // Each edit starts a separate review, including switches back to the standard template.
  const file=mappedFile(item.entityType,selectedFile,mapping);
  review.current={text:item.text,entityType:item.entityType,sourceSystem:item.sourceSystem,file,idempotencyKey:newKey(),batch:null,confirmed:false};
  setSelectedFile(file);clearApproval();
 }
 async function previewFile(event){
  event.preventDefault();
  const item=review.current;
  if(!allowed||!item||pendingOutcome.current||(item.file.mapping&&!item.file.encoded))return;
  const controller=start('preview');
  if(!controller)return;
  item.batch=null;item.confirmed=false;item.conflict=null;item.reviewable=false;clearApproval();
  try{
   if(item.file.mapping){
    const expected=await expectedMappingSha256(item.entityType,item.file.mapping,item.file.headers);
    if(!isCurrent(controller,item))return;
    item.mappingSha256=expected;
   }
   const result=await client.request('/crm/imports/preview',{method:'POST',body:item.text,headers:headers(item),signal:controller.signal});
   if(!isCurrent(controller,item))return;
   const batch=result?.batch;
   if(!usableBatch(batch,item)){
    setError(matchesColumns(batch,item)?requestError(null,'preview'):columnMismatch);return;
   }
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
   const result=await client.request('/crm/imports/mappings/review',{method:'POST',body:item.text,signal:controller.signal,headers:csvHeaders(item)});
   if(!isCurrent(controller,item))return;
   if(!matchesColumns(result,item)){setError(columnMismatch);return;}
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
    batch.version!==prepared.version+1||batch.sourceSha256!==prepared.sourceSha256||COUNT_KEYS.some(key=>batch[key]!==prepared[key]))throw new Error('Unconfirmed commit response');
   complete(batch);
  }catch(e){
   if(isCurrent(controller,item)){
    // An exact retry may find an expired preview. Re-read that key under
    // the batch lock before allowing a fresh review or confirming a commit.
    if(pendingOutcome.current&&errorStatus(e)===409){
     let saved;
     try{
      const response=await client.request('/crm/imports/preview',{method:'POST',body:item.text,headers:headers(item),signal:controller.signal});
      saved=response?.batch;
     }catch{ /* Keep the original request locked until the server confirms it. */ }
     if(!isCurrent(controller,item))return;
     if(usableBatch(saved,item)&&saved.batchId===prepared.batchId&&saved.sourceSha256===prepared.sourceSha256&&
        COUNT_KEYS.every(key=>saved[key]===prepared[key])){
      if(saved.status==='committed'&&saved.version===prepared.version+1){complete(saved);return;}
      if(saved.status==='previewed'&&saved.version===prepared.version){
       pendingOutcome.current=false;setUncertain(false);
      }
     }
    }
    if(uncertainError(e)||pendingOutcome.current){
     // The transaction may have committed even without a response. Never allocate
     // a second key until its outcome is known; replay this exact prepared batch.
     pendingOutcome.current=true;setUncertain(true);
     setError(unconfirmedSignIn(e,'Could not confirm the import outcome.','check the import history to see whether it was saved')||'Could not confirm the import outcome. Retry apply with the same reviewed file to check the result. Do not import it again with a different key.'+(errorStatus(e)===403?' Your import is not authorized; verify your role or recent sign-in.':''));
    }else{
     if(errorStatus(e)===409){
      item.batch=null;item.confirmed=false;item.idempotencyKey=newKey();setPreview(null);setConfirmed(false);item.reviewable=['people','organizations'].includes(item.entityType);setReviewable(item.reviewable);
     }
     setError(requestError(e,'apply'));
    }
   }
  }finally{finish(controller);}
 }
 async function browseImports(trail=[]){
  const controller=start('history');
  if(!controller)return;
  historyRequest.current=controller;
  setHistorySearch('');
  setHistoryPage(null);
  try{
   const before=trail.at(-1);
   const result=await client.request('/crm/imports/history'+(before?'?before='+encodeURIComponent(before):''),{method:'GET',signal:controller.signal});
   if(!isCurrent(controller))return;
   if(!usableHistory(result,trail))throw new Error('Invalid history');
   hold.settle();
   setHistoryPage({batches:result.batches,nextBefore:result.nextBefore,trail});
  }catch(e){
   if(isCurrent(controller)){hold.settle();setHistoryPage({error:historyError(e),trail});}
  }finally{
   if(historyRequest.current===controller)historyRequest.current=null;
   finish(controller);
  }
 }
 function closeHistory(){
  const controller=historyRequest.current;
  if(controller){
   controller.abort();
   historyRequest.current=null;
   finish(controller);
  }
  setHistoryPage(null);
  historyControl.current?.focus();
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
 async function inspectReversal(batchId,{checking=false,summary}={}){
  const requested=batchId.trim().toLowerCase(),pending=pendingReversal.current;
  if(!validBatchId(requested)||checking&&pending?.batchId!==requested||!checking&&pending)return;
  const controller=start(checking?'reversal-status':'reversal-review');
  if(!controller)return;
  if(!checking){resetReversalReview();setReversalBatchId(requested);}
  try{
   const {review:result}=await client.request(`/crm/imports/${requested}/reversal/review`,{method:'POST',body:{},signal:controller.signal});
   if(!isCurrent(controller))return;
   if(!usableReversalReview(result,requested)||checking&&(result.entityType!==pending.entityType||result.reversedCount!==pending.reversedCount))throw new Error('Invalid reversal review');
   if(summary&&(summary.entityType!==result.entityType||summary.insertedCount!==result.reversedCount||
     summary.updatedCount||summary.unchangedCount||summary.reversedAt&&summary.reversedAt!==result.reversal?.reversedAt)){
    throw new Error('Reversal does not match import history');
   }
   if(completed?.batchId===requested&&(result.reversedCount!==completed.insertedCount||completed.updatedCount!==0||completed.unchangedCount!==0||completed.entityType&&result.entityType!==completed.entityType))throw new Error('Reversal does not match the committed import');
   if(result.reversal){recordReversal(result.reversal);}
   else if(checking&&pending.rejected){
    // A rejected replay plus a fresh, locked review confirms no receipt.
    pendingReversal.current=null;setReversalUncertain(false);resetReversalReview();
    reviewedReversal.current=result;setReversalReview(result);
    setReversalNotice('The previous request was rejected. Review the batch again and confirm before applying.');
   }
   else if(checking){setReversalNotice('No confirmed reversal receipt was returned. Retry the same request to confirm its outcome. Do not start a second reversal.');}
   else {reviewedReversal.current=result;setReversalReview(result);}
   reversalHeading.current?.focus();
  }catch(e){if(isCurrent(controller)){
   reversalHeading.current?.focus();
   setReversalErrorText(checking?unconfirmedSignIn(e,'Could not confirm reversal status.','check the import history to see whether it was saved')||'Could not confirm reversal status. Keep the exact request and retry when access is restored.':reversalError(e,'review'));
  }}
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
   if(existing&&errorStatus(e)===409){
    prepared.rejected=true;
    setReversalUncertain(true);setReversalErrorText('The retry was rejected. Check reversal status to retrieve a receipt or review the batch again.');
   }else if(existing||uncertainError(e)){
    setReversalUncertain(true);setReversalErrorText(unconfirmedSignIn(e,'Could not confirm the reversal outcome.','check the import history to see whether it was saved')||'Could not confirm the reversal outcome. Retry the same request or check the saved receipt. Do not start a new reversal.'+(errorStatus(e)===403?' Verify your role or recent sign-in.':''));
   }else{
    pendingReversal.current=null;setReversalConfirmed(false);
    if([400,404,409,422].includes(errorStatus(e)))resetReversalReview();
    setReversalErrorText(reversalError(e,'apply'));
   }
  }}finally{finish(controller);}
 }
 const locked=Boolean(busy)||uncertain||reversalUncertain,ready=canApply(preview),template=types[entityType]||types.people;
 const mapping=selectedFile?.mapping;
 const canLink=entityType==='people'||entityType==='organizations';
 const ignored=mapping?selectedFile.headers.length-Object.keys(mapping).length:0;
 const choices=mapping?Object.values(mapping).filter(Boolean):[];
 const reused=choices.filter((name,index)=>choices.indexOf(name)!==index);
 const query=historySearch.trim().toLowerCase();
 const matches=historyPage?.batches?.filter(row=>[row.batchId,types[row.entityType].label,
  row.createdAt,row.committedAt,row.reversedAt,historyTime(row.committedAt)]
  .some(text=>text?.toLowerCase().includes(query)))??[];
 const issues=Array.isArray(preview?.errors)?preview.errors.slice(0,100):[];
 if(!allowed)return <section className="prod-state"><h2>Import unavailable</h2><p>Only an authorized workspace owner or administrator may import production records.</p></section>;
 return <section className="constituent-import" aria-labelledby="constituent-import-heading" aria-busy={Boolean(busy)}>
  <header className="constituent-import-heading"><div><h2 id="constituent-import-heading" ref={heading} tabIndex={-1}>Import {lower(terms.constituent.singular)} records</h2><p>Review a CSV before adding or updating records in this organization.</p></div><button type="button" className="prod-secondary" disabled={locked} onClick={()=>{if(!operation.current&&!pendingOutcome.current&&!pendingReversal.current)onClose?.();}}>{completed?'Return to directory':'Close import'}</button></header>
  {completed?<section className="constituent-import-result"><div role="status"><h3>{completed.reversal?'Historical import':'Import complete'}</h3><p>{completed.reversal?<>This import originally added {completed.insertedCount} records and has since been reversed.</>:<>{completed.insertedCount} new, {completed.updatedCount} updated and {completed.unchangedCount} unchanged or linked. The confirmed batch is reconciled.</>}</p></div><p className="constituent-party-id">Batch ID: <code>{completed.batchId}</code></p>{!completed.reversal&&completed.insertedCount>0&&completed.updatedCount===0&&completed.unchangedCount===0?<div className="constituent-import-actions"><button type="button" className="prod-secondary" disabled={locked} onClick={()=>inspectReversal(completed.batchId)}>Review this batch for reversal</button></div>:!completed.reversal?<p>Only batches containing new records without updates or links are eligible for reversal.</p>:null}</section>:null}
  <form className="constituent-import-form" aria-label={`Prepare ${lower(terms.constituent.singular)} import`} onSubmit={previewFile}>
   <div className="constituent-import-fields">
    <label htmlFor="constituent-type">Record type<select id="constituent-type" name="entityType" value={entityType} onChange={changeEntity} disabled={locked}>{Object.entries(types).map(([key,item])=><option key={key} value={key}>{item.label}</option>)}</select></label>
    <div><label>Source system<input name="sourceSystem" autoComplete="off" maxLength={120} required placeholder="e.g. legacy-crm" value={sourceSystem} onChange={changeSource} disabled={locked} aria-describedby="import-source-help"/></label><small id="import-source-help">Reuse this identifier for related files and later imports.</small></div>
   </div>
   <div className="constituent-import-template"><h3>CSV template</h3><code>{template.columns}</code><p>{template.help}</p><p>UTF-8 CSV, up to {MAX_SIZE} and {rowLimitText(entityType)} data rows. Do not include other personal data in the file.</p>
    <a href={'data:text/csv;charset=utf-8,'+encodeURIComponent(template.columns+'\r\n')} download={`${entityType}-import.csv`}>Download CSV template</a></div>
   <label>CSV file<input ref={fileInput} name="csvFile" type="file" accept=".csv,text/csv" onChange={selectFile} disabled={locked||!validSource(sourceSystem)} aria-describedby="import-file-help"/></label><small id="import-file-help">The selected file stays in this review only. Wimblo sends the exact CSV for preview and apply.</small>
   {selectedFile?<>
    <p className="constituent-file-name">Selected file: <strong>{selectedFile.name}</strong></p>
    <label className="constituent-import-confirm">
     <input name="mapCsvColumns" type="checkbox" checked={Boolean(mapping)} disabled={locked}
      aria-describedby="import-column-help" onChange={event=>changeColumns(event.target.checked?suggestColumns(entityType,selectedFile.headers):null)}/>
     Map CSV columns
    </label>
    {mapping?<fieldset className="import-columns" aria-describedby="import-column-help">
     <legend>CSV column mapping</legend>
     <p id="import-column-help">Choose a different CSV column for each field. Template names and common export names are filled in; check each one.</p>
     {canLink?<p>Linking existing records by ID requires the standard template. With column mapping on, existing_party_id is treated as text only if selected.</p>:null}
     <div className="import-column-fields">
      {Object.entries(ENTITY_FIELD_LABELS[entityType]).map(([field,label])=><label key={field} htmlFor={'import-column-'+field}>{label}
       <select id={'import-column-'+field} name={'importColumn-'+field} value={mapping[field]} required disabled={locked}
        aria-invalid={reused.includes(mapping[field])||undefined} aria-describedby="import-column-status"
        onChange={event=>changeColumns({...mapping,[field]:event.target.value})}>
        <option value="">Choose a column</option>
        {selectedFile.headers.map(name=><option key={name} value={name}>{name}</option>)}
       </select>
      </label>)}
     </div>
     <p role="status" id="import-column-status">{ignored<0?'This file has too few columns. Choose a file with a column for every field.':
      reused.length?'Choose a different CSV column for each field. A column is selected more than once.':
      !selectedFile.encoded?'Select a column for every field before previewing.':
      ignored+' '+(ignored===1?'column':'columns')+' will be ignored.'}</p>
    </fieldset>:<>
     <small id="import-column-help">Use this if your column names differ from the CSV template.</small>
     {canLink&&selectedFile.headers.includes('existing_party_id')?<p className="constituent-import-warning" role="status">This file includes existing_party_id. The standard template uses those IDs to link matching existing records. Check the IDs before previewing.</p>:null}
    </>}
   </>:null}
   <div className="constituent-import-actions"><button type="submit" disabled={locked||!review.current||!validSource(sourceSystem)||Boolean(mapping&&!selectedFile.encoded)}>{busy==='preview'?'Checking file…':'Preview file'}</button></div>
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
   <div className="constituent-import-actions">
    <button type="button" className="prod-secondary" ref={historyControl}
     aria-expanded={Boolean(historyPage)||busy==='history'} aria-controls="import-history"
     disabled={locked&&busy!=='history'} onClick={historyPage||busy==='history'?closeHistory:()=>browseImports()}>
     {busy==='history'?'Cancel loading':historyPage?'Close history':'Browse imports'}
    </button>
   </div>
   <section id="import-history" aria-label="Import history" hidden={!historyPage&&busy!=='history'}>
    {busy==='history'?<p role="status">Loading import history…</p>:null}
    {historyPage?<div className="import-history">
     <h4 ref={historyHeading} tabIndex={-1}>Import history · Page {historyPage.trail.length+1}</h4>
     {historyPage.error?<>
      <p role="alert" className="constituent-import-error">{historyPage.error}</p>
      <div className="constituent-import-actions"><button type="button" className="prod-secondary" disabled={locked} onClick={()=>browseImports(historyPage.trail)}>Retry history</button></div>
     </>:<>
      {historyPage.batches.length?<><p>Committed imports, newest preview first. Review a batch to check whether it can still be reversed.</p>
       <label>Search this page by type, date or batch ID
        <input type="search" name="importHistorySearch" maxLength={80} autoComplete="off" value={historySearch} onChange={event=>setHistorySearch(event.target.value)}/>
       </label>
       {query?<p role="status">{matches.length?`${matches.length} of ${historyPage.batches.length} imports`:'No matches on this page.'}</p>:null}
       <ol>{matches.map(batch=><li key={batch.batchId}>
        <div>
         <p id={'history-summary-'+batch.batchId}><strong>{types[batch.entityType].label}</strong> · Committed <time dateTime={batch.committedAt}>{historyTime(batch.committedAt)}</time></p>
         <p>Previewed <time dateTime={batch.createdAt}>{historyTime(batch.createdAt)}</time></p>
         <p>{batch.insertedCount} new, {batch.updatedCount} updated and {batch.unchangedCount} unchanged or linked</p>
         {batch.reversedAt?<p><strong>Reversed</strong> <time dateTime={batch.reversedAt}>{historyTime(batch.reversedAt)}</time></p>:null}
         <p className="constituent-party-id" id={'history-id-'+batch.batchId}>Batch ID: <code>{batch.batchId}</code></p>
        </div>
        <button type="button" className="prod-secondary" disabled={locked}
         aria-describedby={'history-summary-'+batch.batchId+' history-id-'+batch.batchId}
         onClick={()=>inspectReversal(batch.batchId,{summary:batch})}>{batch.reversedAt?'View receipt':'Review batch'}</button>
       </li>)}</ol></>:<p role="status">{historyPage.trail.length?'No older imports found.':'No committed imports yet.'}</p>}
      {historyPage.trail.length||historyPage.nextBefore?<div className="constituent-import-actions">
       <button type="button" className="prod-secondary" disabled={locked||!historyPage.trail.length} onClick={()=>browseImports(historyPage.trail.slice(0,-1))}>Newer imports</button>
       <button type="button" className="prod-secondary" disabled={locked||!historyPage.nextBefore} onClick={()=>browseImports([...historyPage.trail,historyPage.nextBefore])}>Older imports</button>
      </div>:null}
     </>}
    </div>:null}
   </section>
   <form className="constituent-reversal-form" aria-label="Review previous import" onSubmit={event=>{event.preventDefault();return inspectReversal(reversalBatchId);}}>
    <label>Import batch ID<input name="reversalBatchId" autoComplete="off" maxLength={36} required value={reversalBatchId} onChange={changeReversalBatch} disabled={locked} aria-describedby="reversal-batch-help"/></label>
    <small id="reversal-batch-help">Use the batch ID from the confirmed import. You can also check a completed reversal with this ID.</small>
    <div className="constituent-import-actions"><button type="submit" className="prod-secondary" disabled={locked||!validBatchId(reversalBatchId.trim())}>{busy==='reversal-review'?'Checking batch…':'Review previous import'}</button></div>
   </form>
   {reversalErrorText?<p className="constituent-import-error" role="alert">{reversalErrorText}</p>:null}
   {reversalReceipt?<div role="status" className="constituent-import-result"><h3>Reversal confirmed</h3><p>{reversalReceipt.reversedCount} records retired ({types[reversalReceipt.entityType].label}). Original import history and source mappings are retained; records were not deleted.</p><p className="constituent-party-id">Batch ID: <code>{reversalReceipt.batchId}</code></p><p>Confirmed at <time dateTime={new Date(reversalReceipt.reversedAt).toISOString()}>{historyTime(reversalReceipt.reversedAt)}</time></p></div>:null}
   {reversalReview?<>
    <p role="status"><strong>{reversalReview.reversedCount} records</strong> eligible for retirement ({types[reversalReview.entityType].label}).</p>
    <p>This action will {reversalReview.entityType==='relationships'?'end the reviewed relationships':reversalReview.entityType==='contacts'?'retire the reviewed contact points':'mark the reviewed records inactive'}. It does not remove records or reverse a later correction.</p>
    <p>Review expires at <time dateTime={new Date(reversalReview.expiresAt).toISOString()}>{historyTime(reversalReview.expiresAt)}</time></p>
    <label>Reason for reversal<textarea name="reversalReason" value={reversalReason} minLength={10} maxLength={300} rows={3} disabled={locked} onChange={event=>{if(!operation.current&&!pendingReversal.current)setReversalReason(event.target.value);}} aria-describedby="reversal-reason-help"/></label>
    <small id="reversal-reason-help">Enter a reason between 10 and 300 characters for the audit history. Do not include personal or sensitive information.</small>
    <label className="constituent-import-confirm"><input type="checkbox" name="confirmReversal" checked={reversalConfirmed} disabled={locked} onChange={event=>{if(!operation.current&&!pendingReversal.current)setReversalConfirmed(event.target.checked);}}/> I reviewed this batch and want to retire exactly these records</label>
    <div className="constituent-import-actions"><button type="button" disabled={Boolean(busy)||uncertain||!reversalConfirmed||!validReason(reversalReason)} onClick={applyReversal}>{busy==='reversal-apply'?'Applying reversal…':reversalUncertain?'Retry reversal':'Apply reviewed reversal'}</button>{reversalUncertain?<button type="button" className="prod-secondary" disabled={Boolean(busy)} onClick={()=>inspectReversal(pendingReversal.current?.batchId||'',{checking:true})}>{busy==='reversal-status'?'Checking status…':'Check reversal status'}</button>:null}</div>
   </>:null}
   {reversalUncertain?<p className="constituent-import-warning" role="status">The previous reversal may have succeeded. Keep this review open to retry the exact request or check its saved receipt. If the page is reloaded, review the same batch ID before beginning another reversal.</p>:null}
   {reversalNotice?<p role="status">{reversalNotice}</p>:null}
  </section>
 </section>;
}
