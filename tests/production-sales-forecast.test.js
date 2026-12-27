import {wordingModules} from './wording-test-support.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import * as forecast from '../shared/salesForecast.js';

const deal=(opportunityId,values={})=>({opportunityId,status:'open',amountCents:1000,probability:25,currency:'USD',expectedCloseDate:'2027-01-01',...values});
const sample=[deal('a'),deal('b',{currency:'CAD',amountCents:313,probability:100,expectedCloseDate:'2026-12-31'}),
 deal('c',{amountCents:99,probability:0}),deal('d',{status:'won'}),deal('e',{status:'lost'})];

test('open forecasts keep currencies distinct and use the calendar close month',()=>{
 const result=forecast.openForecast(sample);
 assert.deepEqual(result.months,['2026-12','2027-01']);
 assert.deepEqual(result.rows,[
  {currency:'CAD',count:1,gross:313n,weighted:313n},
  {currency:'USD',count:2,gross:1099n,weighted:250n}
 ]);
 assert.deepEqual(forecast.openForecast(sample,'2027-01').rows,[result.rows[1]]);
 assert.deepEqual(forecast.openForecast(sample,'2027-02').rows,[]);
});

test('weighted cents are rounded half up once per currency, even above Number.MAX_SAFE_INTEGER',()=>{
 const pennies=Array.from({length:3},(_,i)=>deal(String(i),{amountCents:1,probability:50}));
 assert.equal(forecast.openForecast(pennies).rows[0].weighted,2n);
 assert.equal(forecast.openForecast(pennies.slice(1)).rows[0].weighted,1n);
 const large=pennies.map(row=>({...row,amountCents:Number.MAX_SAFE_INTEGER}));
 const [total]=forecast.openForecast(large).rows;
 assert.equal(total.gross,27021597764222973n);
 assert.equal(total.weighted,13510798882111487n);
 assert.equal(forecast.formatForecastAmount(total.weighted,'USD','en-US'),'135,107,988,821,114.87');
});

test('a missing, duplicate or invalid opportunity suppresses all totals, even outside the selected month',()=>{
 for(const invalid of [{status:'pending'},{amountCents:-1},{amountCents:0.1},{amountCents:Number.MAX_SAFE_INTEGER+1},
  {probability:101},{probability:-1},{probability:null},{probability:30.5},{currency:'usd'},{currency:'ZZZ'},{currency:'KWD'},{currency:'JPY'},{currency:'US'},
  {expectedCloseDate:null},{expectedCloseDate:'2027-02-29'},{opportunityId:''},{opportunityId:'a'}]){
  assert.equal(forecast.openForecast([...sample,deal('bad',invalid)],'2026-12'),null);
 }
 for(const bad of [undefined,null,{},[null]])assert.equal(forecast.openForecast(bad),null);
 assert.equal(forecast.openForecast(sample,'2027-13'),null);
});

function render(opportunities,stages,month,locale='en-US'){
 const module={exports:{}};
 const source=readFileSync(new URL('../src/production/SalesForecast.jsx',import.meta.url),'utf8');
 const code=transformSync(source,{loader:'jsx',format:'cjs'}).code;
 const react=month?{...React,useState:()=>[month,()=>{}]}:React;
 const require=id=>({'react':react,'../../shared/salesForecast.js':forecast,'./SalesForecast.css':{},'../../shared/organizationWording.js':wordingModules['../../shared/organizationWording.js'],'./wording.jsx':{useWording:()=>({...wordingModules['./wording.jsx'].useWording(),locale})}})[id];
 new Function('require','module','exports',code)(require,module,module.exports);
 return renderToStaticMarkup(React.createElement(module.exports.default,{opportunities,stages}));
}

test('the forecast exposes the close-month selector and accessible currency breakdowns',()=>{
 const markup=render(sample);
 assert.match(markup,/aria-label="Open opportunity forecast"/);
 assert.match(markup,/name="forecastMonth"/);
 assert.match(markup,/value="2027-01"/);
 assert.match(markup,/data-forecast-currency="CAD"/);
 assert.match(markup,/data-forecast-currency="USD"/);
 assert.match(markup,/USD 10\.99/);
 assert.match(markup,/USD 2\.50/);
 assert.match(markup,/CAD 3\.13/);
 assert.match(markup,/role="status"/);
});

