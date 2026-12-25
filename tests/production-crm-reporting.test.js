import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,PERSISTENCE_CODES,SCHEMA_VERSION,TENANT_TABLES,applicationRoleGrants,controlPlaneRoleGrants} from '../server/persistence/index.js';
import {createCrmReportingService,validateReportDefinition} from '../server/production/crmReportingService.js';
import {randomUUID} from 'node:crypto';

test('migration 16 adds lean governed reporting and import control tables',()=>{
 assert.ok(SCHEMA_VERSION>=16);
 const sql=MIGRATIONS.find(entry=>entry.version===16)?.statements.join('\n')??'';
 for(const table of ['crm_saved_reports','crm_import_batches','crm_import_source_mappings']){
  assert.ok(TENANT_TABLES.includes(table),table);
  assert.match(sql,new RegExp(`CREATE TABLE ${table}\\(`));
  assert.match(sql,new RegExp(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`));
  assert.match(sql,new RegExp(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`));
 }
 assert.match(sql,/CHECK \(jsonb_typeof\(definition\)='object'/);
 assert.match(sql,/UNIQUE \(tenant_id, idempotency_key\)/);
 assert.match(sql,/row_count = valid_count \+ invalid_count/);
 assert.match(sql,/preview_sha256 char\(64\)/);
 assert.match(sql,/crm_import_batch_committed_immutable/);
 assert.match(sql,/FOREIGN KEY \(tenant_id, target_subject_id\) REFERENCES crm_subjects/);
 assert.match(sql,/FOREIGN KEY \(tenant_id, target_subject_id\) REFERENCES people\(tenant_id, party_id\)/);
});

test('report definitions are strict bounded ASTs and never accept SQL or unknown fields',()=>{
 const definition=validateReportDefinition({dataset:'opportunities',columns:['name','status','amountCents'],filters:[{field:'status',operator:'eq',value:'open'}],sort:{field:'name',direction:'asc'},dateRange:{from:'2026-01-01',to:'2026-12-31'}});
 assert.equal(definition.dataset,'opportunities');
 for(const bad of [
  {dataset:'opportunities',sql:'SELECT * FROM opportunities'},
  {dataset:'opportunities',columns:['password_hash']},
  {dataset:'opportunities',columns:['name'],filters:Array.from({length:11},()=>({field:'status',operator:'eq',value:'open'}))},
  {dataset:'opportunities',columns:['name'],dateRange:{from:'2024-01-01',to:'2026-01-02'}},
  {dataset:'opportunities',columns:['amountCents'],filters:[{field:'amountCents',operator:'contains',value:'12'}]},
  {dataset:'opportunities',columns:['expectedCloseDate'],filters:[{field:'expectedCloseDate',operator:'contains',value:'2026'}]},
  {dataset:'opportunities',columns:['amountCents'],filters:[{field:'amountCents',operator:'gte',value:'1200'}]},
  {dataset:'opportunities',columns:['status'],filters:[{field:'status',operator:'gte',value:'open'}]},
  {dataset:'unknown',columns:['name']}
 ])assert.throws(()=>validateReportDefinition(bad),/definition|dataset|field|range|filter/i);
 assert.doesNotThrow(()=>validateReportDefinition({dataset:'opportunities',columns:['amountCents','expectedCloseDate'],filters:[{field:'amountCents',operator:'gte',value:1200},{field:'expectedCloseDate',operator:'lte',value:'2026-12-31'}]}));
});

const invalidReport={code:PERSISTENCE_CODES.INVALID,status:400};

test('report ranges require two real ordered calendar days at most 366 days apart',()=>{
 const report={dataset:'parties',columns:['displayName']};
 for(const dateRange of [
  {from:'2026-02-29',to:'2026-03-01'},{from:'2024-04-01',to:'2024-04-31'},
  {from:'0000-01-01',to:'0000-01-01'},{from:'2026-01-02',to:'2026-01-01'},
  {from:'2026-01-01'},{to:'2026-01-01'},{from:'2024-01-01',to:'2025-01-02'}
 ])assert.throws(()=>validateReportDefinition({...report,dateRange}),invalidReport,JSON.stringify(dateRange));
 for(const dateRange of [{from:'2024-02-29',to:'2024-02-29'},{from:'2024-01-01',to:'2025-01-01'}]){
  assert.deepEqual(validateReportDefinition({...report,dateRange}).dateRange,dateRange);
 }
});

test('plain dates and UTC timestamp filters both require real calendar dates',()=>{
 const report={dataset:'opportunities',columns:['name']};
 for(const field of ['expectedCloseDate','createdAt']){
  const filter=value=>validateReportDefinition({...report,filters:[{field,operator:'lte',value}]});
  for(const value of ['1900-02-29','2024-02-30','0000-01-01','2026-13-01','2026-01-01T00:00:00Z'])assert.throws(()=>filter(value),invalidReport,field+' '+value);
  for(const value of ['0001-01-01','2000-02-29'])assert.equal(filter(value).filters[0].value,value);
 }
});

test('dataset and field names must be supported strings, including sort keys',async()=>{
 const report={dataset:'parties',columns:['displayName']};
 const service=createCrmReportingService({tenantPool:{withTenantSession:async()=>assert.fail('Unexpected query')},moduleService:{authorize:async()=>assert.fail('Unexpected authorization')}});
 for(const dataset of ['unknown','constructor','toString',['parties']]){
  assert.throws(()=>validateReportDefinition({...report,dataset}),invalidReport);
  await assert.rejects(()=>service.dashboard({dataset,from:'2026-01-01',to:'2026-01-01',actorRole:'viewer'}),invalidReport);
 }
 for(const sort of [{field:['status'],direction:'asc'},{field:'amountCents',direction:'asc'},{field:'status',direction:'up'},{field:'status'}]){
  assert.throws(()=>validateReportDefinition({...report,sort}),invalidReport);
 }
 assert.throws(()=>validateReportDefinition({...report,columns:[['status']]}),invalidReport);
 assert.throws(()=>validateReportDefinition({...report,filters:[{field:['createdAt'],operator:'eq',value:'2026-01-01'}]}),invalidReport);
 const sort={field:'createdAt',direction:'desc'};
 assert.deepEqual(validateReportDefinition({...report,sort}).sort,sort);
});

test('report execution uses fixed tenant-bound templates and bounded rows',async()=>{
 const tenantId=randomUUID(),calls=[];
 const tenantPool={withTenantSession:async(tenant,fn)=>{assert.equal(tenant,tenantId);return fn({query:async(sql,values)=>{calls.push({sql,values});return {rows:[{opportunity_id:randomUUID(),name:'Expansion',status:'open',amount_cents:'12500',currency:'USD',probability:25,expected_close_date:'2026-12-31'}],rowCount:1};}});}};
 const moduleService={authorize:async()=>({allowed:true})};
 const service=createCrmReportingService({tenantPool,moduleService});
 const result=await service.executeReport({tenantId,actorRole:'viewer',definition:{dataset:'opportunities',columns:['name','status','amountCents'],filters:[{field:'status',operator:'eq',value:'open'}]}});
 assert.equal(result.rows[0].amountCents,12500);
 assert.equal(result.truncated,false);
 assert.match(calls[0].sql,/FROM opportunities/);
 assert.match(calls[0].sql,/tenant_id=\$1/);
 assert.equal(calls[0].values[0],tenantId);
 assert.equal(calls[0].values.at(-1),1001);
 assert.doesNotMatch(calls[0].sql,/Expansion|open/);
});

test('sales reporting requires sales capability while core reporting does not',async()=>{
 const tenantId=randomUUID(),codes=[];
 const service=createCrmReportingService({tenantPool:{withTenantSession:async()=>({rows:[],rowCount:0})},moduleService:{authorize:async input=>{codes.push(input.code);return {allowed:input.code==='core'};}}});
 await assert.rejects(()=>service.executeReport({tenantId,actorRole:'viewer',definition:{dataset:'leads',columns:['status']}}),/capability/i);
 assert.deepEqual(codes,['core','sales']);
});

test('export requires the dedicated core and sales export capabilities',async()=>{
 const tenantId=randomUUID(),actions=[];
 const service=createCrmReportingService({
  tenantPool:{withTenantSession:async()=>({rows:[],rowCount:0})},
  moduleService:{authorize:async input=>{actions.push([input.code,input.action]);return {allowed:true};}}
 });
 await service.exportReport({tenantId,actorRole:'admin',definition:{dataset:'opportunities',columns:['name']}});
 assert.deepEqual(actions,[['core','export'],['sales','export']]);
});

test('saved report updates require the current optimistic version',async()=>{
 const tenantId=randomUUID(),reportId=randomUUID();
 const tenantPool={withTenantSession:async(tenant,fn)=>fn({query:async sql=>sql.includes('report:current')?{rows:[{report_id:reportId,dataset:'parties',version:1,state:'active'}],rowCount:1}:{rows:[],rowCount:0}})};
 const service=createCrmReportingService({tenantPool,moduleService:{authorize:async()=>({allowed:true})}});
 await assert.rejects(()=>service.updateReport({tenantId,reportId,expectedVersion:2,actorRole:'staff',actorIdentityId:randomUUID(),name:'Updated',definition:{dataset:'parties',columns:['displayName']}}),/version|conflict/i);
});

test('audited export returns the CSV contract only after audit persistence succeeds',async()=>{
 const tenantId=randomUUID(),actorIdentityId=randomUUID(),calls=[];
 let failAudit=false;
 const session={query:async(sql,values)=>{
  calls.push({sql,values});
  if(sql.includes('append_sensitive_audit')){if(failAudit)throw new Error('Audit unavailable');return {rows:[{audit_id:1}]};}
  if(sql.includes('FROM parties'))return {rows:[{display_name:'Saved person',status:'active'}]};
  return {rows:[]};
 }};
 const tenantPool={withTenantSession:async()=>{throw new Error('Export must use the audit transaction');},withTransaction:async(tenant,fn)=>{assert.equal(tenant,tenantId);return fn(session);}};
 const service=createCrmReportingService({tenantPool,moduleService:{authorize:async()=>({allowed:true})}});
 const input={tenantId,actorIdentityId,actorRole:'owner',definition:{dataset:'parties',columns:['displayName','status']},auditSession:{tenantId,identityId:actorIdentityId,tenant:{status:'active'},membership:{status:'active'}}};
 assert.deepEqual(await service.exportReport(input),{csv:'displayName,status\r\nSaved person,active\r\n',rowCount:1,filename:'wimblo-parties.csv'});
 assert.equal(calls.filter(call=>call.sql.includes('append_sensitive_audit')).length,1);
 assert.ok(calls.some(call=>call.sql.includes('wimblo.actor_identity_id')&&call.values[0]===actorIdentityId));
 failAudit=true;
 await assert.rejects(()=>service.exportReport(input),/Audit unavailable/);
});

test('reporting tables are mutable without delete and invisible to control plane',()=>{
 const app=applicationRoleGrants('wimblo_app'),control=controlPlaneRoleGrants('wimblo_control');
 for(const table of ['crm_saved_reports','crm_import_batches','crm_import_source_mappings']){
  assert.ok(app.includes(`GRANT SELECT, INSERT, UPDATE ON ${table} TO wimblo_app`),table);
  assert.ok(control.includes(`REVOKE ALL PRIVILEGES ON ${table} FROM wimblo_control`),table);
  assert.equal(app.some(sql=>sql.includes(`DELETE ON ${table}`)),false,table);
 }
});

for(const [dataset,raw,exact,column,decimal] of [
 ['leads','expectedValueCents','expectedValueText','expected_value_cents','expected_value_text'],
 ['opportunities','amountCents','amountText','amount_cents','amount_text']
])test(dataset+' reports mask unsafe cents before filtering, sorting, preview and CSV generation',async()=>{
 const tenantId=randomUUID();
 const calls=[];
 const session={query:async(sql,values)=>{
  calls.push({sql,values});
  return {rows:[{[column]:null,[decimal]:'KWD 1.234'},{[column]:null,[decimal]:'JPY 700'},{[column]:null,[decimal]:null},{[column]:'105',[decimal]:'USD 1.05'}]};
 }};
 const service=createCrmReportingService({tenantPool:{withTenantSession:async(id,fn)=>fn(session)},moduleService:{authorize:async()=>({allowed:true})}});
 const definition={dataset,columns:[raw,exact]};
 const input={tenantId,actorRole:'admin',definition};
 const result=await service.executeReport(input);
 assert.deepEqual(result.rows.map(row=>row[raw]),[null,null,null,105]);
 assert.deepEqual(result.rows.map(row=>row[exact]),['KWD 1.234','JPY 700',null,'USD 1.05']);
 assert.equal((await service.exportReport(input)).csv,raw+','+exact+'\r\n,KWD 1.234\r\n,JPY 700\r\n,\r\n105,USD 1.05\r\n');
 await service.executeReport({...input,definition:{...definition,sort:{field:raw,direction:'desc'},filters:[{field:raw,operator:'gte',value:105}]}});
 const {sql,values}=calls.at(-1);
 assert.match(sql,/CASE WHEN currency_scale IS NULL AND currency IN/);
 assert.ok(sql.includes('END AS '+column));
 assert.ok(sql.includes('END AS '+decimal));
 assert.ok(sql.includes('currency_scale=0')&&sql.includes('currency_scale=3'));
 assert.ok(sql.includes(column+'>=$2')&&sql.includes('ORDER BY '+column+' DESC'));
 assert.deepEqual(values,[tenantId,105,1001]);
});

test('integer report filters are bounded to the column range',()=>{
 const filtered=(dataset,field,value)=>()=>validateReportDefinition({dataset,columns:[field],filters:[{field,operator:'eq',value}]});
 for(const [dataset,field] of [['leads','probability'],['opportunities','probability'],['pledges','installments']]){
  for(const value of [2147483648,-2147483649])assert.throws(filtered(dataset,field,value),{status:400},`${dataset}.${field} ${value}`);
  for(const value of [2147483647,-2147483648])assert.doesNotThrow(filtered(dataset,field,value));
 }
 // bigint money columns still accept any exact integer.
 assert.doesNotThrow(filtered('leads','expectedValueCents',Number.MAX_SAFE_INTEGER));
});
