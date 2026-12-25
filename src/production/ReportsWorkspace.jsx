import React,{useEffect,useRef,useState} from 'react';
import {formatMoney} from './fundraisingMoney.js';
import {IMPORT_LIMITS,DEFAULT_PEOPLE_MAPPING,PEOPLE_IMPORT_FIELDS,readPeopleCsv,normalizePeopleMapping} from '../../shared/peopleCsvMapping.js';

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
      ['designationId','Designation ID','id'],['createdAt','Created','date']])}),
  grants:Object.freeze({label:'Grants',pack:'grants',pulse:'Grants pulse',defaultColumns:['name','stage','currency','requestedCents','awardedCents','applicationDeadline'],
    fields:fields([['name','Name','text'],['stage','Stage','text'],['currency','Currency','text'],['externalRef','Funder reference','text'],['requestedCents','Requested amount','integer'],
      ['awardedCents','Awarded amount','integer'],['applicationDeadline','Application deadline','date'],['submittedOn','Submitted on','date'],['decisionDate','Decision date','date'],
      ['awardPeriodStart','Award period start','date'],['awardPeriodEnd','Award period end','date'],['funderPartyId','Funder ID','id'],['createdAt','Created','date']])}),
  grant_milestones:Object.freeze({label:'Grant milestones',pack:'grants',pulse:'Milestone pulse',defaultColumns:['name','kind','status','dueDate','completedOn'],
    fields:fields([['name','Name','text'],['kind','Kind','text'],['status','Status','text'],['dueDate','Due date','date'],['completedOn','Completed on','date'],
      ['grantId','Grant ID','id'],['ownerIdentityId','Owner ID','id'],['createdAt','Created','date']])})
});
const MAX_FILTERS=10,MAX_TEXT=500,MAX_COLUMNS=20;
const OPERATORS=Object.freeze({text:['eq','neq','contains'],integer:['eq','neq','gte','lte'],id:['eq','neq'],date:['eq','neq','gte','lte']});
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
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

