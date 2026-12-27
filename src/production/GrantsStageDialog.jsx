import React,{useMemo} from 'react';
import GrantsFormDialog from './GrantsFormDialog.jsx';
import {centsToDecimal,formatMoney} from './fundraisingMoney.js';
import {labelOf} from './fundraisingLabels.js';
import {createGrantsApi} from './grantsApi.js';
import {GRANT_STAGES,allowedNextStages} from './grantsLabels.js';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';

const REASON=required=>({name:'reason',label:'Reason',type:'textarea',required,maxLength:2000,help:'Recorded in the grant history.'});
const present=value=>value!==''&&value!==null&&value!==undefined;

// An award period is both dates or neither, and the end is on or after the start.
const periodFields=(start,end)=>[
  {name:'awardPeriodStart',label:'Award period starts (optional)',type:'date',value:start||'',validate:(value,all)=>!value&&all.awardPeriodEnd?'Enter the start date as well.':''},
  {name:'awardPeriodEnd',label:'Award period ends (optional)',type:'date',value:end||'',
    validate:(value,all)=>all.awardPeriodStart&&!value?'Enter the end date as well.':all.awardPeriodStart&&value&&value<all.awardPeriodStart?'The end date must be on or after the start date.':''}
];

// Stage changes (staff), reopen moves (owner/admin) and award amendment. Only the moves the role may make are offered, and each move reveals just
// the fields it needs. Money is parsed to exact integer cents by the shared field validation; the server stays the authority for every rule.
export default function GrantsStageDialog({client,grant,access,mode='stage',linkedCents=0,today,locale,onClose,onDone,onReload}){
  const api=useMemo(()=>createGrantsApi(client),[client]),moves=allowedNextStages(grant,access),money=cents=>formatMoney(cents,grant.currency,locale);
  const {terms}=useWording(),giftsWord=lower(terms.gift.plural);
  if(mode==='award'){
    return <GrantsFormDialog title="Amend award" idPrefix="gr-award" client={client} submitLabel="Amend award" onClose={onClose} onReload={onReload}
      description={`Changing an award is recorded with your reason. It cannot go below the ${giftsWord} already linked to this grant.`}
      fields={()=>[
        {name:'awardedCents',label:`Award amount (${grant.currency})`,type:'money',required:true,value:centsToDecimal(grant.awardedCents),help:'Digits and an optional decimal point, for example 20000.00.',
          validate:value=>value<linkedCents?`The award cannot be below the ${money(linkedCents)} already linked to ${giftsWord}.`:''},
        REASON(true),...periodFields(grant.awardPeriodStart,grant.awardPeriodEnd)]}
      onSubmit={async values=>{
        const body={expectedVersion:grant.version,awardedCents:values.awardedCents,reason:values.reason};
        for(const name of ['awardPeriodStart','awardPeriodEnd'])if(present(values[name]))body[name]=values[name];
        onDone('Award amended.',await api.amendAward(grant.grantId,body));
      }}/>;
  }
  const fieldsFor=values=>{
    const move=moves.find(entry=>entry.to===values.toStage),specs=[{name:'toStage',label:'New stage',type:'select',required:true,options:moves.map(entry=>({value:entry.to,label:entry.label})),placeholder:'Choose what happens next'}];
    if(!move)return specs;
    if(move.fields.includes('submittedOn'))specs.push({name:'submittedOn',label:'Submitted on',type:'date',required:true,value:today,max:today,help:'Not in the future.'});
    if(move.fields.includes('decisionDate'))specs.push({name:'decisionDate',label:'Decision date',type:'date',required:true,value:today,min:grant.submittedOn||undefined,max:today,help:'On or after the submission date; not in the future.'});
    if(move.fields.includes('awardedCents'))specs.push({name:'awardedCents',label:`Award amount (${grant.currency})`,type:'money',required:true,help:'Digits and an optional decimal point, for example 20000.00.'});
    if(move.fields.includes('awardPeriodStart'))specs.push(...periodFields('',''));
    if(move.reason!=='none')specs.push(REASON(move.reason==='required'));
    return specs;
  };
  const intro=values=>values.toStage==='closed'&&grant.stage==='awarded'&&grant.openMilestoneCount>0
    ?<p className="fr-note" role="status">{`This grant still has ${grant.openMilestoneCount} open milestone${grant.openMilestoneCount===1?'':'s'}. Complete them first, or the server will refuse the close-out.`}</p>:null;
  return <GrantsFormDialog title="Change stage" idPrefix="gr-stage" client={client} submitLabel="Change stage" onClose={onClose} onReload={onReload} intro={intro}
    description="Choose what happens next. Every change is recorded in the grant history." fields={fieldsFor}
    onSubmit={async values=>{
      const move=moves.find(entry=>entry.to===values.toStage),body={expectedVersion:grant.version,toStage:values.toStage};
      for(const name of move.fields)if(present(values[name]))body[name]=values[name];
      if(present(values.reason))body.reason=values.reason;
      const updated=await (move.route==='reopen'?api.reopenGrant:api.changeStage)(grant.grantId,body);
      onDone(`Stage changed to ${labelOf(GRANT_STAGES,values.toStage)}.`,updated);
    }}/>;
}
