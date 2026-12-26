import React,{useMemo,useRef,useState} from 'react';
import ReceiptPolicySettings from './ReceiptPolicySettings.jsx';
import {specField} from './FundraisingFields.jsx';
import {approvalWarnings,errorState,inlineError,loadingState,useFocusFirstError,useResource} from './FundraisingStates.jsx';
import {createFundraisingApi,describeFundraisingError} from './fundraisingApi.js';
import {validateFields} from './fundraisingForms.js';
import {MONTHS} from './fundraisingLabels.js';
import {hasNoTwoDecimals,isTwoDecimalCurrency,TWO_DECIMAL_CURRENCY} from '../../shared/fundraisingCurrency.js';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';

const knownCurrency=code=>{
  try{return typeof Intl.supportedValuesOf!=='function'||Intl.supportedValuesOf('currency').includes(code);}catch{return true;}
};
const monthOptions=MONTHS.map(month=>({value:String(month.value),label:month.label}));
const PROFILE_FIELDS=[
  {name:'organizationName',label:'Organization name',type:'text',required:true,maxLength:250},
  {name:'address',label:'Address',type:'textarea',required:true,maxLength:2000},
  {name:'taxIdentifier',label:'Tax identifier',type:'text',required:true,maxLength:100},
  {name:'signatureLabel',label:'Signature label',type:'text',required:true,maxLength:250,help:'The title printed under the signature line, for example Treasurer.'},
  {name:'customFooter',label:'Receipt footer',type:'textarea',maxLength:4000}
];

