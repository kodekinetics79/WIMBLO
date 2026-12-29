import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';

// The words a charity worker reads on the Payments screens. JSX text and messages all become string literals once compiled.
const files=['PaymentsWorkspace.jsx','PaymentsDialog.jsx','PaymentsSettlements.jsx','PaymentsSources.jsx','PaymentsApi.js','PaymentsSettlementApi.js','PaymentsSourcesApi.js','WorkspaceModules.jsx'];
const jargon=/\b(intents?|simulat\w*|captures?|captured|settlements?|internal\w*|posting|posted|test (only|events?|balances?|checkout|provider)|source (module|comparison))\b/i;
function shown(name){
 const {code}=transformSync(readFileSync(new URL('../src/production/'+name,import.meta.url),'utf8'),{loader:'jsx',charset:'utf8'});
 return [...code.matchAll(/"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g)].map(match=>match[1]??match[2])
  // Codes, paths and class names are single lowercase words; text people read is not.
  .filter(text=>/\s|^[A-Z]|^intents$/.test(text)&&!/^\.{1,2}\/|^(pay|fr|prod)-/.test(text)&&!/^[A-Z_]+$/.test(text));
}

test('Payments screens use plain words, not developer words',()=>{
 const found=files.flatMap(name=>shown(name).filter(text=>jargon.test(text)).map(text=>name+': '+text));
 assert.deepEqual(found,[]);
});

test('Payments screens still say that no money is collected',()=>{
 const text=files.slice(0,3).flatMap(shown).join('\n');
 assert.match(text,/No money collected\./);
 assert.match(text,/Practice records only/);
 assert.match(text,/No money will be collected\./);
});
