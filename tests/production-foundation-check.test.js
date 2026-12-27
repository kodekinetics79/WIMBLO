import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {TENANT_TABLES,TENANT_FOUNDATION_TABLES,TENANT_RUNTIME_FUNCTIONS} from '../server/persistence/roles.js';
const forcedTableCount=TENANT_TABLES.length+TENANT_FOUNDATION_TABLES.length;
import {evaluateProductionFoundation,redactedReadinessJson,describeUnprobedGates,controlPrivilegeEvidence,objectStorageEvidence,ACCEPTED_STORAGE_PROVIDERS,ATTESTED_GATE_IDS} from '../scripts/production-foundation-check.mjs';

// `probed:true` is what an independent probe (not an env string or an operator-written file) would set.
// Nothing in collectProductionFoundationEvidence sets it today, so real runs can only reach Attested.
const passEvidence=({probed=true}={})=>({
 runtimeProfile:{valid:true,probed},runtimeRoles:{valid:true,distinct:true},schema:{valid:true,currentVersion:16,targetVersion:16,ledgerValid:true},
 rowLevelSecurity:{valid:true,forcedTables:forcedTableCount,expectedTables:forcedTableCount},controlPrivileges:{valid:true},objectStorage:{valid:true,privateConfirmed:true,probed},
 mfaKey:{valid:true,distinctFromBackup:true,probed},processes:{valid:true,webHealthy:true,workerHealthy:true,ageSeconds:30,probed},
 deadLetters:{valid:true,count:0},backup:{valid:true,configured:true,privateConfirmed:true,ageSeconds:3600,probed}
});

test('readiness evaluation has fixed gates and passes only complete current evidence',()=>{
 const report=evaluateProductionFoundation(passEvidence(),{expectedSchemaVersion:16,scope:'production-runtime'});
 assert.equal(report.status,'Ready');
 assert.deepEqual(report.gates.map(gate=>gate.id),[
  'runtime-profile','runtime-roles','schema-version','forced-rls','control-privileges','private-object-storage','mfa-key','web-worker-processes','dead-letters','backup-configuration'
 ]);
 assert.ok(report.gates.every(gate=>gate.status==='Pass'));
});

test('control privilege evidence requires the full tenant function set and no control table access',()=>{
 const allowed={controlPlaneTables:0,tenantFunctions:TENANT_RUNTIME_FUNCTIONS.length};
 assert.equal(controlPrivilegeEvidence(allowed).valid,true);
 for(const tenantFunctions of [undefined,0,allowed.tenantFunctions-1,allowed.tenantFunctions+1]){
  assert.equal(controlPrivilegeEvidence({...allowed,tenantFunctions}).valid,false);
 }
 assert.equal(controlPrivilegeEvidence({...allowed,controlPlaneTables:1}).valid,false);
 assert.equal(controlPrivilegeEvidence(undefined).valid,false);
});

test('every missing or unsafe production gate blocks with a fixed reason code',()=>{
 const cases=[
  ['runtimeProfile','RUNTIME_PROFILE_INVALID'],['runtimeRoles','RUNTIME_ROLES_INVALID'],['schema','SCHEMA_VERSION_INVALID'],
  ['rowLevelSecurity','FORCED_RLS_INVALID'],['controlPrivileges','CONTROL_PRIVILEGES_INVALID'],['objectStorage','PRIVATE_STORAGE_INVALID'],
  ['mfaKey','MFA_KEY_INVALID'],['processes','PROCESS_EVIDENCE_INVALID'],['deadLetters','DEAD_LETTERS_PRESENT'],['backup','BACKUP_CONFIGURATION_INVALID']
 ];
 for(const [key,reason] of cases){
  const evidence=passEvidence();evidence[key]={valid:false,count:key==='deadLetters'?1:undefined};
   const report=evaluateProductionFoundation(evidence,{expectedSchemaVersion:16});
  assert.equal(report.status,'Blocked',key);
  assert.ok(report.gates.some(gate=>gate.reason===reason),key);
 }
});

test('schema, process freshness, dead letters and key separation fail closed',()=>{
 for(const mutate of [
  evidence=>{evidence.schema.currentVersion=10;},
  evidence=>{evidence.rowLevelSecurity.forcedTables--;},
  evidence=>{evidence.processes.ageSeconds=301;},
  evidence=>{evidence.deadLetters.count=1;},
  evidence=>{evidence.mfaKey.distinctFromBackup=false;}
 ]){
  const evidence=passEvidence();mutate(evidence);
  assert.equal(evaluateProductionFoundation(evidence,{expectedSchemaVersion:16}).status,'Blocked');
 }
});

