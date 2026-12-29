import {salesScale,parseSalesAmount,formatSalesAmount} from '../../shared/salesMoney.js';
import {NO_PAYMENT_PROVIDER} from '../../shared/providerNotices.js';
import {lower,resolveTerms} from '../../shared/organizationWording.js';

const base='/payments/intents';
const id=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
const version=n=>Number.isSafeInteger(n)&&n>0&&n<=2147483647;
const text=v=>typeof v==='string'&&Boolean(v.trim());
const bool=v=>typeof v==='boolean';
const line=(v,min,max)=>typeof v==='string'&&v.isWellFormed()&&!/[\x00-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/u.test(v)&&
 [...v.trim()].length>=min&&v.trim().length<=max;

export const titles={prepare:'New planned payment',cancel:'Cancel planned payment',simulate:'Record practice payment',
 refund:'Record practice refund',dispute:'Record practice dispute',release:'Record dispute won',loss:'Record dispute lost'};
export const labels={prepared:'Planned',cancelled:'Cancelled',simulated:'Practice payment recorded'};
export const currencies=Intl.supportedValuesOf('currency').filter(code=>salesScale(code)!==null);
export const formatMoney=row=>row.currency+' '+formatSalesAmount(row.amountMinor,row.currency);
const outcomes={prepare:'prepared',cancel:'cancelled',simulate:'simulated',
 refund:'simulated',dispute:'simulated',release:'simulated',loss:'simulated'};
const known=value=>['test','disabled'].includes(value);
const stamp=value=>text(value)&&value.endsWith('Z')&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value;
const sameMoney=(a,b)=>a.amountMinor===b.amountMinor&&a.currency===b.currency&&a.currencyScale===b.currencyScale;
function check(ok,message='Could not check the planned payment details.'){if(!ok)throw new Error(message);}
export function accessFor(access){
 const read=Boolean(access?.admin&&['owner','admin'].includes(access.role));
 return {read,write:Boolean(read&&access.writable)};
}
function record({intentId,partyId,partyName,partyActive,partyVersionCurrent,version:revision,amountMinor,currency,currencyScale,status,createdAt,updatedAt,recordedName,personPartyId}){
 check(recordedName===undefined||text(recordedName)&&id(personPartyId));
 check(id(intentId)&&id(partyId)&&text(partyName)&&bool(partyActive)&&bool(partyVersionCurrent));
 check(Number.isSafeInteger(amountMinor)&&amountMinor>0&&[0,2,3].includes(currencyScale)&&salesScale(currency)===currencyScale);
 check(typeof status==='string'&&Object.hasOwn(labels,status)&&version(revision)&&
  (status==='simulated'?revision>=2:revision===(status==='prepared'?1:2)));
 check(stamp(createdAt)&&stamp(updatedAt)&&createdAt<=updatedAt);
 return {intentId,partyId,partyName,partyActive,partyVersionCurrent,version:revision,amountMinor,currency,currencyScale,status,createdAt,updatedAt,...(recordedName?{recordedName,personPartyId}:{})};
}
function verifyBalances(row,{capturedMinor,refundedMinor,disputedMinor,lostMinor,availableMinor}){
 const totals={capturedMinor,refundedMinor,disputedMinor,lostMinor,availableMinor};
 check(Object.values(totals).every(n=>Number.isSafeInteger(n)&&n>=0));
 check(capturedMinor===(row.status==='simulated'?row.amountMinor:0)&&
  capturedMinor-refundedMinor-disputedMinor-lostMinor===availableMinor);
 return totals;
}
export const eventNames={capture:'Practice payment',refund:'Practice refund',dispute:'Practice dispute',
 release:'Practice dispute won',loss:'Practice dispute lost'};

// Walk verified pages backwards from server totals. A resolved dispute must
// reopen for exactly the amount originally placed on hold.
function verifyEvents(row,balances,{events,hasMore,page},newer){
 const count=row.status==='simulated'?row.version-1:0;
 const remaining=count-newer.length;
 check(newer.length===(page-1)*25&&(!newer.length||remaining>0)&&hasMore===(remaining>25));
 check(Array.isArray(events)&&events.length===Math.min(25,remaining));
 const current=events.map(({eventId,type,at,amountMinor,currency,currencyScale})=>{
  check(id(eventId)&&stamp(at)&&typeof type==='string'&&Object.hasOwn(eventNames,type));
  check(Number.isSafeInteger(amountMinor)&&amountMinor>0&&amountMinor<=row.amountMinor);
  check(currency===row.currency&&currencyScale===row.currencyScale);
  return {eventId,type,at,amountMinor,currency,currencyScale};
 });
 let {capturedMinor,refundedMinor,disputedMinor,lostMinor}=balances;
 const ids=new Set();
 for(const {eventId,type,amountMinor} of [...newer,...current]){
  check(!ids.has(eventId));ids.add(eventId);
  check((type==='capture')===(ids.size===count));
  if(type==='capture')check(amountMinor===capturedMinor&&!refundedMinor&&!disputedMinor&&!lostMinor);
  if(type==='refund')refundedMinor-=amountMinor;
  if(type==='dispute'){check(disputedMinor===amountMinor);disputedMinor=0;}
  if(type==='release'||type==='loss'){
   check(!disputedMinor);disputedMinor=amountMinor;
   if(type==='loss')lostMinor-=amountMinor;
  }
  check(refundedMinor>=0&&lostMinor>=0&&capturedMinor-refundedMinor-disputedMinor-lostMinor>=0);
 }
 return current;
}
function activeParty(p){
 return p?.status==='active'&&['person','organization'].includes(p.partyType)&&!p.importRetiredAt&&!p.person?.isDeceased&&
  id(p.partyId)&&version(p.version)&&text(p.displayName);
}


export function actionsFor(access,provider,row,balances){
 if(!accessFor(access).write||!known(provider))return [];
 if(row.status==='prepared')return provider==='test'&&row.partyActive&&row.partyVersionCurrent?['simulate','cancel']:['cancel'];
 if(row.status!=='simulated'||provider!=='test'||!balances)return [];
 const {availableMinor,disputedMinor}=verifyBalances(row,balances);
 const actions=[];
 if(availableMinor)actions.push('refund');
 if(disputedMinor)actions.push('release','loss');
 else if(availableMinor)actions.push('dispute');
 return actions;
}
function positiveAmount(amount,currency){
 const amountMinor=parseSalesAmount(amount,currency),scale=salesScale(currency);
 check(amountMinor&&amountMinor>0,'Enter a positive '+currency+' amount '+(scale?'with up to '+scale+' decimal places.':'in whole units.'));
 return amountMinor;
}
export function paymentCommand(access,provider,action,row,fields={},balances,terms=resolveTerms()){
 check(accessFor(access).write&&known(provider)&&Object.hasOwn(titles,action),'Check your access to Payments.');
 const requestId=crypto.randomUUID();
 if(action==='prepare'){
  const {party,currency,amount}=fields;
  check(provider==='test',NO_PAYMENT_PROVIDER);
  check(!row&&activeParty(party),`Choose an active CRM ${lower(terms.person.singular)} or ${lower(terms.organization.singular)}.`);
  const currencyScale=salesScale(currency);
  check(currencyScale!==null,'Choose a supported currency.');
  const amountMinor=positiveAmount(amount,currency);
  return {action,partyName:party.displayName,path:base,body:{requestId,partyId:party.partyId,partyVersion:party.version,
   amountMinor,currency,currencyScale}};
 }
 const current=record(row);
 check(actionsFor(access,provider,current,balances).includes(action),'Refresh this planned payment and check its current status.');
 const body={requestId,expectedVersion:current.version};
 if(action==='refund'||action==='dispute'){
  body.amountMinor=positiveAmount(fields.amount,current.currency);
  check(body.amountMinor<=balances.availableMinor,'Enter an amount no greater than '+formatMoney({...current,amountMinor:balances.availableMinor})+'.');
 }
 const command={action,row:current,path:base+'/'+row.intentId+'/'+action,body};
 if(current.status==='simulated')command.balances=verifyBalances(current,balances);
 return command;
}
export function createPaymentsApi(client){
 return {
  async search(query,offset,signal){
   check(line(query,1,100)&&Number.isSafeInteger(offset)&&offset>=0);
   const params=new URLSearchParams({search:query.trim(),limit:'8',offset:String(offset),excludeMerged:'true'});
   const {parties}=await client.request('/crm/parties?'+params,{signal});
   check(Array.isArray(parties)&&parties.length<=8);
   const rows=parties.filter(activeParty).map(({partyId,partyType,status,version,displayName})=>({partyId,partyType,status,version,displayName}));
   check(new Set(rows.map(p=>p.partyId)).size===rows.length);return {rows,next:parties.length===8};
  },
  async list(q,page,signal){
   check(line(q,0,200)&&version(page)&&page<=9999999);
   const result=await client.request(base+'?'+new URLSearchParams({q:q.trim(),page:String(page)}),{signal});
   const {intents,provider,hasMore}=result;
   check(result.page===page&&known(provider)&&bool(hasMore)&&Array.isArray(intents)&&intents.length<=25&&(!hasMore||intents.length===25));
   check(new Set(intents.map(row=>row.intentId)).size===intents.length);
   return {provider,page,hasMore,intents:intents.map(record)};
  },
  async detail(intentId,signal,page=1,history){
   check(id(intentId)&&version(page)&&page<=9999999);
   const response=await client.request(base+'/'+intentId+'?page='+page,{signal});
   const {provider,intent,hasMore}=response;
   const row=record(intent);
   check(known(provider)&&row.intentId===intentId&&response.page===page);
   if(page>1&&history?.version!==row.version)return {changed:true};
   const balances=verifyBalances(row,response.balances);
   const events=verifyEvents(row,balances,response,history?.newer||[]);
   let settlement=null;
   if(response.settlement!==null){
    const {settlementId,version:v,status}=response.settlement;
    check(row.status==='simulated'&&id(settlementId)&&version(v)&&v>=2&&status===(v%2?'posted':'matched'));
    // A dispute can be open on a posted capture, never on one that is only matched.
    check(status==='posted'||!balances.disputedMinor);
    settlement={settlementId,version:v,status};
   }
   return {provider,intent:row,balances,page,hasMore,events,settlement};
  },
  async save({action,path,body,row},signal){
   const result=await client.request(path,{method:'POST',body,signal});
   check(result.requestId===body.requestId&&id(result.intentId)&&(!row||result.intentId===row.intentId));
   check(result.status===outcomes[action]&&result.version===(body.expectedVersion||0)+1&&bool(result.replayed));
   return result;
  }
 };
}
export function verifySaved({intent,events},{command,result}){
 const item=command.row||command.body;
 check(intent.intentId===result.intentId&&intent.version>=result.version&&intent.partyId===item.partyId&&sameMoney(intent,item));
 const offset=intent.version-result.version;
 if(command.balances){
  check(intent.status==='simulated');
  if(offset>=25)return 'The earlier practice step is outside this page. Check older history to confirm it.';
  const event=events[offset],amount=command.body.amountMinor??command.balances.disputedMinor;
  check(event.type===command.action&&event.amountMinor===amount);
 }
 if(offset)return 'Planned payment saved. A newer change is shown.';
 check(intent.status===result.status);
 if(command.balances){
  return {refund:'Practice refund recorded.',dispute:'Practice dispute recorded.',
   release:'Practice dispute win recorded.',loss:'Practice dispute loss recorded.'}[command.action];
 }
 return {prepared:'Planned payment saved.',cancelled:'Planned payment cancelled.',simulated:'Practice payment recorded.'}[result.status];
}
