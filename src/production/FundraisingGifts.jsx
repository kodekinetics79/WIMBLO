import React,{useMemo,useState} from 'react';
import GiftDetail from './GiftDetail.jsx';
import FundraisingDonorPicker from './FundraisingDonorPicker.jsx';
import GiftEntryForm from './GiftEntryForm.jsx';
import GiftBatch from './GiftBatch.jsx';
import {todayIn} from './fundraisingForms.js';
import {checkField,selectField,textField} from './FundraisingFields.jsx';
import {emptyState,inlineError,resourceGate,statusBadge,useResource} from './FundraisingStates.jsx';
import {createFundraisingApi,describeFundraisingError} from './fundraisingApi.js';
import {useDonorNames} from './fundraisingDonors.js';
import {GIFT_STATUSES,GIFT_TYPES,labelOf} from './fundraisingLabels.js';
import {formatMoney} from './fundraisingMoney.js';
import {useWording} from './wording.jsx';
import {isBuiltIn,lower,withArticle as an} from '../../shared/organizationWording.js';


const PAGE=25,NONE={status:'',campaignId:'',from:'',to:'',donor:null};

// The donor filter holds the picked donor; the route takes only its id.
const giftQuery=({donor,...rest})=>({...rest,...(donor?.partyId?{partyId:donor.partyId}:{}),limit:PAGE});

