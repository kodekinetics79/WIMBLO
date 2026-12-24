import React,{useEffect,useRef,useState} from 'react';
import {formatMoney} from './fundraisingMoney.js';

const today=()=>new Date().toISOString().slice(0,10);
const yearStart=()=>`${new Date().getUTCFullYear()}-01-01`;
export const createImportReview=(fileName,source,idempotencyKey=crypto.randomUUID())=>({fileName,source,idempotencyKey});
const allows=(module,action)=>Array.isArray(module?.capabilities)?module.capabilities.includes(action):module?.capabilities?.[action]===true;

// What the report builder may offer. This mirrors DATASETS in server/production/crmReportingService.js (a test pins the names, types and packs).
// Every field is [label, type]; an 'integer' ending in Cents is money. The server stays the authority: it re-validates everything.
const fields=list=>Object.freeze(Object.fromEntries(list.map(([name,label,type])=>[name,Object.freeze({label,type})])));
export const REPORT_DATASETS=Object.freeze({
  parties:Object.freeze({label:'People and organizations',pack:'core',pulse:'Relationship pulse',defaultColumns:['displayName','status'],
    fields:fields([['displayName','Name','text'],['status','Status','text'],['createdAt','Created','date']])}),
  opportunities:Object.freeze({label:'Opportunities',pack:'sales',pulse:'Pipeline pulse',defaultColumns:['name','status','amountCents','currency'],
    fields:fields([['name','Name','text'],['status','Status','text'],['amountCents','Amount','integer'],['currency','Currency','text'],['probability','Probability','integer'],
      ['expectedCloseDate','Expected close date','date'],['createdAt','Created','date']])}),
  gifts:Object.freeze({label:'Gifts',pack:'fundraising',pulse:'Giving pulse',defaultColumns:['giftDate','amountCents','currency','status','giftType','paymentMethod'],
    fields:fields([['giftType','Gift type','text'],['paymentMethod','Payment method','text'],['giftKind','Gift kind','text'],['status','Status','text'],['currency','Currency','text'],
      ['externalRef','External reference','text'],['amountCents','Amount','integer'],['giftDate','Gift date','date'],['acknowledgedOn','Acknowledged on','date'],['partyId','Donor ID','id'],
      ['campaignId','Campaign ID','id'],['pledgeId','Pledge ID','id'],['createdAt','Created','date']])}),
  pledges:Object.freeze({label:'Pledges',pack:'fundraising',pulse:'Pledge pulse',defaultColumns:['name','startDate','amountCents','currency','status','frequency'],
    fields:fields([['name','Name','text'],['status','Status','text'],['frequency','Frequency','text'],['amountCents','Amount','integer'],['installments','Installments','integer'],
      ['currency','Currency','text'],['startDate','Start date','date'],['partyId','Donor ID','id'],['campaignId','Campaign ID','id'],
      ['designationId','Designation ID','id'],['createdAt','Created','date']])})
});
const MAX_FILTERS=10,MAX_TEXT=500,MAX_COLUMNS=20;
const OPERATORS=Object.freeze({text:['eq','neq','contains'],integer:['eq','neq','gte','lte'],id:['eq','neq'],date:['eq','neq','gte','lte']});
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const importCountKeys=['rowCount','validCount','invalidCount','insertedCount','updatedCount','unchangedCount'];
const confirmedPeopleBatch=(batch,expected)=>Boolean(batch&&batch.status==='committed'&&UUID.test(batch.batchId)&&
  /^[a-f0-9]{64}$/.test(batch.sourceSha256)&&Number.isSafeInteger(batch.version)&&batch.version>=2&&
  importCountKeys.every(key=>Number.isSafeInteger(batch[key])&&batch[key]>=0)&&batch.rowCount>0&&batch.rowCount<=1000&&
  batch.validCount===batch.rowCount&&batch.invalidCount===0&&batch.insertedCount+batch.updatedCount+batch.unchangedCount===batch.validCount&&
  (batch.entityType===undefined||batch.entityType==='people')&&(batch.sourceSystem===undefined||batch.sourceSystem==='wimblo-ui')&&
  (!expected||(batch.batchId===expected.batchId&&batch.sourceSha256===expected.sourceSha256&&batch.version===expected.version+1&&
    importCountKeys.every(key=>batch[key]===expected[key])))&&
  (batch.reversal===undefined||(batch.reversal?.batchId===batch.batchId&&batch.reversal.entityType==='people'&&
    batch.updatedCount===0&&batch.unchangedCount===0&&batch.reversal.reversedCount===batch.insertedCount&&batch.insertedCount>0&&
    typeof batch.reversal.reversedAt==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(batch.reversal.reversedAt)&&
    Number.isFinite(Date.parse(batch.reversal.reversedAt)))));
