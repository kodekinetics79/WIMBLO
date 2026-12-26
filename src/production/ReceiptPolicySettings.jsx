import React,{useMemo,useRef,useState} from 'react';
import {specField} from './FundraisingFields.jsx';
import {approvalWarnings,errorState,inlineError,loadingState,useFocusFirstError,useResource} from './FundraisingStates.jsx';
import {createFundraisingApi,describeFundraisingError} from './fundraisingApi.js';
import {validateFields} from './fundraisingForms.js';

const FIELDS=[
  {name:'jurisdictionCode',label:'Jurisdiction code',type:'text',required:true,maxLength:6,help:'Country, or country and region, for example US or US-CA.',
    validate:value=>/^[A-Za-z]{2}(-[A-Za-z0-9]{1,3})?$/.test(value)?null:'Use a code such as US or US-CA.'},
  {name:'receiptWording',label:'Receipt wording',type:'textarea',required:true,maxLength:4000,help:'Printed on every receipt, exactly as approved. Wimblo adds no tax sentence of its own, so include one here if your organization needs it.'},
  {name:'statementTitle',label:'Statement title',type:'text',required:true,maxLength:120},
  {name:'statementWording',label:'Statement wording',type:'textarea',required:true,maxLength:4000},
  {name:'includeReceiptedGifts',label:'Statements list gifts that already have a receipt',type:'checkbox'},
  {name:'effectiveFrom',label:'Effective from',type:'date',required:true},
  {name:'approvalReference',label:'Approval reference',type:'text',required:true,maxLength:200,help:'Where the approval is recorded, for example a board minute number.'},
  {name:'approved',label:'I approve this exact wording for receipts and statements',type:'checkbox',mustBeTrue:'Approve the policy to save it.'}
];
const carried=['jurisdictionCode','receiptWording','statementTitle','statementWording','includeReceiptedGifts'];

// The receipt policy: what is in force, its history, and (owners only) the form that approves the next version.
export default function ReceiptPolicySettings({client,canApprove=false,seed=null}){
  const api=useMemo(()=>createFundraisingApi(client),[client]);
  const resource=useResource(signal=>api.getReceiptPolicy({signal}),[client],seed??undefined);
  const [edits,setEdits]=useState({}),[errors,setErrors]=useState({}),[failure,setFailure]=useState(null),[saved,setSaved]=useState(''),[busy,setBusy]=useState(false),[tick,setTick]=useState(0),[warnings,setWarnings]=useState([]);
  const formRef=useRef(null),busyRef=useRef(false);
  useFocusFirstError(formRef,tick);
  const heading=<h2 id="fr-policy-title">Receipt policy</h2>;
  if(resource.data===null)return <>{heading}{resource.status==='error'?errorState(resource.error,{onRetry:resource.reload}):loadingState('Opening the receipt policy…')}</>;
  const {policy,history=[]}=resource.data,latest=history[0]??null;
  const values={...Object.fromEntries(FIELDS.map(spec=>[spec.name,spec.type==='checkbox'?false:''])),
    ...Object.fromEntries(carried.filter(name=>latest).map(name=>[name,latest[name]])),...edits};

  async function approve(event){
    event?.preventDefault?.();
    if(busyRef.current||!canApprove)return;
    const result=validateFields(FIELDS,values);
    setErrors(result.errors);setFailure(null);setSaved('');setWarnings([]);
    if(!result.ok){setTick(count=>count+1);return;}
    busyRef.current=true;setBusy(true);
    try{
      const next=await api.approveReceiptPolicy({...result.values,jurisdictionCode:result.values.jurisdictionCode.toUpperCase(),approved:true,expectedVersion:latest?.policyVersion??0});
      setEdits({});setWarnings(next.warnings||[]);setSaved(`Receipt policy version ${next.policyVersion} approved. It applies from ${next.effectiveFrom}.`);
      await resource.reload();
    }catch(error){setFailure(describeFundraisingError(error));setTick(count=>count+1);}
    finally{busyRef.current=false;setBusy(false);}
  }

  return <>
    {heading}
    {policy?<p>Version {policy.policyVersion} is in force since {policy.effectiveFrom} ({policy.jurisdictionCode}, approval {policy.approvalReference}).</p>
      :<p className="prod-notice">No receipt policy is in force, so no receipt can be issued.</p>}
    {history.length?<div className="fr-table-wrap" tabIndex={0} role="region" aria-label="Receipt policy history"><table className="fr-table"><caption>Policy history</caption>
      <thead><tr><th scope="col">Version</th><th scope="col">Effective from</th><th scope="col">Jurisdiction</th><th scope="col">Approval reference</th></tr></thead>
      <tbody>{history.map(item=><tr key={item.policyVersion}><td>Version {item.policyVersion}</td><td>{item.effectiveFrom}</td><td>{item.jurisdictionCode}</td><td>{item.approvalReference}</td></tr>)}</tbody>
    </table></div>:null}
    {canApprove?<form ref={formRef} className="fr-form" aria-labelledby="fr-policy-title" noValidate onSubmit={approve}>
      {inlineError(failure,{onReload:()=>{setFailure(null);resource.reload();}})}
      {FIELDS.map(spec=>specField(spec,{prefix:'fr-policy',value:values[spec.name],error:errors[spec.name],client,onValue:(name,value)=>setEdits(current=>({...current,[name]:value}))}))}
      <div className="fr-actions"><button type="submit" disabled={busy}>{busy?'Saving…':'Approve receipt policy'}</button></div>
    </form>:<p className="fr-help">Only an owner can approve a receipt policy.</p>}
    {saved?<p role="status">{saved}</p>:null}
    {approvalWarnings(warnings)}
  </>;
}
