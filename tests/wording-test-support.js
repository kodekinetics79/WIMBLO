// For loaders that stub a screen's imports: the real shared words, and a provider that only passes its children through.
import * as organizationWording from '../shared/organizationWording.js';
import * as signInAgain from '../shared/signInAgain.js';
const charity={organizationType:'charity',defaultCurrency:'USD',locale:'en-US',terms:organizationWording.resolveTerms(),apply(){}};
export const wordingModules={'../../shared/signInAgain.js':signInAgain,
 '../../shared/organizationWording.js':organizationWording,
 './wording.jsx':{useWording:()=>charity,WordingProvider:({children})=>children}};
