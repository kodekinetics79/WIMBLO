import React,{useMemo,useState} from 'react';
import FundraisingActionDialog from './FundraisingActionDialog.jsx';
import FundraisingDialog from './FundraisingDialog.jsx';
import {selectField} from './FundraisingFields.jsx';
import {emptyState,inlineError,resourceGate,statusBadge,useResource} from './FundraisingStates.jsx';
import {createFundraisingApi,describeFundraisingError} from './fundraisingApi.js';
import {changedOnly} from './fundraisingForms.js';
import {useDonorNames} from './fundraisingDonors.js';
import {PLEDGE_FREQUENCIES,PLEDGE_STATUSES,labelOf} from './fundraisingLabels.js';
import {centsToDecimal,formatMoney,parseMoneyToCents} from './fundraisingMoney.js';
import {useWording} from './wording.jsx';
import {isBuiltIn,lower,withArticle as an} from '../../shared/organizationWording.js';


const PAGE=100;

export const pledgeFields=(reference,pledge=null,donor='Donor')=>[
  ...(pledge?[]:[{name:'donor',label:donor,type:'donor',required:true}]),
  {name:'name',label:'Pledge name',type:'text',required:true,maxLength:250,value:pledge?.name},
  {name:'amount',label:'Total pledged',type:'money',required:true,value:pledge?centsToDecimal(pledge.amountCents):'',help:pledge?'Cannot be lowered below what has been received.':undefined},
  {name:'startDate',label:'First installment due',type:'date',required:true,value:pledge?.startDate},
  {name:'installments',label:'Number of installments',type:'number',required:true,min:1,max:120,value:pledge?String(pledge.installments):'12'},
  {name:'frequency',label:'Frequency',type:'select',required:true,options:PLEDGE_FREQUENCIES,value:pledge?.frequency||'monthly'},
  {name:'designationId',label:'Designation',type:'select',
    options:(reference?.designations||[]).filter(item=>item.status==='active'||item.designationId===pledge?.designationId).map(item=>({value:item.designationId,label:item.name})),
    placeholder:'None',value:pledge?.designationId||''},
  {name:'campaignId',label:'Campaign',type:'select',options:(reference?.campaigns||[]).map(item=>({value:item.campaignId,label:item.name})),placeholder:'None',value:pledge?.campaignId||''},
  ...(pledge?[{name:'status',label:'Status',type:'select',required:true,options:PLEDGE_STATUSES,value:pledge.status},
    {name:'reason',label:'Reason',type:'textarea',required:true,requiredMessage:'Say why the pledge terms are changing.',maxLength:2000,
      when:values=>parseMoneyToCents(values.amount).cents!==pledge.amountCents||Object.entries({startDate:pledge.startDate,installments:String(pledge.installments),frequency:pledge.frequency,status:pledge.status})
        .some(([name,value])=>values[name]!==value)}]:[]),
  {name:'notes',label:'Notes',type:'textarea',maxLength:4000,value:pledge?.notes||''}
];

