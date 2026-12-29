import React,{useMemo,useRef} from 'react';
import GrantsFormDialog from './GrantsFormDialog.jsx';
import {labelOf} from './fundraisingLabels.js';
import {createGrantsApi} from './grantsApi.js';
import {OUTCOME_DIRECTIONS,OUTCOME_UNITS,outcomeValue,resultEvidence} from './grantsLabels.js';

// Same bounds as the server, which keeps the exact decimal text: at most four decimals, percent up to 100, and only a score may be below zero.
const checkValue=(text,unitKind)=>{
  const score=unitKind==='score',most=unitKind==='percent'?100:1e10,size=Number(text);
  if((score?/^-?\d{1,11}(\.\d{1,4})?$/:/^\d{1,11}(\.\d{1,4})?$/).test(text)&&size<=most&&size>=-most)return null;
  return `Enter a number from ${score?'-10,000,000,000':'0'} to ${most===100?'100':'10,000,000,000'} with at most four decimals and no commas.`;
};
const REASON={name:'reason',label:'Reason',type:'textarea',required:true,maxLength:2000,help:'Recorded with the change and in the grant history.'};
// One id for the life of a dialog: sending again after a lost answer repeats the request instead of recording it twice.
function useRequest(client){
  const api=useMemo(()=>createGrantsApi(client),[client]),request=useRef(null);
  request.current??=globalThis.crypto.randomUUID();
  return [api,request.current];
}

// Adds an outcome, or saves a new version of `outcome`.
export function OutcomeFormDialog({client,grant,outcome=null,onClose,onDone,onReload}){
  const [api,requestId]=useRequest(client),unitOf=values=>outcome?.unitKind??values.unitKind;
  const number=(name,label,extra)=>({name,label,type:'text',inputMode:'decimal',value:outcome?.[name]??'',validate:(text,values)=>text?checkValue(text,unitOf(values)):null,...extra});
  const fields=[
    {name:'name',label:'Outcome',type:'text',required:true,maxLength:200,value:outcome?.name,help:'What the grant should achieve, for example meals served.'},
    {name:'measure',label:'How it is measured',type:'textarea',required:true,maxLength:1000,value:outcome?.measure,help:'For example meals handed out, counted from sign-in sheets.'},
    ...(outcome?[]:[{name:'unitKind',label:'Unit',type:'select',required:true,options:OUTCOME_UNITS,placeholder:'Choose a unit',
      help:'Counts and hours add up over time. For a percent or a score, the latest accepted period counts.'}]),
    {name:'direction',label:'Target is met by',type:'select',required:true,options:OUTCOME_DIRECTIONS,value:outcome?.direction??'at_least'},
    number('target','Target',{required:true}),number('baseline','Starting value (optional)',{help:'Where things stood before the grant.'}),
    {name:'targetDate',label:'Target date',type:'date',required:true,value:outcome?.targetDate},
    ...(outcome?[REASON]:[])
  ];
  async function submit({baseline,...values}){
    const body={requestId,...values,unitKind:unitOf(values),baseline:baseline||null};
    if(outcome)await api.reviseOutcome(grant.grantId,outcome.outcomeId,{...body,expectedVersion:outcome.version});
    else await api.createOutcome(grant.grantId,body);
    onDone(outcome?'Outcome revised.':'Outcome added.');
  }
  return <GrantsFormDialog title={outcome?'Revise outcome':'Add outcome'} idPrefix="gr-outcome" client={client} fields={fields} onClose={onClose} onReload={onReload}
    submitLabel={outcome?'Save revision':'Add outcome'} onSubmit={submit}
    description={outcome?`The unit stays ${labelOf(OUTCOME_UNITS,outcome.unitKind).toLowerCase()}. Results already submitted keep the target they were reported against. The accepted total is compared with the new target.`
      :'Do not record money here. Spending has its own section.'}/>;
}

export function OutcomeRetireDialog({client,grant,outcome,onClose,onDone,onReload}){
  const [api,requestId]=useRequest(client);
  return <GrantsFormDialog title="Retire outcome" idPrefix="gr-outcome-retire" client={client} onClose={onClose} onReload={onReload} submitLabel="Retire outcome" fields={[REASON]}
    description={`"${outcome.name}" and its results stay on record, but it takes no new results. This cannot be undone.`}
    onSubmit={async({reason})=>{await api.retireOutcome(grant.grantId,outcome.outcomeId,{requestId,expectedVersion:outcome.version,reason});onDone('Outcome retired.');}}/>;
}

