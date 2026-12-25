#!/usr/bin/env node
import {accessSync,constants,existsSync} from 'node:fs';
import {resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const chromeCandidates=[process.env.CHROME_PATH,'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','/usr/bin/google-chrome','/usr/bin/google-chrome-stable','/usr/bin/chromium','/usr/bin/chromium-browser'].filter(Boolean);
const chrome=chromeCandidates.find(path=>{try{accessSync(path,constants.X_OK);return true;}catch{return false;}});
if(!chrome){console.error('Product E2E: no Chrome/Chromium executable found. Set CHROME_PATH.');process.exit(1);}
const required=['src/production/ProductionApp.jsx','server/production/app.js','tests/e2e/product.spec.mjs','tests/e2e/core-journey.mjs','tests/e2e/production-harness.mjs'];
for(const path of required){if(!existsSync(resolve(root,path))){console.error(`Product E2E: required product asset is missing: ${path}`);process.exit(1);}}
if(process.argv.includes('--check')||process.env.PRODUCT_E2E_CHECK_ONLY==='1'||process.argv.includes('--evidence-check')){
 // Compatibility alias --evidence-check is ALSO preflight, never proof of a journey or module admission.
 await chromium.launch({executablePath:chrome,headless:true}).then(browser=>browser.close());
 console.log('Product E2E preflight only: browser launches and required files exist. No database journey ran; no modules certified. Run npm run test:e2e for admitted-core coverage only.');
 process.exit(0);
}
try{
 const {runCoreJourney}=await import('../tests/e2e/core-journey.mjs');
 const result=await runCoreJourney({root,chrome});
 console.log(`PRODUCT_E2E_RESULT ${JSON.stringify(result)}`);
 console.log('Product E2E passed: admitted core only (desktop/mobile login, party creation, reload persistence, viewer denial). No other capability pack is certified.');
}catch(error){
 console.error(`Product E2E failed: ${error.stack||error.message}`);
 process.exitCode=1;
}