export const operatorsForType=type=>OPERATORS[type]?[...OPERATORS[type]]:[];
const isoDate=value=>/^\d{4}-\d{2}-\d{2}$/.test(value)&&!Number.isNaN(Date.parse(`${value}T00:00:00Z`))&&new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);
const isMoney=(spec,name)=>spec.fields[name]?.type==='integer'&&/Cents$/.test(name);

// Same access rule as before for one dataset: import needs core write; save needs staff and write on the owning pack; export needs owner/admin and export on core and the owning pack.
export function reportAccessForDataset(modules,role,dataset){
  const pack=REPORT_DATASETS[dataset]?.pack??'core',core=modules.find(item=>item.code==='core'),owner=pack==='core'?null:modules.find(item=>item.code===pack),
    staff=['owner','admin','staff'].includes(role),admin=['owner','admin'].includes(role),packWrite=owner===null||allows(owner,'write'),packExport=owner===null||allows(owner,'export');
  return {dataset,canImport:admin&&allows(core,'write'),canSave:staff&&allows(core,'write')&&packWrite,canExport:admin&&allows(core,'export')&&packExport};
}
export function reportAccessForModules(modules,role){
  const sales=modules.find(item=>item.code==='sales');
  return reportAccessForDataset(modules,role,allows(sales,'read')?'opportunities':'parties');
}
// Datasets the caller may pick: people with core read, and a pack's datasets only while that pack reads and is not disabled.
export function availableReportDatasets(modules,role){
  const core=modules.find(item=>item.code==='core');
  if(!allows(core,'read'))return [];
  return Object.entries(REPORT_DATASETS).filter(([,spec])=>{
    if(spec.pack==='core')return true;
    const owner=modules.find(item=>item.code===spec.pack);
    return allows(owner,'read')&&owner.state!=='disabled';
  }).map(([dataset,spec])=>{const access=reportAccessForDataset(modules,role,dataset);return {dataset,label:spec.label,canSave:access.canSave,canExport:access.canExport};});
}

export const reportColumnLabel=(spec,name,columns)=>{
  const label=spec.fields[name]?.label??name;
  return isMoney(spec,name)&&!columns.includes('currency')?`${label} (cents)`:label;
};
const filterFieldLabel=(spec,name)=>isMoney(spec,name)?`${spec.fields[name].label} (cents)`:spec.fields[name].label;
// Money shows in the row's own currency only when the currency column was selected; otherwise the integer is shown as it is.
export function formatReportCell(spec,name,row,{columns=[],locale}={}){
  const value=row?.[name];
  if(value===null||value===undefined)return '—';
  if(isMoney(spec,name)&&columns.includes('currency')&&typeof row.currency==='string'&&row.currency&&Number.isSafeInteger(value))return formatMoney(value,row.currency,locale);
  return String(value);
}

