import React,{useEffect,useMemo,useRef,useState} from 'react';
import {signInAgain} from '../../shared/signInAgain.js';
import {formatMoney} from './fundraisingMoney.js';
import QuoteDrafts from './QuoteDrafts.jsx';
import StageHistory from './StageHistory.jsx';
import OpportunityGifts from './OpportunityGifts.jsx';
import PipelineSetup from './PipelineSetup.jsx';
import LeadDesk from './LeadDesk.jsx';
import SalesForecast from './SalesForecast.jsx';
import {isSalesCurrency,formatSalesAmount,salesScaleFields} from '../../shared/salesMoney.js';
import SalesOwner,{salesDirectory} from './SalesOwner.jsx';
import './PipelineBoard.css';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';
import './WorkspaceSystem.css';

const PAGE_SIZE=100,BOARD_LIMIT=1000;

async function loadPipelinePages(client,signal){
 const pipelines=[],ids=new Set(),limit=50;
 for(let offset=0;;offset+=limit){
  const path=offset?'/crm/pipelines?limit='+limit+'&offset='+offset:'/crm/pipelines';
  const {pipelines:page}=await client.request(path,{signal});
  if(!Array.isArray(page)||page.length>limit)throw new Error('We could not verify the pipeline list.');
  for(const pipeline of page){
   if(!pipeline?.pipelineId||ids.has(pipeline.pipelineId)||!Array.isArray(pipeline.stages)){
    throw new Error('The pipeline list changed while loading. Try again.');
   }
   ids.add(pipeline.pipelineId);
   pipelines.push(pipeline);
  }
  if(page.length<limit)return pipelines;
 }
}

async function loadOpportunityPages(client,signal,terms,pipelineId,status=''){
 const all=[],prefix=status?'status='+encodeURIComponent(status)+'&':'';
 for(let offset=0;offset<=BOARD_LIMIT;offset+=PAGE_SIZE){
  const limit=offset===BOARD_LIMIT?1:PAGE_SIZE;
  const result=await client.request('/crm/opportunities?'+prefix+'limit='+limit+'&offset='+offset+'&pipelineId='+encodeURIComponent(pipelineId),{signal});
  const page=result?.opportunities;
  if(!Array.isArray(page)||page.length>limit)throw new Error('We could not verify the '+lower(terms.opportunity.plural)+' list.');
  if(offset===BOARD_LIMIT&&page.length){
   const error=new Error('This board exceeds the '+BOARD_LIMIT+'-'+lower(terms.opportunity.singular)+' display limit. Narrow it by status before continuing.');
   error.code='BOARD_LIMIT';
   throw error;
  }
  all.push(...page);
  if(page.length<limit)return all;
 }
 return all;
}

// A crossed page boundary or a board/record mismatch makes totals unsafe to show.
function verifyBoard(primary,opportunities,live,terms){
 const stages=new Set(primary.stages.map(stage=>stage.stageId));
 const seen=new Set();
 for(const item of opportunities){
  if(!item?.opportunityId||!Number.isSafeInteger(item.amountCents)||item.amountCents<0||
   seen.has(item.opportunityId)||!stages.has(item.stageId)||
   ((live||item.pipelineId!==undefined)&&item.pipelineId!==primary.pipelineId)){
   throw new Error('The '+lower(terms.opportunity.singular)+' list changed while loading. Reload it before using the forecast.');
  }
  seen.add(item.opportunityId);
 }
}

// A column total only when every card shares one supported currency and the sum stays exact; otherwise no total is shown.
function stageTotal(cards){
 if(!cards.length)return '';
 const {currency,currencyScale}=cards[0];
 if(!isSalesCurrency(currency,currencyScale))return '';
 let sum=0;
 for(const card of cards){
  if(card.currency!==currency||card.currencyScale!==currencyScale||!Number.isSafeInteger(card.amountCents))return '';
  sum+=card.amountCents;
  if(!Number.isSafeInteger(sum))return '';
 }
 return currencyScale===0||currencyScale===3?currency+' '+formatSalesAmount(sum,currency):formatMoney(sum,currency);
}