// Gift register: filters, cursor paging (the server returns an opaque cursor), a gift detail view and the entry form.
export default function FundraisingGifts({client,access,currency,settings,reference,donors,locale,seed=null,today,timeZone,onReloadAll,batch}){
  const api=useMemo(()=>createFundraisingApi(client),[client]);
  const [filters,setFilters]=useState(NONE),[applied,setApplied]=useState(NONE),[view,setView]=useState({name:'list'}),[more,setMore]=useState({busy:false,error:null});
  const rangeError=filters.from&&filters.to&&filters.from>filters.to?'The start date must be on or before the end date.':'';
  const resource=useResource(signal=>api.listGifts(giftQuery(applied),{signal}),[client,applied],seed?.gifts);
  const {terms}=useWording(),giftWord=lower(terms.gift.singular),giftsWord=lower(terms.gift.plural);
  const names=useDonorNames(donors,(resource.data?.gifts||[]).map(item=>item.personPartyId??item.partyId),terms);
  const donorOf=item=>names(item.personPartyId??item.partyId);
  const viewLabel=item=>`View ${giftWord} of ${formatMoney(item.amountCents,currency,locale)} from ${donorOf(item)}${item.recordedName?`, recorded under ${item.recordedName}`:''}`;
  const campaigns=reference?.campaigns||[],designations=reference?.designations||[],campaignName=id=>campaigns.find(item=>item.campaignId===id)?.name||(id?'Unknown campaign':'No campaign');
  const money=cents=>formatMoney(cents,currency,locale);
  const set=event=>setFilters(current=>({...current,[event.target.name]:event.target.value}));
  const apply=event=>{event.preventDefault();if(!rangeError){setMore({busy:false,error:null});setApplied({...filters});}};
  const clear=()=>{setFilters(NONE);setApplied(NONE);};
  async function loadMore(){
    if(more.busy||!resource.data?.nextCursor)return;
    setMore({busy:true,error:null});
    try{
      const page=await api.listGifts({...giftQuery(applied),cursor:resource.data.nextCursor});
      resource.setData({gifts:[...resource.data.gifts,...page.gifts.filter(item=>!resource.data.gifts.some(known=>known.giftId===item.giftId))],nextCursor:page.nextCursor,asOf:page.asOf});
      setMore({busy:false,error:null});
    }catch(error){setMore({busy:false,error:describeFundraisingError(error)});}
  }
  const back=()=>{setView({name:'list'});resource.reload();};

  if(view.name==='entry')return <section aria-label={isBuiltIn(terms.gift.singular)?`Record ${an(giftWord)}`:`New ${giftWord}`}><button type="button" className="prod-secondary" onClick={back}>{`Back to ${giftsWord}`}</button>
    <GiftEntryForm client={client} settings={settings} designations={designations} campaigns={campaigns} locale={locale} today={today||todayIn(timeZone)} onCancel={back} onReload={onReloadAll}/></section>;
  if(view.name==='batch')return <GiftBatch client={client} batch={batch} currency={currency} designations={designations} locale={locale} onClose={back}/>;
  if(view.name==='detail')return <GiftDetail client={client} access={access} giftId={view.giftId} reference={reference} donors={donors} locale={locale} today={today} timeZone={timeZone}
    seed={seed} onClose={back} onChanged={()=>resource.reload()}/>;

  const gate=resourceGate(resource,{loading:`Opening ${giftsWord}…`}),gifts=resource.data?.gifts||[],filtered=Object.values(applied).some(Boolean);
  return <section className="fr-gifts" aria-labelledby="fr-gifts-title">
    <header className="fr-panel-head"><h2 id="fr-gifts-title">{terms.gift.plural}</h2>{access.canWrite?<div className="fr-actions"><button type="button" onClick={()=>setView({name:'entry'})}>{`Record ${giftWord}`}</button>
      {batch?<button type="button" className="prod-secondary" onClick={()=>setView({name:'batch'})}>{batch.unposted()?`Continue batch (${batch.unposted()} not posted)`:`Enter a batch of ${giftsWord}`}</button>:null}</div>:null}</header>
    <form className="fr-filters" aria-label={`${terms.gift.singular} filters`} noValidate onSubmit={apply}>
      {selectField({prefix:'fr-gifts',name:'status',label:'Status',value:filters.status,onChange:set,placeholder:'Any status',options:GIFT_STATUSES})}
      {selectField({prefix:'fr-gifts',name:'campaignId',label:'Campaign',value:filters.campaignId,onChange:set,placeholder:'Any campaign',options:campaigns.map(item=>({value:item.campaignId,label:item.name}))})}
      <FundraisingDonorPicker client={client} value={filters.donor} required={false} inputId="fr-gifts-donor"
        onChange={donor=>setFilters(current=>({...current,donor}))}/>
      {textField({prefix:'fr-gifts',name:'from',label:'From',type:'date',value:filters.from,onChange:set})}
      {textField({prefix:'fr-gifts',name:'to',label:'To',type:'date',value:filters.to,onChange:set,error:rangeError||undefined})}
      <div className="fr-actions"><button type="submit">Apply filters</button>{filtered?<button type="button" className="prod-secondary" onClick={clear}>Clear filters</button>:null}</div>
    </form>
    {gate||(resource.status==='error'?inlineError(resource.error,{onReload:resource.reload}):null)}
    {!gate&&!gifts.length?emptyState(`No ${giftsWord} match`,filtered?'Try different filters.':`Record the first ${giftWord} to start the register.`):null}
    {!gate&&gifts.length?<div className="fr-table-wrap"><table className="fr-table">
      <caption>{terms.gift.plural}, newest first</caption>
      <thead><tr>
        <th scope="col">Date</th>
        <th scope="col">{terms.donor.singular}</th>
        <th scope="col">Amount</th>
        <th scope="col">Type</th>
        <th scope="col">Campaign</th>
        <th scope="col">Status</th>
        <th scope="col">Receipt</th>
        <th scope="col">Acknowledgement</th>
        <th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
      <tbody>{gifts.map(item=><tr key={item.giftId}><td>{item.giftDate}</td>
        <td>{donorOf(item)}{item.recordedName?<div>Recorded under {item.recordedName}</div>:null}</td>
        <td className="fr-num">{money(item.amountCents)}</td><td>{labelOf(GIFT_TYPES,item.giftType)}</td>
        <td>{campaignName(item.campaignId)}</td><td>{statusBadge(item.status,GIFT_STATUSES)}</td><td>{item.activeReceipt?.receiptNumber||'None'}</td>
        <td>{item.acknowledgement?`Acknowledged ${item.acknowledgement.acknowledgedOn}`:'Not acknowledged'}</td>
        <td><button type="button" className="prod-secondary" aria-label={viewLabel(item)}
          onClick={()=>setView({name:'detail',giftId:item.giftId})}>View</button></td></tr>)}</tbody>
    </table></div>:null}
    {gifts.length?<p role="status">Showing {gifts.length} {gifts.length===1?giftWord:giftsWord}{resource.data.asOf?` as of ${resource.data.asOf}`:''}.</p>:null}
    {inlineError(more.error)}
    {resource.data?.nextCursor?<button type="button" className="prod-secondary" disabled={more.busy} onClick={loadMore}>{more.busy?'Loading…':`Load more ${giftsWord}`}</button>:null}
  </section>;
}
