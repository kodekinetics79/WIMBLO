import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {MIGRATIONS,planMigrations} from '../server/persistence/migrations.js';
import {TENANT_TABLES,applicationRoleGrants} from '../server/persistence/roles.js';
import {PERSISTENCE_CODES} from '../server/persistence/index.js';
import {classifyError} from '../server/persistence/pool.js';
import {createGrantsRepository} from '../server/production/grantsRepository.js';
import * as rules from '../server/production/grantsRules.js';

const NOW='2026-06-15T12:00:00.000Z',clock=()=>new Date(NOW);
const tenantId=randomUUID(),actorIdentityId=randomUUID(),funderId=randomUUID(),grantId=randomUUID(),documentId=randomUUID(),expenditureId=randomUUID(),outcomeId=randomUUID();
const code=expected=>error=>{assert.equal(error.code,expected,error.message);return true;};
const INVALID=code(PERSISTENCE_CODES.INVALID),CONFLICT=code(PERSISTENCE_CODES.CONFLICT),NOT_FOUND=code(PERSISTENCE_CODES.NOT_FOUND),ISOLATION=code(PERSISTENCE_CODES.ISOLATION);
const BEGIN_END=['BEGIN','COMMIT','ROLLBACK'];

function make(handlers={}){
  const calls=[],all={'membership:active':[{active:true}],'gr-event:insert':[],...handlers};
  const session={async query(sql,values=[]){
    const text=String(sql).trim();calls.push({sql:text,values});
    if(BEGIN_END.includes(text))return {rows:[],rowCount:0};
    const marker=Object.keys(all).find(key=>text.includes(`/*${key}*/`));
    if(!marker)throw new Error(`Unexpected grants query: ${text.slice(0,160)}`);
    return {rows:all[marker],rowCount:all[marker].length};
  }};
  const pool={
    async withTenantSession(tenant,fn){return fn(session);},
    async withTransaction(tenant,fn){
      await session.query('BEGIN');
      try{const result=await fn(session);await session.query('COMMIT');return result;}catch(error){await session.query('ROLLBACK');throw error;}
    }
  };
  const find=marker=>calls.find(call=>call.sql.includes(`/*${marker}*/`));
  const names=()=>calls.map(call=>(call.sql.match(/^\/\*([^*]+)\*\//)||[null,call.sql])[1]);
  return {calls,find,names,repo:createGrantsRepository({tenantPool:pool,clock})};
}

const grantRow=(over={})=>({grant_id:grantId,funder_party_id:funderId,name:'Fund',currency:'USD',requested_cents:'500000',stage:'awarded',application_deadline:'2026-03-01',submitted_on:'2026-02-01',decision_date:'2026-03-15',
  awarded_cents:'300000',award_period_start:'2026-01-01',award_period_end:'2026-12-31',external_ref:null,notes:null,created_by_identity_id:actorIdentityId,version:4,created_at:NOW,updated_at:NOW,...over});
const spendRow=(over={})=>({expenditure_id:expenditureId,grant_id:grantId,currency:'USD',amount_cents:'100000',spent_on:'2026-05-01',category:'Salaries',description:'May payroll',document_id:null,reverses_id:null,reason:null,actor_identity_id:actorIdentityId,at:NOW,...over});
const outcomeRow=(over={})=>({outcome_id:outcomeId,grant_id:grantId,version:1,action:'define',name:'Meals served',measure:'Meals handed out',unit_kind:'count',direction:'at_least',baseline:null,target:'1000',target_date:'2026-12-31',
  reason:null,actor_identity_id:actorIdentityId,at:NOW,value:null,met:null,result_count:0,...over});
const ctx={tenantId,actorIdentityId,actorRole:'staff'},adminCtx={...ctx,actorRole:'admin'};
const requestId=randomUUID();
const spend=(over={})=>({...ctx,requestId,grantId,amountCents:100000,spentOn:'2026-05-01',category:' Salaries ',description:'May payroll',...over});
const lockRows=(over,net='0',extra={})=>({'gr-grant:lock':[grantRow(over)],'gr-spend:replay':[],'gr-spend:total':[{net}],'gr-spend:insert':[spendRow()],...extra});

test('recording spending locks the grant FOR UPDATE, stores the grant currency and writes history',async()=>{
  const f=make(lockRows({}));
  const saved=await f.repo.recordExpenditure(spend({currency:'EUR'}));
  assert.equal(saved.amountCents,100000);
  assert.deepEqual(f.names(),['BEGIN','membership:active','gr-grant:lock','gr-spend:replay','gr-spend:total','gr-spend:insert','gr-event:insert','COMMIT']);
  assert.match(f.find('gr-grant:lock').sql,/FOR UPDATE$/);
  const values=f.find('gr-spend:insert').values;
  for(const expected of [tenantId,requestId,grantId,'USD',100000,'2026-05-01','Salaries','May payroll',actorIdentityId])assert.ok(values.includes(expected),String(expected));
  assert.ok(!values.includes('EUR'));
  const event=f.find('gr-event:insert').values;
  assert.ok(event.includes('expenditure')&&event.includes('expenditure.recorded'));
});

test('spending is refused unless the grant is awarded, inside the award period and within the award',async()=>{
  const refused=async(rows,input,check)=>{const f=make(rows);await assert.rejects(()=>f.repo.recordExpenditure(input),check);assert.ok(!f.names().includes('gr-spend:insert'));};
  for(const stage of ['prospect','preparing','submitted','declined','closed'])await refused(lockRows({stage}),spend(),CONFLICT);
  await refused(lockRows({},'200001'),spend(),CONFLICT);
  await refused(lockRows({}),spend({spentOn:'2025-12-31'}),INVALID);
  await refused(lockRows({}),spend({spentOn:'2027-01-01'}),INVALID);
  await make(lockRows({},'200000')).repo.recordExpenditure(spend());
  await make(lockRows({award_period_start:null,award_period_end:null})).repo.recordExpenditure(spend({spentOn:'2020-01-01'}));
  await refused(lockRows({}),spend({spentOn:'2026-06-16'}),INVALID);
  for(const over of [{amountCents:0},{amountCents:-5},{amountCents:1.5},{spentOn:'2026-02-30'},{category:' '},{description:''},{documentId:'x'},{requestId:undefined},{requestId:'x'}])
    await assert.rejects(()=>make({}).repo.recordExpenditure(spend(over)),INVALID,JSON.stringify(over));
  await assert.rejects(()=>make({}).repo.recordExpenditure(spend({actorRole:'viewer'})),ISOLATION);
});

test('a repeated request returns the entry it already recorded, and the same request id with other facts is refused',async()=>{
  const stored=spendRow({expenditure_id:requestId});
  // The grant is closed and the award is used up by now: a retry still gets its answer and adds nothing.
  const replay=make(lockRows({stage:'closed'},'300000',{'gr-spend:replay':[stored]}));
  assert.equal((await replay.repo.recordExpenditure(spend())).expenditureId,requestId);
  assert.deepEqual(replay.names(),['BEGIN','membership:active','gr-grant:lock','gr-spend:replay','COMMIT']);
  for(const over of [{amount_cents:'99'},{spent_on:'2026-05-02'},{category:'Rent'},{description:'Other'},{document_id:documentId},{grant_id:randomUUID()},{actor_identity_id:randomUUID()},{reverses_id:randomUUID()}]){
    const f=make(lockRows({},'0',{'gr-spend:replay':[{...stored,...over}]}));
    await assert.rejects(()=>f.repo.recordExpenditure(spend()),CONFLICT,JSON.stringify(over));
    assert.ok(!f.names().includes('gr-spend:insert'));
  }
});

test('an admin-only, archived or foreign document cannot be attached to spending',async()=>{
  for(const [rows,check] of [[[],NOT_FOUND],[[{visibility:'admin',archived_at:null}],INVALID],[[{visibility:'staff',archived_at:NOW}],CONFLICT]]){
    const f=make(lockRows({},'0',{'gr-document:attach':rows}));
    await assert.rejects(()=>f.repo.recordExpenditure(spend({actorRole:'owner',documentId})),check);
    assert.ok(!f.names().includes('gr-spend:insert'));
  }
  const f=make(lockRows({},'0',{'gr-document:attach':[{visibility:'staff',archived_at:null}]}));
  await f.repo.recordExpenditure(spend({documentId}));
  assert.ok(f.find('gr-spend:insert').values.includes(documentId));
  assert.deepEqual(f.find('gr-document:attach').values,[tenantId,grantId,documentId]);
});

const reverse=(over={})=>({...adminCtx,requestId,expenditureId,reason:'Entered twice',...over});
const reversalRows=(stage='awarded',extra={})=>({'gr-spend:peek':[{grant_id:grantId}],'gr-grant:lock':[grantRow({stage})],'gr-spend:replay':[],'gr-spend:get':[spendRow()],'gr-spend:reversed':[],
  'gr-spend:insert':[spendRow({expenditure_id:randomUUID(),amount_cents:'-100000',reverses_id:expenditureId,reason:'Entered twice'})],...extra});

test('a reversal is a full negative copy with a reason, by owner or admin, on an awarded or closed grant',async()=>{
  for(const stage of ['awarded','closed']){
    const f=make(reversalRows(stage));
    const saved=await f.repo.reverseExpenditure(reverse());
    assert.equal(saved.amountCents,-100000);
    const values=f.find('gr-spend:insert').values;
    for(const expected of [-100000,'USD','2026-05-01','Salaries',expenditureId,requestId,'Entered twice'])assert.ok(values.includes(expected),String(expected));
    assert.ok(f.find('gr-event:insert').values.includes('expenditure.reversed'));
    // The reason stays on the reversal itself.
    assert.doesNotMatch(JSON.stringify(f.find('gr-event:insert').values),/Entered twice/);
  }
  await assert.rejects(()=>make({}).repo.reverseExpenditure(reverse({actorRole:'staff'})),ISOLATION);
  await assert.rejects(()=>make({}).repo.reverseExpenditure(reverse({reason:' '})),INVALID);
  await assert.rejects(()=>make({}).repo.reverseExpenditure(reverse({requestId:undefined})),INVALID);
  await assert.rejects(()=>make(reversalRows('submitted')).repo.reverseExpenditure(reverse()),CONFLICT);
  await assert.rejects(()=>make(reversalRows('awarded',{'gr-spend:reversed':[{one:1}]})).repo.reverseExpenditure(reverse()),CONFLICT);
  await assert.rejects(()=>make(reversalRows('awarded',{'gr-spend:get':[spendRow({reverses_id:randomUUID(),amount_cents:'-1',reason:'x'})]})).repo.reverseExpenditure(reverse()),CONFLICT);
  await assert.rejects(()=>make({'gr-spend:peek':[]}).repo.reverseExpenditure(reverse()),NOT_FOUND);
});

test('a repeated reversal answers with the reversal it already made, and the same request id with other facts is refused',async()=>{
  const stored=spendRow({expenditure_id:requestId,amount_cents:'-100000',reverses_id:expenditureId,reason:'Entered twice'});
  // The award was rescinded since: a retry still gets its answer and adds nothing.
  const f=make(reversalRows('submitted',{'gr-spend:replay':[stored],'gr-spend:reversed':[{one:1}]}));
  assert.equal((await f.repo.reverseExpenditure(reverse({reason:' Entered twice '}))).expenditureId,requestId);
  assert.ok(!f.names().includes('gr-spend:insert')&&!f.names().includes('gr-event:insert'));
  for(const over of [{reason:'Other'},{reverses_id:randomUUID()},{reverses_id:null,reason:null},{actor_identity_id:randomUUID()}]){
    const g=make(reversalRows('awarded',{'gr-spend:replay':[{...stored,...over}]}));
    await assert.rejects(()=>g.repo.reverseExpenditure(reverse()),CONFLICT,JSON.stringify(over));
    assert.ok(!g.names().includes('gr-spend:insert'));
  }
});

test('the award cannot be amended below net spending or rescinded while any is left',async()=>{
  const rows={'gr-grant:lock':[grantRow()],'gr-link:totals':[{links:0,linked_cents:'0'}],'gr-spend:total':[{net:'100000'}],'gr-link:active-exists':[],'gr-result:accepted-exists':[],
    'gr-grant:award':[grantRow({version:5,awarded_cents:'100000'})],'gr-grant:stage':[grantRow({version:5,stage:'submitted'})],'gr-grant:get':[grantRow({funder_name:'A'})]};
  const amend={...ctx,grantId,expectedVersion:4,reason:'cut'};
  await assert.rejects(()=>make(rows).repo.amendAward({...amend,awardedCents:99999}),CONFLICT);
  await make(rows).repo.amendAward({...amend,awardedCents:100000});
  const rescind={...adminCtx,grantId,expectedVersion:4,toStage:'submitted',route:'reopen',reason:'error'};
  await assert.rejects(()=>make(rows).repo.transitionStage(rescind),CONFLICT);
  await make({...rows,'gr-spend:total':[{net:'0'}]}).repo.transitionStage(rescind);
});

test('an amended award period keeps every standing entry inside it',async()=>{
  const rows=outside=>({'gr-grant:lock':[grantRow()],'gr-link:totals':[{links:0,linked_cents:'0'}],'gr-spend:total':[{net:'100000'}],'gr-spend:outside':outside,
    'gr-grant:award':[grantRow({version:5})],'gr-grant:get':[grantRow({funder_name:'A'})]});
  const amend={...ctx,grantId,expectedVersion:4,reason:'dates',awardedCents:300000,awardPeriodStart:'2026-06-01',awardPeriodEnd:'2026-12-31'};
  const f=make(rows([{one:1}]));
  await assert.rejects(()=>f.repo.amendAward(amend),CONFLICT);
  assert.deepEqual(f.find('gr-spend:outside').values,[tenantId,grantId,'2026-06-01','2026-12-31']);
  await make(rows([])).repo.amendAward(amend);
});

test('a grant with spending history keeps its currency, and evidence in use cannot be archived',async()=>{
  const f=make({'gr-grant:lock':[grantRow({stage:'preparing'})],'gr-grant:links-any':[{one:1}]});
  await assert.rejects(()=>f.repo.updateGrant({...ctx,grantId,expectedVersion:4,currency:'EUR',baseCurrency:'EUR'}),CONFLICT);
  assert.match(f.find('gr-grant:links-any').sql,/grant_expenditures/);
  const doc=make({'gr-document:peek':[{grant_id:grantId}],'gr-grant:share':[grantRow()],'gr-document:lock':[{document_id:documentId,version:1,archived_at:null}],'gr-milestone:completed-by-doc':[],'gr-spend:evidence':[{one:1}]});
  await assert.rejects(()=>doc.repo.archiveDocument({...adminCtx,documentId,expectedVersion:1,reason:'old'}),CONFLICT);
});

const outcomeReads=(over={},results=[])=>({'gr-outcome:for-grant':[outcomeRow(over)],'gr-result:for-grant':results});
const outcomeRows=(over={})=>({'gr-grant:lock':[grantRow()],'gr-outcome:replay':[],'gr-outcome:current':[outcomeRow()],'gr-outcome:insert':[],...outcomeReads(),...over});
const defined={name:' Meals served ',measure:'Meals handed out',unitKind:'count',direction:'at_least',target:'1000.50',targetDate:'2026-12-31'};
const define=(over={})=>({...ctx,requestId,grantId,...defined,...over}),revise=(over={})=>define({outcomeId,expectedVersion:1,reason:'More kitchens',...over});
const retire=(over={})=>({...adminCtx,requestId,grantId,outcomeId,expectedVersion:1,reason:'Mistyped',...over});
const values=(f,marker)=>f.find(marker).values;

test('outcome values are exact decimal text inside the bounds of their unit',()=>{
  for(const [value,unit,expected] of [['007.5000','count','7.5'],['0','hours','0'],['100','percent','100'],['-12.25','score','-12.25'],['-0','score','0'],['10000000000','count','10000000000'],['0.0001','count','0.0001']])
    assert.equal(rules.assertOutcomeValue(value,unit,'Value'),expected);
  for(const [value,unit] of [[5,'count'],['',  'count'],['1e3','count'],['1,000','count'],['1.00001','count'],['-1','count'],['-0.1','hours'],['100.0001','percent'],['10000000000.0001','score'],['-10000000001','score'],['$5','count'],['NaN','score']])
    assert.throws(()=>rules.assertOutcomeValue(value,unit,'Value'),INVALID,`${value} ${unit}`);
});

test('defining, revising and retiring an outcome each append one version while the grant is locked',async()=>{
  const add=make(outcomeRows());
  await add.repo.createOutcome(define());
  assert.deepEqual(add.names(),['BEGIN','membership:active','gr-grant:lock','gr-outcome:replay','gr-outcome:insert','gr-event:insert','gr-outcome:for-grant','gr-result:for-grant','COMMIT']);
  assert.match(add.find('gr-grant:lock').sql,/FOR UPDATE$/);
  const inserted=values(add,'gr-outcome:insert');
  assert.deepEqual([inserted[2],...inserted.slice(4,13)],[1,'define','Meals served','Meals handed out','count','at_least',null,'1000.5','2026-12-31',null]);
  const changed=make(outcomeRows());
  await changed.repo.reviseOutcome(revise({target:'1200'}));
  assert.deepEqual([values(changed,'gr-outcome:insert')[2],values(changed,'gr-outcome:insert')[4],values(changed,'gr-outcome:insert')[12]],[2,'revise','More kitchens']);
  const ended=make(outcomeRows());
  await ended.repo.retireOutcome(retire());
  assert.deepEqual(values(ended,'gr-outcome:insert').slice(4,13),['retire','Meals served','Meals handed out','count','at_least',null,'1000','2026-12-31','Mistyped']);
  // History carries versions and codes only, never the name or the reason.
  for(const f of [add,changed,ended])assert.doesNotMatch(JSON.stringify(values(f,'gr-event:insert')),/Meals|kitchens|Mistyped/);
  assert.ok(values(add,'gr-event:insert').includes('outcome.define')&&values(ended,'gr-event:insert').includes('outcome.retire'));
});

test('outcomes change only in preparation, submitted or awarded, by the right role, on the version that was read',async()=>{
  const refused=async(rows,method,input,check,label)=>{const f=make(rows);await assert.rejects(()=>f.repo[method](input),check,label);assert.ok(!f.names().includes('gr-outcome:insert'));};
  for(const stage of ['prospect','declined','closed'])for(const [method,input] of [['createOutcome',define()],['reviseOutcome',revise()],['retireOutcome',retire()]])
    await refused(outcomeRows({'gr-grant:lock':[grantRow({stage})]}),method,input,CONFLICT,`${method} ${stage}`);
  for(const stage of ['preparing','submitted'])await make(outcomeRows({'gr-grant:lock':[grantRow({stage})]})).repo.createOutcome(define());
  await refused({},'createOutcome',define({actorRole:'viewer'}),ISOLATION);
  await refused({},'retireOutcome',retire({actorRole:'staff'}),ISOLATION);
  await refused(outcomeRows({'gr-outcome:current':[outcomeRow({version:2})]}),'reviseOutcome',revise(),CONFLICT);
  await refused(outcomeRows({'gr-outcome:current':[outcomeRow({action:'retire'})]}),'reviseOutcome',revise(),CONFLICT);
  await refused(outcomeRows({'gr-outcome:current':[]}),'reviseOutcome',revise(),NOT_FOUND);
  await refused(outcomeRows(),'reviseOutcome',revise({unitKind:'hours'}),INVALID);
  for(const over of [{target:1000},{target:'-1'},{unitKind:'USD'},{direction:'up'},{targetDate:'soon'},{name:' '},{measure:''},{requestId:undefined}])
    await refused({},'createOutcome',define(over),INVALID,JSON.stringify(over));
  await refused({},'reviseOutcome',revise({reason:' '}),INVALID);
});

const resultId=randomUUID(),reviewerId=randomUUID();
const resultRow=(over={})=>({result_id:resultId,outcome_id:outcomeId,version:1,action:'submit',outcome_version:1,target:'1000',period_start:'2026-05-01',period_end:'2026-05-31',value:'250',method:'Sign-in sheets',
  document_id:documentId,document_title:'May sheets',reason:null,actor_identity_id:actorIdentityId,at:NOW,submitted_by_identity_id:actorIdentityId,submitted_by:actorIdentityId,submitted_at:NOW,...over});
const stored={visibility:'staff',archived_at:null,stored:true};
const resultRows=(over={})=>outcomeRows({'gr-result:overlap':[],'gr-result:evidence':[stored],'gr-result:insert':[],'gr-result:current':[resultRow()],...outcomeReads({},[resultRow()]),...over});
const submit=(over={})=>({...ctx,requestId,grantId,outcomeId,expectedVersion:1,periodStart:'2026-05-01',periodEnd:'2026-05-31',value:'250.0',method:'Sign-in sheets',documentId,...over});
const review=(over={})=>({...adminCtx,actorIdentityId:reviewerId,requestId,grantId,resultId,expectedVersion:1,...over});

test('a result is submitted against the current outcome with scanned evidence and no overlapping period',async()=>{
  const f=make(resultRows());
  const outcome=await f.repo.submitResult(submit());
  assert.deepEqual(outcome.results.map(item=>[item.status,item.value,item.target,item.evidence]),[['submitted','250','1000',{documentId,title:'May sheets'}]]);
  const inserted=values(f,'gr-result:insert');
  assert.deepEqual([inserted[2],...inserted.slice(4,13)],[1,outcomeId,1,'submit','2026-05-01','2026-05-31','250','Sign-in sheets',documentId,null]);
  assert.ok(values(f,'gr-event:insert').includes('result.submit'));
  assert.doesNotMatch(JSON.stringify(values(f,'gr-event:insert')),/Sign-in/);
  const refused=async(rows,input,check,label)=>{const g=make(rows);await assert.rejects(()=>g.repo.submitResult(input),check,label);assert.ok(!g.names().includes('gr-result:insert'),label);};
  for(const stage of ['preparing','submitted','closed'])await refused(resultRows({'gr-grant:lock':[grantRow({stage})]}),submit(),CONFLICT,stage);
  await refused(resultRows({'gr-result:overlap':[{one:1}]}),submit(),CONFLICT,'overlap');
  await refused(resultRows({'gr-outcome:current':[outcomeRow({version:2})]}),submit(),CONFLICT,'an older target');
  await refused(resultRows({'gr-outcome:current':[outcomeRow({unit_kind:'percent'})]}),submit(),INVALID,'above 100 percent');
  for(const [evidence,check] of [[[],NOT_FOUND],[[{...stored,visibility:'admin'}],NOT_FOUND],[[{...stored,archived_at:NOW}],CONFLICT],[[{...stored,stored:false}],INVALID]])
    await refused(resultRows({'gr-result:evidence':evidence}),submit(),check,JSON.stringify(evidence));
  for(const over of [{periodEnd:'2026-06-16'},{periodEnd:'2026-04-30'},{value:250},{method:' '},{documentId:undefined}])await refused({},submit(over),INVALID,JSON.stringify(over));
});

test('another owner or admin reviews a result, and only its submitter withdraws it while it waits',async()=>{
  const refused=async(rows,method,input,check,label)=>{const g=make(rows);await assert.rejects(()=>g.repo[method](input),check,label);assert.ok(!g.names().includes('gr-result:insert'),label);};
  const accept=make(resultRows());
  await accept.repo.acceptResult(review());
  assert.deepEqual([values(accept,'gr-result:insert')[2],values(accept,'gr-result:insert')[6],values(accept,'gr-result:insert')[12]],[2,'accept',null]);
  const reject=make(resultRows());
  await reject.repo.rejectResult(review({reason:'Wrong month'}));
  assert.equal(values(reject,'gr-result:insert')[12],'Wrong month');
  assert.doesNotMatch(JSON.stringify(values(reject,'gr-event:insert')),/Wrong month/);
  await make(resultRows()).repo.withdrawResult(review({...ctx,reason:'Counted twice'}));
  const taken={'gr-result:current':[resultRow({version:2,action:'accept'})]};
  await make(resultRows(taken)).repo.withdrawResult(review({expectedVersion:2,reason:'Counted twice'}));

  await refused(resultRows(),'acceptResult',review({actorIdentityId}),ISOLATION,'own result accepted');
  await refused(resultRows(),'rejectResult',review({actorIdentityId,reason:'x'}),ISOLATION,'own result rejected');
  await refused({},'acceptResult',review({actorRole:'staff'}),ISOLATION,'staff review');
  await refused(resultRows(),'withdrawResult',review({reason:'x'}),ISOLATION,'another person withdraws a waiting result');
  await refused(resultRows(taken),'withdrawResult',review({...ctx,expectedVersion:2,reason:'x'}),ISOLATION,'staff withdraw an accepted result');
  await refused(resultRows(taken),'acceptResult',review({expectedVersion:2}),CONFLICT,'accepted twice');
  await refused(resultRows({'gr-result:current':[resultRow({version:2,action:'reject'})]}),'withdrawResult',review({expectedVersion:2,reason:'x'}),CONFLICT,'a rejected result');
  await refused(resultRows(),'acceptResult',review({expectedVersion:2}),CONFLICT,'an old version');
  await refused(resultRows({'gr-grant:lock':[grantRow({stage:'closed'})]}),'acceptResult',review(),CONFLICT,'a closed grant');
  // A pending result is never stuck: it can still be turned down once the grant is closed, rescinded or declined.
  for(const stage of ['closed','submitted','preparing','declined']){
    const ended={'gr-grant:lock':[grantRow({stage})]};
    await refused(resultRows(ended),'acceptResult',review(),CONFLICT,stage);
    await make(resultRows(ended)).repo.rejectResult(review({reason:'Too late'}));
    await make(resultRows(ended)).repo.withdrawResult(review({...ctx,reason:'Not needed'}));
  }
  await refused(resultRows({'gr-result:evidence':[{...stored,stored:false}]}),'acceptResult',review(),INVALID,'evidence no longer stored');
  await refused({},'rejectResult',review(),INVALID,'no reason');
});

test('a repeated outcome request answers with the current outcome, and other facts or another person are refused',async()=>{
  const first=make(resultRows());
  await first.repo.submitResult(submit());
  const sha=values(first,'gr-result:insert')[15],known={outcome_id:outcomeId,request_sha256:sha,actor_identity_id:actorIdentityId};
  const again=make(resultRows({'gr-grant:lock':[grantRow({stage:'closed'})],'gr-outcome:replay':[known]}));
  assert.equal((await again.repo.submitResult(submit({value:'250'}))).outcomeId,outcomeId);
  assert.ok(!again.names().includes('gr-result:insert')&&!again.names().includes('gr-event:insert'));
  for(const [row,input] of [[known,submit({value:'251'})],[known,submit({expectedVersion:2})],[{...known,actor_identity_id:reviewerId},submit()]])
    await assert.rejects(()=>make(resultRows({'gr-outcome:replay':[row]})).repo.submitResult(input),CONFLICT);
});

test('reads hide admin-only evidence and unaccepted results, and no outcome field is money',async()=>{
  const rows={'gr-grant:get':[grantRow({funder_name:'A'})],'gr-milestone:for-grant':[],'gr-document:for-grant':[],'gr-link:for-grant':[],'gr-event:list':[],'gr-spend:for-grant':[],
    ...outcomeReads({value:'250',met:false,result_count:1},[resultRow({action:'accept',version:2,document_id:null,document_title:null})])};
  const f=make(rows),view=await f.repo.getGrantDetail(tenantId,grantId);
  assert.deepEqual(view.outcomes[0].results[0].evidence,{restricted:true});
  assert.deepEqual([view.outcomes[0].value,view.outcomes[0].met,view.outcomes[0].resultCount],['250',false,1]);
  assert.doesNotMatch(JSON.stringify(view.outcomes),/cents|currency|amount/i);
  // Seeing pending results is opt-in, so a caller that forgets the option shows less, not more.
  assert.deepEqual(values(f,'gr-result:for-grant'),[tenantId,grantId,false,false]);
  assert.deepEqual(values(f,'gr-event:list'),[tenantId,grantId,false,false]);
});

test('an award with accepted results cannot be rescinded',async()=>{
  const rows={'gr-grant:lock':[grantRow()],'gr-link:active-exists':[],'gr-spend:total':[{net:'0'}],'gr-result:accepted-exists':[{ok:1}]};
  await assert.rejects(()=>make(rows).repo.transitionStage({...adminCtx,grantId,expectedVersion:4,toStage:'submitted',route:'reopen',reason:'error'}),CONFLICT);
});

const NEW_TABLES=['grant_expenditures','grant_outcomes','grant_outcome_results'];
const source=path=>readFileSync(new URL(`../${path}`,import.meta.url),'utf8');

test('104 follows 103 and every new table has forced row security, the merge gate and the reference guard',()=>{
  const history=MIGRATIONS.slice(0,103).map(({version,name,checksum})=>({version,name,checksum}));
  const {pending}=planMigrations(history,MIGRATIONS.slice(0,104));
  assert.deepEqual(pending.map(row=>[row.version,row.name]),[[104,'grant-spending-outcomes']]);
  const sql=MIGRATIONS[103].statements.join('\n');
  for(const table of NEW_TABLES)for(const fragment of [`CREATE TABLE ${table}(`,`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,`CREATE POLICY ${table}_tenant_isolation`,
    `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON ${table}`,`CREATE TRIGGER crm_merge_reference_guard BEFORE INSERT OR UPDATE ON ${table}`])
    assert.ok(sql.includes(fragment),fragment);
  for(const fragment of ['UNIQUE (tenant_id,reverses_id)','REFERENCES grant_applications(tenant_id,grant_id,currency)','FOR UPDATE','net+NEW.amount_cents>grant_row.awarded_cents',
    "visibility='staff' AND archived_at IS NULL",'grant_applications_spending_floor','wimblo_grants_outcome_guard()','grant_documents_evidence','max(version) FROM public.wimblo_schema_migrations)='])
    assert.ok(sql.includes(fragment),fragment);
});

test('every shared list knows the new tables',()=>{
  for(const table of NEW_TABLES)assert.ok(TENANT_TABLES.includes(table),table);
  const grants=applicationRoleGrants('wimblo_app');
  for(const sql of ['GRANT SELECT, INSERT ON grant_expenditures TO','GRANT SELECT, INSERT ON grant_outcomes TO','GRANT SELECT, INSERT ON grant_outcome_results TO'])
    assert.ok(grants.includes(`${sql} wimblo_app`),sql);
  for(const file of ['server/persistence/backupRestore.js','server/persistence/postgresRepository.js','server/persistence/partyReferenceRules.js','server/production/moduleService.js'])
    for(const table of NEW_TABLES)assert.ok(source(file).includes(table),`${file}: ${table}`);
  assert.match(source('scripts/restore-drill.mjs'),/grant_expenditures:\['amount_cents'\]/);
  // A restore loads originals before the reversals that point at them.
  assert.match(source('server/persistence/postgresRepository.js'),/grant_expenditures[^\n]*reverses_id/);
});

test('a refusal by the spending guard reads as a conflict, not as a bad request',()=>{
  for(const constraint of ['grant_spending_document','grant_spending_reversal','grant_spending_stage','grant_spending_period','grant_spending_limit','grant_outcome_conflict'])
    assert.equal(classifyError(Object.assign(new Error('refused'),{code:'23514',constraint})).code,PERSISTENCE_CODES.CONFLICT,constraint);
});
