import React,{useEffect,useMemo,useRef,useState} from 'react';
import FundraisingActionDialog from './FundraisingActionDialog.jsx';
import FundraisingDialog from './FundraisingDialog.jsx';
import {selectField,textField} from './FundraisingFields.jsx';
import FundraisingDonorPicker from './FundraisingDonorPicker.jsx';
import {emptyState,errorState,inlineError,loadingState,resourceGate,statusBadge,useFocusFirstError,useFocusOnArrival,useResource} from './FundraisingStates.jsx';
import FundraisingPdfDownload from './FundraisingPdfDownload.jsx';
import {createFundraisingApi,describeFundraisingError} from './fundraisingApi.js';
import {todayIso} from './fundraisingForms.js';
import {formatMoney} from './fundraisingMoney.js';

// Giving statements: preview a donor's posted gifts for a year, issue a frozen statement, and void or replace it.
// A statement is not a receipt and says nothing about tax. Gifts can still change; the statement is then "Out of date".
const BASES=[{value:'calendar',label:'Calendar year'},{value:'fiscal',label:'Fiscal year'}];
const STATUSES=[{value:'issued',label:'Issued'},{value:'voided',label:'Voided'}];
const REASONS=[{value:'gift_changed',label:'Gifts changed'},{value:'recipient_error',label:'Recipient details were wrong'},{value:'wording_error',label:'Wording was wrong'},{value:'other',label:'Other'}];
const reasonFields=[{name:'reasonCode',label:'Reason',type:'select',required:true,options:REASONS,placeholder:'Choose a reason'},{name:'note',label:'Note (optional)',type:'textarea',maxLength:500}];
const reasonBody=values=>({reasonCode:values.reasonCode,...(values.note?{note:values.note}:{})});
const FIRST_YEAR=1900,NO_EXTRA={used:false,items:[],nextCursor:null};
const newRequestId=()=>globalThis.crypto.randomUUID();

// The statement exactly as frozen; nothing here comes from live gift data.
export function StatementView({snapshot,locale,children=null}){
  const money=cents=>formatMoney(cents,snapshot.currency,locale),{profile,recipient,period,lines,excluded,policy}=snapshot;
  return <article className="fr-receipt fr-statement" aria-label={`${snapshot.title} for ${recipient.displayName}`}>
    <header className="fr-receipt-head">
      <h2>{profile.organizationName}</h2>
      <p className="fr-pre">{profile.address}</p>
      <p>Tax identifier: {profile.taxIdentifier}</p>
      <p><strong>{snapshot.title}</strong></p>
    </header>
    {children}
    <dl className="fr-facts">
      <div><dt>For</dt><dd>{recipient.displayName}</dd></div>
      <div><dt>{snapshot.basis==='fiscal'?'Fiscal year':'Calendar year'}</dt><dd>{period.label} ({period.start} to {period.end})</dd></div>
      <div><dt>Gifts listed</dt><dd className="fr-num">{snapshot.giftCount}</dd></div>
      <div><dt>Money given</dt><dd className="fr-num">{money(snapshot.cashCents)}</dd></div>
    </dl>
    <div className="fr-table-wrap" tabIndex={0} role="region" aria-label="Listed gifts"><table className="fr-table"><caption>Listed gifts</caption>
      <thead><tr><th scope="col">Gift date</th><th scope="col">Amount</th><th scope="col">Designation</th><th scope="col">Receipt number</th></tr></thead>
      <tbody>{lines.map(line=><tr key={line.giftId}><td>{line.giftDate}</td><td className="fr-num">{line.amountCents===null?'In kind, no value':money(line.amountCents)}</td>
        <td>{line.allocations.map(a=>a.amountCents===null||line.allocations.length===1?a.name:`${a.name} ${money(a.amountCents)}`).join(', ')}</td><td>{line.receiptNumber||'—'}</td></tr>)}</tbody>
    </table></div>
    {excluded.feePayments?<p>{`Fee payments are not listed: ${excluded.feePayments}.`}</p>:null}
    {excluded.receiptedGifts?<p>{`Gifts already receipted and not listed: ${excluded.receiptedGifts}.`}</p>:null}
    <p>{snapshot.semantics}</p>
    <p className="fr-pre">{policy.wording}</p>
    {profile.customFooter?<p className="fr-pre">{profile.customFooter}</p>:null}
  </article>;
}

