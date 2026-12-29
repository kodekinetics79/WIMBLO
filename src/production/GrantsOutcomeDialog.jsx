import React,{useMemo} from 'react';
import GrantsFormDialog from './GrantsFormDialog.jsx';
import {createGrantsApi} from './grantsApi.js';
import {supportOptions} from './grantsLabels.js';

// Same bounds as the server: 0 to 10,000,000,000 with at most four decimals, digits only.
const checkValue=text=>/^\d{1,11}(\.\d{1,4})?$/.test(text)&&Number(text)<=1e10?null:'Enter a number from 0 to 10,000,000,000 with at most four decimals and no commas.';
const number=(name,label,help)=>({name,label,type:'text',inputMode:'decimal',required:true,validate:checkValue,help});

export function OutcomeCreateDialog({client,grant,onClose,onDone,onReload}){
  const api=useMemo(()=>createGrantsApi(client),[client]);
  const fields=[
    {name:'name',label:'Outcome',type:'text',required:true,maxLength:250,help:'What the grant should achieve, for example meals served.'},
    {name:'unit',label:'Unit',type:'text',required:true,maxLength:40,help:'What is counted, for example meals or people.'},
    number('targetValue','Target')
  ];
  return <GrantsFormDialog title="Add outcome" idPrefix="gr-outcome" client={client} fields={fields} onClose={onClose} onReload={onReload} submitLabel="Add outcome"
    description="A saved target cannot be edited. An owner or admin can retire it with a reason, and a new one can then be added."
    onSubmit={async values=>{await api.createOutcome(grant.grantId,{...values,targetValue:Number(values.targetValue)});onDone('Outcome added.');}}/>;
}

export function OutcomeUpdateDialog({client,outcome,documents,today,onClose,onDone,onReload}){
  const api=useMemo(()=>createGrantsApi(client),[client]);
  const fields=[
    number('value',`Total so far (${outcome.unit})`,`The total reached by the date below, not the change since the last update. The target is ${outcome.targetValue} ${outcome.unit}.`),
    {name:'asOf',label:'As of',type:'date',required:true,max:today,help:'Not in the future.'},
    {name:'note',label:'Note (optional)',type:'textarea',maxLength:2000},
    {name:'documentId',label:'Evidence document (optional)',type:'select',options:supportOptions(documents),placeholder:'No document',help:'Documents on this grant that all staff can see.'}
  ];
  async function submit({asOf,value,note,documentId}){
    await api.recordOutcomeUpdate(outcome.outcomeId,{asOf,value:Number(value),...(note?{note}:{}),...(documentId?{documentId}:{})});
    onDone('Outcome update recorded.');
  }
  return <GrantsFormDialog title={`Record update for ${outcome.name}`} idPrefix="gr-outcome-update" client={client} fields={fields} onClose={onClose} onReload={onReload} submitLabel="Record update" onSubmit={submit}
    description="Earlier updates stay on record. To correct one, record another for the same date: the newest entry counts."/>;
}

export function OutcomeRetireDialog({client,outcome,onClose,onDone,onReload}){
  const api=useMemo(()=>createGrantsApi(client),[client]);
  return <GrantsFormDialog title="Retire outcome" idPrefix="gr-outcome-retire" client={client} onClose={onClose} onReload={onReload} submitLabel="Retire outcome"
    fields={[{name:'reason',label:'Reason',type:'textarea',required:true,maxLength:2000,help:'Recorded in the grant history.'}]}
    description={`"${outcome.name}" and its updates stay on record, but it takes no more updates. This cannot be undone.`}
    onSubmit={async({reason})=>{await api.retireOutcome(outcome.outcomeId,{reason});onDone('Outcome retired.');}}/>;
}
