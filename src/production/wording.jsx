import React,{createContext,useCallback,useContext,useEffect,useMemo,useState} from 'react';
import {DEFAULT_ORGANIZATION_TYPE,resolveTerms} from '../../shared/organizationWording.js';

// The workspace's words, locale and default currency. Screens read them with useWording(); they change presentation only.
// Locale and currency stay undefined until the settings are read, so nothing assumes a country.
const wordingFor=(settings,apply)=>({organizationType:settings?.organizationType??DEFAULT_ORGANIZATION_TYPE,
  terms:resolveTerms(settings?.organizationType,settings?.wording),locale:settings?.locale,defaultCurrency:settings?.defaultCurrency,apply});
const WordingContext=createContext(wordingFor(null,()=>{}));
export const useWording=()=>useContext(WordingContext);

export function WordingProvider({client,initialSettings=null,children}){
  const [saved,setSaved]=useState(initialSettings);
  // A slow first read must not replace a newer save.
  const apply=useCallback(next=>setSaved(current=>current&&current.version>next.version?current:next),[]);
  useEffect(()=>{
    const controller=new AbortController();
    (async()=>{
      try{
        const result=await client.request('/crm/settings',{signal:controller.signal});
        if(!controller.signal.aborted&&result?.settings)apply(result.settings);
      }catch{/* Preset words stay in place when settings cannot be read. */}
    })();
    return()=>controller.abort();
  },[client,apply]);
  const value=useMemo(()=>wordingFor(saved,apply),[saved,apply]);
  return <WordingContext.Provider value={value}>{children}</WordingContext.Provider>;
}
