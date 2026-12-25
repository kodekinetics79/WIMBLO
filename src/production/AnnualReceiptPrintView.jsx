import React from 'react';
import {PolicyWording} from './ReceiptPrintView.jsx';
import {formatMoney} from './fundraisingMoney.js';

// Read-only rendering of an annual employee receipt's immutable snapshot (see ReceiptPrintView for the single-gift layout).
// The gift table comes from the frozen snapshot, never from live gift data, so what is printed is exactly what was hashed.
export default function AnnualReceiptPrintView({receipt,locale}){
  const snapshot=receipt.snapshot;
  if(!snapshot)return <section className="prod-state prod-error" role="alert"><h2>Receipt unavailable</h2><p>This annual receipt has no stored snapshot to print.</p></section>;
  const currency=snapshot.currency||receipt.currency,money=cents=>formatMoney(cents,currency,locale),{profile,recipient}=snapshot;
  const gifts=snapshot.gifts||receipt.gifts||[],year=snapshot.calendarYear??receipt.calendarYear,total=snapshot.totalCents??receipt.monetaryCents;
  const issued=receipt.status==='issued',voided=receipt.status==='voided';
  return <article className="fr-receipt fr-annual-receipt" aria-labelledby="fr-annual-receipt-title">
    <header className="fr-receipt-head">
      <h2 id="fr-annual-receipt-title">{profile.organizationName}</h2>
      <p className="fr-pre">{profile.address}</p>
      <p>Tax identifier: {profile.taxIdentifier}</p>
    </header>
    <p className={`fr-receipt-state is-${receipt.status}`} role="status">
      {issued?`Receipt ${receipt.receiptNumber} · issued ${receipt.issueDate}`:voided?`Voided${receipt.receiptNumber?` · receipt ${receipt.receiptNumber}`:''}. This receipt must not be used.`
        :'Prepared, not yet issued. This is a review copy and has no receipt number.'}
      {voided&&receipt.voidReason?` Reason: ${receipt.voidReason}`:''}
    </p>
    <dl className="fr-facts">
      <div><dt>Annual employee receipt for</dt><dd>{recipient.displayName}</dd></div>
      <div><dt>Calendar year</dt><dd>{year}</dd></div>
      <div><dt>Gifts received</dt><dd className="fr-num">{snapshot.giftCount??gifts.length}</dd></div>
      <div><dt>Total received</dt><dd className="fr-num">{money(total)}</dd></div>
    </dl>
    <div className="fr-table-wrap"><table className="fr-table fr-annual-gifts"><caption>{`Gifts received in ${year}`}</caption>
      <thead><tr><th scope="col">Gift date</th><th scope="col">Amount</th></tr></thead>
      <tbody>{gifts.map(item=><tr key={item.giftId}><td>{item.giftDate}</td><td className="fr-num">{money(item.amountCents)}</td></tr>)}</tbody>
      <tfoot><tr><th scope="row">Total</th><td className="fr-num">{money(total)}</td></tr></tfoot>
    </table></div>
    <PolicyWording policy={snapshot.policy} status={receipt.status}/>
    {profile.customFooter?<p className="fr-pre">{profile.customFooter}</p>:null}
    <div className="fr-signature"><span aria-hidden="true"/><p>{profile.signatureLabel}</p></div>
    <p className="fr-digest">{`Profile version ${receipt.profileVersion}. Snapshot SHA-256: `}<code>{receipt.snapshotSha256}</code></p>
    <div className="fr-actions fr-no-print"><button type="button" onClick={()=>window.print?.()}>Print receipt</button></div>
  </article>;
}
