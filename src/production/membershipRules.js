const STAFF=new Set(['owner','admin','staff']);
const FROZEN=new Set(['suspended','retiring']);
const allows=(pack,action)=>Array.isArray(pack?.capabilities)?pack.capabilities.includes(action):pack?.capabilities?.[action]===true;
const day=value=>Date.parse(`${value}T00:00:00Z`);

export function membershipAccess(modules,role){
 const list=Array.isArray(modules)?modules:[],pack=list.find(item=>item.code==='membership'),core=list.find(item=>item.code==='core'),state=pack?.state??null;
 const visible=allows(pack,'read')&&allows(core,'read')&&state!=='disabled',frozen=visible&&FROZEN.has(state);
 const writable=visible&&!frozen&&allows(pack,'write')&&allows(core,'write')&&STAFF.has(role);
 return {visible,writable,readOnly:visible&&!writable,admin:writable&&role==='owner'||writable&&role==='admin',state,role};
}

export function membershipStatus(term,asOf,override=null){
 if(override)return override;
 const today=day(asOf),start=day(term.startsOn),end=day(term.endsOn),grace=Math.max(0,Number(term.graceDays??0));
 if(today<start)return 'scheduled';
 if(today<=end)return 'current';
 if(today<=end+grace*86400000)return 'grace';
 return 'lapsed';
}

export function membershipTermWindow({startsOn,endsOn}){
 const valid=typeof startsOn==='string'&&typeof endsOn==='string'&&startsOn<=endsOn;
 return {valid,reason:valid?null:'end_before_start'};
}

export function renewalDecision({offerStatus,paymentStatus,acceptedBy}){
 if(offerStatus!=='accepted'||!acceptedBy)return {renew:false,reason:'acceptance_required'};
 if(paymentStatus!=='settled')return {renew:false,reason:'settlement_required'};
 return {renew:true,reason:null};
}
