// Organization types and the words that change with them. Plain data: a type and saved words change labels only,
// never modules or data. Receipt wording is legal policy text and is deliberately not a term here.
export const ORGANIZATION_TYPES=Object.freeze({charity:'Charity',association:'Association',small_business:'Small business',service_organization:'Service organization'});
export const DEFAULT_ORGANIZATION_TYPE='charity';
export const MAX_TERM_LENGTH=40;
export const TERM_CHARACTERS=/^[^\u0000-\u001f\u007f-\u009f]+$/u;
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

const usable=value=>typeof value==='string'&&value.trim()&&value.trim().length<=MAX_TERM_LENGTH&&TERM_CHARACTERS.test(value.trim());
export function resolveTerms(type,wording){
  const preset=Object.hasOwn(PRESETS,type)?PRESETS[type]:charity;
  return Object.fromEntries(Object.entries(preset).map(([key,fallback])=>{
    const saved=wording?.[key];
    return [key,usable(saved?.singular)&&usable(saved?.plural)?{singular:saved.singular.trim(),plural:saved.plural.trim()}:fallback];
  }));
}
const canonical=wording=>JSON.stringify(Object.keys(TERMS).map(key=>wording?.[key]?[key,wording[key].singular,wording[key].plural]:null));
export const sameWording=(a,b)=>canonical(a)===canonical(b);
// Mid-sentence form. A word that starts with an acronym keeps its capitals.
export const lower=value=>/^\p{Lu}(?!\p{Lu})/u.test(value)?value[0].toLowerCase()+value.slice(1):value;
export const withArticle=value=>(/^[aeiou]/i.test(value)?'an ':'a ')+lower(value);
