import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';
import {expectedVersion} from './fundraisingRules.js';
import {assertGiftLinkable,canSeeAdmin,canWrite} from './grantsRules.js';

// Grants service (pack v1, plan sections 3-4). Both the grants and core packs must allow the action (defence in depth, and it
// covers the worker), then the role is checked, then the repository runs. The repository owns locks, versions and the state rules;
// this layer owns authorization, the cross-pack gift read, and the live reconciliation. The actor always comes from the caller.
const READ_ROLES=new Set(['owner','admin','staff','viewer']);
const WRITE_ROLES=new Set(['owner','admin','staff']);
const ADMIN_ROLES=new Set(['owner','admin']);
const LINKABLE_STAGES=new Set(['awarded','closed']);
const MAX_WINDOW_DAYS=366;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const invalid=message=>persistenceFail(PERSISTENCE_CODES.INVALID,message);
const isUuid=value=>typeof value==='string'&&UUID.test(value);
const isoDate=value=>{
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value))return false;
  const parsed=new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime())&&parsed.toISOString().slice(0,10)===value;
};
const dayNumber=value=>Date.parse(`${value}T00:00:00Z`)/86400000;
const safeAmount=(value,label)=>{if(!Number.isSafeInteger(value)||value<0)persistenceFail(PERSISTENCE_CODES.VERIFICATION,`${label} is not a safe integer amount.`);return value;};
const sum=(total,value,label)=>safeAmount(total+safeAmount(value,label),label);

// The fundraising pack stays the only reader of its tables: gifts are read through its service, which authorizes fundraising itself.
// Its getGift answers {gift,events,receipts}; grants only needs the gift, and from getSettings only the base currency. A missing fundraising service means no reader (links forbidden, reconciliation unavailable).
export function giftReaderFor(fundraisingService){
  if(!fundraisingService||typeof fundraisingService.getGift!=='function')return null;
  return Object.freeze({getGift:async input=>(await fundraisingService.getGift(input))?.gift??null,
    getBaseCurrency:async input=>(await fundraisingService.getSettings?.(input))?.baseCurrency??null});
}

