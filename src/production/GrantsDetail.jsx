import React,{useMemo,useState} from 'react';
import {DocumentArchiveDialog,DocumentRegisterDialog} from './GrantsDocumentDialog.jsx';
import {canUploadEvidence,EvidenceDownload,EvidenceUploadDialog} from './GrantsEvidence.jsx';
import GrantsEditDialog from './GrantsEditDialog.jsx';
import {GiftLinkDialog,GiftUnlinkDialog} from './GrantsGiftDialogs.jsx';
import {MilestoneCompleteDialog,MilestoneFormDialog,MilestoneReopenDialog} from './GrantsMilestoneDialogs.jsx';
import {OutcomeFormDialog,OutcomeRetireDialog,ResultReviewDialog,ResultSubmitDialog} from './GrantsOutcomeDialog.jsx';
import {SpendingRecordDialog,SpendingReverseDialog} from './GrantsSpendingDialog.jsx';
import GrantsStageDialog from './GrantsStageDialog.jsx';
import {inlineError,statusBadge,useResource} from './FundraisingStates.jsx';
import {grantsGate} from './GrantsStates.jsx';
import {createGrantsApi} from './grantsApi.js';
import {DOCUMENT_CATEGORIES,DOCUMENT_STATUSES,GRANT_STAGES,INTEGRITY_BASES,MILESTONE_KINDS,MILESTONE_STATUSES,RESULT_STATUSES,VISIBILITIES,
  allowedNextStages,driftLabel,eventLabel,isOverdue,outcomeValue} from './grantsLabels.js';
import {labelOf} from './fundraisingLabels.js';
import {formatMoney,sumCents} from './fundraisingMoney.js';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';
import {dayOf,zonedTime} from './workspaceTime.js';

const fieldLabel=text=><span className="gr-evidence-label" aria-hidden="true">{text}</span>;
const flag=text=><span className="fr-flag"><span aria-hidden="true">!</span> {text}</span>;
const day=(value,timeZone)=>typeof value==='string'?dayOf(value,timeZone):'';
const stamp=(value,timeZone,locale)=>typeof value==='string'?zonedTime(value,timeZone,locale):'';
const ENDED=['declined','closed'];

