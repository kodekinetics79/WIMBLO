import test from 'node:test';
import assert from 'node:assert/strict';
import {operatorConfig} from '../scripts/platform-operator.mjs';

const env={NODE_ENV:'production',PLATFORM_CONFIRM:'PLATFORM_OPERATOR',OPERATOR_EMAIL:'ops@example.test',
 MIGRATION_DATABASE_URL:'postgres://owner:secret@db.invalid/wimblo?sslmode=verify-full'};
const granting={...env,OPERATOR_NAME:'Operator',OPERATOR_PASSWORD:'a long operator password',MFA_ENCRYPTION_KEY:'ab'.repeat(32)};

test('the operator command needs explicit confirmation, a verified database connection and its own inputs',()=>{
 assert.throws(()=>operatorConfig('grant',{...granting,PLATFORM_CONFIRM:''}),/PLATFORM_CONFIRM/);
 assert.throws(()=>operatorConfig('grant',{...granting,MIGRATION_DATABASE_URL:'postgres://owner:secret@db.invalid/wimblo'}),/MIGRATION_DATABASE_URL/);
 assert.throws(()=>operatorConfig('grant',env),/OPERATOR_NAME/);
 assert.throws(()=>operatorConfig('delete',granting),/grant or revoke/);
 assert.equal(operatorConfig('grant',granting).email,'ops@example.test');
 assert.equal(operatorConfig('revoke',env).password,undefined,'revoking needs no password or authenticator key');
});
