import {isSalesCurrency,formatSalesAmount} from './salesMoney.js';
const monthPattern=/^\d{4}-(0[1-9]|1[0-2])$/;
const validDate=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&
 Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value;

// Fail closed if a response is incomplete or a page overlaps another page.
// Amounts are integer minor units. Nonstandard scales must be explicitly marked.
function collectForecast(opportunities,month,stages){
 if(!Array.isArray(opportunities)||typeof month!=='string'||(month&&!monthPattern.test(month)))return null;
 const seen=new Set(),months=new Set(),groups=new Map();
 for(const item of opportunities){
  if(typeof item?.opportunityId!=='string'||!item.opportunityId.trim()||seen.has(item.opportunityId))return null;
  seen.add(item.opportunityId);
  if(stages){
   const stage=stages.get(item.stageId);
   if(!stage||item.status!==stage.kind||item.tenantId!==stage.tenantId||item.pipelineId!==stage.pipelineId)return null;
  }
  if(item.status==='won'||item.status==='lost')continue;
  const {currency,amountCents,probability,expectedCloseDate}=item;
  if(item.status!=='open'||!isSalesCurrency(currency,item.currencyScale)||!validDate(expectedCloseDate)||
   !Number.isSafeInteger(amountCents)||amountCents<0||
   !Number.isInteger(probability)||probability<0||probability>100)return null;
  const closeMonth=expectedCloseDate.slice(0,7);
  months.add(closeMonth);
  if(month&&month!==closeMonth)continue;
  const key=stages?item.stageId:null;
  if(!groups.has(key))groups.set(key,new Map());
  const totals=groups.get(key);
  const total=totals.get(currency)??{count:0,gross:0n,numerator:0n};
  total.count++;
  total.gross+=BigInt(amountCents);
  total.numerator+=BigInt(amountCents)*BigInt(probability);
  totals.set(currency,total);
 }
 return {months,groups};
}

function currencyRows(totals){
 if(!totals)return [];
 return Array.from(totals.keys()).sort().map(currency=>{
  const {count,gross,numerator}=totals.get(currency);
  // Retain hundredths of a cent until after summing, then round half up.
  return {currency,count,gross,weighted:(numerator+50n)/100n};
 });
}

export function openForecast(opportunities,month=''){
 const result=collectForecast(opportunities,month);
 if(!result)return null;
 return {months:Array.from(result.months).sort(),rows:currencyRows(result.groups.get(null))};
}

const nonblank=value=>typeof value==='string'&&value.trim().length>0;

export function stageForecast(opportunities,stages,month=''){
 if(!Array.isArray(stages)||!stages.length)return null;
 const byId=new Map(),positions=new Set();
 for(const stage of stages){
  if(!nonblank(stage?.stageId)||byId.has(stage.stageId)||!nonblank(stage.name)||
   !Number.isInteger(stage.position)||stage.position<1||stage.position>100||positions.has(stage.position)||
   !['open','won','lost'].includes(stage.kind)||
   (stage.disabled!==undefined&&stage.disabled!==false)||(stage.enabled!==undefined&&stage.enabled!==true)||
   (stage.status!==undefined&&stage.status!=='active'))return null;
  for(const key of ['tenantId','pipelineId']){
   if(stage[key]!==stages[0][key]||(stage[key]!==undefined&&!nonblank(stage[key])))return null;
  }
  positions.add(stage.position);
  byId.set(stage.stageId,stage);
 }
 const result=collectForecast(opportunities,month,byId);
 if(!result)return null;
 return stages.filter(stage=>result.groups.has(stage.stageId))
  .sort((a,b)=>a.position-b.position)
  .map(({stageId,name})=>({stageId,name,rows:currencyRows(result.groups.get(stageId))}));
}

// Groups the exact decimal text in the given locale without passing it through a floating-point number.
export function formatForecastAmount(units,currency,locale){
 const [whole,fraction]=formatSalesAmount(units,currency).split('.');
 const grouped=BigInt(whole).toLocaleString(locale);
 if(!fraction)return grouped;
 const point=new Intl.NumberFormat(locale).formatToParts(1.5).find(part=>part.type==='decimal').value;
 return grouped+point+new Intl.NumberFormat(locale,{minimumIntegerDigits:fraction.length,useGrouping:false}).format(Number(fraction));
}
