const STAFF=new Set(['owner','admin','staff']);
const FROZEN=new Set(['suspended','retiring']);
const allows=(pack,action)=>Array.isArray(pack?.capabilities)?pack.capabilities.includes(action):pack?.capabilities?.[action]===true;

export const caseTransitions=Object.freeze({open:Object.freeze(['in_progress','waiting','resolved','closed']),in_progress:Object.freeze(['waiting','resolved','closed']),waiting:Object.freeze(['resolved','closed','open']),resolved:Object.freeze(['closed','open']),closed:Object.freeze(['open'])});
export const serviceTerminal=status=>status==='closed';
export const nextCaseActions=caseOrStatus=>{const status=typeof caseOrStatus==='string'?caseOrStatus:caseOrStatus?.status;return [...(caseTransitions[status]??[])].map(to=>({to}));};

export function serviceAccess(modules,role){
 const list=Array.isArray(modules)?modules:[],pack=list.find(item=>item.code==='service'),core=list.find(item=>item.code==='core'),state=pack?.state??null;
 const visible=allows(pack,'read')&&allows(core,'read')&&state!=='disabled',frozen=visible&&FROZEN.has(state);
 const writable=visible&&!frozen&&allows(pack,'write')&&allows(core,'write')&&STAFF.has(role);
 return {visible,writable,readOnly:visible&&!writable,admin:writable&&role==='owner'||writable&&role==='admin',state,role};
}

function nextBusinessMinute(date,policy){
 const cursor=new Date(date),start=Number(policy.businessStart.slice(0,2))*60+Number(policy.businessStart.slice(3,5)),end=Number(policy.businessEnd.slice(0,2))*60+Number(policy.businessEnd.slice(3,5));
 while(true){
  if(policy.businessDays.includes(cursor.getUTCDay())){
   const minutes=cursor.getUTCHours()*60+cursor.getUTCMinutes();
   if(minutes>=start&&minutes<end)return {cursor,remaining:end-minutes};
  }
  cursor.setUTCMinutes(cursor.getUTCMinutes()+1);cursor.setUTCSeconds(0,0);
  const minutes=cursor.getUTCHours()*60+cursor.getUTCMinutes();
  if(minutes>=end||!policy.businessDays.includes(cursor.getUTCDay())){cursor.setUTCHours(0,0,0,0);cursor.setUTCDate(cursor.getUTCDate()+1);}
 }
}
export function serviceSlaDue({startsAt,policy,kind}){
 let remaining=kind==='resolution'?policy.resolutionMinutes:policy.firstResponseMinutes,cursor=new Date(startsAt),start=Number(policy.businessStart.slice(0,2))*60+Number(policy.businessStart.slice(3,5)),end=Number(policy.businessEnd.slice(0,2))*60+Number(policy.businessEnd.slice(3,5));
 while(remaining>0){
  const current=nextBusinessMinute(cursor,policy);cursor=current.cursor;
  const used=Math.min(remaining,current.remaining);remaining-=used;cursor=new Date(cursor.getTime()+used*60000);
  if(remaining>0){cursor.setUTCHours(0,0,0,0);cursor.setUTCDate(cursor.getUTCDate()+1);}
 }
 return cursor.toISOString();
}
