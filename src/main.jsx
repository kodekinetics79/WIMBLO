import '@fontsource/ibm-plex-sans/latin-400.css';
import '@fontsource/ibm-plex-sans/latin-500.css';
import '@fontsource/ibm-plex-sans/latin-600.css';
import React from 'react';
import {createRoot} from 'react-dom/client';
import {LoadError} from './production/ScreenBoundary.jsx';

const mode=import.meta.env.VITE_WIMBLO_APP_MODE;
// No default: an unset or unknown mode must not load any part of the old app.
if(!['production','synthetic-evaluation','legacy'].includes(mode))throw new Error(`Unsupported Wimblo application mode: ${mode}`);
async function loadEntry(){
 // The operator console is its own entry: it shares no session, navigation or data with a workspace.
 if(mode==='production'&&/^\/platform\/?$/.test(location.pathname)){const {default:PlatformConsole}=await import('./production/PlatformConsole.jsx');return <PlatformConsole/>;}
 if(mode==='production'){
  // A tab opened from "Confirm it’s you" only goes to the provider and back; it never opens a workspace.
  const {readSsoConfirm}=await import('./production/ssoConfirm.js');
  const confirming=readSsoConfirm();
  if(confirming){const {default:SsoConfirmTab}=await import('./production/SsoConfirmTab.jsx');return <SsoConfirmTab found={confirming}/>;}
  const [{default:ProductionApp},{default:AppUpdate}]=await Promise.all([import('./production/ProductionApp.jsx'),import('./production/AppUpdate.jsx')]);
  import('./production/phoneTables.js').then(({watchTables})=>watchTables()).catch(()=>{});
  return <><ProductionApp mode="production"/>{import.meta.env.PROD?<AppUpdate/>:null}</>;
 }
 if(mode==='synthetic-evaluation'){
  const [{default:ProductionApp},{createSyntheticEvaluationClient}]=await Promise.all([import('./production/ProductionApp.jsx'),import('./production/syntheticEvaluationClient.js')]);
  return <ProductionApp mode="synthetic-evaluation" client={createSyntheticEvaluationClient()}/>;
 }
 // Stylesheets load one after another: the cascade depends on order, and parallel imports can inject out of order.
 for(const load of [()=>import('./styles.css'),()=>import('./wimblo.css'),()=>import('./styles/messaging.css'),()=>import('./styles/giving.css'),()=>import('./styles/programs.css'),()=>import('./styles/reporting-packs.css'),()=>import('./styles/administration.css'),()=>import('./styles/quality.css'),()=>import('./design-system.css')])await load();
 const {default:App}=await import('./App.jsx');return <App/>;
}
loadEntry().catch(()=><LoadError/>).then(element=>createRoot(document.getElementById('root')).render(element));
