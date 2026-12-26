import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import {resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createProductionApp} from '../server/production/app.js';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..','deploy','observability');
const read=name=>readFile(resolve(root,name),'utf8');
const TOKEN='scrape-token-0123456789abcdef';

async function exportedMetrics(t){
 const pool={healthy:async()=>true,withAdminSession:async fn=>fn({query:async()=>({rows:[],rowCount:0})}),withTenantSession:async(_x,fn)=>fn({query:async()=>({rows:[],rowCount:0})})};
 const app=createProductionApp({config:{processRole:'web',appOrigin:'https://crm.example.test',cookieName:'c',mfaEncryptionKey:'11'.repeat(32),sessionSecret:'s'.repeat(40),network:{trustedProxyCidrs:['127.0.0.1/32']},limits:{dbPoolMax:4,jobConcurrency:2,jobLeaseMs:30000},publicMetadata:()=>({mode:'saas',processRole:'web'})},controlPool:pool,tenantPool:pool,services:{identityService:{},mfaService:{},sessionService:{cookieName:'c',authenticate:async()=>null},moduleService:{list:async()=>[]}},metrics:{token:TOKEN}});
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(r=>server.close(r)));
 const base=`http://127.0.0.1:${server.address().port}`;
 await fetch(`${base}/ready`,{headers:{'X-Forwarded-Proto':'https'}});
 const text=await (await fetch(`${base}/metrics`,{headers:{Authorization:`Bearer ${TOKEN}`}})).text();
 const names=new Set();
 for(const [,name,type] of text.matchAll(/^# TYPE (\S+) (\S+)$/gm)){names.add(name);if(type==='histogram')for(const suffix of ['_bucket','_sum','_count'])names.add(name+suffix);}
 return names;
}

const panelsOf=dashboard=>dashboard.panels.flatMap(p=>[p,...(p.panels||[])]);
const exprsOf=dashboard=>panelsOf(dashboard).flatMap(p=>(p.targets||[]).map(target=>({panel:p.title,expr:target.expr})));

test('the Grafana dashboard is valid JSON with a stable identity and RED rows',async t=>{
 const dashboard=JSON.parse(await read('grafana/dashboards/wimblo-api-monitoring.json'));
 assert.equal(dashboard.uid,'wimblo-api-monitoring');
 assert.equal(dashboard.title,'Wimblo API monitoring');
 assert.ok(dashboard.schemaVersion>=39);
 assert.equal(dashboard.id??null,null,'an exported id would collide on import');
 const rows=dashboard.panels.filter(p=>p.type==='row').map(p=>p.title);
 for(const row of ['Overview','Rate','Errors','Duration','Dependencies and process'])assert.ok(rows.includes(row),`missing row ${row}`);
 const ids=panelsOf(dashboard).map(p=>p.id);assert.equal(new Set(ids).size,ids.length,'panel ids must be unique');
});

test('every panel explains itself, uses a real unit and avoids the deprecated graph type',async t=>{
 const dashboard=JSON.parse(await read('grafana/dashboards/wimblo-api-monitoring.json'));
 for(const panel of panelsOf(dashboard).filter(p=>p.type!=='row')){
  assert.ok(panel.description&&panel.description.length>=20,`${panel.title}: needs a description`);
  assert.notEqual(panel.type,'graph',`${panel.title}: the legacy graph panel is deprecated`);
  if(['stat','timeseries','gauge'].includes(panel.type))assert.ok(panel.fieldConfig?.defaults?.unit,`${panel.title}: needs a unit`);
 }
});

test('every PromQL query reads only metrics the application actually exports',async t=>{
 const exported=await exportedMetrics(t);
 const dashboard=JSON.parse(await read('grafana/dashboards/wimblo-api-monitoring.json'));
 const queries=exprsOf(dashboard);
 assert.ok(queries.length>=12,'the dashboard should carry a full set of queries');
 const referenced=new Set();
 for(const {panel,expr} of queries){
  assert.ok(expr&&expr.length,`${panel}: empty query`);
  for(const [,name] of expr.matchAll(/\b([a-z_][a-z0-9_]*)\s*(?:\{|\[)/g)){
   if(['sum','rate','by','histogram_quantile','topk','avg','max','min','increase','time','clamp_min','label_replace','irate','le'].includes(name))continue;
   referenced.add(name);
   assert.ok(exported.has(name),`${panel}: queries ${name}, which the application does not export`);
  }
 }
 for(const required of ['http_requests_total','http_request_duration_seconds_bucket','http_requests_in_flight','dependency_probe_duration_seconds_bucket','process_resident_memory_bytes','nodejs_eventloop_delay_p99_seconds'])assert.ok(referenced.has(required),`dashboard never reads ${required}`);
});

test('variables select datasource and service and every query is filtered by them',async t=>{
 const dashboard=JSON.parse(await read('grafana/dashboards/wimblo-api-monitoring.json'));
 const names=dashboard.templating.list.map(v=>v.name);
 assert.deepEqual(names.slice(0,2),['datasource','service']);
 for(const {panel,expr} of exprsOf(dashboard))if(/http_requests_total|http_request_duration_seconds|http_requests_in_flight/.test(expr))assert.match(expr,/service=~"\$service"/,`${panel}: not filtered by $service`);
});

test('the Prometheus scrape config reads the token from a file, never inline',async t=>{
 const config=await read('prometheus.yml');
 assert.match(config,/metrics_path:\s*\/metrics/);
 assert.match(config,/authorization:\s*\n\s+type:\s*Bearer\s*\n\s+credentials_file:\s*\/etc\/prometheus\/secrets\/metrics_token/);
 assert.doesNotMatch(config,/^\s*credentials:/m,'a literal credential must never be committed');
 for(const job of ['wimblo-platform','wimblo-web'])assert.match(config,new RegExp(`job_name:\\s*${job}`));
 assert.match(config,/scrape_interval:\s*15s/);
});

test('Grafana provisioning points at the dashboards directory and a Prometheus datasource',async t=>{
 const dashboards=await read('grafana/provisioning/dashboards/dashboards.yml');
 assert.match(dashboards,/apiVersion:\s*1/);
 assert.match(dashboards,/path:\s*\/etc\/grafana\/dashboards/);
 assert.match(dashboards,/allowUiUpdates:\s*false/,'a provisioned dashboard is edited in git, not in the UI');
 const datasource=await read('grafana/provisioning/datasources/prometheus.yml');
 assert.match(datasource,/type:\s*prometheus/);
 assert.match(datasource,/uid:\s*wimblo-prometheus/);
});

test('the setup note says how to enable the endpoint and does not ship a real token',async t=>{
 const readme=await read('README.md');
 for(const needle of ['METRICS_TOKEN','/metrics','credentials_file','wimblo-api-monitoring'])assert.ok(readme.includes(needle),`README should mention ${needle}`);
 assert.doesNotMatch(readme,/METRICS_TOKEN=[A-Za-z0-9]{16,}/,'no real token in documentation');
});
