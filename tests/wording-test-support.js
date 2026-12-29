// For loaders that stub a screen's imports: the real shared words, and a provider that only passes its children through.
import {readFileSync} from 'node:fs';
import React from 'react';
import {transformSync} from 'esbuild';
import * as organizationWording from '../shared/organizationWording.js';
import * as signInAgain from '../shared/signInAgain.js';
const charity={organizationType:'charity',defaultCurrency:'USD',locale:'en-US',terms:organizationWording.resolveTerms(),apply(){}};
// A directory row's name and avatar live in their own small components, so the loaders render the real ones.
function local(name){
 const module={exports:{}},code=transformSync(readFileSync(new URL('../src/production/'+name,import.meta.url),'utf8'),{loader:'jsx',format:'cjs'}).code;
 new Function('require','module','exports',code)(id=>id==='react'?React:id.endsWith('.jsx')?local(id.slice(2)):{},module,module.exports);
 return module.exports;
}
export const wordingModules={'./PartyRowLabel.jsx':local('PartyRowLabel.jsx'),'./PartyAvatar.jsx':local('PartyAvatar.jsx'),'./ScreenBoundary.jsx':local('ScreenBoundary.jsx'),'../../shared/signInAgain.js':signInAgain,
 '../../shared/organizationWording.js':organizationWording,
 './wording.jsx':{useWording:()=>charity,WordingProvider:({children})=>children}};