export function StatementStatus({statement,stale}){
  const voided=statement.status==='voided';
  return <p className={`fr-receipt-state is-${voided?'voided':stale?'stale':'issued'}`} role="status">
    {voided?'Voided. This statement must not be used.'
      :stale?`Out of date. The listed gifts have changed since it was issued on ${statement.issuedAt.slice(0,10)}.`
      :`Issued ${statement.issuedAt.slice(0,10)}.`}
  </p>;
}

function IssueDialog({client,locale,preview,onClose,onReload,onDone}){
  const api=useMemo(()=>createFundraisingApi(client),[client]),requestId=useRef(null);
  requestId.current??=newRequestId();
  const {snapshot,previewSha256}=preview;
  return <FundraisingActionDialog title="Issue statement" idPrefix="fr-statement-issue" submitLabel="Issue statement" fields={[]} onClose={onClose} onReload={onReload}
    description={`${snapshot.recipient.displayName}, ${snapshot.period.label}: ${snapshot.giftCount} gift${snapshot.giftCount===1?'':'s'}, ${formatMoney(snapshot.cashCents,snapshot.currency,locale)}. `
      +'An issued statement cannot be edited. A mistake is corrected by voiding or replacing it.'}
    onSubmit={async()=>onDone((await api.issueStatement({requestId:requestId.current,partyId:snapshot.recipient.partyId,basis:snapshot.basis,year:snapshot.year,previewSha256})).statement)}/>;
}

// A replacement voids this statement and issues a new one from the gifts as they are now, in one step.
function ReplaceDialog({client,statement,locale,onClose,onReload,onDone}){
  const api=useMemo(()=>createFundraisingApi(client),[client]),requestId=useRef(null);
  requestId.current??=newRequestId();
  const wanted={partyId:statement.partyId,basis:statement.basis,year:statement.year};
  const preview=useResource(signal=>api.previewStatement(wanted,{signal}),[client,statement.statementId]);
  const shell=content=><FundraisingDialog title="Replace statement" onClose={onClose} idPrefix="fr-statement-replace">{content}</FundraisingDialog>;
  if(preview.data===null)return shell(preview.status==='error'?errorState(preview.error,{onRetry:preview.reload}):loadingState('Reading the gifts again…'));
  const {snapshot,previewSha256,blockers}=preview.data,blocker=blockers.find(item=>item.code!=='ALREADY_ISSUED');
  if(blocker)return shell(<p role="status">{blocker.message}</p>);
  return <FundraisingActionDialog title="Replace statement" idPrefix="fr-statement-replace" submitLabel="Replace statement" fields={reasonFields} onClose={onClose} onReload={onReload}
    description={`The replacement lists ${snapshot.giftCount} gift${snapshot.giftCount===1?'':'s'}, ${formatMoney(snapshot.cashCents,snapshot.currency,locale)}. This statement is voided at the same moment.`}
    onSubmit={async values=>onDone((await api.reissueStatement(statement.statementId,{requestId:requestId.current,...wanted,previewSha256,...reasonBody(values)})).statement)}/>;
}

function VoidDialog({client,statement,onClose,onReload,onDone}){
  const api=useMemo(()=>createFundraisingApi(client),[client]);
  return <FundraisingActionDialog title="Void statement" idPrefix="fr-statement-void" submitLabel="Void statement" fields={reasonFields} onClose={onClose} onReload={onReload}
    description="The statement is kept and shown as voided. A new one can be issued for the same year."
    onSubmit={async values=>onDone(await api.voidStatement(statement.statementId,reasonBody(values)))}/>;
}

