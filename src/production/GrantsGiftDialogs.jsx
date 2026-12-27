import React,{useEffect,useMemo,useRef,useState} from 'react';
import GrantsFormDialog from './GrantsFormDialog.jsx';
import {createFundraisingApi} from './fundraisingApi.js';
import {formatMoney,sumCents} from './fundraisingMoney.js';
import {createGrantsApi} from './grantsApi.js';
import {useWording} from './wording.jsx';
import {isBuiltIn,lower,withArticle as an} from '../../shared/organizationWording.js';


const REASON={name:'reason',label:'Reason',type:'textarea',required:true,maxLength:2000,help:'Recorded in the grant history.'};

// A page can contain only ineligible gifts. Only the server's cursor can
// establish that there are no more gifts from this funder to check.
function useGiftPages(client,{grantId,funderPartyId},seedGifts,enabled){
  const pending=useRef(null);
  const first={client,grantId,funderPartyId,items:seedGifts??[],cursor:null,busy:seedGifts===undefined,error:null};
  const [state,setState]=useState(first);
  const page=state.client===client&&state.grantId===grantId&&state.funderPartyId===funderPartyId?state:first;
  async function load(previous,button){
    if(pending.current)return;
    const request=new AbortController();
    pending.current=request;
    setState({...previous,busy:true,error:null});
    try{
      const query={partyId:funderPartyId,status:'posted',limit:100,cursor:previous.cursor};
      const {gifts,nextCursor}=await createFundraisingApi(client).listGifts(query,{signal:request.signal});
      if(request.signal.aborted)return;
      const items=new Map(previous.items.map(item=>[item.giftId,item]));
      // Keep each reviewed gift and its version together if a corrected date
      // makes the same ID appear on another page. The write checks freshness.
      for(const gift of gifts)if(!items.has(gift.giftId))items.set(gift.giftId,gift);
      // The last page removes the paging button. Keep the keyboard in the form.
      if(!nextCursor&&button?.matches(':focus'))button.form?.elements.namedItem('giftId')?.focus();
      setState({...previous,items:[...items.values()],cursor:nextCursor,busy:false,error:null});
    }catch(error){
      if(request.signal.aborted)return;
      const refused=error?.status===401||error?.status===403;
      setState({...previous,busy:false,error:refused?'forbidden':'failed',...(refused?{items:[],cursor:null}:{})});
    }finally{
      if(pending.current===request)pending.current=null;
    }
  }
  useEffect(()=>{
    if(enabled&&seedGifts===undefined)load(first);
    else setState(first);
    return ()=>{pending.current?.abort();pending.current=null;};
  },[client,grantId,funderPartyId,enabled]);
  return {...page,more:event=>load(page,event?.currentTarget)};
}

function giftOptions(eligible,money){
  const suffixes=new Set(),collisions=new Set();
  for(const {giftId} of eligible){
    const suffix=giftId.slice(-8);
    if(suffixes.has(suffix))collisions.add(suffix);
    suffixes.add(suffix);
  }
  return eligible.map(item=>{
    const suffix=item.giftId.slice(-8),identity=collisions.has(suffix)?item.giftId:suffix;
    return {value:item.giftId,label:[item.giftDate,money(item.amountCents),item.externalRef,'ID '+identity].filter(Boolean).join(' · ')};
  });
}

const validVersion=value=>Number.isSafeInteger(value)&&value>0;

