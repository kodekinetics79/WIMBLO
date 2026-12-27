// The real src/production/loadFocus.js, bound to a component harness's own React hooks.
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';

const code=transformSync(readFileSync(new URL('../src/production/loadFocus.js',import.meta.url),'utf8'),{loader:'js',format:'cjs'}).code;
export function loadFocusModule(react){const module={exports:{}};new Function('require','module','exports',code)(()=>react,module,module.exports);return module.exports;}