// Turns what was typed into the exact definition the server accepts, or says what is wrong, field by field.
export function buildReportDefinition({dataset,columns,filters=[]}){
  const spec=REPORT_DATASETS[dataset],errors={columns:'',filters:{},form:''};
  if(!spec)return {ok:false,errors:{...errors,form:'Choose a report dataset.'}};
  if(!Array.isArray(columns)||columns.length<1)errors.columns='Choose at least one column.';
  else if(columns.length>MAX_COLUMNS||new Set(columns).size!==columns.length)errors.columns=`Choose up to ${MAX_COLUMNS} different columns.`;
  else if(columns.some(name=>!Object.hasOwn(spec.fields,name)))errors.columns='A selected column is unknown for this dataset.';
  if(filters.length>MAX_FILTERS)errors.form=`Use at most ${MAX_FILTERS} filters.`;
  const typed=filters.slice(0,MAX_FILTERS).map((filter,index)=>{
    const field=Object.hasOwn(spec.fields,filter.field)?spec.fields[filter.field]:null,fail=message=>{errors.filters[index]=message;return null;};
    if(!field)return fail('Choose a column to filter on.');
    if(!operatorsForType(field.type).includes(filter.operator))return fail('That operator does not apply to this type of column.');
    const text=String(filter.value??'');
    if(!text.trim())return fail('Enter a value.');
    if(field.type==='text')return text.length>MAX_TEXT?fail(`Use ${MAX_TEXT} characters or fewer.`):{field:filter.field,operator:filter.operator,value:text};
    const value=text.trim();
    if(field.type==='integer')return /^-?\d+$/.test(value)&&Number.isSafeInteger(Number(value))?{field:filter.field,operator:filter.operator,value:Number(value)}:fail('Enter a whole number.');
    if(field.type==='id')return UUID.test(value)?{field:filter.field,operator:filter.operator,value}:fail('Enter the full identifier (a UUID).');
    return isoDate(value)?{field:filter.field,operator:filter.operator,value}:fail('Enter a real date.');
  });
  const ok=!errors.columns&&!errors.form&&!Object.keys(errors.filters).length;
  return ok?{ok,errors,definition:{dataset,columns:[...columns],...(typed.length?{filters:typed}:{})}}:{ok,errors};
}


const blankBuilder=dataset=>({dataset,columns:[...REPORT_DATASETS[dataset].defaultColumns],filters:[]});
const OPERATOR_LABELS={eq:'is',neq:'is not',contains:'contains'};
const operatorLabel=(type,operator)=>operator==='gte'?(type==='date'?'on or after':'at least')
  :operator==='lte'?(type==='date'?'on or before':'at most'):OPERATOR_LABELS[operator];

// Plain functions (not components) so the form's fields stay in the one tree the tests and the tab order see.
function filterRow({spec,filter,index,failure,onChange,onRemove}){
  const type=spec.fields[filter.field].type,id=`report-filter-${index}`;
  return <div className="report-filter-row" key={index}>
    <div className="report-field"><label htmlFor={`${id}-field`}>Column {index+1}</label>
      <select id={`${id}-field`} name={`filterField-${index}`} value={filter.field} onChange={event=>onChange({field:event.target.value})}>
        {Object.keys(spec.fields).map(name=><option key={name} value={name}>{filterFieldLabel(spec,name)}</option>)}</select></div>
    <div className="report-field"><label htmlFor={`${id}-operator`}>Condition {index+1}</label>
      <select id={`${id}-operator`} name={`filterOperator-${index}`} value={filter.operator} onChange={event=>onChange({operator:event.target.value})}>
        {operatorsForType(type).map(operator=><option key={operator} value={operator}>{operatorLabel(type,operator)}</option>)}</select></div>
    <div className="report-field"><label htmlFor={`${id}-value`}>Value {index+1}</label>
      <input id={`${id}-value`} name={`filterValue-${index}`} type={type==='date'?'date':'text'} inputMode={type==='integer'?'numeric':undefined} maxLength={MAX_TEXT}
        value={filter.value} aria-invalid={failure?'true':undefined} aria-describedby={failure?`${id}-error`:undefined} onChange={event=>onChange({value:event.target.value})}/>
      {failure?<small id={`${id}-error`} className="fr-error" role="alert">{failure}</small>:null}</div>
    <button type="button" className="prod-secondary" onClick={onRemove}>Remove filter {index+1}</button>
  </div>;
}

