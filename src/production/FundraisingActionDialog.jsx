import React,{useRef,useState} from 'react';
import FundraisingDialog from './FundraisingDialog.jsx';
import {specField} from './FundraisingFields.jsx';
import {inlineError,useFocusFirstError} from './FundraisingStates.jsx';
import {describeFundraisingError} from './fundraisingApi.js';
import {initialValuesOf,shownFields,validateFields} from './fundraisingForms.js';

// One dialog for every "give details and confirm" action: void, refund, acknowledge, correct-by-reason, receipt steps,
// pledge and campaign edits. `onSubmit(values)` gets cleaned values (money as integer cents, numbers as numbers) and may throw.
export default function FundraisingActionDialog({title,description,fields,submitLabel,onSubmit,onClose,onReload,client,idPrefix='fr-action',intro=null,footer=null,terms}){
  const [values,setValues]=useState(()=>initialValuesOf(fields)),[errors,setErrors]=useState({}),[failure,setFailure]=useState(null),[busy,setBusy]=useState(false),[tick,setTick]=useState(0),formRef=useRef(null),busyRef=useRef(false);
  useFocusFirstError(formRef,tick);
  const onValue=(name,value)=>setValues(current=>({...current,[name]:value}));
  async function submit(event){
    event?.preventDefault?.();
    if(busyRef.current)return;
    const result=validateFields(fields,values,terms);
    setErrors(result.errors);setFailure(null);
    if(!result.ok){setTick(count=>count+1);return;}
    busyRef.current=true;setBusy(true);
    try{await onSubmit(result.values);}
    catch(error){const described=describeFundraisingError(error);if(described.kind!=='aborted'){setFailure(described);setTick(count=>count+1);}}
    finally{busyRef.current=false;setBusy(false);}
  }
  return <FundraisingDialog title={title} description={description} onClose={onClose} idPrefix={idPrefix}>
    <form ref={formRef} className="fr-form" aria-label={title} noValidate onSubmit={submit}>
      {inlineError(failure,{onReload})}
      {intro}
      {shownFields(fields,values).map(spec=>specField(spec,{prefix:idPrefix,value:values[spec.name],error:errors[spec.name],onValue,client}))}
      {footer?.(values)}
      <div className="fr-actions"><button type="submit" disabled={busy}>{busy?'Saving…':submitLabel}</button><button type="button" className="prod-secondary" onClick={()=>onClose?.()}>Cancel</button></div>
    </form>
  </FundraisingDialog>;
}
