// Turns the existing summary endpoints into chart rows. Money stays in integer cents and is never converted between currencies.
const pad=number=>String(number).padStart(2,'0');
const lastDay=(year,month)=>new Date(Date.UTC(year,month,0)).getUTCDate();

export function fiscalWindow(today,startMonth=7,locale='en-US'){
  const [year,month,day]=today.split('-').map(Number),start=month>=startMonth?year:year-1;
  const name=new Intl.DateTimeFormat(locale,{month:'short',timeZone:'UTC'}),label=from=>startMonth===1?String(from):`${from}–${from+1}`;
  const months=Array.from({length:12},(_,index)=>{
    const zero=startMonth-1+index,calendarYear=start+Math.floor(zero/12),calendarMonth=zero%12+1;
    return {key:`${calendarYear}-${pad(calendarMonth)}`,priorKey:`${calendarYear-1}-${pad(calendarMonth)}`,label:name.format(Date.UTC(calendarYear,calendarMonth-1,1))};
  });
  return {from:`${start}-${pad(startMonth)}-01`,to:today,priorFrom:`${start-1}-${pad(startMonth)}-01`,
    priorTo:`${year-1}-${pad(month)}-${pad(Math.min(day,lastDay(year-1,month)))}`,label:label(start),priorLabel:label(start-1),months};
}

export function monthlySeries(window,rows){
  const cash=new Map(rows.map(row=>[row.key,row.cashCents])),through=window.to.slice(0,7);
  return window.months.map(({key,priorKey,label})=>({key,label,current:key>through?null:cash.get(key)??0,prior:cash.get(priorKey)??0}));
}

export const paceChange=(current,prior)=>prior>0?Math.round((current-prior)/prior*100):null;

export function campaignProgress(campaigns,rows,currency){
  const raised=new Map(rows.map(row=>[row.key,row.cashCents]));
  return campaigns.filter(item=>item.status==='active'&&item.goalCents>0&&item.currency===currency).map(item=>{
    const raisedCents=raised.get(item.campaignId)??0;
    return {id:item.campaignId,name:item.name,goalCents:item.goalCents,raisedCents,remainingCents:Math.max(0,item.goalCents-raisedCents),
      percent:Math.floor(raisedCents/item.goalCents*100),met:raisedCents>=item.goalCents};
  }).sort((a,b)=>a.met-b.met||b.percent-a.percent||a.name.localeCompare(b.name));
}

const SHOWN_STAGES=['prospect','preparing','submitted','awarded'];
export const pipelineStages=pipeline=>pipeline.map(({currency,stages})=>({currency,
  stages:SHOWN_STAGES.map(stage=>({stage,count:stages[stage]?.count??0,requestedCents:stages[stage]?.requestedCents??0}))
})).filter(group=>group.stages.some(stage=>stage.count>0));

export function niceCeiling(value){
  if(!(value>0))return 0;
  const power=10**Math.floor(Math.log10(value));
  return [1,2,5,10].find(step=>step*power>=value)*power;
}

export async function loadGiving(api,today,{locale,signal}={}){
  const settings=await api.getSettings({signal});
  if(!settings?.configured)return {configured:false};
  const window=fiscalWindow(today,settings.fiscalYearStartMonth,locale);
  const [monthly,samePoint]=await Promise.all([
    api.givingSummary({groupBy:'month',from:window.priorFrom,to:window.to},{signal}),
    api.givingSummary({groupBy:'month',from:window.priorFrom,to:window.priorTo},{signal})
  ]);
  const series=monthlySeries(window,monthly.rows),toDate=series.reduce((sum,row)=>sum+(row.current??0),0);
  return {configured:true,currency:monthly.currency,window,series,change:paceChange(toDate,samePoint.totals.cashCents),
    hasGifts:series.some(row=>row.current>0||row.prior>0)};
}

export async function loadCampaigns(api,{signal}={}){
  const [campaigns,summary]=await Promise.all([
    api.listAllCampaigns({status:'active'},{signal}),
    api.givingSummary({groupBy:'campaign'},{signal})
  ]);
  return {currency:summary.currency,campaigns:campaignProgress(campaigns,summary.rows,summary.currency)};
}

// Each month added to those before it. A month that has not happened stays empty.
export function running(series){
  let current=0,prior=0;
  return series.map(row=>({...row,prior:prior+=row.prior,current:row.current===null?null:current+=row.current}));
}

const SHOWN_FUNDS=5;
// Cash by fund for the fiscal year so far.
export async function loadFunds(api,today,{signal}={}){
  const settings=await api.getSettings({signal});
  if(!settings.configured)return {funds:[],currency:null};
  const window=fiscalWindow(today,settings.fiscalYearStartMonth);
  const summary=await api.givingSummary({groupBy:'designation',from:window.from,to:window.to},{signal});
  const rows=summary.rows.filter(row=>row.cashCents>0).map(row=>({key:row.key,name:row.label,cashCents:row.cashCents})).sort((a,b)=>b.cashCents-a.cashCents);
  const rest=rows.slice(SHOWN_FUNDS);
  return {currency:summary.currency??settings.currency,funds:rest.length
    ?[...rows.slice(0,SHOWN_FUNDS),{key:'other-funds',name:rest.length===1?rest[0].name:`${rest.length} other funds`,cashCents:rest.reduce((total,row)=>total+row.cashCents,0)}]:rows};
}
