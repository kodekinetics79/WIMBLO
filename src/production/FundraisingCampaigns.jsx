import React,{useMemo,useState} from 'react';
import FundraisingActionDialog from './FundraisingActionDialog.jsx';
import {emptyState,statusBadge} from './FundraisingStates.jsx';
import {createFundraisingApi} from './fundraisingApi.js';
import {changedOnly} from './fundraisingForms.js';
import {CAMPAIGN_STATUSES,CAMPAIGN_TYPES,labelOf} from './fundraisingLabels.js';
import {centsToDecimal,formatMoney} from './fundraisingMoney.js';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';

export const campaignFields=(campaign=null)=>[
  {name:'name',label:'Campaign name',type:'text',required:true,maxLength:250,value:campaign?.name},
  {name:'campaignType',label:'Type',type:'select',required:true,options:CAMPAIGN_TYPES,placeholder:'Choose a type',value:campaign?.campaignType||''},
  {name:'status',label:'Status',type:'select',required:true,options:CAMPAIGN_STATUSES,value:campaign?.status||'planned'},
  {name:'goal',label:'Goal',type:'money',allowZero:true,value:campaign?centsToDecimal(campaign.goalCents):'',help:'Optional. Leave blank for no goal.'},
  {name:'startDate',label:'Start date',type:'date',value:campaign?.startDate||''},
  {name:'endDate',label:'End date',type:'date',value:campaign?.endDate||'',validate:(value,values)=>value&&values.startDate&&value<values.startDate?'The end date must be on or after the start date.':null},
  {name:'description',label:'Description',type:'textarea',maxLength:8000,value:campaign?.description||''}
];

// Campaign list and editor. The list comes from the workspace's shared reference data; `onChanged` reloads it.
export default function FundraisingCampaigns({client,access,currency,reference,locale,onChanged}){
  const api=useMemo(()=>createFundraisingApi(client),[client]),[dialog,setDialog]=useState(null),campaigns=reference?.campaigns||[];
  const {terms}=useWording();
  const close=()=>setDialog(null),saved=()=>{setDialog(null);onChanged?.();};
  const editing=dialog?.campaign;
  return <section className="fr-campaigns" aria-labelledby="fr-campaigns-title">
    <header className="fr-panel-head"><h2 id="fr-campaigns-title">Campaigns</h2>{access.canWrite?<button type="button" onClick={()=>setDialog({name:'create'})}>Add campaign</button>:null}</header>
    {!campaigns.length?emptyState('No campaigns yet',`Campaigns group ${lower(terms.gift.plural)} for reporting. ${terms.gift.plural} can also be recorded without one.`)
      :<div className="fr-table-wrap"><table className="fr-table"><caption>Campaigns</caption>
        <thead><tr>
        <th scope="col">Campaign</th>
        <th scope="col">Type</th>
        <th scope="col">Status</th>
        <th scope="col">Goal</th>
        <th scope="col">Dates</th>{access.canWrite?
        <th scope="col"><span className="sr-only">Actions</span></th>:null}</tr></thead>
        <tbody>{campaigns.map(item=><tr key={item.campaignId}><th scope="row">{item.name}</th><td>{labelOf(CAMPAIGN_TYPES,item.campaignType)}</td><td>{statusBadge(item.status,CAMPAIGN_STATUSES)}</td>
          <td className="fr-num">{item.goalCents?formatMoney(item.goalCents,item.currency||currency,locale):'No goal'}</td><td>{item.startDate||'—'} to {item.endDate||'open'}</td>
          {access.canWrite?<td><button type="button" className="prod-secondary" aria-label={`Edit campaign ${item.name}`} onClick={()=>setDialog({name:'edit',campaign:item})}>Edit</button></td>:null}</tr>)}</tbody>
      </table></div>}
    {dialog?.name==='create'?<FundraisingActionDialog title="Add campaign" idPrefix="fr-campaign" submitLabel="Add campaign" fields={campaignFields()} onClose={close} onReload={onChanged}
      onSubmit={async values=>{
        await api.createCampaign({name:values.name,campaignType:values.campaignType,status:values.status,...(values.goal!==null?{goalCents:values.goal}:{}),
          ...(values.startDate?{startDate:values.startDate}:{}),...(values.endDate?{endDate:values.endDate}:{}),...(values.description?{description:values.description}:{})});
        saved();
      }}/>:null}
    {editing?<FundraisingActionDialog title="Edit campaign" idPrefix="fr-campaign-edit" submitLabel="Save campaign" fields={campaignFields(editing)} onClose={close} onReload={()=>{close();onChanged?.();}}
      onSubmit={async values=>{
        const next={name:values.name,campaignType:values.campaignType,status:values.status,goalCents:values.goal??0,startDate:values.startDate||null,endDate:values.endDate||null,description:values.description||null};
        const body=changedOnly(editing,next,Object.keys(next));
        if(!Object.keys(body).length)throw Object.assign(new Error('Change at least one field before saving.'),{status:400});
        await api.updateCampaign(editing.campaignId,{expectedVersion:editing.version,...body});
        saved();
      }}/>:null}
  </section>;
}
