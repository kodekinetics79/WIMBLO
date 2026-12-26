import React,{useMemo,useState} from 'react';
import FundraisingActionDialog from './FundraisingActionDialog.jsx';
import {emptyState} from './FundraisingStates.jsx';
import {createFundraisingApi} from './fundraisingApi.js';
import {changedOnly} from './fundraisingForms.js';
import {DESIGNATION_STATUSES,STATUS_GLYPH,labelOf} from './fundraisingLabels.js';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';

// A designation can sit under another one; the parent choices exclude the designation itself and everything below it so a cycle cannot be built.
export function descendantsOf(id,designations){
  const found=new Set([id]);
  let grew=true;
  while(grew){grew=false;for(const item of designations)if(item.parentDesignationId&&found.has(item.parentDesignationId)&&!found.has(item.designationId)){found.add(item.designationId);grew=true;}}
  return found;
}

export const designationFields=(designations,designation=null,gifts='gifts')=>{
  const blocked=designation?descendantsOf(designation.designationId,designations):new Set();
  return [
    {name:'name',label:'Designation name',type:'text',required:true,maxLength:250,value:designation?.name},
    {name:'parentDesignationId',label:'Parent designation',type:'select',placeholder:'Top level',value:designation?.parentDesignationId||'',
      options:designations.filter(item=>!blocked.has(item.designationId)).map(item=>({value:item.designationId,label:item.name}))},
    ...(designation?[{name:'status',label:'Status',type:'select',required:true,options:DESIGNATION_STATUSES,value:designation.status,help:`Inactive designations cannot receive new ${gifts}.`}]:[]),
    {name:'department',label:'Department',type:'text',maxLength:200,value:designation?.department||''},
    {name:'accountCode',label:'Account code',type:'text',maxLength:100,value:designation?.accountCode||''},
    {name:'description',label:'Description',type:'textarea',maxLength:8000,value:designation?.description||''}
  ];
};

function branch(item,children,canWrite,open){
  const kids=children.get(item.designationId)||[];
  return <li key={item.designationId}>
    <span className="fr-tree-row"><strong>{item.name}</strong> <span className={`fr-status is-${item.status}`}><span aria-hidden="true">{STATUS_GLYPH[item.status]}</span> {labelOf(DESIGNATION_STATUSES,item.status)}</span>
      {item.accountCode?<small> · code {item.accountCode}</small>:null}
      {canWrite?<button type="button" className="prod-secondary" aria-label={`Edit designation ${item.name}`} onClick={()=>open(item)}>Edit</button>:null}</span>
    {kids.length?<ul>{kids.map(child=>branch(child,children,canWrite,open))}</ul>:null}
  </li>;
}

export default function FundraisingDesignations({client,access,reference,onChanged}){
  const api=useMemo(()=>createFundraisingApi(client),[client]),[dialog,setDialog]=useState(null),designations=reference?.designations||[];
  const {terms}=useWording(),gifts=lower(terms.gift.plural);
  const known=new Set(designations.map(item=>item.designationId)),children=new Map();
  for(const item of designations){const parent=known.has(item.parentDesignationId)?item.parentDesignationId:null;children.set(parent,[...(children.get(parent)||[]),item]);}
  const roots=children.get(null)||[],close=()=>setDialog(null),saved=()=>{setDialog(null);onChanged?.();},editing=dialog?.designation;
  return <section className="fr-designations" aria-labelledby="fr-designations-title">
    <header className="fr-panel-head"><h2 id="fr-designations-title">Designations</h2>{access.canWrite?<button type="button" onClick={()=>setDialog({name:'create'})}>Add designation</button>:null}</header>
    {!designations.length?emptyState('No designations yet',`Every ${lower(terms.gift.singular)} is allocated to one or more designations, so add at least one before recording ${gifts}.`)
      :<ul className="fr-tree" aria-label="Designation tree">{roots.map(item=>branch(item,children,access.canWrite,designation=>setDialog({name:'edit',designation})))}</ul>}
    {dialog?.name==='create'?<FundraisingActionDialog title="Add designation" idPrefix="fr-designation" submitLabel="Add designation" fields={designationFields(designations,null,gifts)} onClose={close} onReload={onChanged}
      onSubmit={async values=>{
        await api.createDesignation({name:values.name,...(values.parentDesignationId?{parentDesignationId:values.parentDesignationId}:{}),...(values.department?{department:values.department}:{}),
          ...(values.accountCode?{accountCode:values.accountCode}:{}),...(values.description?{description:values.description}:{})});
        saved();
      }}/>:null}
    {editing?<FundraisingActionDialog title="Edit designation" idPrefix="fr-designation-edit" submitLabel="Save designation" fields={designationFields(designations,editing,gifts)} onClose={close} onReload={()=>{close();onChanged?.();}}
      onSubmit={async values=>{
        const next={name:values.name,parentDesignationId:values.parentDesignationId||null,status:values.status,department:values.department||null,accountCode:values.accountCode||null,description:values.description||null};
        const body=changedOnly(editing,next,Object.keys(next));
        if(!Object.keys(body).length)throw Object.assign(new Error('Change at least one field before saving.'),{status:400});
        await api.updateDesignation(editing.designationId,{expectedVersion:editing.version,...body});
        saved();
      }}/>:null}
  </section>;
}
