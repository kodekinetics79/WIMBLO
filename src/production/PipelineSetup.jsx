import React,{useRef,useState} from 'react';
import {signInAgain,unconfirmedSignIn} from '../../shared/signInAgain.js';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';

const newStage=(name,probability,kind='open')=>({stageId:crypto.randomUUID(),name,kind,probability:String(probability)});
const initialStages=()=>[newStage('Discovery',20),newStage('Proposal',60),newStage('Won',100,'won'),newStage('Lost',0,'lost')];

export default function PipelineSetup({client,pipeline=null,additional=false,onReady,onCancel,onReload,onVerify}){
 const {terms}=useWording();
 const editing=Boolean(pipeline),title=editing?'Edit sales pipeline':additional?'Add sales pipeline':'Set up sales pipeline';
 const [name,setName]=useState(pipeline?.name??(additional?'':'Sales pipeline'));
 const [stages,setStages]=useState(()=>editing?pipeline.stages.map(s=>({...s,probability:String(s.probability)})):initialStages());
 const [reload,setReload]=useState(false);
 const unchanged=editing&&name.trim()===pipeline.name&&stages.every((s,i)=>s.stageId===pipeline.stages[i].stageId&&s.name.trim()===pipeline.stages[i].name&&Number(s.probability)===pipeline.stages[i].probability);
 const [error,setError]=useState(''),[busy,setBusy]=useState(false),[retry,setRetry]=useState(null);
 const saving=useRef(false),locked=busy||Boolean(retry)||reload;
 const patch=(index,fields)=>setStages(current=>current.map((stage,i)=>i===index?{...stage,...fields}:stage));
 const [announcement,setAnnouncement]=useState('');
 function moveStage(index,direction,event){
  const target=index+direction;
  if(locked||stages[index].kind!=='open'||stages[target]?.kind!=='open')return;
  const ordered=stages.slice();
  [ordered[index],ordered[target]]=[ordered[target],ordered[index]];
  setStages(ordered);
  setAnnouncement((ordered[target].name.trim()||'Stage')+' moved to position '+(target+1)+'.');
  // At the boundary, the control is about to become disabled. Keep focus in the moved row.
  if(stages[target+direction]?.kind!=='open')event?.currentTarget.closest('fieldset').querySelector('input').focus();
 }
 function addStage(){
  const extra=newStage('',50);
  setStages(current=>[...current.slice(0,-2),extra,...current.slice(-2)]);
 }
 async function verify(){
  if(saving.current||!retry)return;
  saving.current=true;setBusy(true);
  try{
   await onVerify(retry.pipelineId);
  }catch{
   setError('We could not check the saved pipeline. Check your connection and try again.');
  }finally{
   saving.current=false;setBusy(false);
  }
 }
 async function submit(event){
  event.preventDefault();
  if(saving.current||reload||unchanged)return;
  if(!name.trim()||stages.some(s=>!s.name.trim()))return setError('Enter a pipeline name and a name for every stage.');
  if(new Set(stages.map(s=>s.name.trim().toLowerCase())).size!==stages.length)return setError('Choose a different name for each stage.');
  if(stages.some(s=>!/^\d{1,3}$/.test(s.probability)||Number(s.probability)>100))return setError('Use a whole probability from 0 to 100 for each stage.');
  const body=editing?{
   pipelineId:pipeline.pipelineId,expectedVersion:pipeline.version,name:name.trim(),
   stages:stages.map(s=>({stageId:s.stageId,name:s.name.trim(),probability:Number(s.probability)}))
  }:retry||{
   pipelineId:crypto.randomUUID(),name:name.trim(),
   stages:stages.map((s,i)=>({...s,name:s.name.trim(),position:i+1,probability:Number(s.probability)}))
  };
  saving.current=true;
  setBusy(true);
  setError('');
  try{
   const path=additional?'/crm/pipelines':editing&&!pipeline.isDefault?'/crm/pipelines/'+encodeURIComponent(pipeline.pipelineId):'/crm/pipelines/default';
   const {pipeline:saved}=await client.request(path,{method:editing?'PATCH':'POST',body});
   if(!saved?.pipelineId||!saved?.stages?.length)throw new Error('No pipeline receipt.');
   if(editing||additional){
    if(saved.pipelineId!==body.pipelineId||saved.isDefault!==(editing?pipeline.isDefault:false)||
      saved.version!==(editing?body.expectedVersion+1:1)||saved.name!==body.name||
      saved.stages.length!==body.stages.length||saved.stages.some((s,i)=>{
       const expected=body.stages[i];
       const original=editing?pipeline.stages.find(stage=>stage.stageId===expected.stageId):expected;
       return s.stageId!==expected.stageId||s.name!==expected.name||s.probability!==expected.probability||
        s.kind!==original.kind||s.position!==(editing?pipeline.stages[i].position:i+1);
      }))throw new Error('Unexpected pipeline receipt.');
    onReady(saved,editing?'Pipeline updated.':'Pipeline created.');
   }else onReady(saved,saved.pipelineId===body.pipelineId?'Pipeline created.':'An existing pipeline was found. Your settings did not replace it.');
  }catch(e){
   // A first save refused for an old sign-in was not sent: the form is simply kept.
   if(!retry&&signInAgain(e))setError(signInAgain(e));
   else if(editing&&![400,422].includes(e.status)){
    setReload(true);
    if(e.status===409)setError('The pipeline changed or a stage has recorded history. Reload the pipeline. Stages with history keep their original names.');
    else if([401,403].includes(e.status))setError('You no longer have permission to edit this pipeline. Reload to check your access.');
    else setError('We could not confirm the changes. Reload the pipeline to check the saved settings.');
   }else if(additional&&retry&&[400,401,403,409,422].includes(e.status)){
    // A concurrent edit may prevent replay even though the initial create succeeded.
    setReload(true);
    setError(unconfirmedSignIn(e,'Setup is still unconfirmed.')||'The first request may have succeeded. Check for the saved pipeline before creating another.');
   }else if(additional&&e.status===409){
    setError('Use a unique pipeline name. If the problem continues, reload and check your default pipeline.');
   }else if(!retry&&[400,403,422].includes(e.status))setError(e.status===403?'You no longer have permission to set up a pipeline.':'Check the pipeline name, stages and probabilities.');
   else{
    setRetry(body);
    setError(unconfirmedSignIn(e,'Setup is still unconfirmed.')||'We could not confirm setup. Retry with the same settings to open the saved pipeline or finish creating it.');
   }
   saving.current=false;
   setBusy(false);
  }
 }
 return <section className="pipeline-workspace pipeline-setup">
  {editing||additional?<h2>{title}</h2>:<h1>{title}</h1>}
  <p>{editing?`Stages with history keep their names. Changing a default probability leaves current ${lower(terms.opportunity.singular)} values unchanged.`:'Choose how leads move through your sales process.'}</p>
  <form aria-label={title} onSubmit={submit}>
   <label>Pipeline name<input aria-label="Pipeline name" autoFocus={editing||additional} maxLength={200} value={name} onChange={e=>setName(e.target.value)} required disabled={locked}/></label>
   {editing||additional?<h3>Stages</h3>:<h2>Stages</h2>}
   <p>Move open stages up or down. Won and lost stay last. Enter win probabilities as whole percentages.</p>
   <span className="pipeline-announcement" role="status">{announcement}</span>
   {stages.map((s,i)=>{
    const label='Stage '+(i+1),open=s.kind==='open';
    return <fieldset key={s.stageId}>
     <legend>{label} · {s.kind}</legend>
     <div className="pipeline-stage-fields">
      <label>Name<input aria-label={label+' name'} value={s.name} maxLength={160} required disabled={locked} onChange={e=>patch(i,{name:e.target.value})}/></label>
      <label>Probability<input aria-label={label+' probability'} type="number" inputMode="numeric" min="0" max="100" required readOnly={!open} disabled={locked} value={s.probability} onChange={e=>patch(i,{probability:e.target.value})}/></label>
      {open&&stages.length>3?<div className="pipeline-stage-actions">
       <button type="button" aria-label={'Move stage '+(i+1)+' up'} disabled={locked||stages[i-1]?.kind!=='open'} onClick={event=>moveStage(i,-1,event)}>Up</button>
       <button type="button" aria-label={'Move stage '+(i+1)+' down'} disabled={locked||stages[i+1]?.kind!=='open'} onClick={event=>moveStage(i,1,event)}>Down</button>
       {!editing?<button type="button" aria-label={'Remove stage '+(i+1)} disabled={locked} onClick={()=>setStages(rows=>rows.filter(row=>row.stageId!==s.stageId))}>Remove</button>:null}
      </div>:null}
     </div>
    </fieldset>;
   })}
   {error?<p role="alert" className="prod-inline-error">{error}</p>:null}
   <div className="pipeline-setup-actions">
    {additional&&retry?<button type="button" disabled={busy} onClick={verify}>Check saved pipeline</button>:null}
    {reload&&!additional?<button type="button" onClick={onReload}>Reload pipeline</button>:null}
    {!reload?<>
     {editing||additional?<button type="button" disabled={locked} onClick={onCancel}>Cancel editing</button>:null}
     {!editing?<button type="button" disabled={locked||stages.length>=100} onClick={addStage}>Add open stage</button>:null}
     <button type="submit" disabled={busy||unchanged}>{busy?'Saving…':editing?'Save pipeline':retry?'Retry setup':'Create pipeline'}</button>
    </>:null}
   </div>
  </form>
 </section>;
}