// Pledge register: the schedule is derived by the server (never stored), so overdue and balance are shown as returned.
export default function FundraisingPledges({client,access,currency,reference,donors,locale,seed=null,onReload}){
  const api=useMemo(()=>createFundraisingApi(client),[client]);
  const [status,setStatus]=useState(''),[dialog,setDialog]=useState(null),[more,setMore]=useState({busy:false,error:null});
  const [historical,setHistorical]=useState(null),[historicalError,setHistoricalError]=useState(''),[historicalBusy,setHistoricalBusy]=useState(false);
  const resource=useResource(signal=>api.listPledges({status,limit:PAGE},{signal}),[client,status],seed?.pledges);
  const {terms}=useWording(),donorWord=lower(terms.donor.singular);
  const names=useDonorNames(donors,(resource.data||[]).map(item=>item.personPartyId??item.partyId),terms),money=cents=>formatMoney(cents,currency,locale);
  const gate=resourceGate(resource,{loading:'Opening pledges…'}),pledges=resource.data||[];
  const close=()=>setDialog(null),saved=()=>{setDialog(null);resource.reload();};
  async function importHistorical(event){
    event.preventDefault();
    if(historicalBusy)return;
    const externalRef=historical?.externalRef?.trim(),notes=historical?.notes?.trim()||'';
    if(!historical?.donor||!historical?.name?.trim()||!historical?.amount||!historical?.startDate||!historical?.importSourceSha256?.trim()||!externalRef){
      setHistoricalError(`Choose ${isBuiltIn(terms.donor.singular)?an(donorWord):`from ${lower(terms.donor.plural)}`} and enter the original pledge terms, source reference and SHA-256 digest.`);return;
    }
    setHistoricalBusy(true);setHistoricalError('');
    try{
      const result=await api.createHistoricalPledge({partyId:historical.donor.partyId,name:historical.name.trim(),amountCents:Number(historical.amount),startDate:historical.startDate,
        installments:Number(historical.installments),frequency:historical.frequency,status:'active',...(historical.designationId?{designationId:historical.designationId}:{}),
        ...(historical.campaignId?{campaignId:historical.campaignId}:{}),...(notes?{notes}:{}),externalRef,importSourceSha256:historical.importSourceSha256.trim().toLowerCase()});
      setHistorical(null);resource.reload();onReload?.(result);
    }catch(error){setHistoricalError(describeFundraisingError(error).message);}
    finally{setHistoricalBusy(false);}
  }
  function openingHistorical(){setHistorical({donor:null,name:'',amount:'',startDate:'',installments:'12',frequency:'monthly',designationId:'',campaignId:'',notes:'',externalRef:'',importSourceSha256:''});setHistoricalError('');}
  function historicalChange(event){const {name,value}=event.target;setHistorical(old=>({...old,[name]:value}));}
  async function loadMore(){
    setMore({busy:true,error:null});
    try{const page=await api.listPledges({status,limit:PAGE,offset:pledges.length});resource.setData([...pledges,...page]);setMore({busy:false,error:null});}
    catch(error){setMore({busy:false,error:describeFundraisingError(error)});}
  }
  const create=<FundraisingActionDialog title="Record pledge" idPrefix="fr-pledge" terms={terms} client={client} submitLabel="Record pledge" fields={pledgeFields(reference,null,terms.donor.singular)} onClose={close} onReload={onReload}
    onSubmit={async values=>{
      await api.createPledge({partyId:values.donor.partyId,name:values.name,amountCents:values.amount,startDate:values.startDate,installments:values.installments,frequency:values.frequency,
        ...(values.designationId?{designationId:values.designationId}:{}),...(values.campaignId?{campaignId:values.campaignId}:{}),...(values.notes?{notes:values.notes}:{})});
      saved();
    }}/>;
  const editing=dialog?.pledge,edit=editing?<FundraisingActionDialog title="Edit pledge" idPrefix="fr-pledge-edit" terms={terms} client={client} submitLabel="Save pledge"
     fields={pledgeFields(reference,editing,terms.donor.singular)}
     onClose={close} onReload={()=>{close();resource.reload();}}
    onSubmit={async values=>{
      const next={name:values.name,amountCents:values.amount,startDate:values.startDate,installments:values.installments,frequency:values.frequency,
        designationId:values.designationId||null,campaignId:values.campaignId||null,
        status:values.status,notes:values.notes||null};
      const body=changedOnly(editing,next,Object.keys(next));
      if(!Object.keys(body).length)throw Object.assign(new Error('Change at least one field before saving.'),{status:400});
      await api.updatePledge(editing.pledgeId,{expectedVersion:editing.version,...body,...(values.reason?{reason:values.reason}:{})});
      saved();
    }}/>:null;
  return <section className="fr-pledges" aria-labelledby="fr-pledges-title">
    <header className="fr-panel-head">
    <h2 id="fr-pledges-title">Pledges</h2>
    <div className="fr-actions">{access.canAdmin?<button type="button" className="prod-secondary" onClick={openingHistorical}>Import historical pledge</button>:null}{access.canWrite?<button type="button"
    onClick={()=>setDialog({name:'create'})}>Record pledge</button>:null}</div>
    </header>
    <form className="fr-filters" aria-label="Pledge filters" onSubmit={event=>event.preventDefault()}>
      {selectField({prefix:'fr-pledges',name:'status',label:'Status',value:status,onChange:event=>setStatus(event.target.value),placeholder:'Any status',options:PLEDGE_STATUSES})}
    </form>
    {gate||(!pledges.length?emptyState('No pledges','Record a pledge to track its balance and installments.')
      :<div className="fr-table-wrap"><table className="fr-table"><caption>Pledges with applied receipts and remaining commitment</caption>
        <thead><tr>
        <th scope="col">Pledge</th>
        <th scope="col">{terms.donor.singular}</th>
        <th scope="col">Pledged</th>
        <th scope="col">Applied receipts</th>
        <th scope="col">Remaining commitment</th>
        <th scope="col">Overdue</th>
        <th scope="col">Status</th>
        <th scope="col">Schedule</th>{access.canWrite?
        <th scope="col"><span className="sr-only">Actions</span></th>:null}</tr></thead>
        <tbody>{pledges.map(item=><tr key={item.pledgeId}><th scope="row">{item.name}<br/><small>{labelOf(PLEDGE_FREQUENCIES,item.frequency)}, {item.installments} installments from {item.startDate}</small></th>
          <td>{names(item.personPartyId??item.partyId)}{item.recordedName?<div>Recorded under {item.recordedName}</div>:null}</td>
          <td className="fr-num">{money(item.amountCents)}</td><td className="fr-num">{money(item.receivedCents)}</td><td className="fr-num">{money(item.balanceCents)}</td>
          <td className="fr-num">{item.overdueCents>0?<><strong>{money(item.overdueCents)}</strong> <span className="fr-flag"><span aria-hidden="true">!</span> Overdue</span></>:money(0)}</td>
          <td>{statusBadge(item.status,PLEDGE_STATUSES)}</td>
          <td><details><summary>Installments ({item.schedule?.length||0})</summary>
            <table className="fr-table fr-nested"><caption className="sr-only">Installment schedule for {item.name}</caption>
              <thead><tr><th scope="col">Due</th><th scope="col">Amount</th><th scope="col">Received</th><th scope="col">Balance</th><th scope="col">Status</th></tr></thead>
              <tbody>{(item.schedule||[]).map(row=><tr key={row.dueDate}><th scope="row">{row.dueDate}</th><td className="fr-num">{money(row.amountCents)}</td><td className="fr-num">{money(row.receivedCents)}</td>
                <td className="fr-num">{money(row.balanceCents)}</td><td>{statusBadge(row.status,[])}</td></tr>)}</tbody></table></details></td>
          {access.canWrite?<td><button type="button" className="prod-secondary" aria-label={`Edit pledge ${item.name}`} onClick={()=>setDialog({name:'edit',pledge:item})}>Edit</button></td>:null}</tr>)}</tbody>
      </table></div>)}
    {inlineError(more.error)}
    {pledges.length&&pledges.length%PAGE===0?<button type="button" className="prod-secondary" disabled={more.busy} onClick={loadMore}>{more.busy?'Loading…':'Load more pledges'}</button>:null}
    {dialog?.name==='create'?create:null}{dialog?.name==='edit'?edit:null}
    {historical?<FundraisingDialog title="Import historical pledge" description="Record the original commitment separately from cash receipts. Its source identity and terms cannot be rewritten." idPrefix="fr-pledge-import"
    onClose={()=>!historicalBusy&&setHistorical(null)}>
      <form className="fr-form" aria-label="Historical pledge import" onSubmit={importHistorical}>
       <label>{terms.donor.singular} search<input type="search" aria-label={`${terms.donor.singular} search`} value={historical.donor?.displayName||''} maxLength={200} disabled={historicalBusy}
       onChange={event=>setHistorical(old=>({...old,donor:event.target.value.trim()?{displayName:event.target.value,partyId:old.donor?.partyId}:null}))} placeholder={`Enter the ${donorWord} name or known record ID`} />
       </label>
       <label>{terms.donor.singular} record ID<input name="partyId" aria-label={`${terms.donor.singular} record ID`} value={historical.donor?.partyId||''} maxLength={36} disabled={historicalBusy}
       onChange={event=>setHistorical(old=>({...old,donor:{displayName:old.donor?.displayName||'',partyId:event.target.value.trim()}}))} placeholder="Lowercase UUID" required />
       </label>
       <label>Original pledge name<input name="name" aria-label="Original pledge name" value={historical.name} maxLength={250} disabled={historicalBusy} onChange={historicalChange} required /></label>
       <label>Original pledged amount
       <input name="amount" aria-label="Original pledged amount" type="number" inputMode="numeric" min="1" max="1000000000000" step="1" value={historical.amount}
       disabled={historicalBusy} onChange={historicalChange} required /><small>Whole cents</small>
       </label>
       <label>First installment due<input name="startDate" aria-label="First installment due" type="date" value={historical.startDate} disabled={historicalBusy} onChange={historicalChange} required /></label>
       <label>Installments<input name="installments" aria-label="Installments" type="number" inputMode="numeric" min="1" max="120" value={historical.installments} disabled={historicalBusy} onChange={historicalChange} required /></label>
       <label>Frequency<select name="frequency" aria-label="Frequency" value={historical.frequency} disabled={historicalBusy} onChange={historicalChange}>
       <option value="monthly">Monthly</option>
       <option value="quarterly">Quarterly</option>
       <option value="annual">Annual</option>
       </select>
       </label>
       <label>Designation<select name="designationId" aria-label="Designation" value={historical.designationId} disabled={historicalBusy} onChange={historicalChange}>
       <option value="">None</option>{(reference?.designations||[]).filter(item=>item.status==='active').map(item=>
       <option key={item.designationId} value={item.designationId}>{item.name}</option>)}</select>
       </label>
       <label>Campaign<select name="campaignId" aria-label="Campaign" value={historical.campaignId} disabled={historicalBusy} onChange={historicalChange}>
       <option value="">None</option>{(reference?.campaigns||[]).map(item=>
       <option key={item.campaignId} value={item.campaignId}>{item.name}</option>)}</select>
       </label>
       <label>Original source reference
       <input name="externalRef" aria-label="Original source reference" value={historical.externalRef} maxLength={200} disabled={historicalBusy}
       onChange={historicalChange} placeholder="Stable reference from the source system" required />
       <small>One per pledge, retained for exact replay. Several pledges can share one source file.</small>
       </label>
       <label>Source SHA-256
       <input name="importSourceSha256" aria-label="Source SHA-256" value={historical.importSourceSha256} maxLength={64}
       pattern="[a-fA-F0-9]{64}" disabled={historicalBusy} onChange={historicalChange} placeholder="64 hexadecimal characters" required />
       </label>
       <label>Notes<textarea name="notes" aria-label="Notes" value={historical.notes} maxLength={4000} disabled={historicalBusy} onChange={historicalChange} /></label>
       {historicalError?<p role="alert" className="prod-inline-error">{historicalError}</p>:null}
       <button type="submit" disabled={historicalBusy}>{historicalBusy?'Importing…':'Import commitment'}</button>
      </form>
    </FundraisingDialog>:null}
  </section>;
}
