import test from 'node:test';
import assert from 'node:assert/strict';
import {openForecast,stageForecast} from '../shared/salesForecast.js';

const scope={tenantId:'one',pipelineId:'sales'};
const stage=(stageId,name,position,kind='open')=>({...scope,stageId,name,position,kind});
const discovery=stage('a','Discovery',2),proposal=stage('b','Proposal',11);
const stages=Object.freeze([proposal,stage('lost','Lost',24,'lost'),stage('c','Review',17),discovery,stage('won','Won',25,'won')]);
const deal=(opportunityId,stageId,values={})=>({...scope,opportunityId,stageId,status:'open',amountCents:1000,
 probability:25,currency:'USD',expectedCloseDate:'2027-01-01',...values});
const deals=[
 deal('1','b'),deal('2','a',{currency:'CAD',amountCents:313,probability:100,expectedCloseDate:'2026-12-31'}),
 deal('3','a',{amountCents:90,probability:0}),deal('4','won',{status:'won'}),deal('5','lost',{status:'lost'})
];

test('open stages follow saved positions and separate currencies across close months',()=>{
 const result=stageForecast(deals,stages);
 assert.deepEqual(result,[
  {stageId:'a',name:'Discovery',rows:[
   {currency:'CAD',count:1,gross:313n,weighted:313n},
   {currency:'USD',count:1,gross:90n,weighted:0n}
  ]},
  {stageId:'b',name:'Proposal',rows:[{currency:'USD',count:1,gross:1000n,weighted:250n}]}
 ]);
 assert.deepEqual(stageForecast(deals,stages,'2026-12'),[{...result[0],rows:result[0].rows.slice(0,1)}]);
 assert.deepEqual(stageForecast(deals,stages,'2027-01'),[{...result[0],rows:result[0].rows.slice(1)},result[1]]);
 assert.deepEqual(stageForecast(deals,stages,'2027-02'),[]);
 assert.deepEqual(stageForecast(deals.slice(3),stages),[]);
 assert.deepEqual(stageForecast([],stages),[]);
});

test('each stage rounds once per currency, independently from the complete board',()=>{
 const penny=(id,stageId)=>deal(id,stageId,{amountCents:1,probability:50});
 const rows=[penny('1','a'),penny('2','a'),penny('3','a'),penny('4','b')];
 const result=stageForecast(rows,stages);
 assert.deepEqual(result.map(s=>s.rows[0].weighted),[2n,1n]);
 assert.equal(openForecast(rows).rows[0].weighted,2n);
 const large=rows.slice(0,3).map(row=>({...row,amountCents:Number.MAX_SAFE_INTEGER}));
 assert.deepEqual(stageForecast(large,stages)[0].rows,[
  {currency:'USD',count:3,gross:27021597764222973n,weighted:13510798882111487n}
 ]);
});

test('disabled, malformed, duplicated or foreign stage metadata hides the breakdown',()=>{
 for(const bad of [undefined,null,{},[],[null],stages.slice(1),[...stages,proposal],[...stages,stage('other','Other',11)]]){
  assert.equal(stageForecast(deals,bad),null);
 }
 for(const patch of [{stageId:' '},{name:''},{name:0},{position:0},{position:1.5},{position:101},{kind:'unknown'},
  {enabled:false},{disabled:true},{enabled:null},{disabled:'false'},{status:'retired'},
  {pipelineId:'other'},{tenantId:'other'},{tenantId:undefined}]){
  assert.equal(stageForecast(deals,[{...proposal,...patch},...stages.slice(1)]),null);
 }
});

test('a terminal-stage mismatch or incomplete scope invalidates the response before month filtering',()=>{
 for(const patch of [{stageId:'lost'},{status:'lost'},{stageId:undefined},{tenantId:undefined},{pipelineId:undefined}]){
  assert.equal(stageForecast([deals[0],{...deals[3],...patch}],stages,'2027-02'),null);
 }
});

test('bad deals suppress all stages even outside the filter or in another stage',()=>{
 for(const patch of [{opportunityId:'2'},{stageId:'missing'},{stageId:'won'},{stageId:undefined},
  {tenantId:'two'},{pipelineId:'other'},{status:'won'},{status:'disabled'},{amountCents:-1},{probability:101},
  {expectedCloseDate:'2027-02-29'},{currency:'JPY'}]){
  assert.equal(stageForecast([{...deals[0],...patch},...deals.slice(1)],stages,'2026-12'),null);
 }
 for(const invalid of [null,{},[null]])assert.equal(stageForecast(invalid,stages),null);
 for(const month of [null,12,'2027-13'])assert.equal(stageForecast(deals,stages,month),null);
});
