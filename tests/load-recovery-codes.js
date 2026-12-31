// The real code list, for screen loaders that stub their other imports.
import {readFileSync} from 'node:fs';
import React from 'react';
import {transformSync} from 'esbuild';

const module={exports:{}},code=transformSync(readFileSync(new URL('../src/production/RecoveryCodes.jsx',import.meta.url),'utf8'),{loader:'jsx',format:'cjs'}).code;
new Function('require','module','exports',code)(()=>React,module,module.exports);
export const recoveryCodesModule=module.exports;
