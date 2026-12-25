import test from 'node:test';
import assert from 'node:assert/strict';
import {ORGANIZATION_TYPES,TERMS,PRESETS,resolveTerms,sameWording,lower,withArticle} from '../shared/organizationWording.js';

test('every organization type has a singular and plural preset for every term',()=>{
 assert.deepEqual(Object.keys(ORGANIZATION_TYPES),['charity','association','small_business','service_organization']);
 assert.deepEqual(Object.keys(PRESETS),Object.keys(ORGANIZATION_TYPES));
 for(const preset of Object.values(PRESETS)){
  assert.deepEqual(Object.keys(preset),Object.keys(TERMS));
  for(const {singular,plural} of Object.values(preset))assert.ok(singular&&plural&&singular.length<=40&&plural.length<=40);
 }
});
test('charity keeps the words the screens already use',()=>{
 const t=resolveTerms();
 assert.deepEqual([t.organization.plural,t.donor.singular,t.gift.plural,t.constituent.singular,t.opportunity.singular],['Organizations','Donor','Gifts','Constituent','Opportunity']);
});
test('saved words override the preset, missing keys do not, and unusable input falls back',()=>{
 const t=resolveTerms('small_business',{gift:{singular:'Levy',plural:'Levies'}});
 assert.equal(t.gift.plural,'Levies');assert.equal(t.donor.singular,PRESETS.small_business.donor.singular);
 for(const bad of [resolveTerms('unknown',null),resolveTerms(undefined,{gift:{singular:'Levy'}}),resolveTerms('__proto__',[])])
  assert.deepEqual(bad,PRESETS.charity);
});
test('wording equality ignores key order',()=>{
 const gift={singular:'A',plural:'B'};
 assert.ok(sameWording({gift,case:gift},{case:{plural:'B',singular:'A'},gift}));
 assert.ok(!sameWording({gift},{}));
});
test('words keep acronyms when lower-cased and take the right article',()=>{
 assert.deepEqual([lower('Opportunities'),lower('NGO partner'),withArticle('Organization'),withArticle('Deal')],['opportunities','NGO partner','an organization','a deal']);
});