test('serialized readiness output cannot disclose credentials, URLs or operator metadata',()=>{
 const evidence=passEvidence();
 Object.assign(evidence,{databaseUrl:'postgres://secret@example.test/prod',bucket:'customer-private',roleName:'wimblo_control',errorMessage:'password=hunter2'});
 const json=redactedReadinessJson(evaluateProductionFoundation(evidence,{expectedSchemaVersion:16,scope:'local-foundation'}));
 assert.doesNotMatch(json,/secret|example\.test|customer-private|wimblo_control|hunter2|postgres:/i);
 assert.deepEqual(Object.keys(JSON.parse(json)),['scope','status','gates','workspaceBackups']);
});

test('self-attested gates never print Pass/VERIFIED and the overall status is not Ready',()=>{
 const report=evaluateProductionFoundation(passEvidence({probed:false}),{expectedSchemaVersion:16});
 const byId=Object.fromEntries(report.gates.map(gate=>[gate.id,gate]));
 const attested=['runtime-profile','private-object-storage','mfa-key','web-worker-processes','backup-configuration'];
 assert.deepEqual([...ATTESTED_GATE_IDS].sort(),[...attested].sort());
 for(const id of attested){assert.equal(byId[id].status,'Attested',id);assert.notEqual(byId[id].reason,'VERIFIED',id);}
 for(const id of ['runtime-roles','schema-version','forced-rls','control-privileges','dead-letters'])assert.deepEqual([byId[id].status,byId[id].reason],['Pass','VERIFIED'],id);
 assert.equal(report.status,'Attested');
 assert.notEqual(report.status,'Ready');
});

test('a hand-written operator evidence file shape (no probe marker) cannot reach Ready',()=>{
 // Mirrors what readOperatorEvidence() returns for a 260-byte file with every field true.
 const evidence=passEvidence({probed:false});
 evidence.processes={valid:true,webHealthy:true,workerHealthy:true,ageSeconds:0};
 evidence.backup={valid:true,configured:true,privateConfirmed:true,ageSeconds:0};
 const report=evaluateProductionFoundation(evidence,{expectedSchemaVersion:16});
 assert.equal(report.gates.find(gate=>gate.id==='web-worker-processes').status,'Attested');
 assert.equal(report.gates.find(gate=>gate.id==='backup-configuration').status,'Attested');
 assert.notEqual(report.status,'Ready');
});

test('a failed attested gate is Blocked, and Blocked outranks Attested overall',()=>{
 const evidence=passEvidence({probed:false});evidence.mfaKey.distinctFromBackup=false;
 const report=evaluateProductionFoundation(evidence,{expectedSchemaVersion:16});
 assert.equal(report.gates.find(gate=>gate.id==='mfa-key').status,'Blocked');
 assert.equal(report.status,'Blocked');
});

test('the explanation line names every gate that was not independently probed',()=>{
 const line=describeUnprobedGates(evaluateProductionFoundation(passEvidence({probed:false}),{expectedSchemaVersion:16}));
 for(const id of ATTESTED_GATE_IDS)assert.match(line,new RegExp(id));
 assert.match(line,/not independently probed/i);
 assert.equal(describeUnprobedGates(evaluateProductionFoundation(passEvidence(),{expectedSchemaVersion:16})),'');
});

test('the Render blueprint storage providers are accepted by the readiness gate',()=>{
 const blueprint=readFileSync(new URL('../render.yaml',import.meta.url),'utf8');
 const providers=[...blueprint.matchAll(/key:\s*(DOCUMENT|BACKUP)_STORAGE_PROVIDER\s*\n\s*value:\s*(\S+)/g)].map(match=>match[2]);
 assert.equal(providers.length,2);
 for(const provider of providers){
  assert.ok(ACCEPTED_STORAGE_PROVIDERS.includes(provider),provider);
  const evidence=objectStorageEvidence({objectStorage:{provider,privateConfirmed:true},backupStorage:{provider,privateConfirmed:true}});
  assert.equal(evidence.valid,true,provider);
 }
});

test('object storage evidence rejects unknown providers and unconfirmed privacy',()=>{
 const ok={provider:'s3',privateConfirmed:true};
 assert.equal(objectStorageEvidence({objectStorage:ok,backupStorage:ok}).valid,true);
 assert.equal(objectStorageEvidence({objectStorage:{provider:'local',privateConfirmed:true},backupStorage:ok}).valid,false);
 assert.equal(objectStorageEvidence({objectStorage:ok,backupStorage:{provider:'gcs',privateConfirmed:true}}).valid,false);
 assert.equal(objectStorageEvidence({objectStorage:ok,backupStorage:{provider:'s3',privateConfirmed:false}}).valid,false);
});

test('object storage evidence allows documents turned off only with private backups',()=>{
 const off={provider:'none'},backups={provider:'s3',privateConfirmed:true};
 assert.deepEqual(objectStorageEvidence({objectStorage:off,backupStorage:backups}),{valid:true,privateConfirmed:true});
 assert.equal(objectStorageEvidence({objectStorage:off,backupStorage:{...backups,privateConfirmed:false}}).valid,false);
 assert.equal(objectStorageEvidence({objectStorage:off,backupStorage:off}).valid,false);
});
