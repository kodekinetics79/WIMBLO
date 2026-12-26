import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {ORGANIZATION_TYPES,TERMS,PRESETS,resolveTerms,sameWording,lower,isTerm,withArticle} from '../shared/organizationWording.js';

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
test('only built-in words change case mid-sentence; a saved word keeps the case the workspace typed',()=>{
 assert.deepEqual(['Opportunities','People','Deal','NGOs','Levy','NGO partner'].map(lower),['opportunities','people','deal','NGOs','Levy','NGO partner']);
});
// Words the screens may show, and text that must never reach them. The same rule runs in the form and the server.
export const good={persian:'\u0645\u06cc\u200c\u0634\u0648\u062f',arabic:'\u0645\u062a\u0628\u0631\u0639',accented:'\u00c9l\u00e8ve donn\u00e9es',cjk:'\u6350\u8d08\u8005',
 decomposed:'Cafe\u0301',joinerAfterMark:'\u0915\u094d\u200d\u0937',forty:'\u{20000}'.repeat(40)};
export const bad={zeroWidthSpace:'Gi\u200bft',onlyZeroWidthSpace:'\u200b',hangulFiller:'\u3164',halfwidthFiller:'\uffa0',override:'Gift\u202egift',
 lineSeparator:'Gi\u2028ft',paragraphSeparator:'Gi\u2029ft',loneSurrogate:'Gi\ud800ft',control:'Gi\u0085ft',leadingJoiner:'\u200cGift',trailingJoiner:'Gift\u200d',
 doubleJoiner:'Gi\u200c\u200cft',joinerBesideSpace:'Gi \u200cft',noLetterOrNumber:'--',empty:'',tooLong:'\u{20000}'.repeat(41)};
test('a term needs a visible letter or number and no hidden characters, counted by code point',()=>{
 for(const [name,value] of Object.entries(good))assert.ok(isTerm(value),name);
 for(const [name,value] of Object.entries(bad))assert.ok(!isTerm(value),name);
 for(const value of [null,undefined,5])assert.ok(!isTerm(value));
});

test('the shared wording file uses no regex lookbehind, which Safari before 16.4 cannot load',()=>{
 assert.doesNotMatch(readFileSync(new URL('../shared/organizationWording.js',import.meta.url),'utf8'),/\(\?<[=!]/);
});

test('withArticle picks a or an from the first letter and leaves the word as it is',()=>{
 assert.deepEqual(['gift','offering','Ally','Deal'].map(withArticle),['a gift','an offering','an Ally','a Deal']);
});
