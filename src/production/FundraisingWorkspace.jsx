import React,{useMemo,useState} from 'react';
import {RecognitionDirectory} from './FundraisingRecognition.jsx';
import FundraisingCampaigns from './FundraisingCampaigns.jsx';
import FundraisingDesignations from './FundraisingDesignations.jsx';
import FundraisingImport from './FundraisingImport.jsx';
import GiftDetail from './GiftDetail.jsx';
import FundraisingGifts from './FundraisingGifts.jsx';
import FundraisingOverview from './FundraisingOverview.jsx';
import FundraisingPledges from './FundraisingPledges.jsx';
import FundraisingReconciliation from './FundraisingReconciliation.jsx';
import FundraisingReceipts from './FundraisingReceipts.jsx';
import FundraisingRetention from './FundraisingRetention.jsx';
import {quickbooksReturn} from './quickbooksReturn.js';
import FundraisingAccountingExport from './FundraisingAccountingExport.jsx';
import FundraisingSettings from './FundraisingSettings.jsx';
import DonorPortalSettings from './DonorPortalSettings.jsx';
import FundraisingStatements from './FundraisingStatements.jsx';
import {errorState,inlineError,loadingState,useResource} from './FundraisingStates.jsx';
import {createFundraisingApi,fundraisingAccess} from './fundraisingApi.js';
import {createDonorDirectory} from './fundraisingDonors.js';
import {createGiftBatch} from './giftBatch.js';
import {giftBatchFor} from './giftBatchStore.js';
import {todayIn} from './fundraisingForms.js';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';
import './WorkspaceSystem.css';

const TABS=[['overview','Overview'],['retention','Retention'],['gifts','Gifts'],['pledges','Pledges'],['campaigns','Campaigns'],['designations','Designations'],['receipts','Receipts'],['statements','Statements'],
 ['accounting','Accounting export'],
 ['recognition','Recognition'],['import','Import gifts'],['settings','Settings']];
const NO_REFERENCE={campaigns:[],designations:[]};

export default function FundraisingWorkspace(props){
  const access=useMemo(()=>fundraisingAccess(props.modules,props.role),[props.modules,props.role]);
  if(!access.canRead)return <section className="fr-workspace">{errorState({kind:'unavailable',message:'Fundraising is not available for this organization.'},{title:'Fundraising unavailable'})}</section>;
  return <FundraisingSession {...props} access={access}/>;
}