test('the forecast distinguishes no open opportunities from incomplete data',()=>{
 assert.match(render(sample.slice(3)),/No open opportunities/);
 const invalid=render([...sample,deal('bad',{probability:103})]);
 assert.match(invalid,/Forecast unavailable/);
 assert.doesNotMatch(invalid,/data-forecast-currency/);
});

const stages=[
 {stageId:'a',kind:'open',name:'Discovery',position:1,probability:20},
 {stageId:'b',kind:'open',name:'Proposal',position:2,probability:60},
 {stageId:'c',kind:'open',name:'Review',position:3,probability:90},
 {stageId:'won',kind:'won',name:'Won',position:4,probability:100},
 {stageId:'lost',kind:'lost',name:'Lost',position:5,probability:0}
];
const staged=sample.map((item,i)=>({...item,stageId:['b','a','a','won','lost'][i]}));

test('native stage disclosure keeps aggregate selectors unique and labels each active group',()=>{
 const markup=render(staged,stages);
 assert.match(markup,/<details[^>]*><summary>Forecast by stage<\/summary>/);
 assert.equal((markup.match(/data-forecast-currency=/g)||[]).length,2);
 assert.equal((markup.match(/data-forecast-total=/g)||[]).length,6);
 assert.deepEqual(Array.from(markup.matchAll(/data-forecast-stage="([^"]+)"/g),match=>match[1]),['a','b']);
 const stage=markup.split('<summary>')[1];
 assert.doesNotMatch(stage,/<h[1-6]|data-forecast-total|data-forecast-currency/);
 assert.match(stage,/role="group" aria-labelledby="forecast-stage-a"/);
 assert.match(stage,/id="forecast-stage-a">Discovery</);
 assert.match(stage,/id="forecast-stage-b">Proposal</);
 assert.match(stage,/data-stage-currency="CAD"/);
 assert.match(stage,/data-stage-total="count">1</);
 assert.match(stage,/data-stage-total="gross">USD 10\.00</);
 assert.match(stage,/data-stage-total="weighted">USD 2\.50</);
 assert.match(stage,/one or more minor units/i);
});

test('close month applies to stage amounts and hides groups without matching activity',()=>{
 const markup=render(staged,stages,'2026-12');
 assert.match(markup,/data-forecast-stage="a"/);
 assert.doesNotMatch(markup,/data-forecast-stage="b"|USD/);
 assert.match(markup,/data-stage-total="gross">CAD 3\.13</);
 assert.match(markup,/data-stage-total="weighted">CAD 3\.13</);
 assert.doesNotMatch(render(staged,stages,'2027-03'),/<details|data-stage-total/);
 assert.doesNotMatch(render(staged.slice(3),stages),/<details|data-stage-total/);
});

test('an unknown stage suppresses unverified amounts, including aggregate totals',()=>{
 const markup=render([...staged,deal('bad',{stageId:'missing'})],stages);
 assert.match(markup,/Forecast unavailable/);
 assert.doesNotMatch(markup,/data-forecast-total|data-stage-total/);
});

test('forecast formats explicit monetary scales and rejects a mismatched scale',()=>{
 const yen=deal('yen',{currency:'JPY',currencyScale:0,amountCents:1234,probability:50});
 const dinar=deal('dinar',{currency:'KWD',currencyScale:3,amountCents:1001,probability:50});
 const html=render([yen,dinar]);
 for(const amount of ['JPY 1,234','JPY 617','KWD 1.001','KWD 0.501'])assert.ok(html.includes(amount),amount);
 assert.equal(forecast.openForecast([{...dinar,currencyScale:2}]),null);
});

test('forecast months and amounts follow the workspace locale without losing exactness',()=>{
 const markup=render(sample,undefined,undefined,'de-DE');
 assert.match(markup,/>Januar 2027</);
 assert.match(markup,/USD 10,99/);
 assert.equal(forecast.formatForecastAmount('13510798882111488737','KWD','de-DE'),'13.510.798.882.111.488,737');
 assert.equal(forecast.formatForecastAmount('1234567','JPY','en-IN'),'12,34,567');
 });
