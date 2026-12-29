import React,{useMemo,useState} from 'react';
import FundraisingAnnualReceipts,{AnnualReceiptDetail} from './FundraisingAnnualReceipts.jsx';
import {ReceiptIssueDialog,ReceiptPrepareDialog,ReceiptVoidDialog} from './FundraisingReceiptDialogs.jsx';
import {selectField} from './FundraisingFields.jsx';
import ReceiptPrintView,{isSuperseded} from './ReceiptPrintView.jsx';
import {emptyState,resourceGate,statusBadge,useFocusOnArrival,useResource} from './FundraisingStates.jsx';
import FundraisingPdfDownload from './FundraisingPdfDownload.jsx';
import FundraisingEmailReceipt from './FundraisingEmailReceipt.jsx';
import {createFundraisingApi} from './fundraisingApi.js';
import {RECEIPT_STATUSES} from './fundraisingLabels.js';
import {formatMoney} from './fundraisingMoney.js';
import {dayOf} from './workspaceTime.js';

// Receipt register plus the print view. Prepared receipts are reviewed here, then issued (printed and hand-signed) or voided.
export default function FundraisingReceipts({client,access,currency,locale,seed=null,today}){
  const api=useMemo(()=>createFundraisingApi(client),[client]);
  const [status,setStatus]=useState(''),[selectedId,setSelectedId]=useState(seed?.selectedId??null),[dialog,setDialog]=useState(null),[annualId,setAnnualId]=useState(null);
  const resource=useResource(signal=>api.listReceipts({status,limit:100},{signal}),[client,status],seed?.receipts);
  const profile=useResource(signal=>api.getReceiptProfile({signal}),[client],seed&&'profile' in seed?seed.profile:undefined);
  const policy=useResource(signal=>api.getReceiptPolicy({signal}),[client],seed&&'policy' in seed?seed.policy:undefined);
  const gate=resourceGate(resource,{loading:'Opening receipts…'}),receipts=resource.data||[],selected=receipts.find(item=>item.receiptId===selectedId)||null,money=cents=>formatMoney(cents,currency,locale);
  const close=()=>setDialog(null),reload=()=>{setDialog(null);resource.reload();policy.reload();};
  const [backRef,expectReceipt]=useFocusOnArrival(selected?`${selected.receiptId}:${selected.status}`:null);
  const done=updated=>{setDialog(null);if(updated?.receiptId){setSelectedId(updated.receiptId);expectReceipt(`${updated.receiptId}:${updated.status}`);}resource.reload();};
  const writable=access.canWrite;
  if(annualId)return <AnnualReceiptDetail client={client} access={access} locale={locale} today={today} annualReceiptId={annualId} seed={seed?.annualDetail} policy={seed?.policy} onBack={()=>setAnnualId(null)} onOpen={setAnnualId}/>;
  if(selected)return <section className="fr-receipts" aria-label="Receipt">
    <div className="fr-actions fr-no-print"><button ref={backRef} type="button" className="prod-secondary" onClick={()=>setSelectedId(null)}>Back to receipts</button>
      {writable&&selected.status==='prepared'&&!isSuperseded(client,selected,policy)?<button type="button" onClick={()=>setDialog('issue')}>Issue receipt</button>:null}
      {writable&&selected.status==='issued'?<button type="button" className="prod-danger" onClick={()=>setDialog('void')}>Void receipt</button>:null}
      {writable&&selected.status==='voided'?<button type="button" onClick={()=>setDialog('replace')}>Prepare replacement receipt</button>:null}</div>
    {selected.status==='issued'?<FundraisingPdfDownload key={selected.receiptId} client={client} access={access} collection="receipts" documentId={selected.receiptId} fileName={`receipt-${selected.receiptNumber}.pdf`}/>:null}
    {selected.status==='issued'?<FundraisingEmailReceipt key={`email-${selected.receiptId}`} client={client} access={access} collection="receipts" documentId={selected.receiptId}/>:null}
    {isSuperseded(client,selected,policy)?<p className="fr-note fr-no-print" role="status">Superseded. This draft was not prepared under the receipt policy now in force, so it cannot be issued.{' '}
      {selected.priorReceiptId?'Prepare a new replacement from the voided receipt.':'Prepare a new receipt from the gift.'}</p>:null}
    <ReceiptPrintView receipt={selected} locale={locale}/>
    {dialog==='issue'?<ReceiptIssueDialog client={client} receipt={selected} today={today} onClose={close} onReload={reload} onDone={done}/>:null}
    {dialog==='void'?<ReceiptVoidDialog client={client} receipt={selected} onClose={close} onReload={reload} onDone={done}/>:null}
    {dialog==='replace'?<ReceiptPrepareDialog client={client} gift={{giftId:selected.giftId,giftType:selected.snapshot?.gift?.giftType}} reissueOf={selected} locale={locale} onClose={close} onReload={reload} onDone={done}/>:null}
  </section>;
  return <section className="fr-receipts" aria-labelledby="fr-receipts-title">
    <header className="fr-panel-head"><h2 id="fr-receipts-title">Receipts</h2></header>
    {profile.status==='ready'&&!profile.data?<p className="fr-note" role="status">No receipt profile has been approved, so receipts cannot be prepared.{' '}
      {access.isAdminRole?'Approve one in Settings.':'Ask an owner or admin to approve one.'}</p>:null}
    <form className="fr-filters" aria-label="Receipt filters" onSubmit={event=>event.preventDefault()}>
      {selectField({prefix:'fr-receipts',name:'status',label:'Status',value:status,onChange:event=>setStatus(event.target.value),placeholder:'Any status',options:RECEIPT_STATUSES})}
    </form>
    {gate||(!receipts.length?emptyState('No receipts yet','Prepare a receipt from a posted gift.')
      :<div className="fr-table-wrap"><table className="fr-table"><caption>Receipt register</caption>
        <thead><tr>
        <th scope="col">Receipt</th>
        <th scope="col">Donor</th>
        <th scope="col">Gift date</th>
        <th scope="col">Amount</th>
        <th scope="col">Status</th>
        <th scope="col">Issued</th>
        <th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
        <tbody>{receipts.map(item=><tr key={item.receiptId}><td>{item.receiptNumber||'Not issued'}</td><td>{item.snapshot?.recipient?.displayName||'Donor'}</td><td>{item.snapshot?.gift?.giftDate||'—'}</td>
          <td className="fr-num">{money(item.monetaryCents)}</td><td>{statusBadge(item.status,RECEIPT_STATUSES)}{isSuperseded(client,item,policy)?<small className="fr-help"> Superseded</small>:null}</td><td>{item.issueDate||'—'}</td>
          <td><button type="button" className="prod-secondary" aria-label={`View receipt ${item.receiptNumber||'prepared '+dayOf(item.createdAt,access.timeZone)}`}
             onClick={()=>setSelectedId(item.receiptId)}>View receipt</button></td></tr>)}</tbody>
      </table></div>)}
    <FundraisingAnnualReceipts client={client} access={access} locale={locale} today={today} seed={seed} hasProfile={profile.status==='ready'&&Boolean(profile.data)} onOpen={setAnnualId}/>
  </section>;
}