export default function ReportsWorkspace({client,modules=[],role='viewer',initialDashboard=null,locale}){
  const defaults=reportAccessForModules(modules,role),options=availableReportDatasets(modules,role),[picked,setPicked]=useState(null),
    dataset=picked&&options.some(item=>item.dataset===picked)?picked:defaults.dataset,spec=REPORT_DATASETS[dataset],{canImport,canSave,canExport}=reportAccessForDataset(modules,role,dataset);
  const [builderState,setBuilder]=useState(()=>blankBuilder(dataset)),builder=builderState.dataset===dataset?builderState:blankBuilder(dataset),{columns,filters}=builder;
  const [dashboard,setDashboard]=useState(initialDashboard),[dashboardFor,setDashboardFor]=useState(initialDashboard?dataset:null),[dashboardFailed,setDashboardFailed]=useState(''),
    [error,setError]=useState(''),[preview,setPreview]=useState(null),[buildErrors,setBuildErrors]=useState(null),[reconciliation,setReconciliation]=useState(null),
    [reconciliationReason,setReconciliationReason]=useState(''),[importPreview,setImportPreview]=useState(null),[fileName,setFileName]=useState(''),[reportName,setReportName]=useState(''),
    [saved,setSaved]=useState(''),[savedReports,setSavedReports]=useState({status:'loading',reports:[]}),
    [importSaved,setImportSaved]=useState(''),[importBusy,setImportBusy]=useState(false),[importMapping,setImportMapping]=useState(null),review=useRef(null),fileInput=useRef(null),previewRun=useRef(0),fileRun=useRef(0),previewedReview=useRef(null),reconciliationReview=useRef(null),commitRunning=useRef(false),importClient=useRef(client);
  useEffect(()=>{
    importClient.current=client;fileRun.current++;review.current=null;commitRunning.current=false;
    setImportBusy(false);setFileName('');setImportMapping(null);clearImportApproval();if(fileInput.current)fileInput.current.value='';
    return()=>{importClient.current=null;fileRun.current++;review.current=null;previewedReview.current=null;reconciliationReview.current=null;};
  },[client]);
  async function load(signal){
    setError('');
    try{
      const result=await client.request(`/crm/dashboard?dataset=${dataset}&from=${yearStart()}&to=${today()}`,{signal});
      setDashboard(result.dashboard);setDashboardFor(dataset);setDashboardFailed('');
    }catch(e){if(e.name!=='AbortError'){setError(e.message);setDashboardFailed(dataset);}}
  }
  async function loadSavedReports(signal){
    setSavedReports(current=>({...current,status:'loading'}));
    try{const result=await client.request('/crm/reports?limit=100',{signal});if(!signal?.aborted)setSavedReports({status:'ready',reports:result.reports||[],hasMore:Boolean(result.hasMore)});}
    catch(e){if(e.name!=='AbortError')setSavedReports({status:'error',reports:[],message:e.message});}
  }
  useEffect(()=>{const controller=new AbortController();loadSavedReports(controller.signal);return()=>controller.abort();},[client]);
  function openSavedReport(report){
    const definition=report.definition;
    if(!options.some(item=>item.dataset===definition?.dataset)||definition.dateRange){setError('This saved definition cannot be opened in this report builder.');return;}
    previewRun.current++;setPicked(definition.dataset);setBuilder({dataset:definition.dataset,columns:[...definition.columns],...(definition.sort?{sort:{...definition.sort}}:{}),filters:(definition.filters||[]).map(filter=>({...filter,value:String(filter.value)}))});
    setReportName(report.name);setPreview(null);setBuildErrors(null);setError('');setSaved('');
  }
  // The dashboard belongs to one dataset; a seeded dashboard is only trusted for the dataset it was seeded for.
  useEffect(()=>{if(dashboardFor===dataset)return undefined;const controller=new AbortController();load(controller.signal);return()=>controller.abort();},[client,dataset]);
  const pulse=dashboardFor===dataset?'ready':dashboardFailed===dataset?'error':'loading',key=JSON.stringify([dataset,columns,filters,builder.sort]);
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
  function definition(){const built=buildReportDefinition({dataset,columns,filters});setBuildErrors(built.ok?null:built.errors);return built.ok?{...built.definition,...(builder.sort?{sort:{...builder.sort}}:{})}:null;}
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
  function clearImportApproval(){previewedReview.current=null;reconciliationReview.current=null;setImportPreview(null);setReconciliation(null);setReconciliationReason('');setImportSaved('');setError('');}
  async function selectFile(event){
    if(importClient.current!==client||!canImport||commitRunning.current)return;
    const file=event.target.files?.[0];if(!file)return;
    const run=++fileRun.current;review.current=null;setImportMapping(null);setFileName('');clearImportApproval();
    try{
      if(file.size>IMPORT_LIMITS.maxBytes)throw new Error('CSV byte limit was exceeded. Choose a file no larger than 1 MiB.');
      const source=await file.text();if(run!==fileRun.current)return;
      const {headers}=readPeopleCsv(source),mapping=Object.fromEntries(Object.entries(DEFAULT_PEOPLE_MAPPING).map(([field,header])=>[field,headers.includes(header)?header:'']));
      review.current={...createImportReview(file.name,source),headers,mapping};setFileName(file.name);setImportMapping(mapping);
    }catch(e){if(run===fileRun.current)setError(e.message);}
  }
  function changeImportMapping(field,header){
    if(importClient.current!==client||!canImport||!review.current||commitRunning.current)return;
    const mapping={...review.current.mapping,[field]:header};
    review.current={...review.current,mapping,idempotencyKey:crypto.randomUUID()};setImportMapping(mapping);clearImportApproval();
  }
  function importPath(path,draft){
    const mapping=normalizePeopleMapping(draft.mapping,draft.headers);
    return JSON.stringify(mapping)===JSON.stringify(DEFAULT_PEOPLE_MAPPING)?path:`${path}?mapping=${encodeURIComponent(JSON.stringify(mapping))}`;
  }
  async function reviewImportConflict(draft){
    const result=await client.request(importPath('/crm/imports/mappings/review',draft),{method:'POST',body:draft.source,headers:{'Content-Type':'text/csv','X-Source-System':'wimblo-ui'}});
    if(review.current!==draft)return null;
    const conflict=result.conflicts?.[0]||null;setReconciliation(conflict);reconciliationReview.current=conflict?draft:null;return conflict;
  }
  async function previewImport(){
    const draft=review.current;if(importClient.current!==client||!canImport||!draft||commitRunning.current)return;
    clearImportApproval();
    try{
      const result=await client.request(importPath('/crm/imports/preview',draft),{method:'POST',body:draft.source,headers:{'Content-Type':'text/csv','Idempotency-Key':draft.idempotencyKey,'X-Source-System':'wimblo-ui'}});
      if(review.current===draft){setImportPreview(result.batch);previewedReview.current=draft;}
    }catch(e){
      if(review.current!==draft)return;
      if(e.status===409){try{const conflict=await reviewImportConflict(draft);if(review.current===draft)setError(conflict?'The import target changed after its last mapping. Review the exact saved target before continuing.':'The import preview is stale, but no reviewable mapping conflict was found.');}catch(reviewError){if(review.current===draft)setError(reviewError.message);}}
      else setError(e.message);
    }
  }
  async function reconcileImport(){
    const draft=review.current;if(importClient.current!==client||!canImport||!draft||draft!==reconciliationReview.current||!reconciliation||reconciliationReason.trim().length<10||commitRunning.current)return;
    setError('');commitRunning.current=true;setImportBusy(true);
    try{
      await client.request('/crm/imports/mappings/reconcile',{method:'POST',body:{reviewedToken:reconciliation.reviewedToken,reason:reconciliationReason.trim()}});
      if(review.current===draft){setReconciliation(null);reconciliationReview.current=null;setReconciliationReason('');commitRunning.current=false;await previewImport();}
    }catch(e){if(review.current===draft)setError(e.status===409?'This reconciliation review is stale. Review the import conflict again.':e.message);}
    finally{if(importClient.current===client){commitRunning.current=false;setImportBusy(false);}}
  }
  async function commitImport(){
    const draft=review.current;
    if(importClient.current!==client||!canImport||!importPreview||importPreview.invalidCount||!draft||draft!==previewedReview.current||commitRunning.current)return;
    setError('');setImportSaved('');setImportBusy(true);commitRunning.current=true;
    try{
      const {batch}=await client.request(importPath(`/crm/imports/${importPreview.batchId}/commit`,draft),{method:'POST',body:draft.source,headers:{'Content-Type':'text/csv','Idempotency-Key':draft.idempotencyKey,'X-Source-System':'wimblo-ui','If-Match':String(importPreview.version),'X-Source-SHA256':importPreview.sourceSha256}});
      if(review.current!==draft)return;
      if(batch?.status!=='committed')throw new Error('The server did not confirm the import. Preview the file again.');
      review.current=null;previewedReview.current=null;setImportMapping(null);setFileName('');setImportPreview(null);if(fileInput.current)fileInput.current.value='';
      setImportSaved(`Import committed: ${batch.insertedCount} new, ${batch.updatedCount} updated, ${batch.unchangedCount} unchanged.`);await load();
    }catch(e){if(review.current===draft)setError(e.status===409?'The import preview is stale. Preview the exact file again.':e.message);}
    finally{if(importClient.current===client){commitRunning.current=false;setImportBusy(false);}}
  }
  async function saveReport(event){
    event.preventDefault();setError('');setSaved('');
    const body=definition();
    if(!body)return;
    try{await client.request('/crm/reports',{method:'POST',body:{name:reportName,definition:body}});setSaved('Report definition saved.');await loadSavedReports();}catch(e){setError(e.message);}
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
  let validImportMapping=false;try{if(review.current){normalizePeopleMapping(review.current.mapping,review.current.headers);validImportMapping=true;}}catch{}
  return <section className="reports-workspace" aria-labelledby="reports-title">
    <header><div><span className="prod-eyebrow">Governed insight</span><h1 id="reports-title">Reports &amp; data exchange</h1></div></header>
    {error?<p className="prod-inline-error" role="alert">{error}</p>:null}{saved?<p role="status">{saved}</p>:null}
    <div className="report-layout">
      <article><h2>{spec.pulse}</h2>
        {pulse==='loading'?<p role="status">Calculating the dashboard…</p>:pulse==='error'?<p role="status">Dashboard unavailable.</p>
          :<p className="report-number">{dashboard?.total??0}<small> {dataset} in range</small></p>}</article>
      <form className="report-builder" aria-label="Report definition" noValidate onSubmit={runPreview}><h2>Build a report</h2>
        {options.length>1?<div className="report-field"><label htmlFor="report-dataset">Dataset</label>
          <select id="report-dataset" name="dataset" value={dataset} onChange={chooseDataset}>
            {options.map(item=><option key={item.dataset} value={item.dataset}>{item.label}</option>)}</select></div>:null}
        {builder.sort?<p className="report-hint">Saved sort: {spec.fields[builder.sort.field]?.label??builder.sort.field}, {builder.sort.direction==='desc'?'descending':'ascending'}.</p>:null}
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
      <article><h2>Complete export or refuse</h2>
        <p>Exports never silently truncate rows. Wimblo refuses the download when the complete file exceeds its governed limit.</p>
        <button disabled={!canExport} onClick={exportCsv}>Export complete CSV</button></article>
      <form aria-label="Save report definition" onSubmit={saveReport}><h2>Save this report</h2>
        <label>Report name<input required name="reportName" maxLength="200" disabled={!canSave} value={reportName} onChange={event=>setReportName(event.target.value)}/></label>
        <button disabled={!canSave}>Save report</button></form>
      <article aria-label="Saved reports"><h2>Saved reports</h2>
        {savedReports.status==='loading'?<p role="status">Loading saved reports…</p>:savedReports.status==='error'?<><p role="alert">{savedReports.message}</p><button onClick={()=>loadSavedReports()}>Retry saved reports</button></>
          :savedReports.reports.length?<ul>{savedReports.reports.map(report=><li key={report.reportId}><button onClick={()=>openSavedReport(report)}>{report.name}</button></li>)}</ul>:<p>No saved reports yet.</p>}
        {savedReports.status==='ready'&&savedReports.hasMore?<p role="status">Only the 100 most recently updated reports are shown.</p>:null}
      </article>
      <article className="import-card"><h2>Preview people import</h2><p>The exact file stays in this browser only until you commit or leave.</p>
        <label>CSV file<input ref={fileInput} type="file" accept="text/csv,.csv" disabled={!canImport||importBusy} onChange={selectFile}/></label>{fileName?<p>{fileName}</p>:null}
        {importMapping&&review.current?<fieldset className="report-filters" disabled={!canImport||importBusy}><legend>Map CSV columns</legend>
          <p className="report-hint">Choose a different source column for each people field. Unselected columns are not imported.</p>
          {Object.entries(PEOPLE_IMPORT_FIELDS).map(([field,label])=><div className="report-field" key={field}><label htmlFor={`import-mapping-${field}`}>{label}</label>
            <select id={`import-mapping-${field}`} name={`importMapping-${field}`} value={importMapping[field]} onChange={event=>changeImportMapping(field,event.target.value)}>
              <option value="">Choose a source column</option>{review.current.headers.map(header=><option key={header} value={header}>{header}</option>)}</select></div>)}
          {!validImportMapping?<p role="status">Select four distinct source columns before previewing.</p>:null}
        </fieldset>:null}
        <div className="prod-actions"><button disabled={!canImport||!review.current||!validImportMapping||importBusy} onClick={previewImport}>Preview file</button>
          <button disabled={!canImport||!review.current||!importPreview||review.current!==previewedReview.current||Boolean(importPreview.invalidCount)||importBusy} onClick={commitImport}>Commit import</button></div>
        {importSaved?<p role="status">{importSaved}</p>:null}
        {importPreview?.invalidCount?<div role="alert"><p>Fix {importPreview.invalidCount} invalid row(s) and select the corrected file before committing.</p>
          <ul>{importPreview.errors?.map((issue,index)=><li key={index}>Row {issue.rowNumber}: {issue.field} — {issue.code}</li>)}</ul></div>:null}
        {importPreview?<dl><div><dt>New</dt><dd>{importPreview.insertedCount??0}</dd></div><div><dt>Updates</dt><dd>{importPreview.updatedCount??0}</dd></div>
          <div><dt>Unchanged</dt><dd>{importPreview.unchangedCount??0}</dd></div></dl>:null}
        {reconciliation?<section aria-label="Review import mapping conflict"><h3>Review current mapped relationship</h3>
          <dl><div><dt>External key</dt><dd>{reconciliation.externalKey}</dd></div><div><dt>Target relationship</dt><dd>{reconciliation.targetSubjectId}</dd></div>
            <div><dt>Mapped version</dt><dd>{reconciliation.mappingTargetVersion}</dd></div><div><dt>Current version</dt><dd>{reconciliation.currentTargetVersion}</dd></div></dl>
          <label>Reconciliation reason<input name="reconciliationReason" minLength="10" maxLength="500" required value={reconciliationReason} onChange={event=>setReconciliationReason(event.target.value)}/></label>
          <button disabled={!canImport||importBusy||reconciliationReason.trim().length<10} onClick={reconcileImport}>Accept reviewed target version</button></section>:null}</article>
    </div>
  </section>;
}
