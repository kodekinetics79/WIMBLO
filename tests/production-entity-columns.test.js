import test from 'node:test';
import assert from 'node:assert/strict';
import {ENTITY_MAPPINGS,ENTITY_FIELD_LABELS,normalizeEntityMapping,encodeColumnMapping,normalizePeopleMapping} from '../shared/peopleCsvMapping.js';

test('each import template defines a distinct ordered field contract and safe UTF-8 header',()=>{
 assert.deepEqual(Object.keys(ENTITY_MAPPINGS),['people','organizations','contacts','relationships']);
 for(const [type,defaults] of Object.entries(ENTITY_MAPPINGS)){
  const fields=Object.keys(defaults);
  assert.deepEqual(Object.keys(ENTITY_FIELD_LABELS[type]),fields);
  assert.ok(!fields.includes('existingPartyId'));
  const mapping=Object.fromEntries(fields.toReversed().map((name,i)=>[name,'  Réf, 名前 '+i+' ']));
  const normalized=normalizeEntityMapping(type,mapping,Object.values(mapping).map(value=>value.trim()));
  assert.deepEqual(Object.keys(normalized),fields);
  assert.equal(encodeColumnMapping(normalized),Buffer.from(JSON.stringify(normalized)).toString('base64url'));
  assert.deepEqual(normalizeEntityMapping(type,defaults),defaults);
  if(type==='people')assert.deepEqual(normalized,normalizePeopleMapping(mapping));
  for(const bad of [null,[],{},false,{...defaults,existingPartyId:'link'},{...defaults,[fields[0]]:defaults[fields[1]]},
    {...defaults,[fields[0]]:'  '},{...defaults,[fields[0]]:'a\nb'},{...defaults,[fields[0]]:'é'.repeat(129)}]){
   assert.throws(()=>normalizeEntityMapping(type,bad));
  }
  assert.throws(()=>normalizeEntityMapping(type,mapping,['unknown']));
 }
 for(const type of ['bad','toString','__proto__'])assert.throws(()=>normalizeEntityMapping(type,{}));
});
test('client binds review to canonical UTF-8 columns including legacy organization template compatibility',async()=>{
 const {expectedMappingSha256}=await import('../shared/peopleCsvMapping.js');
 const {createHash}=await import('node:crypto');
 const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
 for(const [kind,fields] of Object.entries(ENTITY_MAPPINGS)){
  const map=Object.fromEntries(Object.keys(fields).map((k,i)=>[k,'名前 '+i]));
  assert.equal(await expectedMappingSha256(kind,Object.fromEntries(Object.entries(map).reverse()),Object.values(map)),digest(map));
 }
 const org=ENTITY_MAPPINGS.organizations,headers=Object.values(org);
 assert.equal(await expectedMappingSha256('organizations',org,headers),digest({...org,existingPartyId:'existing_party_id'}));
 assert.equal(await expectedMappingSha256('organizations',org,[...headers,'existing_party_id']),digest(org));
});
