import {signInAgain} from '../../shared/signInAgain.js';
import {PAYMENT_STATUS_CODES} from '../../shared/paymentStatus.js';
// Client for /api/fundraising. Every real route wraps its body ({settings}, {gifts,nextCursor,asOf}, {gift}, {summary}...),
// so this module unwraps in one place and the screens never touch the envelope. It never makes a request itself: it only
// calls the injected `client.request`, which is the production client or the offline synthetic client.

const allows=(module,action)=>Array.isArray(module?.capabilities)?module.capabilities.includes(action):module?.capabilities?.[action]===true;
const STAFF=['owner','admin','staff'],ADMIN=['owner','admin'],FROZEN=['suspended','retiring'];

// What the signed-in member may do. Writes need the pack's write capability, the core pack's write capability (the server
// checks both), a staff-or-above role, and a pack that is not suspended or retiring. Refund, settings and the receipt profile
// are owner/admin only.
export function fundraisingAccess(modules=[],role=null){
  const pack=modules.find(item=>item.code==='fundraising'),core=modules.find(item=>item.code==='core');
  const canRead=allows(pack,'read')&&allows(core,'read'),state=pack?.state??null,suspended=canRead&&FROZEN.includes(state);
  const canWrite=canRead&&!suspended&&allows(pack,'write')&&allows(core,'write')&&STAFF.includes(role);
  return {
    canRead,canWrite,canAdmin:canWrite&&ADMIN.includes(role),canExport:canRead&&allows(pack,'export'),
    suspended,readOnly:canRead&&!canWrite,state,role,isAdminRole:ADMIN.includes(role)
  };
}

export function describeFundraisingError(error){
  const status=error?.status??0,message=typeof error?.message==='string'?error.message:'';
  if(error?.name==='AbortError')return {kind:'aborted',message:'',status};
  // Whatever the status, the answer is the same: nothing was done until the person confirms it is them.
  if(signInAgain(error))return {kind:'reauth',message:signInAgain(error),status};
  // The server marks a business refusal whose message is written for the user; reloading would not change it.
  if(status===409&&error.code==='CONFLICT_REFUSED')return {kind:'refused',message,status};
  if(status===409)return {kind:'conflict',message:'This record changed, or setup changed, since it was loaded. Reload to see the current data.',status};
  if(status===403){
    if(String(error?.code).startsWith('FUNCTION_'))return {kind:'refused',message,status};
    if(error?.code==='MODULE_UNAVAILABLE')return {kind:'unavailable',message:'Fundraising is not available for this organization.',status};
    return {kind:'forbidden',message:'You do not have access.',status};
  }
  if(status===404)return {kind:'not-found',message:'That record was not found.',status};
  if(status===400)return {kind:'invalid',message:message||'The request was not accepted.',status};
  if(error?.code==='NETWORK_ERROR')return {kind:'network',message:message||'The workspace could not be reached.',status};
  return {kind:'error',message:message||'Something went wrong.',status};
}

const query=values=>{
  const params=new URLSearchParams();
  for(const [key,value] of Object.entries(values||{}))if(value!==undefined&&value!==null&&value!=='')params.set(key,String(value));
  const text=params.toString();
  return text?`?${text}`:'';
};
const PAGE=100,MAX_PAGES=20;