export function createGrantsService({repository,moduleService,giftReader=null,summary=null,clock=()=>new Date()}={}){
  if(!repository||typeof repository.getGrantDetail!=='function'||typeof repository.createGrant!=='function')invalid('A grants repository is required.');
  if(!moduleService||typeof moduleService.authorize!=='function')invalid('A module service is required.');
  const today=()=>new Date(clock()).toISOString().slice(0,10);

  async function gate(input,action,roles){
    for(const code of ['grants','core']){
      const result=await moduleService.authorize({tenantId:input?.tenantId,code,action});
      if(!result?.allowed)persistenceFail(PERSISTENCE_CODES.ISOLATION,'Capability is unavailable for this action.');
    }
    if(!roles.has(input?.actorRole))persistenceFail(PERSISTENCE_CODES.ISOLATION,'An authorized grants role is required.');
  }
  const read=handler=>async input=>{await gate(input,'read',READ_ROLES);return handler(input);};
  const write=(handler,roles=WRITE_ROLES)=>async input=>{await gate(input,'write',roles);return handler(input);};
  const includeAdmin=input=>canSeeAdmin(input.actorRole)===true;
  const asOfOf=input=>{const asOf=input.asOf??today();if(!isoDate(asOf))invalid('The as-of date is invalid.');return asOf;};
  const found=(value,message)=>{if(!value)persistenceFail(PERSISTENCE_CODES.NOT_FOUND,message);return value;};

  async function getGrantRow(input){
    const detail=found(await repository.getGrantDetail(input.tenantId,input.grantId,{includeAdmin:false}),'Grant was not found.');
    return detail.grant;
  }

  // {baseCurrency} when fundraising has saved one and this caller may read it; otherwise nothing.
  async function workspaceCurrency({tenantId,actorRole,actorIdentityId}){
    try{
      const baseCurrency=await giftReader?.getBaseCurrency?.({tenantId,actorRole,actorIdentityId});
      return baseCurrency?{baseCurrency}:{};
    }catch(error){
      if(error?.code===PERSISTENCE_CODES.ISOLATION)return {};
      throw error;
    }
  }
  // Only this service may say what the base currency is, so a supplied value is dropped.
  const withCurrency=async({baseCurrency,...input})=>({...input,...(input.currency===undefined?{}:await workspaceCurrency(input))});

  async function reconciliation(input){
    if(!isUuid(input.grantId))invalid('Grant ID is invalid.');
    const asOf=asOfOf(input),grant=await getGrantRow(input),links=await repository.listActiveGiftLinks(input.tenantId,input.grantId);
    let linkedCents=0;for(const item of links)linkedCents=sum(linkedCents,item.amountCentsAtLink,'Linked amount');
    const awardedCents=grant.awardedCents??null,awardUnknown=grant.stage==='awarded'&&awardedCents===null;
    const grantSide={asOf,currency:grant.currency,requestedCents:grant.requestedCents,awardedCents,awardUnknown,linkedCents};
    const unavailable=()=>({available:false,...grantSide});
    if(!giftReader||typeof giftReader.getGift!=='function')return unavailable();
    const activeIds=new Set(links.map(link=>link.linkId));
    const drift=[];let receivedCents=0;
    for(const item of links){
      let gift;
      try{gift=await giftReader.getGift({tenantId:input.tenantId,actorRole:input.actorRole,actorIdentityId:input.actorIdentityId,giftId:item.giftId});}
      catch(error){
        if(error?.code===PERSISTENCE_CODES.ISOLATION)return unavailable();
        if(error?.code===PERSISTENCE_CODES.NOT_FOUND){drift.push({linkId:item.linkId,giftId:item.giftId,reason:'gift_missing'});continue;}
        throw error;
      }
      const posted=gift.status==='posted',sameParty=(gift.personPartyId??gift.partyId)===(grant.funderPersonId??grant.funderPartyId),sameCurrency=gift.currency===grant.currency,isGrant=gift.giftType==='grant';
      const flag=(failed,reason)=>{if(failed)drift.push({linkId:item.linkId,giftId:item.giftId,reason});};
      flag(!posted,'gift_not_posted');flag(gift.amountCents!==item.amountCentsAtLink,'amount_changed');flag(!sameParty,'party_changed');flag(!sameCurrency,'currency_changed');flag(!isGrant,'type_changed');
      if(posted&&isGrant&&sameParty&&sameCurrency&&gift.giftDate<=asOf)receivedCents=sum(receivedCents,gift.amountCents,'Received amount');
    }
    // A gift can be unlinked and corrected or pledged while these reads are in flight.
    // Even relinking the same gift creates a new link with its own amount snapshot.
    const current=await repository.getReconciliationState(input.tenantId,input.grantId);
    if(!current||current.version!==grant.version||current.linkIds.length!==activeIds.size||current.linkIds.some(id=>!activeIds.has(id)))
      persistenceFail(PERSISTENCE_CODES.CONFLICT,'The grant or its linked gifts changed. Reload to reconcile the current amounts.');
    return {available:true,...grantSide,receivedCents,balanceCents:awardedCents===null?0:Math.max(0,awardedCents-receivedCents),drift};
  }

  async function linkGift(input){
    if(!isUuid(input.grantId)||!isUuid(input.giftId))invalid('Grant and gift IDs are required.');
    const expectedGiftVersion=expectedVersion(input.expectedGiftVersion),expectedGrantVersion=expectedVersion(input.expectedGrantVersion);
    if(!giftReader||typeof giftReader.getGift!=='function')persistenceFail(PERSISTENCE_CODES.ISOLATION,'Fundraising is not readable, so gifts cannot be linked.');
    const grant=await getGrantRow(input);
    if(grant.grantId!==input.grantId.toLowerCase()||grant.version!==expectedGrantVersion)
      persistenceFail(PERSISTENCE_CODES.CONFLICT,'The grant changed. Reload and review it before linking.');
    // The stage is checked before the cross-pack read; the full gift rules run on the snapshot, and the repository repeats them under the grant lock.
    if(!LINKABLE_STAGES.has(grant.stage))persistenceFail(PERSISTENCE_CODES.CONFLICT,'Gifts can only be linked to an awarded or closed grant.');
    const gift=await giftReader.getGift({tenantId:input.tenantId,actorRole:input.actorRole,actorIdentityId:input.actorIdentityId,giftId:input.giftId});
    if(!gift)persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'Gift was not found.');
    if(gift.giftId!==input.giftId.toLowerCase()||gift.version!==expectedGiftVersion)
      persistenceFail(PERSISTENCE_CODES.CONFLICT,'The gift changed. Reload and review it before linking.');
    const links=await repository.listActiveGiftLinks(input.tenantId,input.grantId);
    let linkedCents=0;for(const item of links)linkedCents=sum(linkedCents,item.amountCentsAtLink,'Linked amount');
    assertGiftLinkable({gift,grant,linkedCents,activeLinks:links.length,today:today()});
    if(typeof repository.giftHasActiveGrantLink==='function'&&await repository.giftHasActiveGrantLink(input.tenantId,input.giftId))persistenceFail(PERSISTENCE_CODES.CONFLICT,'This gift is already linked to another grant award.');
    const {tenantId,actorIdentityId,actorRole}=input;
    return repository.createGiftLink({tenantId,actorIdentityId,actorRole,grantId:input.grantId,expectedGrantVersion,gift:{giftId:gift.giftId,partyId:gift.partyId,...(gift.personPartyId?{personPartyId:gift.personPartyId}:{}),amountCents:gift.amountCents,currency:gift.currency,giftType:gift.giftType,status:gift.status,giftDate:gift.giftDate}});
  }

  function milestoneWindow(input){
    const {from,to}=input;
    for(const value of [from,to])if(value!==undefined&&value!==null&&!isoDate(value))invalid('The milestone window dates are invalid.');
    if(from&&to&&(to<from||dayNumber(to)-dayNumber(from)>MAX_WINDOW_DAYS))invalid('The milestone window must be ordered and at most 366 days.');
  }

  return Object.freeze({
    listGrants:read(async input=>({...await repository.listGrants(input.tenantId,{stage:input.stage,funderPartyId:input.funderPartyId,deadlineFrom:input.deadlineFrom,deadlineTo:input.deadlineTo,limit:input.limit,cursor:input.cursor,includeAdmin:includeAdmin(input)}),...await workspaceCurrency(input)})),
    getGrant:read(async input=>({...found(await repository.getGrantDetail(input.tenantId,input.grantId,{includeAdmin:includeAdmin(input),includePending:canWrite(input.actorRole)}),'Grant was not found.'),...await workspaceCurrency(input)})),
    createGrant:write(async input=>repository.createGrant(await withCurrency(input))),
    updateGrant:write(async input=>repository.updateGrant(await withCurrency(input))),
    changeStage:write(input=>repository.transitionStage({...input,route:'stage'})),
    reopenGrant:write(input=>repository.transitionStage({...input,route:'reopen'}),ADMIN_ROLES),
    amendAward:write(input=>repository.amendAward(input)),
    addDocument:async input=>{await gate(input,'write',input?.visibility==='admin'?ADMIN_ROLES:WRITE_ROLES);return repository.createDocument(input);},
    archiveDocument:write(input=>repository.archiveDocument(input),ADMIN_ROLES),
    listMilestones:read(input=>{
      milestoneWindow(input);
      return repository.listMilestones(input.tenantId,{from:input.from,to:input.to,status:input.status,kind:input.kind,ownerIdentityId:input.ownerIdentityId,grantId:input.grantId,limit:input.limit,cursor:input.cursor,includeAdmin:includeAdmin(input)});
    }),
    getMilestone:read(async input=>found(await repository.getMilestone(input.tenantId,input.milestoneId,{includeAdmin:includeAdmin(input)}),'Milestone was not found.')),
    createMilestone:write(input=>repository.createMilestone(input)),
    updateMilestone:write(input=>repository.updateMilestone(input)),
    completeMilestone:write(input=>{
      if(input.confirmed!==true)invalid('Completing a milestone requires explicit confirmation.');
      return repository.completeMilestone(input);
    }),
    reopenMilestone:write(input=>repository.reopenMilestone(input)),
    linkGift:write(linkGift),
    unlinkGift:write(input=>repository.unlinkGift(input)),
    recordExpenditure:write(input=>repository.recordExpenditure(input)),
    reverseExpenditure:write(input=>repository.reverseExpenditure(input),ADMIN_ROLES),
    createOutcome:write(input=>repository.createOutcome(input)),
    reviseOutcome:write(input=>repository.reviseOutcome(input)),
    retireOutcome:write(input=>repository.retireOutcome(input),ADMIN_ROLES),
    submitResult:write(input=>repository.submitResult(input)),
    acceptResult:write(input=>repository.acceptResult(input),ADMIN_ROLES),
    rejectResult:write(input=>repository.rejectResult(input),ADMIN_ROLES),
    withdrawResult:write(input=>repository.withdrawResult(input)),
    getReconciliation:read(reconciliation),
    getSummary:read(input=>{
      if(!summary||typeof summary.summary!=='function')persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'The grants summary is unavailable.');
      return summary.summary({tenantId:input.tenantId,actorRole:input.actorRole,asOf:asOfOf(input)});
    })
  });
}