function previewTable({spec,shown,locale}){
  if(shown?.status!=='ready')return null;
  if(!shown.rows.length)return <p role="status">No rows match this definition.</p>;
  return <>
    <div className="report-table-wrap"><table className="report-table"><caption>Preview of {spec.label.toLowerCase()}</caption>
      <thead><tr>{shown.columns.map(name=><th key={name} scope="col">{reportColumnLabel(spec,name,shown.columns)}</th>)}</tr></thead>
      <tbody>{shown.rows.map((row,index)=><tr key={index}>{shown.columns.map(name=><td key={name} className={isMoney(spec,name)?'report-num':undefined}>
        {formatReportCell(spec,name,row,{columns:shown.columns,locale})}</td>)}</tr>)}</tbody></table></div>
    {shown.truncated?<p role="status">Only the first rows are shown; more rows exist. Export the complete file to see them all.</p>:null}
  </>;
}

export default function ReportsWorkspace({client,modules=[],role='viewer',initialDashboard=null,locale,onOpenImport}){
  const defaults=reportAccessForModules(modules,role),options=availableReportDatasets(modules,role),[picked,setPicked]=useState(null),
    dataset=picked&&options.some(item=>item.dataset===picked)?picked:defaults.dataset,spec=REPORT_DATASETS[dataset],{canImport:roleCanImport,canSave,canExport}=reportAccessForDataset(modules,role,dataset),canImport=roleCanImport&&!client?.synthetic;
  const [builderState,setBuilder]=useState(()=>blankBuilder(dataset)),builder=builderState.dataset===dataset?builderState:blankBuilder(dataset),{columns,filters}=builder;
  const [dashboard,setDashboard]=useState(initialDashboard),[dashboardFor,setDashboardFor]=useState(initialDashboard?dataset:null),[dashboardFailed,setDashboardFailed]=useState(''),
    [error,setError]=useState(''),[preview,setPreview]=useState(null),[buildErrors,setBuildErrors]=useState(null),[reconciliation,setReconciliation]=useState(null),
    [reconciliationReason,setReconciliationReason]=useState(''),[importPreview,setImportPreview]=useState(null),[fileName,setFileName]=useState(''),[reportName,setReportName]=useState(''),
    [saved,setSaved]=useState(''),review=useRef(null),previewRun=useRef(0),importRun=useRef(0),importFileInput=useRef(null);
  const canCommitImport=canImport&&importPreview?.status==='previewed'&&importPreview.invalidCount===0&&importPreview.validCount>0;
  async function load(signal){
    setError('');
    try{
      const result=await client.request(`/crm/dashboard?dataset=${dataset}&from=${yearStart()}&to=${today()}`,{signal});
      setDashboard(result.dashboard);setDashboardFor(dataset);setDashboardFailed('');
    }catch(e){if(e.name!=='AbortError'){setError(e.message);setDashboardFailed(dataset);}}
  }
  // The dashboard belongs to one dataset; a seeded dashboard is only trusted for the dataset it was seeded for.
  useEffect(()=>{if(dashboardFor===dataset)return undefined;const controller=new AbortController();load(controller.signal);return()=>controller.abort();},[client,dataset]);
  const pulse=dashboardFor===dataset?'ready':dashboardFailed===dataset?'error':'loading',key=JSON.stringify([dataset,columns,filters]);
  const update=next=>setBuilder({...builder,...next});
  function chooseDataset(event){
    const next=event.target.value;
    if(!REPORT_DATASETS[next]||next===dataset)return;
    previewRun.current++;setPicked(next);setBuilder(blankBuilder(next));setPreview(null);setBuildErrors(null);setDashboardFailed('');setError('');setSaved('');
  }
  function toggleColumn(name){
    const has=columns.includes(name);
    if(has&&columns.length===1)return;
    update({columns:has?columns.filter(item=>item!==name):[...columns,name]});
  }
  const addFilter=()=>{if(filters.length<MAX_FILTERS)update({filters:[...filters,{field:Object.keys(spec.fields)[0],operator:'eq',value:''}]});};
  const removeFilter=index=>update({filters:filters.filter((_,at)=>at!==index)});
  const changeFilter=(index,change)=>update({filters:filters.map((filter,at)=>{
    if(at!==index)return filter;
    return change.field&&change.field!==filter.field?{field:change.field,operator:'eq',value:''}:{...filter,...change};
  })});
  function definition(){const built=buildReportDefinition({dataset,columns,filters});setBuildErrors(built.ok?null:built.errors);return built.ok?built.definition:null;}
  async function runPreview(event){
    event?.preventDefault?.();
    const body=definition();
    if(!body)return;
    const run=++previewRun.current;
    setPreview({key,status:'loading'});
    try{
      const result=await client.request('/crm/reports/execute',{method:'POST',body:{definition:body}});
      if(run===previewRun.current)setPreview({key,status:'ready',columns:body.columns,rows:result.rows||[],truncated:Boolean(result.truncated)});
    }catch(e){if(run===previewRun.current&&e?.name!=='AbortError')setPreview({key,status:'error',message:e.message});}
  }
  async function selectFile(event){
    if(!canImport)return;const file=event.target.files?.[0],run=++importRun.current;review.current=null;setFileName('');setImportPreview(null);setReconciliation(null);setReconciliationReason('');setError('');
    if(!file)return;try{if(file.size!==undefined&&(file.size<1||file.size>1024*1024))throw new Error('Choose a nonempty CSV no larger than 1 MiB.');const source=await file.text();if(run!==importRun.current)return;review.current=createImportReview(file.name,source);setFileName(file.name);}catch(e){if(run===importRun.current)setError(e.message);}
  }
  async function reviewImportConflict(current){if(!canImport||!current||review.current!==current)return null;const result=await client.request('/crm/imports/mappings/review',{method:'POST',body:current.source,headers:{'Content-Type':'text/csv','X-Source-System':'wimblo-ui'}});if(review.current!==current)return null;const conflict=result.conflicts?.[0]||null;setReconciliation(conflict);return conflict;}
  function recordCommittedImport(batch,expected){
    if(!confirmedPeopleBatch(batch,expected)){setError('The commit result could not be confirmed. Keep this file and retry the same import.');return false;}
    review.current=null;setFileName('');if(importFileInput.current)importFileInput.current.value='';setImportPreview(batch);setError('');return true;
  }
  async function previewImport(){const current=review.current;if(!canImport||!current)return;setError('');setImportPreview(null);setReconciliation(null);try{const result=await client.request('/crm/imports/preview',{method:'POST',body:current.source,headers:{'Content-Type':'text/csv','Idempotency-Key':current.idempotencyKey,'X-Source-System':'wimblo-ui'}});if(review.current===current){if(result.batch?.status==='committed')recordCommittedImport(result.batch);else setImportPreview(result.batch);}}catch(e){if(review.current!==current)return;if(e.status===409){try{const conflict=await reviewImportConflict(current);if(review.current===current)setError(conflict?'The import target changed after its last mapping. Review the exact saved target before continuing.':'The import preview is stale, but no reviewable mapping conflict was found.');}catch(reviewError){if(review.current===current)setError(reviewError.message);}}else setError(e.message);}}
  async function reconcileImport(){const current=review.current;if(!canImport||!current||!reconciliation||reconciliationReason.trim().length<10)return;setError('');try{await client.request('/crm/imports/mappings/reconcile',{method:'POST',body:{reviewedToken:reconciliation.reviewedToken,reason:reconciliationReason.trim()}});if(review.current!==current)return;setReconciliation(null);setReconciliationReason('');await previewImport();}catch(e){if(review.current===current)setError(e.status===409?'This reconciliation review is stale. Review the import conflict again.':e.message);}}
  async function commitImport(){const current=review.current;if(!canCommitImport||!current)return;setError('');try{const result=await client.request(`/crm/imports/${importPreview.batchId}/commit`,{method:'POST',body:current.source,headers:{'Content-Type':'text/csv','Idempotency-Key':current.idempotencyKey,'X-Source-System':'wimblo-ui','If-Match':String(importPreview.version),'X-Source-SHA256':importPreview.sourceSha256}});if(review.current!==current)return;recordCommittedImport(result?.batch,importPreview);}catch(e){if(review.current===current){if(e.status===409)setImportPreview(null);setError(e.status===409?'The import preview is stale. Select the exact file again and preview it.':e.message);}}}
  async function saveReport(event){
    event.preventDefault();setError('');setSaved('');
    const body=definition();
    if(!body)return;
    try{await client.request('/crm/reports',{method:'POST',body:{name:reportName,definition:body}});setSaved('Report definition saved.');}catch(e){setError(e.message);}
  }
  async function exportCsv(){
    const body=definition();
    if(!body)return;
    try{
      const csv=await client.request('/crm/exports',{method:'POST',body:{definition:body},response:'text'});
      const blob=new Blob([csv],{type:'text/csv;charset=utf-8'}),url=URL.createObjectURL(blob),anchor=document.createElement('a');
      anchor.href=url;anchor.download=`wimblo-${dataset}.csv`;anchor.click();URL.revokeObjectURL(url);
    }catch(e){setError(e.message);}
  }
  const shown=preview&&preview.key===key?preview:null,stale=preview&&preview.key!==key&&preview.status==='ready';
  return <section className="reports-workspace" aria-labelledby="reports-title">
    <header><div><span className="prod-eyebrow">Governed insight</span><h2 id="reports-title">Reports &amp; data exchange</h2></div></header>
    {error?<p className="prod-inline-error" role="alert">{error}</p>:null}{saved?<p role="status">{saved}</p>:null}
    <div className="report-layout">
      <article><h3>{spec.pulse}</h3>
        {pulse==='loading'?<p role="status">Calculating the dashboard…</p>:pulse==='error'?<p role="status">Dashboard unavailable.</p>
          :<p className="report-number">{dashboard?.total??0}<small> {dataset} in range</small></p>}</article>
      <form className="report-builder" aria-label="Report definition" noValidate onSubmit={runPreview}><h3>Build a report</h3>
        {options.length>1?<div className="report-field"><label htmlFor="report-dataset">Dataset</label>
          <select id="report-dataset" name="dataset" value={dataset} onChange={chooseDataset}>
            {options.map(item=><option key={item.dataset} value={item.dataset}>{item.label}</option>)}</select></div>:null}
        <fieldset className="report-columns" aria-describedby={buildErrors?.columns?'report-columns-error':undefined}><legend>Columns</legend>
          {Object.entries(spec.fields).map(([name,field])=><label key={name} className="report-check">
            <input type="checkbox" name={`column-${name}`} checked={columns.includes(name)} onChange={()=>toggleColumn(name)}/> {isMoney(spec,name)?filterFieldLabel(spec,name):field.label}</label>)}
          {buildErrors?.columns?<small id="report-columns-error" className="fr-error" role="alert">{buildErrors.columns}</small>:null}</fieldset>
        <fieldset className="report-filters"><legend>Filters</legend>
          {filters.length?null:<p className="report-hint">No filters: every row is included.</p>}
          {filters.map((filter,index)=>filterRow({spec,filter,index,failure:buildErrors?.filters?.[index],onChange:change=>changeFilter(index,change),onRemove:()=>removeFilter(index)}))}
          <button type="button" className="prod-secondary" disabled={filters.length>=MAX_FILTERS} onClick={addFilter}>Add filter</button>
          {buildErrors?.form?<small className="fr-error" role="alert">{buildErrors.form}</small>:null}</fieldset>
        <div className="prod-actions"><button type="submit" disabled={shown?.status==='loading'}>{shown?.status==='loading'?'Running…':'Run preview'}</button></div>
        {shown?.status==='error'?<p className="prod-inline-error" role="alert">{shown.message}</p>:null}
        {stale?<p role="status">The definition changed. Run the preview again to see matching rows.</p>:null}
        {previewTable({spec,shown,locale})}</form>
      <article><h3>Complete export or refuse</h3>
        <p>Exports never silently truncate rows. Wimblo refuses the download when the complete file exceeds its governed limit.</p>
        <button disabled={!canExport} onClick={exportCsv}>Export complete CSV</button></article>
      <form aria-label="Save report definition" onSubmit={saveReport}><h3>Save this report</h3>
        <label>Report name<input required name="reportName" maxLength="200" disabled={!canSave} value={reportName} onChange={event=>setReportName(event.target.value)}/></label>
        <button disabled={!canSave}>Save report</button></form>
      <article className="import-card"><h3>Preview people import</h3><p>The exact file stays in this browser only until you commit or leave.</p>
        <label>CSV file<input ref={importFileInput} type="file" accept="text/csv,.csv" disabled={!canImport} onChange={selectFile}/></label>{fileName?<p>{fileName}</p>:null}
        <div className="prod-actions"><button disabled={!canImport||!review.current} onClick={previewImport}>Preview file</button>
          <button disabled={!canCommitImport||!review.current} onClick={commitImport}>Commit import</button></div>
        {canImport&&importPreview?.status==='committed'?<section className="constituent-import-result" aria-label="Confirmed import">
          <div role="status"><h4>{importPreview.reversal?'Historical import':'Import complete'}</h4>
            <p>{importPreview.reversal?<>{importPreview.reversal.reversedCount} records retired. Original import history and source mappings are retained; records were not deleted.</>:<>{importPreview.insertedCount} new, {importPreview.updatedCount} updated and {importPreview.unchangedCount} unchanged or linked.</>}</p>
            {importPreview.reversal?<p>Confirmed at <time dateTime={importPreview.reversal.reversedAt}>{importPreview.reversal.reversedAt}</time></p>:null}</div>
          <p className="constituent-party-id">Batch ID: <code>{importPreview.batchId}</code></p>
          {importPreview.insertedCount>0&&importPreview.updatedCount===0&&importPreview.unchangedCount===0?
            <><p>Review this batch in People &amp; organizations → Import CSV → Reverse a previous import.</p>
              {onOpenImport?<button type="button" className="prod-secondary" onClick={()=>onOpenImport(importPreview.batchId)}>Open reversal review</button>:null}</>:
            <p>Only batches containing new records without updates or links are eligible for reversal.</p>}
        </section>:null}
        {importPreview?.status==='previewed'?<dl><div><dt>New</dt><dd>{importPreview.insertedCount??0}</dd></div><div><dt>Updates</dt><dd>{importPreview.updatedCount??0}</dd></div>
          <div><dt>Unchanged</dt><dd>{importPreview.unchangedCount??0}</dd></div></dl>:null}
        {importPreview?.invalidCount>0?<p role="alert">Fix the invalid rows and preview the corrected file before committing.</p>:null}
        {importPreview?.ignoredColumnCount>0?<p role="status">Extra columns will not be imported. Review them before committing.</p>:null}
        {canImport&&reconciliation?<section aria-label="Review import mapping conflict"><h4>Review current mapped relationship</h4>
          <dl><div><dt>External key</dt><dd>{reconciliation.externalKey}</dd></div><div><dt>Target relationship</dt><dd>{reconciliation.targetSubjectId}</dd></div>
            <div><dt>Mapped version</dt><dd>{reconciliation.mappingTargetVersion}</dd></div><div><dt>Current version</dt><dd>{reconciliation.currentTargetVersion}</dd></div></dl>
          <label>Reconciliation reason<input name="reconciliationReason" minLength="10" maxLength="500" required value={reconciliationReason} onChange={event=>setReconciliationReason(event.target.value)}/></label>
          <button disabled={!canImport||reconciliationReason.trim().length<10} onClick={reconcileImport}>Accept reviewed target version</button></section>:null}</article>
    </div>
  </section>;
}
