import React from 'react';
import {GIFT_TYPES,PAYMENT_METHODS,labelOf} from './fundraisingLabels.js';
import {formatMoney} from './fundraisingMoney.js';

// Read-only rendering of a receipt's immutable snapshot. Nothing here is editable and nothing is recomputed from live gift
// data: what is printed is exactly what was prepared and hashed. Print styles hide the surrounding chrome (see production.css).
// The policy wording frozen with the receipt, or an honest note for receipts from before policies were recorded.
export const PolicyWording=({policy,status})=>policy?<p className="fr-pre">{policy.wording}</p>
  :<p className="fr-help">{status==='prepared'?'Prepared without an approved receipt policy. Prepare it again.':'Issued before policy records.'}</p>;

// A draft binds the receipt policy in force when it was prepared and is never issued under any other. It cannot be voided
// (the database voids only issued individual receipts), so the screens say it is superseded and offer no issue button.
// Until the policy has been read nothing is claimed; the server refuses a stale issue either way.
export const isSuperseded=(client,receipt,policy)=>!client.synthetic&&receipt?.status==='prepared'&&policy.status==='ready'
  &&(!policy.data.policy||receipt.snapshot?.policy?.version!==policy.data.policy.policyVersion);

export default function ReceiptPrintView({receipt,locale}){
  const snapshot=receipt.snapshot;
  if(!snapshot)return <section className="prod-state prod-error" role="alert"><h2>Receipt unavailable</h2><p>This receipt has no stored snapshot to print.</p></section>;
  const money=cents=>formatMoney(cents,snapshot.currency||receipt.currency,locale),{profile,recipient,gift,benefits}=snapshot;
  const issued=receipt.status==='issued',voided=receipt.status==='voided';
  return <article className="fr-receipt" aria-labelledby="fr-receipt-title">
    <header className="fr-receipt-head">
      <h2 id="fr-receipt-title">{profile.organizationName}</h2>
      <p className="fr-pre">{profile.address}</p>
      <p>Tax identifier: {profile.taxIdentifier}</p>
    </header>
    <p className={`fr-receipt-state is-${receipt.status}`} role="status">
      {issued?`Receipt ${receipt.receiptNumber} · issued ${receipt.issueDate}`:voided?`Voided${receipt.receiptNumber?` · receipt ${receipt.receiptNumber}`:''}. This receipt must not be used.`
        :'Prepared, not yet issued. This is a review copy and has no receipt number.'}
      {voided&&receipt.voidReason?` Reason: ${receipt.voidReason}`:''}
    </p>
    <dl className="fr-facts">
      <div><dt>Received from</dt><dd>{recipient.displayName}</dd></div>
      <div><dt>Gift date</dt><dd>{gift.giftDate}</dd></div>
      <div><dt>Gift type</dt><dd>{labelOf(GIFT_TYPES,gift.giftType)}</dd></div>
      <div><dt>Payment method</dt><dd>{labelOf(PAYMENT_METHODS,gift.paymentMethod)}</dd></div>
      {gift.externalRef?<div><dt>Reference</dt><dd>{gift.externalRef}</dd></div>:null}
      <div><dt>Amount received</dt><dd className="fr-num">{money(gift.amountCents)}</dd></div>
      <div><dt>Amount shown on this receipt</dt><dd className="fr-num">{money(snapshot.monetaryCents)}</dd></div>
    </dl>
    {snapshot.noncashDescription?<p><strong>Donated property:</strong> {snapshot.noncashDescription} <em>No value is assigned by the organization.</em></p>:null}
    {benefits?<p><strong>Goods or services provided:</strong> {benefits.description}{typeof benefits.valueCents==='number'?` Value: ${money(benefits.valueCents)}.`:''}</p>:null}
    {snapshot.taxDeductibility?<p>Tax treatment: {snapshot.taxDeductibility}.</p>:null}
    <PolicyWording policy={snapshot.policy} status={receipt.status}/>
    {profile.customFooter?<p className="fr-pre">{profile.customFooter}</p>:null}
    <div className="fr-signature"><span aria-hidden="true"/><p>{profile.signatureLabel}</p></div>
    <p className="fr-digest">Profile version {receipt.profileVersion}. Snapshot SHA-256: <code>{receipt.snapshotSha256}</code></p>
    <div className="fr-actions fr-no-print"><button type="button" onClick={()=>window.print?.()}>Print receipt</button></div>
  </article>;
}
