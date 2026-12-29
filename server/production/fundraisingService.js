import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';

// Fundraising core service: both the fundraising and core packs must allow the action (defence in depth, and it covers
// the worker), then the role is checked, then the repository runs. Viewers read only; refund and settings need owner or admin.
const READ_ROLES=new Set(['owner','admin','staff','viewer']);
const WRITE_ROLES=new Set(['owner','admin','staff']);
const ADMIN_ROLES=new Set(['owner','admin']);

export function createFundraisingService({repository,moduleService,summary=null,retention=null,accountingExport=null}={}){
  if(!repository||typeof repository.createGift!=='function')persistenceFail(PERSISTENCE_CODES.INVALID,'A fundraising repository is required.');
  if(!moduleService||typeof moduleService.authorize!=='function')persistenceFail(PERSISTENCE_CODES.INVALID,'A module service is required.');

  async function gate(input,action,roles){
    for(const code of ['fundraising','core']){
      const result=await moduleService.authorize({tenantId:input?.tenantId,code,action});
      if(!result?.allowed)persistenceFail(PERSISTENCE_CODES.ISOLATION,'Capability is unavailable for this action.');
    }
    if(!roles.has(input?.actorRole))persistenceFail(PERSISTENCE_CODES.ISOLATION,'An authorized fundraising role is required.');
  }
  const read=handler=>async input=>{await gate(input,'read',READ_ROLES);return handler(input);};
  const write=(handler,roles=WRITE_ROLES)=>async input=>{await gate(input,'write',roles);return handler(input);};

  const exporter=()=>accountingExport??persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'The accounting export is unavailable.');
  return Object.freeze({
    getSettings:read(input=>repository.getSettings(input.tenantId)),
    updateSettings:write(input=>repository.updateSettings(input),ADMIN_ROLES),
    listCampaigns:read(input=>repository.listCampaigns(input.tenantId,input)),
    createCampaign:write(input=>repository.createCampaign(input)),
    updateCampaign:write(input=>repository.updateCampaign(input)),
    listDesignations:read(input=>repository.listDesignations(input.tenantId,input)),
    createDesignation:write(input=>repository.createDesignation(input)),
    updateDesignation:write(input=>repository.updateDesignation(input)),
    listGifts:read(input=>repository.listGifts(input.tenantId,input)),
    getGift:read(input=>repository.getGift(input.tenantId,input.giftId)),
    createGift:write(input=>repository.createGift(input)),
    correctGift:write(input=>repository.correctGift(input)),
    voidGift:write(input=>repository.voidGift(input)),
    refundGift:write(input=>repository.refundGift(input),ADMIN_ROLES),
    acknowledgeGift:write(input=>repository.acknowledgeGift(input)),
    assignGiftFiscalYear:write(input=>repository.assignGiftFiscalYear(input),ADMIN_ROLES),
    listPledges:read(input=>repository.listPledges(input.tenantId,input)),
    getPledge:read(input=>repository.getPledge(input.tenantId,input.pledgeId,input)),
    createPledge:write(input=>repository.createPledge(input)),
    createHistoricalPledge:write(input=>repository.createHistoricalPledge(input),ADMIN_ROLES),
    updatePledge:write(input=>repository.updatePledge(input)),
    getDonorSummary:read(input=>repository.getDonorSummary(input.tenantId,input.partyId,input)),
    givingSummary:read(input=>{
      if(!summary||typeof summary.summarize!=='function')persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'The giving summary is unavailable.');
      return summary.summarize(input);
    }),
    donorRetention:read(input=>{
      if(!retention||typeof retention.report!=='function')persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'The donor retention report is unavailable.');
      return retention.report(input);
    }),
    // The accounting export checks the role and the export capability itself; a suspended pack keeps it.
    accountingExportStatus:input=>exporter().status(input),
    createAccountingExport:input=>exporter().createBatch(input),
    downloadAccountingExport:input=>exporter().download(input)
  });
}