// First-run setup (currency and fiscal year start) and, afterwards, settings plus the receipt profile. Owner/admin only;
// when the pack is suspended the current values are shown without any save control.
export default function FundraisingSettings({client,settings,firstRun=false,canWrite=false,canApprovePolicy=false,onSaved,onReload,seed=null}){
  const api=useMemo(()=>createFundraisingApi(client),[client]);
  const [values,setValues]=useState(()=>({baseCurrency:settings?.baseCurrency||'',fiscalYearStartMonth:String(settings?.fiscalYearStartMonth??7),acknowledgementTaskEnabled:Boolean(settings?.acknowledgementTaskEnabled)}));
  const [errors,setErrors]=useState({}),[failure,setFailure]=useState(null),[busy,setBusy]=useState(false),[saved,setSaved]=useState(''),[tick,setTick]=useState(0),formRef=useRef(null),busyRef=useRef(false);
  const profile=useResource(signal=>firstRun?Promise.resolve(null):api.getReceiptProfile({signal}),[client,firstRun],seed&&'profile' in seed?seed.profile:undefined);
  const [profileEdits,setProfileEdits]=useState({}),[profileWarnings,setProfileWarnings]=useState([]);
  const [profileErrors,setProfileErrors]=useState({}),[profileFailure,setProfileFailure]=useState(null),[profileSaved,setProfileSaved]=useState(''),[profileTick,setProfileTick]=useState(0),profileRef=useRef(null);
  useFocusFirstError(formRef,tick);useFocusFirstError(profileRef,profileTick);
  const {terms}=useWording(),giftWord=lower(terms.gift.singular),giftsWord=lower(terms.gift.plural);
  const current=profile.data,seeded={...Object.fromEntries(PROFILE_FIELDS.map(spec=>[spec.name,current?.[spec.name]??''])),approved:false,...profileEdits};

  const settingsFields=[
    {name:'baseCurrency',label:'Organization currency',type:'text',required:true,maxLength:3,readOnly:!firstRun,
      help:firstRun?`Three-letter code such as USD. Every ${giftWord} is recorded in this currency.`:'Fixed once fundraising is set up.',
      validate:value=>!/^[A-Za-z]{3}$/.test(value)?'Use a three-letter currency code.':!knownCurrency(value.toUpperCase())?'That is not a known currency code.':firstRun&&!isTwoDecimalCurrency(value.toUpperCase())?TWO_DECIMAL_CURRENCY:null},
    {name:'fiscalYearStartMonth',label:'Fiscal year starts in',type:'select',required:true,options:monthOptions,help:'Drives fiscal-year totals. July is the default.'},
    {name:'acknowledgementTaskEnabled',label:`Create a follow-up task for each new ${giftWord}`,type:'checkbox'}
  ];
  const onValue=(name,value)=>setValues(currentValues=>({...currentValues,[name]:name==='baseCurrency'?value.toUpperCase():value}));
  async function save(event){
    event?.preventDefault?.();
    if(busyRef.current||!canWrite)return;
    const result=validateFields(settingsFields,values);
    setErrors(result.errors);setFailure(null);setSaved('');
    if(!result.ok){setTick(count=>count+1);return;}
    busyRef.current=true;setBusy(true);
    try{
      const next=await api.saveSettings({baseCurrency:result.values.baseCurrency.toUpperCase(),
        fiscalYearStartMonth:Number(result.values.fiscalYearStartMonth),
        acknowledgementTaskEnabled:result.values.acknowledgementTaskEnabled,
        expectedVersion:settings?.version??0});
      setSaved(firstRun?'Fundraising is set up.':'Settings saved.');onSaved?.(next);
    }catch(error){setFailure(describeFundraisingError(error));setTick(count=>count+1);}
    finally{busyRef.current=false;setBusy(false);}
  }
  const profileFields=[...PROFILE_FIELDS,{name:'approved',label:'I have reviewed this receipt text and approve it for use on receipts',type:'checkbox',mustBeTrue:'Approve the profile to save it.'}];
  async function approve(event){
    event?.preventDefault?.();
    if(!canWrite)return;
    const result=validateFields(profileFields,seeded);
    setProfileErrors(result.errors);setProfileFailure(null);setProfileSaved('');setProfileWarnings([]);
    if(!result.ok){setProfileTick(count=>count+1);return;}
    try{
      const {approved,...rest}=result.values;
      const next=await api.approveReceiptProfile({...rest,approved:true,expectedProfileVersion:current?.profileVersion??0});
      profile.setData(next);setProfileEdits({});setProfileWarnings(next.warnings||[]);setProfileSaved(`Receipt profile version ${next.profileVersion} approved.`);
    }catch(error){setProfileFailure(describeFundraisingError(error));setProfileTick(count=>count+1);}
  }
  const reload=()=>{setFailure(null);onReload?.();};

  return <section className="fr-settings" aria-labelledby="fr-settings-title">
    <h2 id="fr-settings-title">{firstRun?'Set up fundraising':'Fundraising settings'}</h2>
    {!firstRun&&hasNoTwoDecimals(settings?.baseCurrency)?<p className="fr-note">Amounts in {settings.baseCurrency} are kept and shown to two decimal places.</p>:null}
    {firstRun?<p>Choose the currency {giftsWord} are recorded in and the month your fiscal year starts. This is done once, by an owner or admin.</p>:null}
    <form ref={formRef} className="fr-form" aria-label={firstRun?'Fundraising setup':'Fundraising settings'} noValidate onSubmit={save}>
      {inlineError(failure,{onReload:reload})}
      {settingsFields.map(spec=>specField(spec,{prefix:'fr-settings',value:values[spec.name],error:errors[spec.name],onValue,client}))}
      {canWrite?<div className="fr-actions"><button type="submit" disabled={busy}>{busy?'Saving…':firstRun?'Save setup':'Save settings'}</button></div>:<p className="fr-help">Read-only while fundraising is suspended.</p>}
      {saved?<p role="status">{saved}</p>:null}
    </form>
    {firstRun?null:<>
      <h2 id="fr-profile-title">Receipt profile</h2>
      <p>Receipts are printed from an approved profile. Approving a changed profile creates a new version; issued receipts keep the version they were prepared with.</p>
      {profile.status==='loading'&&profile.data===null?loadingState('Opening the receipt profile…')
        :profile.status==='error'&&profile.data===null?errorState(profile.error,{onRetry:profile.reload})
        :<form ref={profileRef} className="fr-form" aria-labelledby="fr-profile-title" noValidate onSubmit={approve}>
          {current?<p className="fr-help">Current approved version: {current.profileVersion}.</p>:<p className="fr-help">No receipt profile has been approved yet, so receipts cannot be prepared.</p>}
          {inlineError(profileFailure,{onReload:()=>{setProfileFailure(null);profile.reload();}})}
          {profileFields.map(spec=>specField(spec,{prefix:'fr-profile',value:seeded[spec.name],error:profileErrors[spec.name],client,
            onValue:(name,value)=>setProfileEdits(edits=>({...edits,[name]:value}))}))}
          {canWrite?<div className="fr-actions"><button type="submit">Approve receipt profile</button></div>:null}
          {profileSaved?<p role="status">{profileSaved}</p>:null}
          {approvalWarnings(profileWarnings)}
        </form>}
      <ReceiptPolicySettings client={client} canApprove={canApprovePolicy} seed={seed?.receiptPolicy}/>
    </>}
  </section>;
}
