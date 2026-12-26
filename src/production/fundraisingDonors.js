import {useEffect,useState} from 'react';
import {resolveTerms} from '../../shared/organizationWording.js';

// Donor names for gift and pledge rows. The routes return partyId only, and the CRM has no batch lookup, so names are
// fetched per distinct id (four at a time, 50 per request burst) into a directory owned by one workspace instance.
// The directory is created per workspace, never module-level, so a name can never leak across a tenant switch.
export function createDonorDirectory(client,seed={}){
  const names=new Map(Object.entries(seed||{})),pending=new Set(),listeners=new Set();
  return {
    nameOf:id=>names.get(id)||null,
    subscribe(listener){listeners.add(listener);return()=>listeners.delete(listener);},
    async lookup(ids,signal){
      const missing=[...new Set(ids)].filter(id=>id&&!names.has(id)&&!pending.has(id)).slice(0,50);
      missing.forEach(id=>pending.add(id));
      let next=0;
      const worker=async()=>{
        while(next<missing.length){
          const id=missing[next++];
          try{names.set(id,(await client.request(`/crm/parties/${id}`,{signal})).party.displayName);}catch{/* the row keeps its generic label; failures are not cached */}
          pending.delete(id);
        }
      };
      await Promise.all(Array.from({length:Math.min(4,missing.length)},worker));
      if(!signal?.aborted)listeners.forEach(listener=>listener());
    }
  };
}

export function useDonorNames(directory,ids,terms=resolveTerms()){
  const [,setVersion]=useState(0),key=[...new Set(ids)].sort().join(',');
  useEffect(()=>{
    const controller=new AbortController(),off=directory.subscribe(()=>setVersion(value=>value+1));
    directory.lookup(ids,controller.signal);
    return()=>{off();controller.abort();};
  },[directory,key]);
  return id=>directory.nameOf(id)||terms.donor.singular;
}