// Everything behind the capability check. Settings load first: until they exist every gift, campaign and pledge route
// answers CONFLICT, so an unconfigured organization sees setup (owner/admin) or a plain explanation (everyone else).
function FundraisingSession({client,access,synthetic=false,seed=null,initialTab=null,locale,today,timeZone,batchOwner=null}){
  const api=useMemo(()=>createFundraisingApi(client),[client]),donors=useMemo(()=>createDonorDirectory(client,seed?.donors),[client]);
  // Kept outside the screen for this person and organization (see giftBatchStore.js).
  const batch=useMemo(()=>giftBatchFor(batchOwner,()=>createGiftBatch({api,today:()=>today||todayIn(timeZone)})),[api,batchOwner]);
  const settings=useResource(signal=>api.getSettings({signal}),[client],seed?.settings);
  const configured=settings.data?.configured===true;
  const reference=useResource(async signal=>configured?{campaigns:await api.listAllCampaigns(null,{signal}),designations:await api.listAllDesignations(null,{signal})}:NO_REFERENCE,[client,configured],seed?.reference);
  const [tab,setTab]=useState(initialTab||(quickbooksReturn()?'accounting':'overview'));
  const {terms}=useWording();
  const tabWords={gifts:terms.gift.plural,import:`Import ${lower(terms.gift.plural)}`};
  const canImport=access.canAdmin&&!synthetic&&!client.synthetic;
  const canRecognize=access.canWrite&&!synthetic&&!client.synthetic;
  const canAccount=access.isAdminRole&&access.canExport&&!synthetic&&!client.synthetic;
  const tabs=TABS.filter(([key])=>key==='accounting'?canAccount:key==='retention'?!synthetic&&!client.synthetic:key==='recognition'?canRecognize:key==='import'?canImport:key!=='settings'||access.isAdminRole);
  const active=tabs.some(([key])=>key===tab)?tab:'overview';
  const header=<header className="fr-header prod-page-head"><div><span className="prod-eyebrow">Giving</span><h1 id="fr-title">Fundraising</h1></div>{access.readOnly?<span className="prod-readonly">Read-only</span>:null}</header>;
  const sample=synthetic?<p className="prod-notice" role="status">Sample fundraising data is read-only in this evaluation.</p>:null;
  const banner=access.suspended?<div className="prod-readonly-banner" role="status"><strong>Fundraising is suspended: read and export only.</strong>{' '}
    Existing records stay visible; nothing can be added or changed until it is restored.</div>:null;

  if(settings.status==='loading'&&settings.data===null)return <section className="fr-workspace" aria-labelledby="fr-title">{header}{loadingState('Opening fundraising…')}</section>;
  if(settings.status==='error'&&settings.data===null)return <section className="fr-workspace" aria-labelledby="fr-title">{header}{errorState(settings.error,{onRetry:settings.reload})}</section>;
  if(!configured)return <section className="fr-workspace" aria-labelledby="fr-title">{header}{banner}
    {access.canAdmin?<FundraisingSettings client={client} settings={settings.data} firstRun canWrite onSaved={next=>next&&settings.setData(next)} onReload={settings.reload}/>
      :<section className="prod-empty fr-state"><h2>Fundraising is not set up yet</h2><p>An owner or admin must finish fundraising setup before {lower(terms.gift.plural)} can be recorded.</p></section>}</section>;

  const shared={client,access:{...access,canRecognize,timeZone},currency:settings.data.baseCurrency,locale,today,timeZone,seed,reference:reference.data||NO_REFERENCE,donors};
  const move=(key,event)=>{
    const index=tabs.findIndex(([name])=>name===active),next=event.key==='ArrowRight'?(index+1)%tabs.length:event.key==='ArrowLeft'?(index-1+tabs.length)%tabs.length:event.key==='Home'?0:event.key==='End'?tabs.length-1:null;
    if(next===null)return;
    event.preventDefault();setTab(tabs[next][0]);
    if(typeof document!=='undefined')setTimeout(()=>document.getElementById(`fr-tab-${tabs[next][0]}`)?.focus(),0);
  };
  return <section className="fr-workspace" aria-labelledby="fr-title">
    {header}{banner}{sample}
    {reference.status==='error'?inlineError(reference.error,{onReload:reference.reload}):null}
    <div role="tablist" aria-label="Fundraising sections" className="fr-tabs">
      {tabs.map(([key,label])=><button key={key} type="button" role="tab" id={`fr-tab-${key}`} aria-selected={active===key} aria-controls={`fr-panel-${key}`} tabIndex={active===key?0:-1}
        className={active===key?'is-active':''} onClick={()=>setTab(key)} onKeyDown={event=>move(key,event)}>{tabWords[key]||label}</button>)}
    </div>
    <div role="tabpanel" id={`fr-panel-${active}`} aria-labelledby={`fr-tab-${active}`} tabIndex={0} className="fr-panel">
      {active==='overview'?<><FundraisingOverview {...shared}/>{access.isAdminRole&&access.canExport&&!synthetic&&!client.synthetic?<FundraisingReconciliation client={client} locale={locale} today={today}/>:null}</>
        :active==='retention'?<FundraisingRetention {...shared}/>
        :active==='accounting'?<FundraisingAccountingExport {...shared}/>
        :active==='gifts'?<FundraisingGifts {...shared} batch={batch} settings={settings.data} onReloadAll={()=>{settings.reload();reference.reload();}}/>
        :active==='pledges'?<FundraisingPledges {...shared} onReload={reference.reload}/>
        :active==='campaigns'?<FundraisingCampaigns {...shared} onChanged={reference.reload}/>
        :active==='designations'?<FundraisingDesignations {...shared} onChanged={reference.reload}/>
        :active==='recognition'?<RecognitionDirectory client={client} access={shared.access}
          renderGift={(giftId,onClose)=><GiftDetail {...shared} key={giftId} giftId={giftId} seed={null} fromRecognition onClose={onClose}/>}/>
        :active==='import'?<FundraisingImport {...shared} key={shared.currency} referenceStatus={reference.status} reloadReference={reference.reload}/>
        :active==='receipts'?<FundraisingReceipts {...shared}/>
        :active==='statements'?<FundraisingStatements {...shared} synthetic={synthetic} seed={seed?.statements?{statements:seed.statements}:null}/>
        :<><FundraisingSettings client={client} settings={settings.data} canWrite={access.canAdmin} canApprovePolicy={access.canWrite&&access.role==='owner'}
          seed={seed} onSaved={next=>next&&settings.setData(next)} onReload={settings.reload}/>
          {!synthetic&&!client.synthetic?<DonorPortalSettings client={client} canWrite={access.canAdmin}/>:null}</>}
    </div>
  </section>;
}
