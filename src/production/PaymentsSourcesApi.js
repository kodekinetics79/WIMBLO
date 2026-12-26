import {salesScale} from '../../shared/salesMoney.js';
import {stillHeld} from './PaymentsSettlementApi.js';

const id=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
const version=n=>Number.isSafeInteger(n)&&n>=1&&n<=2147483647;
const known=kind=>kind==='dues'||kind==='gift';
const equal=(a,b)=>['kind','sourceId','termVersion','sourceVersion'].every(k=>a?.[k]===b?.[k]);
function check(ok){if(!ok)throw new Error('Unable to verify the simulated comparison.');}
function available(row){
 return row.status==='posted'&&id(row.postingId)&&id(row.settlementId)&&
  [0,2,3].includes(row.currencyScale)&&salesScale(row.currency)===row.currencyScale&&Number.isSafeInteger(row.grossMinor)&&row.grossMinor>0;
}
function reference({kind,sourceId,termVersion,sourceVersion}){
 check(known(kind)&&id(sourceId)&&version(sourceVersion));
 check(kind==='gift'?termVersion===null:version(termVersion));
 return {kind,sourceId,termVersion,sourceVersion};
}
const day=value=>/^\d{4}-\d{2}-\d{2}$/.test(value)&&new Date(value).toISOString().slice(0,10)===value;
// A record can be compared when it is for exactly what is still held, with no open dispute.
const comparable=(row,after)=>!after?.disputedMinor&&stillHeld(row,after)>0;
function candidate(row,item,kind,after){
 const {amountMinor,currency,currencyScale,label}=item;
 check(comparable(row,after)&&item.kind===kind&&amountMinor===stillHeld(row,after)&&currency===row.currency&&currencyScale===row.currencyScale);
 check(typeof label==='string');
 if(kind==='gift'){
  check(currencyScale===2&&label.startsWith('Gift · ')&&day(label.slice('Gift · '.length)));
 }else{
  const parts=label.slice('Membership dues · '.length).split(' to ');
  check(label.startsWith('Membership dues · ')&&parts.length===2&&parts.every(day)&&parts[0]<=parts[1]);
 }
 return {...reference(item),label,amountMinor,currency,currencyScale};
}
export function sourceApi(client,row,sources,after){
 const base='/payments/settlements/'+row.settlementId;
 return {
  async get(signal){
   check(available(row));
   const {settlementId,eligible,link,version:v}=await client.request(base+'/source',{signal});
   check(row.settlementId===settlementId&&typeof eligible==='boolean'&&(v===0||version(v)));
   if(link===null){check(v%2===0);return {settlementId,eligible,link,version:v};}
   check(v%2===1&&link.version===v&&typeof link.current==='boolean');
   const ref=reference(link);
   check(ref.kind!=='gift'||row.currencyScale===2);
   return {settlementId,eligible,version:v,link:{...ref,version:v,current:link.current}};
  },
  async candidates(kind,page,signal){
   check(available(row)&&comparable(row,after)&&known(kind)&&sources[kind]===true&&version(page)&&page<=9999999);
   check(kind!=='gift'||row.currencyScale===2);
   const data=await client.request(base+'/candidates?kind='+kind+'&page='+page,{signal});
   const {candidates,hasMore}=data;
   check(data.page===page&&typeof hasMore==='boolean'&&Array.isArray(candidates)&&candidates.length<=25&&(!hasMore||candidates.length===25));
   const rows=candidates.map(item=>candidate(row,item,kind,after));
   check(new Set(rows.map(item=>item.sourceId+'/'+item.termVersion)).size===rows.length);
   return {page,hasMore,candidates:rows};
  },
  async save({settlementId,body},signal){
   // A removal never needs the source module.
   check(available(row)&&row.settlementId===settlementId&&known(body.kind)&&(body.linked===false||sources[body.kind]===true));
   const result=await client.request(base+'/source',{method:'POST',body,signal});
   check(result.requestId===body.requestId&&result.settlementId===settlementId&&result.version===body.expectedVersion+1&&
    result.linked===body.linked&&typeof result.replayed==='boolean');
   return result;
  }
 };
}
export function sourceCommand(row,sources,state,item,linked,after){
 const ref=reference(item);
 check(available(row)&&(!linked||sources[ref.kind]===true)&&state.settlementId===row.settlementId);
 if(linked){
  check(state.eligible&&state.link===null&&state.version%2===0);
  candidate(row,item,item.kind,after);
 }else check(state.link&&equal(ref,state.link)&&state.version===state.link.version&&state.version%2===1);
 return {settlementId:row.settlementId,body:{requestId:crypto.randomUUID(),expectedVersion:state.version,...ref,linked}};
}
export function verifySourceResult(state,command,result){
 check(state.settlementId===result.settlementId&&state.version>=result.version);
 if(state.version>result.version)return 'Comparison saved. A newer change is shown.';
 check(result.linked?equal(state.link,command.body):state.link===null);
 return result.linked?'Comparison saved.':'Comparison removed.';
}