export default function PipelineBoard({client,readOnly=false,canConfigure=false,initialData=null,gifts=null,timeZone,locale}){
 const {terms}=useWording();
 const one=lower(terms.opportunity.singular),many=lower(terms.opportunity.plural);
 const [data,setData]=useState(initialData),[status,setStatus]=useState(initialData?'ready':'loading');
 const [error,setError]=useState(''),[notice,setNotice]=useState(''),[overLimit,setOverLimit]=useState(false);
 const [moving,setMoving]=useState(null),[saving,setSaving]=useState(false),[uncertain,setUncertain]=useState(false);
 const [opportunityStatus,setOpportunityStatus]=useState(''),[activeStatus,setActiveStatus]=useState('');
 const generation=useRef(0),posting=useRef(false),queuedFilter=useRef(null);
 const [editing,setEditing]=useState(null),editOpen=useRef(false);
 const [draft,setDraft]=useState(null),[retryId,setRetryId]=useState(null);
 const pipeline=data?.pipeline??data?.pipelines?.[0],live=!initialData&&!client.synthetic;
 const [activeId,setActiveId]=useState(null),[members,setMembers]=useState(null),[refreshKey,setRefreshKey]=useState(0);
 const [pendingQuoteCount,setPendingQuoteCount]=useState(0);
 const protectQuote=pendingQuoteCount>0;
 const directory=members?.client===client?members.directory:null;
 const refreshMembers=()=>setRefreshKey(key=>key+1);
 const ownerControls={client,directory,activeId,setActiveId,refreshMembers};
 const hasDraft=draft?.pipelineId===pipeline?.pipelineId&&Boolean(draft?.dirty||draft?.locked);
 const retired=pipeline?.status==='retired',writable=!readOnly&&!retired;
 const stages=useMemo(()=>[...(pipeline?.stages||[])].sort((a,b)=>a.position-b.position),[pipeline]);
 async function load(signal,filter=opportunityStatus,targetId=pipeline?.pipelineId){
  // A new lead conversion or filter can finish while a stage save is still in flight.
  // Fetch the latest requested view only once the move has a result.
  if(posting.current||editOpen.current){queuedFilter.current=filter;return;}
  const current=++generation.current;
  setMoving(null);setStatus('loading');setError('');setNotice('');setOverLimit(false);
  setUncertain(false);setSaving(false);
  setRetryId(targetId);
  setOpportunityStatus(filter);
  try{
   const pipelines=await loadPipelinePages(client,signal);
   if(current!==generation.current)return;
   const selected=targetId?pipelines.find(row=>row.pipelineId===targetId):pipelines.find(row=>row.isDefault)??pipelines[0];
   if(targetId&&!selected)throw new Error('The selected pipeline is no longer available. Choose another pipeline or try again.');
   // Keep the selector available when one pipeline needs a narrower status filter.
   setData({pipelines,pipeline:selected,opportunities:[]});
   const opportunities=selected?await loadOpportunityPages(client,signal,terms,selected.pipelineId,filter):[];
   if(current!==generation.current)return;
   if(selected)verifyBoard(selected,opportunities,live,terms);
   setData({pipelines,pipeline:selected,opportunities});
   setActiveStatus(filter);setOpportunityStatus(filter);setStatus('ready');
  }catch(e){
   if(e.name!=='AbortError'&&current===generation.current){
    if([401,403].includes(e.status))setData(null);
    setError(e.message);setOverLimit(e.code==='BOARD_LIMIT');setStatus('error');
   }
  }
 }
 useEffect(()=>{
  if(initialData)return;
  const controller=new AbortController();
  load(controller.signal);
  return ()=>{generation.current++;posting.current=false;editOpen.current=false;queuedFilter.current=null;controller.abort();};
 },[client,initialData]);
 useEffect(()=>{
  if(!live||!pipeline?.pipelineId)return;
  const controller=new AbortController(),signal=controller.signal;
  setMembers(null);
  client.request('/crm/members',{signal}).then(result=>{
   if(!signal.aborted)setMembers({client,directory:salesDirectory(result.members)});
  }).catch(()=>{if(!signal.aborted)setMembers({client,failed:true});});
  return ()=>controller.abort();
 },[client,live,pipeline?.pipelineId,refreshKey]);
 useEffect(()=>{if(!writable)setActiveId(null);},[writable]);
 async function move(opportunity){
  const current=generation.current,selection=moving?.id===opportunity.opportunityId?moving.stageId:opportunity.stageId;
  if(activeId||!writable||!isSalesCurrency(opportunity.currency,opportunity.currencyScale)||posting.current||editOpen.current||uncertain||selection===opportunity.stageId)return;
  posting.current=true;setSaving(true);setError('');setNotice('');
  try{
   const {opportunity:saved}=await client.request('/crm/opportunities/'+opportunity.opportunityId+'/stage',{
    method:'POST',body:{stageId:selection,...salesScaleFields(opportunity.currency),expectedVersion:opportunity.version,
     ...(pipeline.version!==undefined?{expectedPipelineVersion:pipeline.version}:{}),
     ...(opportunity.ownerVersion!==undefined?{expectedOwnerVersion:opportunity.ownerVersion}:{})}
   });
   if(current!==generation.current)return;
   const target=stages.find(stage=>stage.stageId===selection);
   if(!target||saved?.opportunityId!==opportunity.opportunityId||saved.stageId!==selection||saved.version!==opportunity.version+1||
      saved.currency!==opportunity.currency||!isSalesCurrency(saved.currency,saved.currencyScale)||saved.amountCents!==opportunity.amountCents||
      (opportunity.ownerVersion!==undefined&&saved.ownerVersion!==opportunity.ownerVersion)||
      (live&&(saved.pipelineId!==pipeline.pipelineId||saved.status!==target.kind||saved.probability!==target.probability))){
    throw new Error('Stage receipt unavailable.');
   }
   const leavesFilter=activeStatus&&saved.status!==activeStatus;
   setData(board=>({...board,opportunities:leavesFilter
    ?board.opportunities.filter(item=>item.opportunityId!==saved.opportunityId)
    :board.opportunities.map(item=>item.opportunityId===saved.opportunityId?saved:item)}));
   setNotice((leavesFilter?terms.opportunity.singular:saved.name)+' moved to '+target.name+'.');
  }catch(e){
   if(current!==generation.current)return;
   // Refused for an old sign-in: the move was not sent, so the board stays.
   if(signInAgain(e))setError(signInAgain(e));
   else if([401,403].includes(e.status)){
    queuedFilter.current=null;setData(null);setStatus('error');setError(`You no longer have permission to move ${many}.`);
   }else{
    setUncertain(true);
    setError(e.status===409?`The ${one} or pipeline changed. Reload the latest settings before moving it.`:'We could not confirm the move. Reload the pipeline to check its current stage.');
   }
  }finally{
   if(current===generation.current){
    setMoving(null);posting.current=false;setSaving(false);
    const filter=queuedFilter.current;
    queuedFilter.current=null;
    if(filter!==null)await load(undefined,filter);
   }
  }
 }
 const loading=status==='loading',failed=status==='error',locked=Boolean(activeId)||!writable||saving||uncertain||Boolean(editing);
 const canConfigureHere=live&&canConfigure&&!readOnly&&status==='ready'&&!uncertain;
 const canAdd=canConfigureHere&&data?.pipelines.some(item=>item.isDefault&&item.status!=='retired');
 const canEdit=canConfigureHere&&!retired&&Number.isSafeInteger(pipeline?.version);
 const editorAllowed=editing?.additional?canAdd:canEdit;
 const switchLocked=Boolean(activeId)||loading||saving||uncertain||Boolean(editing)||hasDraft;
 useEffect(()=>{
  if(editing&&!editorAllowed)closeEditor(true);
 },[editing,editorAllowed]);
 function beginEditing(additional){
  if(!(additional?canAdd:canEdit)||hasDraft||posting.current||editOpen.current)return;
  editOpen.current=true;
  setNotice('');setMoving(null);setEditing(additional?{additional:true}:{pipeline:{...pipeline,stages}});
 }
 async function closeEditor(refresh,message='',targetId=pipeline?.pipelineId){
  editOpen.current=false;setEditing(null);
  const queued=queuedFilter.current;
  queuedFilter.current=null;
  if(refresh||queued!==null)await load(undefined,targetId===pipeline?.pipelineId?queued??activeStatus:'',targetId);
  setNotice(message);
 }
 function selectPipeline(target){
  // A retry must never replace a draft from the previous desk with a different pipeline.
  const pipelines=data?.pipelines??[];
  setData({pipeline:target,pipelines:pipelines.some(row=>row.pipelineId===target.pipelineId)?pipelines:[...pipelines,target],
   opportunities:[],pendingSelection:true});
  setDraft(null);
 }
 function switchPipeline(event){
  if(switchLocked)return;
  const target=data.pipelines.find(row=>row.pipelineId===event.target.value);
  if(!target||target.pipelineId===pipeline.pipelineId)return;
  selectPipeline(target);
  return load(undefined,'',target.pipelineId);
 }
 async function verifyCreated(id){
  const current=generation.current;
  let rows;
  try{
   rows=await loadPipelinePages(client);
  }catch(error){
   if(current!==generation.current||!editOpen.current)return;
   if([401,403].includes(error.status))return closeEditor(true);
   throw error;
  }
  if(current!==generation.current||!editOpen.current)return;
  const saved=rows.find(row=>row.pipelineId===id);
  if(saved)return created(saved,'The pipeline was saved. Check its current settings.');
  return closeEditor(true,'No pipeline matched that request. Check the list before trying again.');
 }
 function created(saved,message){
  if(editing&&!editOpen.current)return;
  if(saved.pipelineId!==pipeline?.pipelineId)selectPipeline(saved);
  return closeEditor(true,message,saved.pipelineId);
 }
 const loadingPanel=<section className="ws-skeleton is-board" role="status"><span className="sr-only">Opening the pipeline…</span><span aria-hidden="true"/><span aria-hidden="true"/><span aria-hidden="true"/></section>;
 const errorPanel=<section className="prod-state prod-error" role="alert">
  <h1>{overLimit?'Pipeline requires narrowing':'Pipeline unavailable'}</h1><p>{error}</p>
  {overLimit?<><label>Status<select name="opportunityStatus" value={opportunityStatus} onChange={event=>setOpportunityStatus(event.target.value)}>
   <option value="">Choose a status</option><option value="open">Open</option><option value="won">Won</option><option value="lost">Lost</option>
  </select></label><button disabled={!opportunityStatus} onClick={()=>load(undefined,opportunityStatus)}>Load filtered board</button></>:<button disabled={Boolean(activeId)} onClick={()=>load(undefined,opportunityStatus,retryId)}>Try again</button>}
 </section>;
 if(!pipeline){
  if(loading)return loadingPanel;
  if(failed)return errorPanel;
  if(live&&!readOnly)return <PipelineSetup client={client} onReady={created}/>;
  return <section className="prod-empty"><h1>No pipeline yet</h1><p>Set up a sales pipeline before adding {many}.</p></section>;
 }
 return <section className="pipeline-workspace" aria-labelledby="pipeline-title">
  <header className="prod-page-head"><div><span className="prod-eyebrow">Sales</span><h1 id="pipeline-title">{pipeline.name}</h1></div>{!writable?<span className="prod-readonly">{retired?'Retired pipeline':'Sales is read-only'}</span>:null}
   <div className="pipeline-tools">
   {live?<label className="pipeline-selector">Sales pipeline
    <select name="pipelineId" aria-label="Sales pipeline" value={pipeline.pipelineId} disabled={switchLocked||data.pipelines.length<2}
     aria-describedby={hasDraft?'pipeline-draft-hint':undefined}
     onChange={switchPipeline}>
     {data.pipelines.map(item=><option key={item.pipelineId} value={item.pipelineId}>{item.name}{item.isDefault?' (default)':''}</option>)}
    </select>
   </label>:null}
   {canAdd&&!editing?<button type="button" disabled={switchLocked} onClick={()=>beginEditing(true)}>Add pipeline</button>:null}
   {canEdit&&!editing?<button type="button" disabled={switchLocked} onClick={()=>beginEditing(false)}>Edit pipeline</button>:null}
   {live&&!editing&&!uncertain&&!failed?<button type="button" disabled={loading||saving||Boolean(activeId)} onClick={()=>{refreshMembers();return load(undefined,activeStatus);}}>Refresh pipeline</button>:null}
   </div>
  </header>
  {members?.client===client&&members.failed?<div className="prod-inline-error" role="alert">
   Could not load owner names. <button type="button" onClick={refreshMembers}>Retry owner list</button>
  </div>:null}
  {protectQuote?<p role="status" className="prod-notice">Retry the unconfirmed quote saves before changing owners.</p>:null}
  {notice&&!failed?<p className="prod-notice" role="status">{notice}</p>:null}
  {hasDraft?<p id="pipeline-draft-hint" className="prod-notice">{draft.locked?'Finish the lead request before switching or configuring pipelines.':'Save or discard your lead changes before switching or configuring pipelines.'}</p>:null}
  {editing&&editorAllowed?<PipelineSetup client={client} pipeline={editing.pipeline} additional={editing.additional} onReady={created} onVerify={verifyCreated}
   onCancel={()=>closeEditor(false)} onReload={()=>closeEditor(true)}/>:null}
  {live&&writable&&!data.pendingSelection?<LeadDesk key={pipeline.pipelineId} client={client} pipeline={pipeline} onDraftStateChange={setDraft}
   ownerControls={{...ownerControls,blocked:protectQuote||failed||uncertain||Boolean(moving)}} interactionLocked={Boolean(activeId)||Boolean(editing)||loading} onConverted={()=>load(undefined,activeStatus?'open':'')}/>:null}
  {loading?loadingPanel:failed?errorPanel:<>
   {live&&!retired&&!activeStatus&&!uncertain?<SalesForecast opportunities={data.opportunities} stages={stages}/>:null}
   {activeStatus?<><p className="prod-notice" role="status">Showing {activeStatus[0].toUpperCase()+activeStatus.slice(1)} {many}.</p>
    {!editing?<form className="prod-actions" aria-label="Pipeline status filter" onSubmit={event=>{event.preventDefault();load(undefined,opportunityStatus);}}>
     <label>Status<select name="opportunityStatus" disabled={Boolean(activeId)} value={opportunityStatus} onChange={event=>setOpportunityStatus(event.target.value)}>
      <option value="">All statuses</option><option value="open">Open</option><option value="won">Won</option><option value="lost">Lost</option>
     </select></label><button type="submit" disabled={Boolean(activeId)||opportunityStatus===activeStatus}>Apply status filter</button>
    </form>:null}</>:null}
   {error?<div className="prod-inline-error" role="alert"><p>{error}</p><button disabled={Boolean(activeId)} onClick={()=>load(undefined,activeStatus)}>Reload pipeline</button></div>:null}
   <div className="pipeline-grid">{stages.map(stage=>{
    const cards=data.opportunities.filter(item=>item.stageId===stage.stageId);
    return <section className="pipeline-stage" key={stage.stageId} aria-labelledby={'stage-'+stage.stageId}>
     <header className="pipeline-stage-head"><h2 id={'stage-'+stage.stageId}>{stage.name}</h2><p>Stage default: {stage.probability}%</p>
      <p className="pipeline-stage-total">{stageTotal(cards)?<strong>{stageTotal(cards)}</strong>:null}<span>{cards.length} {cards.length===1?one:many}</span></p></header>
     <div className="pipeline-cards">{cards.map(item=><article className="opportunity-card" key={item.opportunityId}>
      <strong>{item.name}</strong><span>{isSalesCurrency(item.currency,item.currencyScale)?(item.currencyScale===0||item.currencyScale===3?item.currency+' '+formatSalesAmount(item.amountCents,item.currency):formatMoney(item.amountCents,item.currency)):item.currency+' requires review. Amount hidden. Check the original currency and amount.'}</span>
      {Number.isInteger(item.probability)?<span>Win probability: {item.probability}%</span>:null}
      {live?<SalesOwner {...ownerControls} record={item} writable={writable}
       disabled={protectQuote||locked||Boolean(moving)||hasDraft}
       onSaved={change=>setData(board=>({...board,opportunities:board.opportunities.map(row=>row===item?{...row,...change}:row)}))}
       onRefresh={()=>{refreshMembers();return load(undefined,activeStatus);}}/>:null}
      <label>Stage<select disabled={locked||!isSalesCurrency(item.currency,item.currencyScale)} value={moving?.id===item.opportunityId?moving.stageId:item.stageId}
       onChange={event=>setMoving(event.target.value===item.stageId?null:{id:item.opportunityId,stageId:event.target.value})}>
       {stages.map(option=><option value={option.stageId} key={option.stageId}>{option.name}</option>)}
      </select></label>
      {!writable||!isSalesCurrency(item.currency,item.currencyScale)?null:<button onClick={()=>move(item)} disabled={locked||!moving||moving.id!==item.opportunityId||moving.stageId===item.stageId}>{`Move ${one}`}</button>}
      {live&&isSalesCurrency(item.currency,item.currencyScale)?<QuoteDrafts setPendingQuoteCount={setPendingQuoteCount} client={client} opportunity={item} readOnly={!writable||locked||item.status!=='open'} timeZone={timeZone} locale={locale}/>:null}
      {live?<StageHistory client={client} opportunity={item} stages={stages} timeZone={timeZone} locale={locale}/>:null}
      {live&&gifts?<OpportunityGifts client={client} opportunity={item} admin={gifts.admin} readOnly={readOnly} locale={locale}/>:null}
     </article>)}{!cards.length?<p className="stage-empty">No {many} in this stage.</p>:null}</div>
    </section>;
   })}</div>
  </>}
 </section>;
}
