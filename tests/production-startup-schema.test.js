import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,SCHEMA_VERSION} from '../server/persistence/migrations.js';
import {certifyProductionPools} from '../server/production/startupChecks.js';
import {fatal} from '../server/production/errorCause.js';

// A database behind this build lacks its newest tables, so the role checks fail first. The log must still say why.
const pool=applied=>({withAdminSession:work=>work({async query(sql){
 if(sql.includes('to_regclass('))return {rows:[{ledger:'ledger'}]};
 if(sql.startsWith('SELECT version'))return {rows:MIGRATIONS.slice(0,applied).map(({version,name,checksum})=>({version,name,checksum}))};
 return {rows:[]};
}})});
const startupLine=applied=>certifyProductionPools({tenantPool:pool(applied),controlPool:pool(applied)}).then(()=>assert.fail('certified'),error=>fatal('Wimblo web startup failed',error));

test('a database behind this build is reported with both schema versions',async()=>{
 const line=await startupLine(SCHEMA_VERSION-1);
 assert.match(line,new RegExp(`schema version ${SCHEMA_VERSION-1}; this build requires ${SCHEMA_VERSION}\\.`));
});

test('a current database with a bad role still reports the isolation failure by code only',async()=>{
 assert.match(await startupLine(SCHEMA_VERSION),/"code":"PERSISTENCE_TENANT_ISOLATION"/);
});