export function createFundraisingApi(client){
  const get=(path,values,options={})=>client.request(`/fundraising${path}${query(values)}`,options);
  const send=(method,path,body,options={})=>client.request(`/fundraising${path}`,{method,body,...options});
  async function listAll(path,key,values,options){
    const all=[];
    for(let page=0;page<MAX_PAGES;page++){
      const result=await get(path,{...values,limit:PAGE,offset:page*PAGE},options),items=result[key]||[];
      all.push(...items);
      if(items.length<PAGE)break;
    }
    return all;
  }
  return Object.freeze({
    readRecognition:(giftId,options)=>get('/gifts/'+encodeURIComponent(giftId)+'/recognition',null,options),
    writeRecognition:(giftId,body,options)=>send('POST','/gifts/'+encodeURIComponent(giftId)+'/recognition',body,options),
    listRecognition:(values,options)=>get('/recognition',values,options),
    listGiftImports:(values,options)=>get('/gift-imports',values,options),
    getGiftImport:(batchId,options)=>get('/gift-imports/'+encodeURIComponent(batchId),null,options),
    checkGiftReceipts:(body,options)=>send('POST','/gift-imports/receipt-check',body,options),
    previewGiftImport:(body,options)=>send('POST','/gift-imports/preview',body,options),
    commitGiftImport:(body,options)=>send('POST','/gift-imports/commit',body,options),
    getSettings:async options=>(await get('/settings',null,options)).settings,
    saveSettings:async(body,options)=>(await send('PUT','/settings',body,options)).settings,

    listCampaigns:async(values,options)=>(await get('/campaigns',values,options)).campaigns||[],
    listAllCampaigns:(values,options)=>listAll('/campaigns','campaigns',values,options),
    createCampaign:async(body,options)=>(await send('POST','/campaigns',body,options)).campaign,
    updateCampaign:async(id,body,options)=>(await send('PATCH',`/campaigns/${id}`,body,options)).campaign,

    listDesignations:async(values,options)=>(await get('/designations',values,options)).designations||[],
    listAllDesignations:(values,options)=>listAll('/designations','designations',values,options),
    createDesignation:async(body,options)=>(await send('POST','/designations',body,options)).designation,
    updateDesignation:async(id,body,options)=>(await send('PATCH',`/designations/${id}`,body,options)).designation,

    async listGifts(values,options){
      const result=await get('/gifts',values,options);
      return {gifts:result.gifts||[],nextCursor:result.nextCursor??null,asOf:result.asOf??null};
    },
    async getGift(id,options){
      const result=await get(`/gifts/${id}`,null,options);
      return {gift:result.gift,events:result.events||[],receipts:result.receipts||[],adjustments:result.adjustments||[]};
    },
    // The Idempotency-Key header is mandatory; the caller owns the key so a retry can reuse it.
    createGift:async(body,idempotencyKey,options={})=>(await send('POST','/gifts',body,{...options,headers:{'Idempotency-Key':idempotencyKey}})).gift,
    correctGift:async(id,body,options)=>(await send('POST',`/gifts/${id}/corrections`,body,options)).gift,
    voidGift:async(id,body,options)=>(await send('POST',`/gifts/${id}/void`,body,options)).gift,
    async paymentStatus(giftId,options){
      const rows=await client.request(`/payment-status?kind=gift&ids=${giftId}`,options);
      const row=Array.isArray(rows)&&rows.length===1?rows[0]:null;
      if(row?.id!==giftId||!PAYMENT_STATUS_CODES.includes(row.status))throw new Error('Could not verify the payment status.');
      return row.status;
    },
    refundGift:async(id,body,options)=>(await send('POST',`/gifts/${id}/refund`,body,options)).gift,
    acknowledgeGift:async(id,body,options)=>(await send('POST',`/gifts/${id}/acknowledgement`,body,options)).gift,
    assignGiftFiscalYear:async(id,body,options)=>(await send('POST',`/gifts/${id}/fiscal-assignment`,body,options)),

    listPledges:async(values,options)=>(await get('/pledges',values,options)).pledges||[],
    getPledge:async(id,values,options)=>(await get(`/pledges/${id}`,values,options)).pledge,
    createPledge:async(body,options)=>(await send('POST','/pledges',body,options)).pledge,
    createHistoricalPledge:async(body,options)=>(await send('POST','/pledge-imports',body,options)).pledge,
    updatePledge:async(id,body,options)=>(await send('PATCH',`/pledges/${id}`,body,options)).pledge,

    donorSummary:async(partyId,values,options)=>(await get(`/parties/${partyId}/summary`,values,options)).summary,
    givingSummary:async(values,options)=>(await get('/summary',values,options)).summary,

    donorRetention:async(values,options)=>(await get('/retention',values,options)).retention,

    accountingExport:async(values,options)=>(await get('/accounting-export',values,options)).accountingExport,
    createAccountingExport:(body,options)=>send('POST','/accounting-export',body,options),
    downloadAccountingExport:(batchId,options)=>send('POST',`/accounting-export/${encodeURIComponent(batchId)}/download`,undefined,options),

    quickbooks:async options=>(await get('/quickbooks',null,options)).quickbooks,
    quickbooksAccounts:async options=>(await get('/quickbooks/accounts',null,options)).quickbooks,
    quickbooksAction:async(action,body={},options)=>(await send('POST',`/quickbooks/${action}`,body,options)).quickbooks,
    quickbooksMappings:async(body,options)=>(await send('PUT','/quickbooks/mappings',body,options)).quickbooks,
    quickbooksManual:async(batchId,entryNumber,body={},options)=>(await send('POST',`/quickbooks/entries/${encodeURIComponent(batchId)}/${entryNumber}/manual`,body,options)).quickbooks,

    getReceiptProfile:async options=>(await get('/receipt-profile',null,options)).profile??null,
    approveReceiptProfile:async(body,options)=>(await send('POST','/receipt-profile',body,options)).profile,
    getReceiptPolicy:async options=>{const body=await get('/receipt-policy',null,options);return {policy:body.policy??null,history:body.history||[]};},
    approveReceiptPolicy:async(body,options)=>(await send('POST','/receipt-policy',body,options)).policy,

    // Giving statements. Preview writes nothing; get also says whether the listed gifts have changed since.
    downloadPdf:(collection,id,options)=>send('POST',`/${collection}/${id}/pdf`,undefined,{...options,response:'blob'}),
    emailRecipient:(collection,id,options)=>get(`/${collection}/${id}/email`,null,options),
    emailDocument:(collection,id,body,options)=>send('POST',`/${collection}/${id}/email`,body,options),
    exportReconciliation:(body,options)=>send('POST','/reconciliation-export',body,options),
    previewStatement:(body,options)=>send('POST','/statements/preview',body,options),
    async listStatements(values,options){
      const result=await get('/statements',values,options);
      return {statements:result.statements||[],nextCursor:result.nextCursor??null};
    },
    getStatement:(id,options)=>get(`/statements/${id}`,null,options),
    issueStatement:(body,options)=>send('POST','/statements',body,options),
    voidStatement:async(id,body,options)=>(await send('POST',`/statements/${id}/void`,body,options)).statement,
    reissueStatement:(id,body,options)=>send('POST',`/statements/${id}/reissue`,body,options),
    listReceipts:async(values,options)=>(await get('/receipts',values,options)).receipts||[],
    getReceipt:async(id,options)=>(await get(`/receipts/${id}`,null,options)).receipt,
    prepareReceipt:async(body,options)=>(await send('POST','/receipts',body,options)).receipt,
    issueReceipt:async(id,body,options)=>(await send('POST',`/receipts/${id}/issue`,body,options)).receipt,
    voidReceipt:async(id,body,options)=>(await send('POST',`/receipts/${id}/void`,body,options)).receipt,
    reissueReceipt:async(id,body,options)=>(await send('POST',`/receipts/${id}/reissue`,body,options)).receipt,

    // Annual employee receipts. The preview body is bare on the real route; a wrapped {preview} is tolerated.
    async previewAnnualReceipt(values,options){
      const result=await get('/annual-receipts/preview',values,options),body=result?.preview??result;
      return {...body,eligible:body?.eligible||[],blockers:body?.blockers||[]};
    },
    async listAnnualReceipts(values,options){
      const result=await get('/annual-receipts',values,options);
      return {annualReceipts:result.annualReceipts||[],nextCursor:result.nextCursor??null};
    },
    getAnnualReceipt:async(id,options)=>(await get(`/annual-receipts/${id}`,null,options)).annualReceipt,
    prepareAnnualReceipt:async(body,options)=>(await send('POST','/annual-receipts',body,options)).annualReceipt,
    issueAnnualReceipt:async(id,body,options)=>(await send('POST',`/annual-receipts/${id}/issue`,body,options)).annualReceipt,
    voidAnnualReceipt:async(id,body,options)=>(await send('POST',`/annual-receipts/${id}/void`,body,options)).annualReceipt,
    reissueAnnualReceipt:async(id,body,options)=>(await send('POST',`/annual-receipts/${id}/reissue`,body,options)).annualReceipt
  });
}