export function GiftLinkDialog({client,grant,giftLinks=[],today,locale,seedGifts,onClose,onDone,onReload}){
  const api=useMemo(()=>createGrantsApi(client),[client]);
  const [stale,setStale]=useState(false);
  const {terms}=useWording(),giftWord=lower(terms.gift.singular),giftsWord=lower(terms.gift.plural),aGift=an(giftWord);
  const active=giftLinks.filter(item=>!item.unlinked),linked=new Set(active.map(item=>item.giftId)),money=cents=>formatMoney(cents,grant.currency,locale);
  const linkedCents=sumCents(active.map(item=>item.amountCentsAtLink));
  const remaining=Number.isSafeInteger(grant.awardedCents)?Math.max(0,grant.awardedCents-linkedCents):null;
  const awardBlock=remaining===null?'No award amount is recorded, so '+giftsWord+' cannot be linked yet.'
    :remaining===0?'The award is fully linked. There is no room for another '+giftWord+'.'
    :!validVersion(grant.version)?'Reload the grant to check its current award.':null;
  const gifts=useGiftPages(client,grant,seedGifts,!awardBlock);
  const candidates=awardBlock?[]:gifts.items.filter(item=>item.giftType==='grant'&&item.status==='posted'&&(item.personPartyId??item.partyId)===(grant.funderPersonId??grant.funderPartyId)&&
    item.currency===grant.currency&&item.giftDate<=today&&!item.pledgeId&&!linked.has(item.giftId)&&Number.isSafeInteger(item.amountCents)&&item.amountCents>0);
  const eligible=candidates.filter(item=>item.amountCents<=remaining&&validVersion(item.version));
  const overLimit=candidates.some(item=>item.amountCents>remaining);
  const blocked=stale?`Reload the grant and review the ${giftWord} and remaining award before linking.`:awardBlock??(eligible.length?null
    :gifts.busy?`Loading eligible ${giftsWord}…`
    :gifts.error==='forbidden'?`Fundraising must be readable to link ${giftsWord}. Ask an owner or admin for access.`
    :gifts.error?`${terms.gift.plural} could not be loaded. Try again.`
    :gifts.cursor?`No matching ${giftsWord} so far. Load more ${giftsWord} to check earlier records.`
    :candidates.some(item=>!validVersion(item.version))?`Reload to check the latest ${giftWord} details.`
    :overLimit?`No loaded ${giftWord} fits the remaining award.`
    :`No eligible posted grant ${giftsWord} from this funder. Choose a grant ${giftWord} in the same currency dated today or earlier. ${terms.gift.plural} applied to a pledge cannot be linked.`);
  const intro=<>
    {remaining!==null?<p className="fr-note">{`${money(grant.awardedCents)} awarded, ${money(linkedCents)} already linked, ${money(remaining)} still available to link.`}</p>:null}
    {overLimit?<p className="fr-note">{terms.gift.plural} that exceed the remaining award of {money(remaining)} are excluded.</p>:null}
    {!stale&&eligible.length>0?<p className="fr-note" role="status">{gifts.error?`More ${giftsWord} could not be loaded. Your selection is saved in this dialog.`
      :gifts.busy?`Loading more ${giftsWord}…`:`${eligible.length} eligible ${eligible.length===1?giftWord:giftsWord} loaded.`}</p>:null}
    {!stale&&!awardBlock&&(gifts.cursor||gifts.error==='failed')?<div className="fr-actions">
      <button type="button" className="prod-secondary" aria-disabled={gifts.busy} onClick={gifts.more}>
        {gifts.busy?'Loading…':gifts.error?`Retry loading ${giftsWord}`:`Load more ${giftsWord}`}
      </button>
    </div>:null}
  </>;
  const options=giftOptions(eligible,money);
  const validate=value=>options.some(item=>item.value===value)?null:`Choose an eligible ${giftWord}.`;
  async function submit({giftId}){
    const selected=eligible.find(item=>item.giftId===giftId);
    if(blocked||!selected)return;
    try{
      await api.linkGift(grant.grantId,{giftId,expectedGiftVersion:selected.version,expectedGrantVersion:grant.version});
    }catch(error){
      // The shared form provides the Reload action. Do not resubmit stale terms.
      if(error?.status===409)setStale(true);
      throw error;
    }
    onDone(`${terms.gift.singular} linked.`);
  }
  return <GrantsFormDialog key={grant.grantId+'-'+grant.version} title={`Link ${isBuiltIn(terms.gift.singular)?aGift:giftsWord}`} idPrefix="gr-link" client={client} onClose={onClose} onReload={onReload}
    submitLabel={`Link ${giftWord}`} intro={intro} blocked={blocked} onSubmit={submit}
    description={`${isBuiltIn(terms.gift.singular)?`${aGift[0].toUpperCase()+aGift.slice(1)} counts`:`${terms.gift.plural} count`} toward this grant once linked. Fundraising records are never changed by linking.`}
    fields={[{name:'giftId',label:terms.gift.singular,type:'select',required:true,options,placeholder:`Choose ${isBuiltIn(terms.gift.singular)?aGift:`from ${giftsWord}`}`,validate,disabled:stale||Boolean(awardBlock)}]}/>;
}

export function GiftUnlinkDialog({client,link,onClose,onDone,onReload}){
  const api=useMemo(()=>createGrantsApi(client),[client]);
  const {terms}=useWording(),giftWord=lower(terms.gift.singular);
  return <GrantsFormDialog title={`Unlink ${giftWord}`} idPrefix="gr-unlink" client={client} fields={[REASON]} onClose={onClose} onReload={onReload} submitLabel={`Unlink ${giftWord}`}
    description={`The ${giftWord} stops counting toward this grant. It can be linked again later.`}
    onSubmit={async values=>{await api.unlinkGift(link.linkId,{expectedVersion:link.version,reason:values.reason});onDone(`${terms.gift.singular} unlinked.`);}}/>;
}
