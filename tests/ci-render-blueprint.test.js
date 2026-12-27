import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const blueprint=readFileSync(new URL('../render.yaml',import.meta.url),'utf8');
const scripts=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')).scripts;

// Splits the services list into per-service text blocks (each starts at a top-level `  - type:` entry).
const serviceBlocks=()=>blueprint.slice(blueprint.indexOf('\nservices:')).split(/\n  - type: /).slice(1).map(block=>`type: ${block}`);
const web=()=>serviceBlocks().find(block=>/^type:\s*web\b/.test(block));
const worker=()=>serviceBlocks().find(block=>/^type:\s*worker\b/.test(block));

test('no service migrates on deploy: the schema-owner credential stays with the operator and the npm script still exists',()=>{
 assert.ok(scripts['migrate:saas:production'],'operators run this script from their own environment');
 for(const block of [web(),worker()])assert.doesNotMatch(block,/preDeployCommand/);
});

test('the migration owner URL is declared nowhere in the blueprint, so no Render environment holds the DDL credential',()=>{
 assert.doesNotMatch(blueprint,/MIGRATION_DATABASE_URL/);
});

test('both services remain non-activating',()=>{
 const autoDeploy=[...blueprint.matchAll(/^\s+autoDeploy:\s*(\S+)/gm)].map(match=>match[1]);
 assert.deepEqual(autoDeploy,['false','false']);
 assert.equal([...blueprint.matchAll(/^\s+plan:\s*(\S+)/gm)].map(match=>match[1]).join(','),'0.5c-512mb,0.5c-512mb');
});


test('production storage blueprint requires private native S3 and the document custody settings',()=>{
 assert.match(blueprint,/key: DOCUMENT_STORAGE_PROVIDER\n\s+value: s3/);
 assert.match(blueprint,/key: BACKUP_STORAGE_PROVIDER\n\s+value: s3/);
 assert.match(blueprint,/key: DOCUMENT_ENCRYPTION_KEY\n\s+sync: false/);
 // A person confirms residency in the Render dashboard; the blueprint must not answer for them.
 assert.match(blueprint,/key: DATA_RESIDENCY_CONFIRMED\n\s+sync: false\n/);
 assert.doesNotMatch(blueprint,/key: DATA_RESIDENCY_CONFIRMED\n\s+value:/);
 assert.doesNotMatch(blueprint,/value: neon/);
 assert.doesNotMatch(blueprint,/AWS_ENDPOINT_URL_S3/);
});

test('invitation links are declared for the web service only and carry no committed value, so they stay off until set',()=>{
 assert.match(web(),/key: INVITATION_DELIVERY\n\s+sync: false/);
 assert.equal(blueprint.match(/INVITATION_DELIVERY/g).length,1);
});

test('mail provider settings are declared for the web service only and carry no committed value',()=>{
 for(const name of ['POSTMARK_SERVER_TOKEN','MAIL_FROM']){
  assert.match(web(),new RegExp(`key: ${name}\\n\\s+sync: false`));
  assert.equal(blueprint.match(new RegExp(name,'g')).length,1);
 }
});
