import React,{useMemo,useRef} from 'react';
import GrantsFormDialog from './GrantsFormDialog.jsx';
import {formatMoney} from './fundraisingMoney.js';
import {createGrantsApi} from './grantsApi.js';
import {supportOptions} from './grantsLabels.js';

// Spending is only added to. A mistake is reversed in full with a reason, then recorded again. The server checks the award, its period and the balance.
export function SpendingRecordDialog({client,grant,documents,remainingCents,today,locale,onClose,onDone,onReload}){
  const api=useMemo(()=>createGrantsApi(client),[client]),request=useRef(null);
  // One id for the life of the dialog: sending again after a lost answer cannot record the money twice.
  request.current??=globalThis.crypto.randomUUID();
  const money=cents=>formatMoney(cents,grant.currency,locale),start=grant.awardPeriodStart??undefined,end=grant.awardPeriodEnd,latest=end&&end<today?end:today;
  const blocked=start&&start>today?`The award period starts on ${start}. Spending can be recorded from that day.`:remainingCents>0?null:'The award is fully spent. Reverse an entry or amend the award first.';
  const fields=[
    {name:'amountCents',label:`Amount spent (${grant.currency})`,type:'money',required:true,validate:cents=>cents>remainingCents?`Only ${money(remainingCents)} is remaining on this award.`:null},
    {name:'spentOn',label:'Spent on',type:'date',required:true,min:start,max:latest,help:start&&end?`Within the award period, ${start} to ${end}, and not in the future.`:'Not in the future.'},
    {name:'category',label:'Category',type:'text',required:true,maxLength:120,help:'For example salaries, supplies or travel.'},
    {name:'description',label:'Description',type:'textarea',required:true,maxLength:2000},
    {name:'documentId',label:'Evidence document (optional)',type:'select',options:supportOptions(documents),placeholder:'No document',help:'Documents on this grant that all staff can see.'}
  ];
  async function submit({documentId,...values}){
    await api.recordExpenditure(grant.grantId,{requestId:request.current,...values,...(documentId?{documentId}:{})});
    onDone('Spending recorded.');
  }
  return <GrantsFormDialog title="Record spending" idPrefix="gr-spend" client={client} fields={fields} onClose={onClose} onReload={onReload} submitLabel="Record spending" blocked={blocked} onSubmit={submit}
    description="A saved entry cannot be edited. An owner or admin can reverse it, and it can then be recorded again."
    intro={<p className="fr-note">{`${money(remainingCents)} of ${money(grant.awardedCents)} is remaining.`}</p>}/>;
}

export function SpendingReverseDialog({client,grant,expenditure,locale,onClose,onDone,onReload}){
  const api=useMemo(()=>createGrantsApi(client),[client]),request=useRef(null);
  request.current??=globalThis.crypto.randomUUID();
  return <GrantsFormDialog title="Reverse spending" idPrefix="gr-spend-reverse" client={client} onClose={onClose} onReload={onReload} submitLabel="Reverse spending"
    fields={[{name:'reason',label:'Reason',type:'textarea',required:true,maxLength:2000,help:'Shown beside the reversal.'}]}
    description={`This cancels the whole ${formatMoney(expenditure.amountCents,grant.currency,locale)} entry dated ${expenditure.spentOn}. Both entries stay on record, and a reversal cannot be undone.`}
    onSubmit={async({reason})=>{await api.reverseExpenditure(expenditure.expenditureId,{requestId:request.current,reason});onDone('Spending reversed.');}}/>;
}
