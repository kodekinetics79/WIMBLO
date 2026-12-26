import {fileURLToPath} from 'node:url';
import {defineConfig,loadEnv} from 'vite';
import react from '@vitejs/plugin-react';

const APP_MODES=['production','synthetic-evaluation','legacy'];

export default defineConfig(({mode,isPreview})=>{
 // A build with no mode, or a misspelt one, used to ship the old evaluator app. It now stops here.
 if(!isPreview&&!APP_MODES.includes(loadEnv(mode,fileURLToPath(new URL('.',import.meta.url)),'VITE_').VITE_WIMBLO_APP_MODE))
  throw new Error('VITE_WIMBLO_APP_MODE must be set to production, synthetic-evaluation or legacy.');
 return {plugins:[react()], server:{host:'127.0.0.1',port:5174,strictPort:true,proxy:{'/api':'http://127.0.0.1:4311'}},build:{minify:'esbuild'}};
});