export function StatementDetail({client,access,locale,statementId,seed,onBack,onOpen}){
  const api=useMemo(()=>createFundraisingApi(client),[client]),[dialog,setDialog]=useState(null);
  const resource=useResource(signal=>api.getStatement(statementId,{signal}),[client,statementId],seed);
  const gate=resourceGate(resource,{loading:'Opening statement…'});
  const statement=resource.data?.statement,stale=resource.data?.stale===true,issued=statement?.status==='issued';
  const [backRef,expectStatement]=useFocusOnArrival(statement?`${statement.statementId}:${statement.status}`:null);
  // Opening a statement removes whatever was focused (the list button or the issue dialog), so focus starts here.
  useEffect(()=>{backRef.current?.focus?.();},[]);
  const close=()=>setDialog(null),reload=()=>{setDialog(null);resource.reload();};
  const done=updated=>{
    setDialog(null);expectStatement(`${updated.statementId}:${updated.status}`);
    if(updated.statementId!==statementId)onOpen(updated.statementId);else resource.reload();
  };
  return <section className="fr-receipts" aria-label="Statement">
    <div className="fr-actions fr-no-print"><button ref={backRef} type="button" className="prod-secondary" onClick={onBack}>Back to statements</button>
      {issued?<button type="button" className="prod-secondary" onClick={()=>window.print?.()} disabled={stale}>Print statement</button>:null}
      {access.canWrite&&issued?<button type="button" onClick={()=>setDialog('replace')}>Replace statement</button>:null}
      {access.canWrite&&issued?<button type="button" className="prod-danger" onClick={()=>setDialog('void')}>Void statement</button>:null}</div>
    {issued&&!stale?<FundraisingPdfDownload client={client} access={access} collection="statements" documentId={statement.statementId}
      fileName={`giving-statement-${statement.snapshot.period.label}.pdf`}/>:null}
    {gate||<>
      {statement.priorStatementId?<p className="fr-note fr-no-print">This statement replaces an earlier one.</p>:null}
      <StatementView snapshot={statement.snapshot} locale={locale}><StatementStatus statement={statement} stale={stale}/></StatementView>
    </>}
    {statement&&dialog==='void'?<VoidDialog client={client} statement={statement} onClose={close} onReload={reload} onDone={done}/>:null}
    {statement&&dialog==='replace'?<ReplaceDialog client={client} statement={statement} locale={locale} onClose={close} onReload={reload} onDone={done}/>:null}
  </section>;
}

