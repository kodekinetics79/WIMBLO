import React,{createContext,useCallback,useContext,useEffect,useMemo,useState} from 'react';
import {DEFAULT_ORGANIZATION_TYPE,resolveTerms} from '../../shared/organizationWording.js';

// The workspace's words, locale and default currency. Screens read them with useWording(); they change presentation only.
// Locale and currency stay undefined until the settings are read, so nothing assumes a country.
const wordingFor=(settings,apply,settingsFailed=false,reloadSettings=()=>{})=>({settingsFailed,reloadSettings,organizationType:settings?.organizationType??DEFAULT_ORGANIZATION_TYPE,
  terms:resolveTerms(settings?.organizationType,settings?.wording),brandingName:settings?.brandingName,locale:settings?.locale,defaultCurrency:settings?.defaultCurrency,apply});
const WordingContext=createContext(wordingFor(null,()=>{}));
export const useWording=()=>useContext(WordingContext);

export function WordingProvider({client,initialSettings=null,children}){
  const [saved,setSaved]=useState(initialSettings);
  const [failed,setFailed]=useState(false),[attempt,setAttempt]=useState(0);
  const reloadSettings=useCallback(()=>{setFailed(false);setAttempt(n=>n+1);},[]);
  // A slow first read must not replace a newer save.
  const apply=useCallback(next=>setSaved(current=>current&&current.version>next.version?current:next),[]);
  useEffect(()=>{
    const controller=new AbortController();
    (async()=>{
      try{
        const result=await client.request('/crm/settings',{signal:controller.signal});
        if(controller.signal.aborted)return;
        if(result?.settings)apply(result.settings);else setFailed(true);
      }catch{
        // Preset words stay in place; screens that need a setting offer to read again.
        if(!controller.signal.aborted)setFailed(true);
      }
    })();
    return()=>controller.abort();
  },[client,apply,attempt]);
  const value=useMemo(()=>wordingFor(saved,apply,failed&&!saved,reloadSettings),[saved,apply,failed,reloadSettings]);
  return <WordingContext.Provider value={value}>{children}</WordingContext.Provider>;
}