// One grant: summary, stage and award actions, milestones, evidence documents, linked gifts with live reconciliation, and history. Every change carries the
// version the page loaded; a conflict becomes a reload prompt. Write controls are absent (not disabled) when the workspace is read-only or the role cannot use them.
export default function GrantsDetail({client,access,grantId,identityId=null,members=[],locale,today,seed=null,onClose,onChanged}){
  const api=useMemo(()=>createGrantsApi(client),[client]);
  const resource=useResource(signal=>api.getGrant(grantId,{signal}),[client,grantId],seed?.detail);
  const [dialog,setDialog]=useState(null),[notice,setNotice]=useState('');
  const [pendingUpload,setPendingUpload]=useState(null);
  const {terms}=useWording(),giftTerm=terms.gift.singular,giftWord=lower(giftTerm),giftsWord=lower(terms.gift.plural);
  const uploadable=canUploadEvidence(client,access);
  const uploads=useResource(async signal=>uploadable?api.uploadAvailability(grantId,{signal}):null,[client,grantId,uploadable],seed?.uploads);
  // A kept request stays resumable: the server confirms a stored upload without the scanner.
  const offerUpload=uploadable&&(Boolean(pendingUpload)||uploads.data?.uploadAvailable===true);
  const data=resource.data,grant=data?.grant,links=data?.giftLinks||[],active=links.filter(item=>!item.unlinked);
  const applicable=Boolean(grant)&&(['awarded','closed'].includes(grant.stage)||links.length>0);
  const reconciliation=useResource(async signal=>applicable?api.getReconciliation(grantId,{asOf:today},{signal}):null,[client,grantId,applicable,grant?.version,active.map(item=>item.linkId).join(',')],seed?.reconciliation);
  const back=onClose?<button type="button" className="prod-secondary" onClick={onClose}>Back to grants</button>:null;
  const gate=grantsGate(resource,{loading:'Opening the grant…'});
  if(gate)return <section aria-label="Grant" className="fr-detail">{back}{gate}</section>;

  const {milestones,documents,events,expenditures=[],outcomes=[]}=data,money=cents=>formatMoney(cents,grant.currency,locale),who=id=>members.find(item=>item.identityId===id)?.displayName||'A team member';
  const writable=Boolean(access.writable),admin=Boolean(access.admin),live=!ENDED.includes(grant.stage),measurable=['preparing','submitted','awarded'].includes(grant.stage),rec=reconciliation.data;
  const close=()=>setDialog(null),reload=()=>{setDialog(null);resource.reload();};
  const done=(message,updated)=>{setDialog(null);setNotice(message);resource.reload();onChanged?.(updated);};
  const linkedCents=sumCents(active.map(item=>item.amountCentsAtLink)),common={client,grant,access,members,today,locale,onClose:close,onDone:done,onReload:reload};
  const spentCents=sumCents(expenditures.map(item=>item.amountCents)),remainingCents=(grant.awardedCents??0)-spentCents,reversals=new Map(expenditures.filter(item=>item.reversesId).map(item=>[item.reversesId,item]));
  const support=id=>id?documents.find(item=>item.documentId===id)?.title??'Document on file':'—',awarded=grant.stage==='awarded';
  const results=outcomes.flatMap(outcome=>outcome.results.map(result=>({outcome,result})));
  const target=dialog?.target,open=(name,item=null)=>()=>setDialog({name,target:item}),moves=allowedNextStages(grant,access);
  const dialogs={
    stage:()=><GrantsStageDialog {...common} mode="stage" linkedCents={linkedCents}/>,award:()=><GrantsStageDialog {...common} mode="award" linkedCents={linkedCents}/>,
    edit:()=><GrantsEditDialog {...common} baseCurrency={data.baseCurrency}/>,
    milestone:()=><MilestoneFormDialog {...common} milestone={target}/>,complete:()=><MilestoneCompleteDialog {...common} milestone={target} documents={documents}/>,
    reopenMilestone:()=><MilestoneReopenDialog {...common} milestone={target}/>,
    upload:()=>uploadable?<EvidenceUploadDialog {...common} pending={pendingUpload} onPending={setPendingUpload}/>:null,
    document:()=><DocumentRegisterDialog {...common} documents={documents}/>,archive:()=><DocumentArchiveDialog {...common} document={target}/>,
    link:()=><GiftLinkDialog {...common} giftLinks={links}/>,unlink:()=><GiftUnlinkDialog {...common} link={target}/>,
    spend:()=><SpendingRecordDialog {...common} documents={documents} remainingCents={remainingCents}/>,reverse:()=><SpendingReverseDialog {...common} expenditure={target}/>,
    outcome:()=><OutcomeFormDialog {...common} outcome={target}/>,retire:()=><OutcomeRetireDialog {...common} outcome={target}/>,
    result:()=><ResultSubmitDialog {...common} outcome={target} documents={documents} onUpload={offerUpload?open('upload'):null}/>,
    review:()=><ResultReviewDialog {...common} outcome={target.outcome} result={target.result} review={target.review}/>
  };
  const driftFor=linkId=>(rec?.drift||[]).filter(item=>item.linkId===linkId).map(item=>driftLabel(item.reason,terms));
  const fact=(label,value)=><div key={label}><dt>{label}</dt><dd>{value??'—'}</dd></div>;
  const period=grant.awardPeriodStart&&grant.awardPeriodEnd?`${grant.awardPeriodStart} to ${grant.awardPeriodEnd}`:null;

  const funder=grant.funderRecordedName
    ?<>{grant.funderPersonName}<div>Recorded under {grant.funderRecordedName}, an earlier record of this {lower(terms.organization.singular)}.</div></>:grant.funderName;

  return <article className="fr-detail gr-detail" aria-labelledby="gr-detail-title">
    <header className="fr-panel-head"><div>{back}<h2 id="gr-detail-title" tabIndex={-1}>{grant.name}</h2><p>{grant.funderPersonName??grant.funderName}</p></div>{statusBadge(grant.stage,GRANT_STAGES)}</header>
    <p role="status" aria-live="polite" className="gr-live">{notice}</p>
    {resource.status==='error'?inlineError(resource.error,{onReload:resource.reload}):null}
    {writable?<div className="fr-actions">
      <button type="button" className="prod-secondary" onClick={open('edit')}>Edit grant</button>
      {moves.length?<button type="button" onClick={open('stage')}>Change stage</button>:null}
      {grant.stage==='awarded'?<button type="button" className="prod-secondary" onClick={open('award')}>Amend award</button>:null}</div>:null}
    {dialog&&dialogs[dialog.name]?dialogs[dialog.name]():null}
    <dl className="fr-facts">
      {fact('Funder',funder)}{fact('Requested',money(grant.requestedCents))}{fact('Awarded',Number.isSafeInteger(grant.awardedCents)?money(grant.awardedCents):'Not awarded')}
      {fact('Application deadline',grant.applicationDeadline)}{fact('Submitted on',grant.submittedOn)}{fact('Decision date',grant.decisionDate)}{fact('Award period',period)}
      {fact("Funder's reference",grant.externalRef)}{fact('Open milestones',grant.openMilestoneCount)}
    </dl>
    {grant.notes?<p className="fr-pre"><span className="fr-label-text">Notes</span> {grant.notes}</p>:null}

    <section aria-labelledby="gr-milestones-title">
      <header className="fr-panel-head"><h3 id="gr-milestones-title">Milestones</h3>{writable&&live?<button type="button" onClick={open('milestone')}>Add milestone</button>:null}</header>
      {milestones.length?<table role="table" className="fr-table gr-detail-table">
        <caption>Milestones for {grant.name}</caption>
        <thead className="sr-only" role="rowgroup"><tr role="row">
          <th scope="col">Milestone</th><th scope="col">Kind</th><th scope="col">Due</th><th scope="col">Owner</th><th scope="col">Status</th><th scope="col">Evidence</th>
          <th scope="col">Actions</th></tr></thead>
        <tbody role="rowgroup">{milestones.map(item=>{
          const evidence=item.completion?documents.find(entry=>entry.documentId===item.completion.documentId):null;
          return <tr key={item.milestoneId} role="row">
            <th scope="row">{item.name}{item.adminOnly?<> <span className="fr-flag">Owner and admin only</span></>:null}</th>
            <td role="cell">{fieldLabel('Kind')}{labelOf(MILESTONE_KINDS,item.kind)}</td>
            <td role="cell">{fieldLabel('Due')}{item.dueDate}{isOverdue(item,today)?<> {flag('Overdue')}</>:null}</td>
            <td role="cell">{fieldLabel('Owner')}{who(item.ownerIdentityId)}</td>
            <td role="cell">{fieldLabel('Status')}{item.status==='completed'?
              <span className="fr-status is-completed"><span aria-hidden="true">✓</span> Completed {item.completion?.completedOn}</span>:statusBadge('open',MILESTONE_STATUSES)}</td>
            <td role="cell">{fieldLabel('Evidence')}{item.completion?<>{evidence?.title||'Evidence on file'}<br/><small>{item.completion.reference}</small></>:'—'}</td>
            <td role="cell">{writable&&live&&item.status==='open'?<div className="fr-row-actions">
              <button type="button" aria-label={`Complete milestone ${item.name}`} onClick={open('complete',item)}>Complete</button>
              <button type="button" className="prod-secondary" aria-label={`Edit milestone ${item.name}`} onClick={open('milestone',item)}>Edit</button></div>:null}
              {writable&&item.status==='completed'&&grant.stage!=='closed'?<button type="button" className="prod-secondary" aria-label={`Reopen milestone ${item.name}`}
                onClick={open('reopenMilestone',item)}>Reopen</button>:null}</td></tr>;})}</tbody>
      </table>:<p>No milestones yet.</p>}
    </section>

    <section aria-labelledby="gr-outcomes-title">
      <header className="fr-panel-head"><h3 id="gr-outcomes-title">Outcomes</h3>{writable&&measurable?<button type="button" onClick={open('outcome')}>Add outcome</button>:null}</header>
      {outcomes.length?<table role="table" className="fr-table gr-detail-table">
        <caption>Outcomes for {grant.name}</caption>
        <thead className="sr-only" role="rowgroup"><tr role="row">
          <th scope="col">Outcome</th><th scope="col">Target</th><th scope="col">Starting value</th><th scope="col">Accepted so far</th><th scope="col">Progress</th><th scope="col">Actions</th></tr></thead>
        <tbody role="rowgroup">{outcomes.map(item=><tr key={item.outcomeId} role="row">
          <th scope="row" role="rowheader">{item.name}{item.retired?<> <span className="fr-flag">Retired</span></>:null}<br/><small>{item.measure}</small></th>
          <td role="cell">{fieldLabel('Target')}{item.direction==='at_most'?'At most':'At least'} {outcomeValue(item.target,item.unitKind)}<br/><small>By {item.targetDate}</small></td>
          <td role="cell">{fieldLabel('Starting value')}{outcomeValue(item.baseline,item.unitKind)}</td>
          <td role="cell">{fieldLabel('Accepted so far')}{outcomeValue(item.value,item.unitKind)}</td>
          <td role="cell">{fieldLabel('Progress')}{item.value===null?'No accepted results yet':item.met?'Target met':'Target not met'}</td>
          <td role="cell">{!item.retired&&measurable?<div className="fr-row-actions">
            {writable&&awarded?<button type="button" aria-label={`Submit result for ${item.name}`} onClick={open('result',item)}>Submit result</button>:null}
            {writable?<button type="button" className="prod-secondary" aria-label={`Revise outcome ${item.name}`} onClick={open('outcome',item)}>Revise</button>:null}
            {admin?<button type="button" className="prod-secondary" aria-label={`Retire outcome ${item.name}`} onClick={open('retire',item)}>Retire</button>:null}</div>:null}</td></tr>)}</tbody>
      </table>:<p>No outcomes yet.</p>}
      {outcomes.length?<p className="fr-help">Only accepted results count, and they are compared with the current target.</p>:null}
      {results.length?<table role="table" className="fr-table gr-detail-table">
        <caption>Outcome results for {grant.name}</caption>
        <thead className="sr-only" role="rowgroup"><tr role="row">
          <th scope="col">Outcome</th><th scope="col">Period</th><th scope="col">Result</th><th scope="col">Status</th><th scope="col">Evidence</th><th scope="col">Submitted</th><th scope="col">Actions</th></tr></thead>
        <tbody role="rowgroup">{results.map(({outcome,result})=>{
          const period=`${result.periodStart} to ${result.periodEnd}`,mine=result.submittedByIdentityId===identityId,pending=result.status==='submitted';
          const act=(review,label,secondary=true)=><button type="button" className={secondary?'prod-secondary':undefined} aria-label={`${label} result for ${outcome.name}, ${period}`}
            onClick={open('review',{outcome,result,review})}>{label}</button>;
          return <tr key={result.resultId} role="row">
            <th scope="row" role="rowheader">{outcome.name}</th>
            <td role="cell">{fieldLabel('Period')}{period}</td>
            <td role="cell">{fieldLabel('Result')}{outcomeValue(result.value,outcome.unitKind)}<br/><small>Target then: {outcomeValue(result.target,outcome.unitKind)}. {result.method}</small></td>
            <td role="cell">{fieldLabel('Status')}{statusBadge(result.status,RESULT_STATUSES)}{pending?null:<><br/><small>{day(result.at)} by {who(result.actorIdentityId)}</small></>}
              {result.reason?<><br/><small>{result.reason}</small></>:null}{pending&&mine&&admin?<><br/><small>Another owner or admin must review this.</small></>:null}</td>
            <td role="cell">{fieldLabel('Evidence')}{result.evidence.restricted?'Restricted to owners and admins':result.evidence.title}</td>
            <td role="cell">{fieldLabel('Submitted')}{day(result.submittedAt)} by {who(result.submittedByIdentityId)}</td>
            <td role="cell">{writable?<div className="fr-row-actions">
              {pending&&admin&&!mine?<>{awarded?act('accept','Accept',false):null}{act('reject','Reject')}</>:null}
              {(pending&&mine)||(result.status==='accepted'&&admin)?act('withdraw','Withdraw'):null}</div>:null}</td></tr>;})}</tbody>
      </table>:null}
    </section>

    <section aria-labelledby="gr-documents-title">
      <header className="fr-panel-head"><h3 id="gr-documents-title">Evidence documents</h3>
        {writable?<div className="fr-actions">
          {offerUpload?<button type="button" onClick={open('upload')}>{pendingUpload?'Resume upload':'Upload evidence'}</button>:null}
          <button type="button" className="prod-secondary" onClick={open('document')}>Register document</button>
        </div>:null}
      </header>
      {uploadable&&uploads.data?.uploadAvailable===false?<p className="fr-note" role="status">File uploads are not available yet. Saved files can still be downloaded. <button
        type="button" className="prod-secondary" onClick={uploads.reload}>Retry</button></p>:null}
      {uploadable&&uploads.status==='error'?<p className="fr-note" role="status">Could not check file uploads. <button type="button" className="prod-secondary" onClick={uploads.reload}>Retry</button></p>:null}
      {uploadable&&pendingUpload&&dialog?.name!=='upload'?<p className="fr-note" role="status">Upload unconfirmed. Resume the original request before leaving this grant.</p>:null}
      {documents.length?<table role="table" className="fr-table gr-detail-table">
        <caption>Documents for {grant.name}</caption>
        <thead className="sr-only" role="rowgroup"><tr role="row">
          <th scope="col">Document</th><th scope="col">Category</th><th scope="col">Status</th><th scope="col">Evidence date</th>
          <th scope="col">Source</th><th scope="col">Integrity</th><th scope="col">Checksum</th><th scope="col">Visible to</th><th scope="col">Actions</th>
        </tr></thead>
        <tbody role="rowgroup">{documents.map(item=><tr key={item.documentId} role="row">
          <th scope="row" role="rowheader">{item.title}</th>
          <td role="cell">{fieldLabel('Category')}{labelOf(DOCUMENT_CATEGORIES,item.category)}</td>
          <td role="cell">{fieldLabel('Status')}{item.archived?`Archived ${day(item.archived.at,access.timeZone)}: ${item.archived.reason}`:labelOf(DOCUMENT_STATUSES,item.docStatus)}</td>
          <td role="cell">{fieldLabel('Evidence date')}{item.evidenceDate}</td>
          <td role="cell">{fieldLabel('Source')}{item.uploaded===true?<span className="gr-evidence-name">Private upload · {item.fileName}</span>:
            item.source==='object'?`Stored object ${item.objectId}, revision ${item.objectRevision}`:`External: ${item.externalLocation}`}
            {item.supersedesDocumentId?<><br/><small>Replaces an earlier document</small></>:null}</td>
          <td role="cell">{fieldLabel('Integrity')}{labelOf(INTEGRITY_BASES,item.integrityBasis)}</td>
          <td role="cell">{fieldLabel('Checksum')}{item.uploaded===true?<code>{item.sha256}</code>:
            <details><summary><code title={item.sha256}>{item.sha256.slice(0,12)}…</code></summary><code>{item.sha256}</code></details>}</td>
          <td role="cell">{fieldLabel('Visible to')}{item.visibility==='admin'?<span className="fr-flag">{labelOf(VISIBILITIES,'admin')}</span>:
            item.uploaded===true?'All grant readers see details. Staff and above can download.':labelOf(VISIBILITIES,item.visibility)}</td>
          <td role="cell"><div className="fr-row-actions">
            <EvidenceDownload client={client} access={access} grantId={grantId} item={item}/>
            {admin&&!item.archived?<button type="button" className="prod-secondary" aria-label={`Archive document ${item.title}`} onClick={open('archive',item)}>Archive</button>:null}</div></td>
        </tr>)}</tbody>
      </table>:<p>No documents registered yet.</p>}
    </section>

    <section aria-labelledby="gr-gifts-title">
      <header className="fr-panel-head"><h3 id="gr-gifts-title">{terms.gift.plural} and reconciliation</h3>
        {writable&&['awarded','closed'].includes(grant.stage)?<button type="button" onClick={open('link')}>{`Link ${giftWord}`}</button>:null}</header>
      {!applicable?<p>{terms.gift.plural} can be linked once the grant is awarded.</p>:null}
      {applicable&&reconciliation.status==='loading'&&rec===null?<p role="status">Checking reconciliation…</p>:null}
      {applicable&&reconciliation.status==='error'?inlineError(reconciliation.error,{onReload:reconciliation.reload}):null}
      {rec?<>
        {rec.available===false?<p className="fr-note">Fundraising is not available to your role, so received amounts and drift cannot be checked.</p>:null}
        <dl className="fr-facts">
          {fact('Requested',money(rec.requestedCents))}{fact('Awarded',rec.awardUnknown||!Number.isSafeInteger(rec.awardedCents)?'Award amount not recorded':money(rec.awardedCents))}{fact(`Linked to ${giftsWord}`,money(rec.linkedCents))}
          {rec.available===false?null:<>{fact('Received',money(rec.receivedCents))}{fact('Balance remaining',money(rec.balanceCents))}</>}
        </dl>
        {rec.available===false?null:(rec.drift?.length
          ?<ul className="gr-drift" aria-label="Drift found">{rec.drift.map(item=><li key={`${item.linkId}-${item.reason}`}>{flag(driftLabel(item.reason,terms))} {giftTerm} {item.giftId}</li>)}</ul>
          :<p>No drift found: every linked {giftWord} still matches what was linked.</p>)}
        <p className="fr-help">As of {rec.asOf}. Received counts posted grant {giftsWord} dated on or before that day.</p></>:null}
      {links.length?<table role="table" className="fr-table gr-detail-table">
        <caption>Linked {giftsWord} for {grant.name}</caption>
        <thead className="sr-only" role="rowgroup"><tr role="row">
          <th scope="col">{giftTerm}</th><th scope="col">Amount when linked</th><th scope="col">{giftTerm} date</th><th scope="col">Linked on</th><th scope="col">Status</th><th scope="col">Drift</th>
          <th scope="col">Actions</th></tr></thead>
        <tbody role="rowgroup">{links.map(item=><tr key={item.linkId} role="row">
          <th scope="row" role="rowheader" id={'gr-gift-'+item.linkId}>{giftTerm} {item.giftId}</th>
          <td role="cell">{fieldLabel('Amount when linked')}{money(item.amountCentsAtLink)}</td>
          <td role="cell">{fieldLabel(`${giftTerm} date`)}{item.giftDateAtLink}</td>
          <td role="cell">{fieldLabel('Linked on')}{day(item.linkedAt,access.timeZone)}</td>
          <td role="cell">{fieldLabel('Status')}{item.unlinked?`Unlinked ${day(item.unlinked.at,access.timeZone)}: ${item.unlinked.reason}`:'Active'}</td>
          <td role="cell">{fieldLabel('Drift')}{item.unlinked?'—':rec&&rec.available!==false?(driftFor(item.linkId).join('; ')||'None'):'Not checked'}</td>
          <td role="cell">{writable&&!item.unlinked?<button type="button" className="prod-secondary" aria-label={`Unlink ${giftWord} of ${money(item.amountCentsAtLink)} dated ${item.giftDateAtLink}`}
            aria-describedby={'gr-gift-'+item.linkId} onClick={open('unlink',item)}>Unlink</button>:null}</td></tr>)}</tbody>
      </table>:null}
    </section>

    <section aria-labelledby="gr-spending-title">
      <header className="fr-panel-head"><h3 id="gr-spending-title">Spending</h3>{writable&&awarded?<button type="button" onClick={open('spend')}>Record spending</button>:null}</header>
      {awarded||expenditures.length?<dl className="fr-facts">
        {fact('Awarded',Number.isSafeInteger(grant.awardedCents)?money(grant.awardedCents):'Not awarded')}{fact('Spent',money(spentCents))}{Number.isSafeInteger(grant.awardedCents)?fact('Remaining',money(remainingCents)):null}
      </dl>:null}
      {expenditures.length?<table role="table" className="fr-table gr-detail-table">
        <caption>Spending for {grant.name}</caption>
        <thead className="sr-only" role="rowgroup"><tr role="row">
          <th scope="col">Description</th><th scope="col">Amount</th><th scope="col">Spent on</th><th scope="col">Category</th><th scope="col">Status</th><th scope="col">Evidence</th>
          <th scope="col">Recorded</th><th scope="col">Actions</th></tr></thead>
        <tbody role="rowgroup">{expenditures.map(item=>{
          const reversal=reversals.get(item.expenditureId);
          return <tr key={item.expenditureId} role="row">
            <th scope="row" role="rowheader">{item.reversesId?'Reversal: ':''}{item.description}</th>
            <td role="cell">{fieldLabel('Amount')}{money(item.amountCents)}</td>
            <td role="cell">{fieldLabel('Spent on')}{item.spentOn}</td>
            <td role="cell">{fieldLabel('Category')}{item.category}</td>
            <td role="cell">{fieldLabel('Status')}{item.reversesId?`Reverses an earlier entry: ${item.reason}`:reversal?`Reversed ${day(reversal.at)}`:'Counted'}</td>
            <td role="cell">{fieldLabel('Evidence')}{support(item.documentId)}</td>
            <td role="cell">{fieldLabel('Recorded')}{day(item.at)} by {who(item.actorIdentityId)}</td>
            <td role="cell">{admin&&(awarded||grant.stage==='closed')&&!item.reversesId&&!reversal?<button type="button" className="prod-secondary"
              aria-label={`Reverse spending of ${money(item.amountCents)} dated ${item.spentOn}`} onClick={open('reverse',item)}>Reverse</button>:null}</td></tr>;})}</tbody>
      </table>:<p>{awarded||grant.stage==='closed'?'No spending recorded.':'Spending can be recorded once the grant is awarded.'}</p>}
    </section>

    <section aria-labelledby="gr-history-title">
      <h3 id="gr-history-title">History</h3>
      {events.length?<ol className="fr-history">{events.map(item=><li key={item.eventId}>
        <strong>{eventLabel(item.action,terms)}</strong> <small>{stamp(item.at,access.timeZone,locale)} by {who(item.actorIdentityId)}</small>
        {item.details?.from&&item.details?.to?<p>{labelOf(GRANT_STAGES,item.details.from)} to {labelOf(GRANT_STAGES,item.details.to)}</p>:null}
        {item.details?.reason?<p>Reason: {item.details.reason}</p>:null}</li>)}</ol>:<p>No history yet.</p>}
      {data.eventsTruncated?<p className="fr-help">Showing the latest events only (up to 100).</p>:null}
    </section>
  </article>;
}