export default function FundraisingStatements({client,access,locale,today,synthetic=false,seed=null}){
  const api=useMemo(()=>createFundraisingApi(client),[client]),currentYear=Number((today||todayIso()).slice(0,4));
  const [values,setValues]=useState(()=>({party:null,basis:'calendar',year:String(currentYear)})),[errors,setErrors]=useState({}),[preview,setPreview]=useState(null),[failure,setFailure]=useState(null);
  const [busy,setBusy]=useState(false),[tick,setTick]=useState(0),[dialog,setDialog]=useState(false),[status,setStatus]=useState(''),[extra,setExtra]=useState(NO_EXTRA),[open,setOpen]=useState(null);
  const formRef=useRef(null),busyRef=useRef(false),headingRef=useRef(null),returning=useRef(false);
  useFocusFirstError(formRef,tick);
  useEffect(()=>{if(!open&&returning.current){returning.current=false;headingRef.current?.focus?.();}},[open]);
  const seeded=seed?.statements!==undefined?{statements:seed.statements,nextCursor:null}:undefined;
  const resource=useResource(signal=>api.listStatements({status},{signal}),[client,status],seeded);
  if(open)return <StatementDetail key={open} client={client} access={access} locale={locale} statementId={open} onOpen={setOpen}
    onBack={()=>{returning.current=true;setOpen(null);setExtra(NO_EXTRA);resource.reload();}}/>;
  const gate=resourceGate(resource,{loading:'Opening statements…'}),items=[...(resource.data?.statements||[]),...extra.items],cursor=extra.used?extra.nextCursor:resource.data?.nextCursor;
  const canPreview=!access.suspended&&!synthetic&&!client.synthetic;

  const edit=patch=>{
    setValues(current=>({...current,...patch}));setPreview(null);setFailure(null);
    setErrors(current=>{const next={...current};for(const key of Object.keys(patch))delete next[key];return next;});
  };
  async function check(event){
    event?.preventDefault?.();
    if(busyRef.current)return;
    const year=/^\d{4}$/.test(values.year.trim())?Number(values.year):NaN,problems={};
    if(!values.party?.partyId)problems.party='Choose the donor.';
    if(!(year>=FIRST_YEAR&&year<=currentYear))problems.year=`Enter a year from ${FIRST_YEAR} to ${currentYear}.`;
    setErrors(problems);setFailure(null);
    if(Object.keys(problems).length){setTick(count=>count+1);return;}
    busyRef.current=true;setBusy(true);
    try{setPreview(await api.previewStatement({partyId:values.party.partyId,basis:values.basis,year}));}
    catch(error){const described=describeFundraisingError(error);if(described.kind!=='aborted'){setPreview(null);setFailure(described);setTick(count=>count+1);}}
    finally{busyRef.current=false;setBusy(false);}
  }
  async function loadMore(){
    try{
      const page=await api.listStatements({status,cursor});
      setExtra(current=>({used:true,items:[...current.items,...page.statements],nextCursor:page.nextCursor}));
    }catch(error){setFailure(describeFundraisingError(error));}
  }
  const issuable=Boolean(preview?.snapshot&&!preview.blockers.length);

  return <section className="fr-receipts" aria-labelledby="fr-statements-title">
    <header className="fr-panel-head"><h2 id="fr-statements-title" ref={headingRef} tabIndex={-1}>Giving statements</h2></header>
    {canPreview?<form ref={formRef} className="fr-form" aria-label="Preview a statement" noValidate onSubmit={check}>
      {inlineError(failure,{onReload:check})}
      <FundraisingDonorPicker client={client} value={values.party} onChange={party=>edit({party})} error={errors.party} errorId="fr-statement-party-error" inputId="fr-statement-party" disabled={busy}/>
      {selectField({prefix:'fr-statement',name:'basis',label:'Year type',value:values.basis,onChange:event=>edit({basis:event.target.value}),options:BASES})}
      {textField({prefix:'fr-statement',name:'year',label:'Year',required:true,value:values.year,onChange:event=>edit({year:event.target.value}),inputMode:'numeric',maxLength:4,error:errors.year,
        help:'A fiscal year is named by the calendar year in which it starts.'})}
      <div className="fr-actions"><button type="submit" disabled={busy}>{busy?'Reading gifts…':'Preview statement'}</button></div>
    </form>:<p className="fr-note" role="status">{access.suspended?'Statements cannot be prepared while fundraising is suspended. Issued ones can still be viewed.':'Sample data has no statements.'}</p>}
    <div role="status">
      {preview?<>
        <p>{issuable?'Preview. Nothing is saved until the statement is issued.':'This statement cannot be issued.'}</p>
        {preview.blockers.length?<ul className="fr-annual-blockers">{preview.blockers.map(item=><li key={item.code}>{item.message}</li>)}</ul>:null}
      </>:null}
    </div>
    {preview?.snapshot?<StatementView snapshot={preview.snapshot} locale={locale}/>:null}
    {preview?<div className="fr-actions fr-no-print">{access.canWrite?<button type="button" disabled={!issuable} onClick={()=>setDialog(true)}>Issue statement</button>
      :<p className="fr-help">Your role can view statements but not issue them.</p>}</div>:null}
    <form className="fr-filters" aria-label="Statement filters" onSubmit={event=>event.preventDefault()}>
      {selectField({prefix:'fr-statement',name:'status',label:'Status',value:status,onChange:event=>{setStatus(event.target.value);setExtra(NO_EXTRA);},placeholder:'Any status',options:STATUSES})}
    </form>
    {gate||(!items.length?emptyState('No statements yet','Preview a donor’s year, then owners, admins and staff can issue the statement.')
      :<div className="fr-table-wrap" tabIndex={0} role="region" aria-label="Statement register"><table className="fr-table"><caption>Statement register</caption>
        <thead><tr><th scope="col">Donor</th><th scope="col">Year</th><th scope="col">Gifts</th><th scope="col">Money given</th>
          <th scope="col">Status</th><th scope="col">Issued</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
        <tbody>{items.map(item=><tr key={item.statementId}><td>{item.partyName||'Donor'}</td><td>{item.basis==='fiscal'?`Fiscal ${item.year}`:item.year}</td><td className="fr-num">{item.giftCount}</td>
          <td className="fr-num">{formatMoney(item.cashCents,item.currency,locale)}</td><td>{statusBadge(item.status,STATUSES)}</td><td>{item.issuedAt?.slice(0,10)}</td>
          <td><button type="button" className="prod-secondary" aria-label={`View statement for ${item.partyName||'donor'}, ${item.year}`} onClick={()=>setOpen(item.statementId)}>View statement</button></td></tr>)}</tbody>
      </table></div>)}
    {!gate&&cursor?<div className="fr-actions"><button type="button" className="prod-secondary" onClick={loadMore}>Load more statements</button></div>:null}
    {dialog&&preview?.snapshot?<IssueDialog client={client} locale={locale} preview={preview} onClose={()=>setDialog(false)}
      onReload={()=>{setDialog(false);check();}} onDone={statement=>{setDialog(false);setPreview(null);setOpen(statement.statementId);}}/>:null}
  </section>;
}
