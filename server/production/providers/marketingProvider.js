import {randomUUID} from 'node:crypto';

const MODES=new Set(['Disabled','TEST_ONLY','Configured']);
const frozen=value=>Object.freeze({...value});

export function createMarketingProvider({mode='Disabled',provider='none',transport=null}={}){
 if(!MODES.has(mode))throw new TypeError('Marketing provider mode is invalid.');
 if(mode==='Configured'&&typeof transport!=='function')throw new TypeError('A configured Marketing provider requires a transport.');
 if(mode==='TEST_ONLY'&&transport!==null&&typeof transport!=='function')throw new TypeError('A TEST_ONLY Marketing transport must be a function.');
 const configured=mode!=='Disabled';
 return Object.freeze({
  status:()=>frozen({
   configured,
   mode,
   provider:configured?provider:'none',
   canExecute:configured,
   externalEffect:mode==='Configured'?'PROVIDER_HANDOFF':'NONE',
   deliveryClaimed:false,
   reason:mode==='Disabled'
    ?'Marketing provider is not configured; no message can be sent.'
    :mode==='TEST_ONLY'
     ?'TEST_ONLY records a local handoff only; it does not send or claim delivery.'
     :'The configured provider may accept a reviewed handoff; delivery requires signed provider evidence.'
  }),
  async handoff({executionId,campaignId,recipients=[],idempotencyKey,configurationAuthorized=false}={}){
   if(!configured)return {performed:false,status:'provider_disabled',externalEffect:'NONE',deliveryClaimed:false,reason:'Marketing provider is not configured; no provider call was made.'};
   if(configurationAuthorized!==true)return {performed:false,status:'provider_unavailable',externalEffect:'NONE',deliveryClaimed:false,reason:'The provider is configured but this execution is not explicitly authorized.'};
   if(mode==='TEST_ONLY'){
    const handoffId=`test-only-${randomUUID()}`;
    if(typeof transport==='function')await transport({handoffId,executionId,campaignId,recipients,idempotencyKey});
    return {performed:true,status:'test_handoff_recorded',providerReference:handoffId,externalEffect:'NONE',deliveryClaimed:false,reason:'TEST_ONLY recorded a local handoff; no transmission or delivery is claimed.'};
   }
   if(typeof transport!=='function')throw new TypeError('Configured provider transport is unavailable.');
   const result=await transport({executionId,campaignId,recipients,idempotencyKey});
   return {performed:true,status:'handoff_accepted',providerReference:result?.providerReference??null,externalEffect:'PROVIDER_HANDOFF',deliveryClaimed:false,reason:'Provider accepted a handoff; delivery still requires provider evidence.'};
  }
 });
}

export function marketingProviderFromEnv(env=process.env){
 const mode=env.MARKETING_PROVIDER_MODE??'Disabled';
 if(mode==='Disabled')return createMarketingProvider();
 if(mode==='TEST_ONLY'&&env.NODE_ENV!=='production')return createMarketingProvider({mode:'TEST_ONLY',provider:'test'});
 return createMarketingProvider();
}
