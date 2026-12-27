import React,{useMemo} from 'react';
import {errorState,loadingState,useResource} from './FundraisingStates.jsx';
import {createFundraisingApi} from './fundraisingApi.js';
import {formatMoney} from './fundraisingMoney.js';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';
import './DonorGivingPanel.css';

// Donor giving summary shown on a person or organization record. The parent renders this only when the fundraising
// pack allows read; the server enforces the same rule, so a stale flag still ends in a plain "no access" message.
export default function DonorGivingPanel({client,partyId,locale,seed}){
  const api=useMemo(()=>createFundraisingApi(client),[client]);
  const {terms}=useWording(),giftWord=lower(terms.gift.singular);
  const resource=useResource(signal=>api.donorSummary(partyId,null,{signal}),[client,partyId],seed);
  const summary=resource.data;
  let body;
  if(resource.status==='loading'&&!summary)body=loadingState('Opening giving history…');
  else if(resource.status==='error'&&!summary)body=errorState(resource.error,{onRetry:resource.reload,title:'Giving history unavailable'});
  else if(!summary.currency)body=<p className="giving-empty">Fundraising setup is not finished, so giving totals are not available yet.</p>;
  else if(!summary.giftCount&&!summary.openPledgeBalanceCents)body=<p className="giving-empty">No {lower(terms.gift.plural)} recorded for this {lower(terms.donor.singular)}. {terms.gift.plural} entered in Fundraising will appear here.</p>;
  else{
    const money=cents=>formatMoney(cents,summary.currency,locale);
    body=<>
      {summary.earlierNames?<p className="giving-note">Includes giving recorded under {summary.earlierNames.join(', ')}.</p>:null}
      <dl className="giving-strip">
        <div><dt>Lifetime giving</dt><dd className="fr-num">{money(summary.lifetimeCents)}</dd></div>
        <div><dt>{terms.gift.plural}</dt><dd>{summary.giftCount}</dd></div>
        <div><dt>Last {giftWord}</dt><dd>{summary.lastGiftDate||'—'}</dd></div>
        <div><dt>Largest {giftWord}</dt><dd className="fr-num">{money(summary.largestGiftCents)}</dd></div>
        <div><dt>Open pledge balance</dt><dd className="fr-num">{money(summary.openPledgeBalanceCents)}</dd></div>
      </dl>
      <dl className="giving-detail">
        <div><dt>First {giftWord}</dt><dd>{summary.firstGiftDate||'—'}</dd></div>
        <div><dt>Fiscal year {summary.currentFiscalYear?.label}</dt><dd className="fr-num">{money(summary.currentFiscalYear?.totalCents)}</dd></div>
        <div><dt>Fiscal year {summary.previousFiscalYear?.label}</dt><dd className="fr-num">{money(summary.previousFiscalYear?.totalCents)}</dd></div>
        {summary.overduePledgeCents>0?<div className="giving-overdue"><dt>Overdue pledge amount</dt><dd className="fr-num"><span aria-hidden="true">! </span>{money(summary.overduePledgeCents)} overdue</dd></div>:null}
      </dl>
    </>;
  }
  return <section className="fr-donor-panel giving-summary" aria-labelledby="fr-donor-title"><h3 id="fr-donor-title">Giving</h3>{body}</section>;
}
