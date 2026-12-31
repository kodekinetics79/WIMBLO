import test from 'node:test';
import assert from 'node:assert/strict';
import {fiscalWindow,monthlySeries,paceChange,campaignProgress,pipelineStages,niceCeiling,loadGiving,loadCampaigns,running,loadFunds} from '../src/production/performanceData.js';
import {createFundraisingApi} from '../src/production/fundraisingApi.js';
import {createSyntheticEvaluationClient} from '../src/production/syntheticEvaluationClient.js';

test('the fiscal window runs from the start month and compares the same days a year earlier', () => {
  const window=fiscalWindow('2026-12-26',7);
  assert.equal(window.from,'2026-07-01');
  assert.equal(window.to,'2026-12-26');
  assert.equal(window.priorFrom,'2025-07-01');
  assert.equal(window.priorTo,'2025-12-26');
  assert.equal(window.label,'2026–2027');
  assert.equal(window.priorLabel,'2025–2026');
  assert.equal(window.months.length,12);
  assert.deepEqual(window.months[0],{key:'2026-07',priorKey:'2025-07',label:'Jul'});
  assert.deepEqual(window.months.at(-1),{key:'2027-06',priorKey:'2026-06',label:'Jun'});
});

test('a date before the start month belongs to the fiscal year that began the calendar year before', () => {
  const window=fiscalWindow('2026-03-31',7);
  assert.equal(window.from,'2025-07-01');
  assert.equal(window.priorFrom,'2024-07-01');
  assert.equal(window.label,'2025–2026');
});

test('a calendar-year organization labels one year, and 29 February compares with 28 February', () => {
  const window=fiscalWindow('2028-02-29',1);
  assert.equal(window.from,'2028-01-01');
  assert.equal(window.label,'2028');
  assert.equal(window.priorTo,'2027-02-28');
});

test('monthly series pairs both years, zeroes quiet months and leaves future months blank', () => {
  const window=fiscalWindow('2026-09-15',7);
  const series=monthlySeries(window,[{key:'2025-07',cashCents:100},{key:'2026-07',cashCents:500},{key:'2026-09',cashCents:200},{key:'2025-11',cashCents:900}]);
  assert.deepEqual(series.slice(0,3).map(({label,current,prior})=>[label,current,prior]),[['Jul',500,100],['Aug',0,0],['Sep',200,0]]);
  assert.equal(series[4].current,null);
  assert.equal(series[4].prior,900);
});

test('pace change is a whole percentage, and unknown when last year had nothing by this date', () => {
  assert.equal(paceChange(150,100),50);
  assert.equal(paceChange(50,100),-50);
  assert.equal(paceChange(100,0),null);
});

test('campaign progress keeps open goals in the reporting currency, closest to the goal first', () => {
  const campaign=(id,extra)=>({campaignId:id,name:id,goalCents:1000,currency:'USD',status:'active',...extra});
  const progress=campaignProgress([
    campaign('far'),campaign('near'),campaign('met'),campaign('none'),
    campaign('no-goal',{goalCents:null}),campaign('euro',{currency:'EUR'}),campaign('closed',{status:'closed'})
  ],[{key:'far',cashCents:100},{key:'near',cashCents:900},{key:'met',cashCents:1500,noncashCents:5}],'USD');
  assert.deepEqual(progress.map(({id,raisedCents,remainingCents,percent,met})=>[id,raisedCents,remainingCents,percent,met]),[
    ['near',900,100,90,false],['far',100,900,10,false],['none',0,1000,0,false],['met',1500,0,150,true]
  ]);
});

test('a percentage never rounds up to 100 before the goal is met', () => {
  const [row]=campaignProgress([{campaignId:'a',name:'A',goalCents:100000,currency:'USD',status:'active'}],[{key:'a',cashCents:99999}],'USD');
  assert.equal(row.percent,99);
  assert.equal(row.met,false);
});

test('pipeline stages are listed per currency in pipeline order, without mixing currencies', () => {
  const stage=(count,requestedCents)=>({count,requestedCents});
  const groups=pipelineStages([{currency:'USD',stages:{submitted:stage(2,700),prospect:stage(1,300),declined:stage(1,50)}},{currency:'EUR',stages:{}}]);
  assert.equal(groups.length,1);
  assert.equal(groups[0].currency,'USD');
  assert.deepEqual(groups[0].stages.map(({stage,count,requestedCents})=>[stage,count,requestedCents]),
    [['prospect',1,300],['preparing',0,0],['submitted',2,700],['awarded',0,0]]);
});

test('the axis ceiling is the next clean number above the tallest bar', () => {
  assert.equal(niceCeiling(250000),500000);
  assert.equal(niceCeiling(180000),200000);
  assert.equal(niceCeiling(100),100);
  assert.equal(niceCeiling(0),0);
});

test('giving loads from the offline demo: monthly cash for both years and the same-date comparison', async () => {
  const api=createFundraisingApi(createSyntheticEvaluationClient());
  const giving=await loadGiving(api,'2026-12-26');
  assert.equal(giving.currency,'USD');
  assert.equal(giving.window.label,'2026–2027');
  const byLabel=Object.fromEntries(giving.series.map(row=>[row.label,row]));
  assert.equal(byLabel.Aug.current,250000);
  assert.equal(byLabel.Dec.prior,100000);
  assert.equal(byLabel.Jan.current,null);
  assert.equal(giving.hasGifts,true);
  assert.equal(typeof giving.change,'number');
});

test('campaign goals load from the offline demo with raised cash against the goal', async () => {
  const api=createFundraisingApi(createSyntheticEvaluationClient());
  const {currency,campaigns}=await loadCampaigns(api);
  assert.equal(currency,'USD');
  assert.equal(campaigns[0].name,'Annual Fund (Synthetic)');
  assert.equal(campaigns[0].goalCents,5000000);
  assert.ok(campaigns[0].raisedCents>0);
  assert.equal(campaigns[0].remainingCents,5000000-campaigns[0].raisedCents);
});

test('a running total adds each month to the ones before and stops where the year has not reached', () => {
  assert.deepEqual(running([{key:'a',current:100,prior:50},{key:'b',current:200,prior:0},{key:'c',current:null,prior:25}]),
    [{key:'a',current:100,prior:50},{key:'b',current:300,prior:50},{key:'c',current:null,prior:75}]);
});

test('gifts by fund cover this fiscal year, largest first, with the small funds added together', async () => {
  const asked=[];
  const api={getSettings:async()=>({configured:true,fiscalYearStartMonth:7,currency:'USD'}),
    givingSummary:async query=>{asked.push(query);return {currency:'USD',rows:[1,2,3,4,5,6,7].map(n=>({key:'f'+n,label:'Fund '+n,cashCents:n*100})).concat({key:'z',label:'Empty',cashCents:0})};}};
  const result=await loadFunds(api,'2026-09-15',{});
  assert.deepEqual(asked,[{groupBy:'designation',from:'2026-07-01',to:'2026-09-15'}]);
  assert.deepEqual(result.funds.map(row=>[row.name,row.cashCents]),[['Fund 7',700],['Fund 6',600],['Fund 5',500],['Fund 4',400],['Fund 3',300],['2 other funds',300]]);
  assert.equal(result.currency,'USD');
  assert.deepEqual((await loadFunds({getSettings:async()=>({configured:false})},'2026-09-15',{})).funds,[]);
});
