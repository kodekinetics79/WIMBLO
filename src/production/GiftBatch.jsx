import React,{useEffect,useState} from 'react';
import FundraisingDonorPicker from './FundraisingDonorPicker.jsx';
import {selectField,textField} from './FundraisingFields.jsx';
import {batchTotals,MAX_BATCH_ROWS} from './giftBatch.js';
import {PAYMENT_METHODS,designationOptions} from './fundraisingLabels.js';
import {formatMoney} from './fundraisingMoney.js';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';

const METHODS=PAYMENT_METHODS.filter(option=>option.value!=='in_kind');
const focus=elementId=>{if(typeof document!=='undefined')setTimeout(()=>document.getElementById(elementId)?.focus(),0);};

// Enter many gifts, check the count and total against the paper, then post. See giftBatch.js for the posting rules.
export default function GiftBatch({client,batch,currency,designations=[],locale,onClose}){
  const [,setVersion]=useState(0);
  useEffect(()=>batch.subscribe(()=>setVersion(value=>value+1)),[batch]);
  const {terms}=useWording(),giftWord=lower(terms.gift.singular),giftsWord=lower(terms.gift.plural),donor=terms.donor.singular;
  const {rows,expected,posting,result}=batch.get(),totals=batchTotals(rows),money=cents=>formatMoney(cents,currency,locale);
  const options=designationOptions(designations),waiting=batch.unposted(),done=!waiting&&rows.some(row=>row.status==='posted');
  const words=count=>`${count} ${count===1?giftWord:giftsWord}`;
  const named=list=>`${list.length===1?'row':'rows'} ${list.join(', ')}`;
  const add=()=>{const id=batch.addRow();if(id)focus(`fr-batch-${id}-donor`);};

  // Enter moves down the stack and never posts it: posting takes the Post button.
  const enter=event=>{
    if(event.key!=='Enter'||!['INPUT','SELECT'].includes(event.target.tagName))return;
    event.preventDefault();
    const rowId=Number(event.target.closest('[data-row]')?.dataset.row);
    if(!rowId||event.target.name==='donorSearch')return;
    const next=batch.get().rows[batch.get().rows.findIndex(row=>row.id===rowId)+1];
    if(next)focus(next.donor?`fr-batch-${next.id}-amount`:`fr-batch-${next.id}-donor`);else add();
  };
  const post=async()=>{
    await batch.post({currency,locale,terms});
    focus('fr-batch-result');
  };

  function rowFields(row){
    const prefix=`fr-batch-${row.id}`,locked=posting||row.status==='unknown',name=label=>`${label}, row ${row.id}`;
    const change=key=>event=>batch.setRow(row.id,{[key]:event.target.value});
    if(row.status==='posted')return <li key={row.id} className="fr-batch-row"><p><strong>Row {row.id}: posted.</strong> {money(row.body.amountCents)} from {row.donor.displayName}, {row.body.giftDate}{row.body.externalRef?`, ${row.body.externalRef}`:''}.</p></li>;
    return <li key={row.id} className="fr-batch-row" data-row={row.id}>
      <fieldset disabled={locked}><legend>Row {row.id}{row.status==='unknown'?': not confirmed':row.status==='failed'?': not recorded':row.status==='sending'?': posting':''}</legend>
        <FundraisingDonorPicker client={client} value={row.donor} label={name(donor)} inputId={`${prefix}-donor`} errorId={`${prefix}-donor-error`} error={row.errors.donor} disabled={locked}
          onChange={value=>{batch.setRow(row.id,{donor:value});focus(value?`${prefix}-amount`:`${prefix}-donor`);}}/>
        <div className="fr-grid">
          {textField({prefix,name:'amount',label:name('Amount'),inputMode:'decimal',autoComplete:'off',value:row.amount,onChange:change('amount'),error:row.errors.amount||row.errors.a0a,required:true})}
          {textField({prefix,name:'externalRef',label:name('Check number or reference'),autoComplete:'off',maxLength:200,value:row.externalRef,onChange:change('externalRef'),error:row.errors.externalRef})}
          {textField({prefix,name:'giftDate',label:name(`${terms.gift.singular} date`),type:'date',value:row.giftDate,onChange:change('giftDate'),error:row.errors.giftDate,required:true})}
          {selectField({prefix,name:'paymentMethod',label:name('Payment method'),value:row.paymentMethod,onChange:change('paymentMethod'),options:METHODS,error:row.errors.paymentMethod})}
          {selectField({prefix,name:'designationId',label:name('Designation'),value:row.designationId,onChange:change('designationId'),placeholder:'Choose a designation',options,error:row.errors.a0d,required:true})}
        </div>
      </fieldset>
      {row.message?<p className="fr-error">{row.message}</p>:null}
      {row.status==='unknown'?<p className="fr-note">This {giftWord} may already be recorded. Post again to confirm it: it cannot be recorded twice from this row.</p>:null}
      <button type="button" className="prod-secondary" disabled={posting} onClick={()=>batch.removeRow(row.id)}>
        {row.status==='unknown'?`Remove row ${row.id} (check the ${giftWord} list first)`:`Remove row ${row.id}`}</button>
    </li>;
  }

  return <section className="fr-batch" aria-labelledby="fr-batch-title">
    <header className="fr-panel-head"><h2 id="fr-batch-title">{`Batch of ${giftsWord}`}</h2><button type="button" className="prod-secondary" disabled={posting} onClick={()=>onClose?.()}>{`Back to ${giftsWord}`}</button></header>
    <p className="fr-note">Each row is one {giftWord} in {currency}, to one designation. To split a {giftWord} or apply it to a pledge or campaign, record it on its own. Press Enter for the next row. Rows are lost if you reload the page or leave Fundraising.</p>
    {options.length?null:<p className="fr-note" role="status">No active designations exist yet. Add one on the Designations tab first.</p>}
    <form aria-label={`Batch of ${giftsWord}`} noValidate onSubmit={event=>event.preventDefault()} onKeyDown={enter}>
      <ol className="fr-batch-rows">{rows.map(rowFields)}</ol>
      <button type="button" className="prod-secondary" disabled={posting||rows.length>=MAX_BATCH_ROWS} onClick={add}>Add row</button>
      <p className="fr-batch-total" role="status" aria-live="polite">{words(totals.count)}, total <strong>{money(totals.totalCents)}</strong>{totals.unreadable?` (${totals.unreadable} without a readable amount)`:''}</p>
      <div className="fr-grid">
        {textField({prefix:'fr-batch',name:'count',label:'Expected count',inputMode:'numeric',autoComplete:'off',value:expected.count,onChange:event=>batch.setExpected('count',event.target.value),help:'From the paper. Optional.'})}
        {textField({prefix:'fr-batch',name:'total',label:'Expected total',inputMode:'decimal',autoComplete:'off',value:expected.total,onChange:event=>batch.setExpected('total',event.target.value),help:'From the paper. Optional.'})}
      </div>
      <div id="fr-batch-result" tabIndex={-1}>
        {result?.problem?<div className="prod-inline-error fr-inline-error" role="alert">{result.problem}</div>:null}
        {result&&!result.problem?<div className={result.failed.length||result.unknown.length||result.notSent.length?'prod-inline-error fr-inline-error':'prod-notice'} role={result.failed.length||result.unknown.length||result.notSent.length?'alert':'status'}>
          {result.posted.length?<p>Posted {named(result.posted)}.</p>:<p>No rows were posted this time.</p>}
          {result.failed.length?<p>Not recorded: {named(result.failed)}.</p>:null}
          {result.unknown.length?<p>Not confirmed, may or may not be recorded: {named(result.unknown)}.</p>:null}
          {result.notSent.length?<p>Not sent: {named(result.notSent)}.</p>:null}
        </div>:null}
      </div>
      <div className="fr-actions">
        {done?<button type="button" onClick={()=>batch.reset()}>Start a new batch</button>
          :<button type="button" disabled={posting||!waiting} onClick={post}>{posting?'Posting…':`Post ${words(waiting)}`}</button>}
      </div>
    </form>
  </section>;
}