export function ResultSubmitDialog({client,grant,access,outcome,documents,today,onUpload=null,onClose,onDone,onReload}){
  const [api,requestId]=useRequest(client),options=resultEvidence(documents,access),unit=outcome.unitKind;
  const taken=outcome.results.filter(item=>['submitted','accepted'].includes(item.status));
  // The server refuses overlapping periods too. Saying which period is in the way beats a reload message.
  const overlap=(end,{periodStart})=>{
    if(!periodStart)return null;
    if(end<periodStart)return 'The period cannot end before it starts.';
    const other=taken.find(item=>item.periodStart<=end&&item.periodEnd>=periodStart);
    return other?`A result already covers ${other.periodStart} to ${other.periodEnd}. Withdraw it first, or choose other dates.`:null;
  };
  const fields=[
    {name:'periodStart',label:'Period start',type:'date',required:true,max:today},
    {name:'periodEnd',label:'Period end',type:'date',required:true,max:today,validate:overlap,help:'Not in the future.'},
    {name:'value',label:`Result for this period (${labelOf(OUTCOME_UNITS,unit).toLowerCase()})`,type:'text',inputMode:'decimal',required:true,validate:text=>checkValue(text,unit),
      help:['count','hours'].includes(unit)?'Only what was reached in this period. Accepted periods are added together.':'The value for this period. The latest accepted period counts.'},
    {name:'method',label:'How the number was worked out',type:'textarea',required:true,maxLength:1000},
    {name:'documentId',label:'Evidence',type:'select',required:true,options,placeholder:'Choose a document',help:'Files uploaded to this grant that passed the scan.'}
  ];
  async function submit(values){
    await api.submitResult(grant.grantId,outcome.outcomeId,{requestId,expectedVersion:outcome.version,...values});
    onDone('Result submitted for review.');
  }
  return <GrantsFormDialog title={`Submit result for ${outcome.name}`} idPrefix="gr-result" client={client} fields={fields} onClose={onClose} onReload={onReload} submitLabel="Submit for review" onSubmit={submit}
    blocked={options.length?null:'A result needs evidence that was uploaded to this grant and passed the file scan. There is none yet.'}
    intro={!options.length&&onUpload?<p><button type="button" className="prod-secondary" onClick={onUpload}>Upload evidence</button></p>:null}
    description={`The target is ${outcomeValue(outcome.target,unit)}. The result counts once an owner or admin other than you accepts it.`}/>;
}

const REVIEWS={
  accept:{title:'Accept result',label:'Accept result',done:'Result accepted.',send:'acceptResult',text:'It will count towards the outcome, and its evidence can no longer be archived.'},
  reject:{title:'Reject result',label:'Reject result',done:'Result rejected.',send:'rejectResult',text:'It will not count. A corrected result can then be submitted for the same period.'},
  withdraw:{title:'Withdraw result',label:'Withdraw result',done:'Result withdrawn.',send:'withdrawResult',text:'It will no longer count. It stays on record, and a corrected result can be submitted for the same period.'}
};
export function ResultReviewDialog({client,grant,outcome,result,review,onClose,onDone,onReload}){
  const [api,requestId]=useRequest(client),entry=REVIEWS[review];
  async function submit({reason}){
    await api[entry.send](grant.grantId,result.resultId,{requestId,expectedVersion:result.version,...(review==='accept'?{}:{reason})});
    onDone(entry.done);
  }
  return <GrantsFormDialog title={entry.title} idPrefix="gr-result-review" client={client} onClose={onClose} onReload={onReload} submitLabel={entry.label} fields={review==='accept'?[]:[REASON]} onSubmit={submit}
    description={`${outcome.name}: ${outcomeValue(result.value,outcome.unitKind)} for ${result.periodStart} to ${result.periodEnd}. ${entry.text}`}
    intro={<p className="fr-pre"><span className="fr-label-text">How it was worked out</span> {result.method}</p>}/>;
}
