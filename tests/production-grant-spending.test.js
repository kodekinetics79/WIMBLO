import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {MIGRATIONS,planMigrations} from '../server/persistence/migrations.js';
import {TENANT_TABLES,applicationRoleGrants} from '../server/persistence/roles.js';
import {PERSISTENCE_CODES} from '../server/persistence/index.js';
import {createGrantsRepository} from '../server/production/grantsRepository.js';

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
const outcomeRow=(over={})=>({outcome_id:outcomeId,grant_id:grantId,name:'Meals served',unit:'meals',target_value:'1000.0000',retired_at:null,created_by_identity_id:actorIdentityId,created_at:NOW,...over});
const ctx={tenantId,actorIdentityId,actorRole:'staff'},adminCtx={...ctx,actorRole:'admin'};
const spend=(over={})=>({...ctx,grantId,amountCents:100000,spentOn:'2026-05-01',category:' Salaries ',description:'May payroll',...over});
const lockRows=(over,net='0',extra={})=>({'gr-grant:lock':[grantRow(over)],'gr-spend:total':[{net}],'gr-spend:insert':[spendRow()],...extra});

test('recording spending locks the grant FOR UPDATE, stores the grant currency and writes history',async()=>{
  const f=make(lockRows({}));
  const saved=await f.repo.recordExpenditure(spend({currency:'EUR'}));
  assert.equal(saved.amountCents,100000);
  assert.deepEqual(f.names(),['BEGIN','membership:active','gr-grant:lock','gr-spend:total','gr-spend:insert','gr-event:insert','COMMIT']);
  assert.match(f.find('gr-grant:lock').sql,/FOR UPDATE$/);
  const values=f.find('gr-spend:insert').values;
  for(const expected of [tenantId,grantId,'USD',100000,'2026-05-01','Salaries','May payroll',actorIdentityId])assert.ok(values.includes(expected),String(expected));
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
  for(const over of [{amountCents:0},{amountCents:-5},{amountCents:1.5},{spentOn:'2026-02-30'},{category:' '},{description:''},{documentId:'x'}])
    await assert.rejects(()=>make({}).repo.recordExpenditure(spend(over)),INVALID,JSON.stringify(over));
  await assert.rejects(()=>make({}).repo.recordExpenditure(spend({actorRole:'viewer'})),ISOLATION);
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

const reverse=(over={})=>({...adminCtx,expenditureId,reason:'Entered twice',...over});
const reversalRows=(stage='awarded',extra={})=>({'gr-spend:peek':[{grant_id:grantId}],'gr-grant:lock':[grantRow({stage})],'gr-spend:get':[spendRow()],'gr-spend:reversed':[],
  'gr-spend:insert':[spendRow({expenditure_id:randomUUID(),amount_cents:'-100000',reverses_id:expenditureId,reason:'Entered twice'})],...extra});

test('a reversal is a full negative copy with a reason, by owner or admin, on an awarded or closed grant',async()=>{
  for(const stage of ['awarded','closed']){
    const f=make(reversalRows(stage));
    const saved=await f.repo.reverseExpenditure(reverse());
    assert.equal(saved.amountCents,-100000);
    const values=f.find('gr-spend:insert').values;
    for(const expected of [-100000,'USD','2026-05-01','Salaries',expenditureId,'Entered twice'])assert.ok(values.includes(expected),String(expected));
    assert.ok(f.find('gr-event:insert').values.includes('expenditure.reversed'));
  }
  await assert.rejects(()=>make({}).repo.reverseExpenditure(reverse({actorRole:'staff'})),ISOLATION);
  await assert.rejects(()=>make({}).repo.reverseExpenditure(reverse({reason:' '})),INVALID);
  await assert.rejects(()=>make(reversalRows('submitted')).repo.reverseExpenditure(reverse()),CONFLICT);
  await assert.rejects(()=>make(reversalRows('awarded',{'gr-spend:reversed':[{one:1}]})).repo.reverseExpenditure(reverse()),CONFLICT);
  await assert.rejects(()=>make(reversalRows('awarded',{'gr-spend:get':[spendRow({reverses_id:randomUUID(),amount_cents:'-1',reason:'x'})]})).repo.reverseExpenditure(reverse()),CONFLICT);
  await assert.rejects(()=>make({'gr-spend:peek':[]}).repo.reverseExpenditure(reverse()),NOT_FOUND);
});

test('the award cannot be amended below net spending or rescinded while any is left',async()=>{
  const rows={'gr-grant:lock':[grantRow()],'gr-link:totals':[{links:0,linked_cents:'0'}],'gr-spend:total':[{net:'100000'}],'gr-link:active-exists':[],
    'gr-grant:award':[grantRow({version:5,awarded_cents:'100000'})],'gr-grant:stage':[grantRow({version:5,stage:'submitted'})],'gr-grant:get':[grantRow({funder_name:'A'})]};
  const amend={...ctx,grantId,expectedVersion:4,reason:'cut'};
  await assert.rejects(()=>make(rows).repo.amendAward({...amend,awardedCents:99999}),CONFLICT);
  await make(rows).repo.amendAward({...amend,awardedCents:100000});
  const rescind={...adminCtx,grantId,expectedVersion:4,toStage:'submitted',route:'reopen',reason:'error'};
  await assert.rejects(()=>make(rows).repo.transitionStage(rescind),CONFLICT);
  await make({...rows,'gr-spend:total':[{net:'0'}]}).repo.transitionStage(rescind);
});

test('outcomes: a target and dated updates, refused once retired',async()=>{
  const create=make({'gr-grant:share':[grantRow({stage:'submitted'})],'gr-outcome:insert':[outcomeRow()]});
  const outcome=await create.repo.createOutcome({...ctx,grantId,name:' Meals served ',unit:'meals',targetValue:1000});
  assert.equal(outcome.targetValue,1000);
  assert.ok(create.find('gr-event:insert').values.includes('outcome.created'));
  const rows={'gr-outcome:peek':[{grant_id:grantId}],'gr-grant:share':[grantRow()],'gr-outcome:lock':[outcomeRow()],
    'gr-update:insert':[{update_id:randomUUID(),grant_id:grantId,outcome_id:outcomeId,as_of:'2026-06-01',value:'12.5000',note:null,document_id:null,actor_identity_id:actorIdentityId,at:NOW}]};
  const update={...ctx,outcomeId,asOf:'2026-06-01',value:12.5};
  const add=make(rows);
  assert.equal((await add.repo.recordOutcomeUpdate(update)).value,12.5);
  assert.ok(add.find('gr-event:insert').values.includes('outcome.updated'));
  for(const over of [{value:-1},{value:1.00001},{value:1e11},{value:'1'},{asOf:'June'}])
    await assert.rejects(()=>make(rows).repo.recordOutcomeUpdate({...update,...over}),INVALID,JSON.stringify(over));
  const retired={...rows,'gr-outcome:lock':[outcomeRow({retired_at:NOW})]};
  await assert.rejects(()=>make(retired).repo.recordOutcomeUpdate(update),CONFLICT);
  await assert.rejects(()=>make(retired).repo.retireOutcome({...ctx,outcomeId}),CONFLICT);
  const retire=make({...rows,'gr-outcome:retire':[outcomeRow({retired_at:NOW})]});
  assert.equal((await retire.repo.retireOutcome({...ctx,outcomeId})).retiredAt,NOW);
});

const NEW_TABLES=['grant_expenditures','grant_outcomes','grant_outcome_updates'];
const source=path=>readFileSync(new URL(`../${path}`,import.meta.url),'utf8');

test('91 follows 90 and every new table has forced row security, the merge gate and the reference guard',()=>{
  const history=MIGRATIONS.slice(0,90).map(({version,name,checksum})=>({version,name,checksum}));
  const {pending}=planMigrations(history,MIGRATIONS.slice(0,91));
  assert.deepEqual(pending.map(row=>[row.version,row.name]),[[91,'grant-spending-outcomes']]);
  const sql=MIGRATIONS[90].statements.join('\n');
  for(const table of NEW_TABLES)for(const fragment of [`CREATE TABLE ${table}(`,`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,`CREATE POLICY ${table}_tenant_isolation`,
    `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON ${table}`,`CREATE TRIGGER crm_merge_reference_guard BEFORE INSERT OR UPDATE ON ${table}`])
    assert.ok(sql.includes(fragment),fragment);
  for(const fragment of ['UNIQUE (tenant_id,reverses_id)','REFERENCES grant_applications(tenant_id,grant_id,currency)','FOR UPDATE','net+NEW.amount_cents>grant_row.awarded_cents',
    "visibility='staff' AND archived_at IS NULL",'grant_applications_spending_floor','max(version) FROM public.wimblo_schema_migrations)='])
    assert.ok(sql.includes(fragment),fragment);
});

test('every shared list knows the new tables',()=>{
  for(const table of NEW_TABLES)assert.ok(TENANT_TABLES.includes(table),table);
  const grants=applicationRoleGrants('wimblo_app');
  for(const sql of ['GRANT SELECT, INSERT ON grant_expenditures TO','GRANT SELECT, INSERT ON grant_outcome_updates TO','GRANT SELECT, INSERT, UPDATE ON grant_outcomes TO'])
    assert.ok(grants.includes(`${sql} wimblo_app`),sql);
  for(const file of ['server/persistence/backupRestore.js','server/persistence/postgresRepository.js','server/persistence/partyReferenceRules.js','server/production/moduleService.js'])
    for(const table of NEW_TABLES)assert.ok(source(file).includes(table),`${file}: ${table}`);
  assert.match(source('scripts/restore-drill.mjs'),/grant_expenditures:\['amount_cents'\]/);
  // A restore loads originals before the reversals that point at them.
  assert.match(source('server/persistence/postgresRepository.js'),/grant_expenditures[^\n]*reverses_id/);
});
