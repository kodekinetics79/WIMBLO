// For loaders that stub a screen's imports: the real shared words, and a provider that only passes its children through.
import * as organizationWording from '../shared/organizationWording.js';
const charity={organizationType:'charity',defaultCurrency:'USD',locale:'en-US',terms:organizationWording.resolveTerms(),apply(){}};
export const wordingModules={'../../shared/organizationWording.js':organizationWording,
 './wording.jsx':{useWording:()=>charity,WordingProvider:({children})=>children}};
