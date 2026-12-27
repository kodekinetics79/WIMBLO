import React,{useMemo} from 'react';
import GrantsFormDialog from './GrantsFormDialog.jsx';
import {changedOnly} from './fundraisingForms.js';
import {centsToDecimal} from './fundraisingMoney.js';
import {createGrantsApi} from './grantsApi.js';
import {isTwoDecimalCurrency,TWO_DECIMAL_CURRENCY} from '../../shared/fundraisingCurrency.js';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';

const NEW_STAGES=[{value:'prospect',label:'Prospect'},{value:'preparing',label:'Preparing'}];
const CURRENCY=/^[A-Za-z]{3}$/;

// Create a grant (no `grant`) or edit one. The funder must be an existing Organization party, the currency belongs to the grant, and neither can change once
// the grant leaves prospect or preparing (the server enforces the same rule). An edit sends only what changed; cleared optional text is sent as null.
export default function GrantsEditDialog({client,grant=null,defaultCurrency='',baseCurrency='',today,onClose,onDone,onReload}){
  const api=useMemo(()=>createGrantsApi(client),[client]),early=!grant||['prospect','preparing'].includes(grant.stage);
  const {terms}=useWording();
  // The grant's current currency and the workspace's own stay usable; any other must use two decimals.
  const currencyProblem=value=>{
    if(!CURRENCY.test(value))return 'Enter the currency as three letters, for example USD.';
    const code=value.toUpperCase();
    return code===grant?.currency||code===baseCurrency||isTwoDecimalCurrency(code)?'':TWO_DECIMAL_CURRENCY;
  };
  const fields=()=>[
    ...(early?[{name:'funderPartyId',label:'Funder',type:'funder',required:true,value:grant?{partyId:grant.funderPartyId,displayName:grant.funderName,partyType:'organization'}:null}]:[]),
    {name:'name',label:'Grant name',type:'text',required:true,maxLength:250,value:grant?.name||''},
    ...(early?[{name:'currency',label:'Currency',type:'text',required:true,maxLength:3,value:grant?.currency||baseCurrency||defaultCurrency,
      help:'A three-letter code such as USD. '+terms.gift.plural+' can only be linked to a grant in the same currency.',validate:currencyProblem}]:[]),
    {name:'requestedCents',label:grant?`Requested amount (${grant.currency})`:'Requested amount',type:'money',required:true,allowZero:true,value:grant?centsToDecimal(grant.requestedCents):'',
      help:'Digits and an optional decimal point, for example 25000.00.'},
    {name:'applicationDeadline',label:'Application deadline',type:'date',required:true,value:grant?.applicationDeadline||''},
    ...(grant?[]:[{name:'stage',label:'Starting stage',type:'select',options:NEW_STAGES,value:'prospect'}]),
    {name:'externalRef',label:"Funder's reference (optional)",type:'text',maxLength:200,value:grant?.externalRef||''},
    {name:'notes',label:'Notes (optional)',type:'textarea',maxLength:8000,value:grant?.notes||''}
  ];
  async function submit(values){
    if(!grant){
      const body={funderPartyId:values.funderPartyId.partyId,name:values.name,currency:values.currency.toUpperCase(),requestedCents:values.requestedCents,applicationDeadline:values.applicationDeadline,stage:values.stage||'prospect'};
      if(values.externalRef)body.externalRef=values.externalRef;
      if(values.notes)body.notes=values.notes;
      onDone('Grant created.',await api.createGrant(body));
      return;
    }
    const next={funderPartyId:values.funderPartyId?.partyId,name:values.name,currency:values.currency?.toUpperCase(),requestedCents:values.requestedCents,applicationDeadline:values.applicationDeadline,
      externalRef:values.externalRef||null,notes:values.notes||null};
    const keys=['name','requestedCents','applicationDeadline','externalRef','notes',...(early?['funderPartyId','currency']:[])],changes=changedOnly(grant,next,keys);
    if(!Object.keys(changes).length){onDone('No changes to save.',grant);return;}
    onDone('Grant saved.',await api.updateGrant(grant.grantId,{expectedVersion:grant.version,...changes}));
  }
  return <GrantsFormDialog title={grant?'Edit grant':'New grant'} idPrefix={grant?'gr-grant-edit':'gr-grant-new'} client={client} fields={fields} onClose={onClose} onReload={onReload}
    submitLabel={grant?'Save grant':'Create grant'} onSubmit={submit}
    description={grant?'Funder and currency can only change while the grant is a prospect or being prepared.':'Record an application you are considering or preparing. Every change is kept in the grant history.'}/>;
}
