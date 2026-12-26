// Organization types and the words that change with them. Plain data: a type and saved words change labels only,
// never modules or data. Receipt wording is legal policy text and is deliberately not a term here.
export const ORGANIZATION_TYPES=Object.freeze({charity:'Charity',association:'Association',small_business:'Small business',service_organization:'Service organization'});
export const DEFAULT_ORGANIZATION_TYPE='charity';
export const MAX_TERM_LENGTH=40;
// Control, format, surrogate and line or paragraph separator characters are never part of a word, except that some
// languages need the zero width non-joiner and joiner (U+200C, U+200D) between two letters or marks.
const HIDDEN=/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u,JOINER=/([\p{L}\p{M}])[\u200c\u200d](?=[\p{L}\p{M}])/gu;
// Blank "letters" such as U+3164 are default ignorable, so they do not count as visible.
const VISIBLE=/(?!\p{Default_Ignorable_Code_Point})[\p{L}\p{N}]/u;
// The one rule for a trimmed word, shared by the form and the server. Length is counted in code points.
export const isTerm=value=>typeof value==='string'&&[...value].length<=MAX_TERM_LENGTH&&VISIBLE.test(value)&&!HIDDEN.test(value.replace(JOINER,'$1'));
export const TERMS=Object.freeze({person:'Person',organization:'Organization',constituent:'Constituent',donor:'Donor or supporter',
  gift:'Gift',member:'Member',volunteer:'Volunteer',case:'Case',opportunity:'Opportunity'});

const word=(singular,plural=singular+'s')=>Object.freeze({singular,plural});
const charity=Object.freeze({person:word('Person','People'),organization:word('Organization'),constituent:word('Constituent'),donor:word('Donor'),
  gift:word('Gift'),member:word('Member'),volunteer:word('Volunteer'),case:word('Case'),opportunity:word('Opportunity','Opportunities')});
export const PRESETS=Object.freeze({
  charity,
  association:Object.freeze({...charity,constituent:word('Contact'),donor:word('Supporter'),gift:word('Contribution')}),
  small_business:Object.freeze({...charity,organization:word('Company','Companies'),constituent:word('Contact'),donor:word('Customer'),
    gift:word('Payment'),opportunity:word('Deal')}),
  service_organization:Object.freeze({...charity,constituent:word('Client'),donor:word('Supporter'),gift:word('Contribution')})
});

const usable=value=>typeof value==='string'&&isTerm(value.trim());
export function resolveTerms(type,wording){
  const preset=Object.hasOwn(PRESETS,type)?PRESETS[type]:charity;
  return Object.fromEntries(Object.entries(preset).map(([key,fallback])=>{
    const saved=wording?.[key];
    return [key,usable(saved?.singular)&&usable(saved?.plural)?{singular:saved.singular.trim(),plural:saved.plural.trim()}:fallback];
  }));
}
const canonical=wording=>JSON.stringify(Object.keys(TERMS).map(key=>wording?.[key]?[key,wording[key].singular,wording[key].plural]:null));
export const sameWording=(a,b)=>canonical(a)===canonical(b);
// Mid-sentence form. Only the built-in words are lower-cased; a word the workspace typed keeps its case.
const BUILT_IN=new Set(Object.values(PRESETS).flatMap(preset=>Object.values(preset).flatMap(({singular,plural})=>[singular,plural])));
export const lower=value=>BUILT_IN.has(value)?value[0].toLowerCase()+value.slice(1):value;
// Only a built-in word takes an English article. A typed word may need the other article, or none,
// so screens give it a plural sentence instead.
export const isBuiltIn=word=>BUILT_IN.has(word);
// English article for a built-in word.
export const withArticle=word=>(/^[aeiou]/i.test(word)?'an ':'a ')+word;
