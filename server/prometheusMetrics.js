// Prometheus metrics for the API processes.
//
// A small, dependency-free registry that renders the Prometheus text exposition
// format (version 0.0.4), plus an Express middleware and a scrape handler.
//
// What is recorded (and nothing else):
//   http_requests_total{service,method,route,status}
//   http_request_duration_seconds{service,method,route,status}  (histogram)
//   http_requests_in_flight{service}
//   process_* / nodejs_eventloop_delay_p99_seconds              (process health)
//
// Privacy and safety rules, all enforced by tests:
// - `route` is the matched Express route template ("/api/constituents/:id"),
//   never the raw URL. Unmatched requests collapse to "unmatched" and static
//   assets to "static", so a scanner cannot mint new series.
// - No query strings, headers, cookies, bodies, client addresses, tenant
//   identifiers or user identifiers ever become a label or a value.
// - Every metric has a hard cap on distinct label sets; once reached, new label
//   sets are folded into one "overflow" series so counts stay honest and memory
//   stays bounded.
// - The scrape endpoint is OFF unless a scrape token of at least 16 characters
//   is configured, is bearer-only (a token in the query string is never read),
//   and is compared in constant time.
//
// This module opens no network connection and writes no file. It is not an
// alerting service: it only makes the numbers available to a Prometheus the
// deployment owner runs.
import {createHash,timingSafeEqual} from 'node:crypto';
import {monitorEventLoopDelay} from 'node:perf_hooks';

export const DEFAULT_BUCKETS=Object.freeze([0.005,0.01,0.025,0.05,0.1,0.25,0.5,1,2.5,5,10]);
const NAME=/^[a-zA-Z_:][a-zA-Z0-9_:]*$/,LABEL=/^[a-zA-Z_][a-zA-Z0-9_]*$/;
const MIN_TOKEN_LENGTH=16;
const escapeValue=value=>String(value).replace(/\\/g,'\\\\').replace(/"/g,'\\"').replace(/\n/g,'\\n');
const escapeHelp=value=>String(value).replace(/\\/g,'\\\\').replace(/\n/g,'\\n');
const formatNumber=value=>Number.isFinite(value)?String(value):value>0?'+Inf':value<0?'-Inf':'NaN';
const sha=value=>createHash('sha256').update(value).digest();

export function createMetricsRegistry(defaultLabels={},{maxSeriesPerMetric=500}={}){
 const metrics=[];
 const fixed=Object.entries(defaultLabels).filter(([,v])=>v!==undefined&&v!==null);
 for(const [key] of fixed)if(!LABEL.test(key))throw new TypeError('Invalid default label name: '+key);

 const declare=(name,help,labelNames)=>{
  if(!NAME.test(name))throw new TypeError('Invalid metric name: '+name);
  if(metrics.some(m=>m.name===name))throw new TypeError('Metric already registered: '+name);
  for(const label of labelNames)if(!LABEL.test(label)||label==='le')throw new TypeError('Invalid label name: '+label);
  return {name,help,labelNames:[...labelNames],series:new Map()};
 };
 // Returns the stored series for a label set, folding into one overflow series at the cap.
 const seriesFor=(metric,labels,create)=>{
  const given=Object.keys(labels);
  if(given.length!==metric.labelNames.length||!metric.labelNames.every(l=>Object.hasOwn(labels,l)))throw new TypeError(`Metric ${metric.name} requires exactly the label(s): ${metric.labelNames.join(', ')||'(none)'}`);
  const values=metric.labelNames.map(l=>String(labels[l]));
  let key=JSON.stringify(values),found=metric.series.get(key);
  if(found)return found;
  if(metric.series.size>=maxSeriesPerMetric){
   const overflow=metric.labelNames.map(()=> 'overflow');key=JSON.stringify(overflow);found=metric.series.get(key);
   if(found)return found;
   found=create(overflow);metric.series.set(key,found);return found;
  }
  found=create(values);metric.series.set(key,found);return found;
 };
 const labelText=(metric,values,extra=[])=>{
  const pairs=[...fixed,...metric.labelNames.map((l,i)=>[l,values[i]]),...extra];
  return pairs.length?'{'+pairs.map(([k,v])=>`${k}="${escapeValue(v)}"`).join(',')+'}':'';
 };

 const registry={
  counter(name,help,labelNames=[]){
   const metric={...declare(name,help,labelNames),type:'counter'};metrics.push(metric);
   return {inc(labels={},by=1){if(!(by>=0)||!Number.isFinite(by))throw new TypeError('A counter only increases by a finite non-negative number');seriesFor(metric,labels,values=>({values,value:0})).value+=by;}};
  },
  gauge(name,help,labelNames=[],{collect=null}={}){
   const metric={...declare(name,help,labelNames),type:'gauge',collect};metrics.push(metric);
   const at=labels=>seriesFor(metric,labels,values=>({values,value:0}));
   return {set(labels,value){at(labels).value=value;},inc(labels={},by=1){at(labels).value+=by;},dec(labels={},by=1){at(labels).value-=by;}};
  },
  histogram(name,help,labelNames=[],buckets=DEFAULT_BUCKETS){
   const sorted=[...buckets];
   if(!sorted.length||sorted.some((b,i)=>!Number.isFinite(b)||(i>0&&b<=sorted[i-1])))throw new TypeError('Histogram buckets must be finite and strictly ascending');
   const metric={...declare(name,help,labelNames),type:'histogram',buckets:sorted};metrics.push(metric);
   return {observe(labels,value){
    if(!Number.isFinite(value)||value<0)return;
    const series=seriesFor(metric,labels,values=>({values,counts:new Array(sorted.length).fill(0),sum:0,count:0}));
    series.sum+=value;series.count+=1;
    for(let i=0;i<sorted.length;i++)if(value<=sorted[i])series.counts[i]+=1;
   }};
  },
  render(){
   const out=[];
   for(const metric of metrics){
    if(metric.collect)seriesFor(metric,{},values=>({values,value:0})).value=metric.collect();
    out.push(`# HELP ${metric.name} ${escapeHelp(metric.help)}`,`# TYPE ${metric.name} ${metric.type}`);
    for(const series of metric.series.values()){
     if(metric.type==='histogram'){
      metric.buckets.forEach((bound,i)=>out.push(`${metric.name}_bucket${labelText(metric,series.values,[['le',String(bound)]])} ${series.counts[i]}`));
      out.push(`${metric.name}_bucket${labelText(metric,series.values,[['le','+Inf']])} ${series.count}`,
       `${metric.name}_sum${labelText(metric,series.values)} ${formatNumber(series.sum)}`,
       `${metric.name}_count${labelText(metric,series.values)} ${series.count}`);
     }else out.push(`${metric.name}${labelText(metric,series.values)} ${formatNumber(series.value)}`);
    }
   }
   return out.join('\n')+'\n';
  },
  close(){loop.disable();}
 };

 // Process health. Collected on scrape, so there is no timer of our own.
 const loop=monitorEventLoopDelay({resolution:20});loop.enable();
 const startSeconds=Math.floor(Date.now()/1000-process.uptime());
 registry.gauge('process_start_time_seconds','Start time of the process since the Unix epoch in seconds',[],{collect:()=>startSeconds});
 registry.gauge('process_resident_memory_bytes','Resident memory size in bytes',[],{collect:()=>process.memoryUsage().rss});
 registry.gauge('nodejs_eventloop_delay_p99_seconds','99th percentile event loop delay since start, in seconds',[],{collect:()=>{const v=loop.percentile(99)/1e9;return Number.isFinite(v)?v:0;}});
 return registry;
}

export function metricsMiddleware(registry,{skip=path=>path==='/metrics'}={}){
 const requests=registry.counter('http_requests_total','Total HTTP requests',['method','route','status']);
 const duration=registry.histogram('http_request_duration_seconds','HTTP request duration in seconds, including database time',['method','route','status']);
 const inFlight=registry.gauge('http_requests_in_flight','HTTP requests currently being served',[]);
 return (req,res,next)=>{
  if(skip(req.path)){next();return;}
  const started=process.hrtime.bigint();inFlight.inc({});
  let done=false;
  res.once('close',()=>{
   if(done)return;done=true;inFlight.dec({});
   const status=res.statusCode,path=req.route?.path,base=req.baseUrl||'';
   // A workspace app mounted under a prefix re-adds that prefix to its own routes, so never join twice.
   const matched=typeof path==='string'?(!base||path===base||path.startsWith(base+'/')?path:base+path):null;
   // Unmatched: an /api request refused by an authentication or rate gate before any route ran is real, countable
   // traffic with a bounded label; anything else unmatched is one shared label so scanners cannot mint series.
   const route=matched??(req.method==='GET'&&status>=200&&status<400?'static':(status===401||status===403||status===429)&&(req.originalUrl||'').startsWith('/api')?'api_gate':'unmatched');
   const labels={method:req.method,route,status:String(status)};
   requests.inc(labels);duration.observe(labels,Number(process.hrtime.bigint()-started)/1e9);
  });
  next();
 };
}

export function metricsHandler(registry,{token}={}){
 const enabled=typeof token==='string'&&token.length>0;
 if(enabled&&token.length<MIN_TOKEN_LENGTH)throw new TypeError(`The metrics scrape token must be at least ${MIN_TOKEN_LENGTH} characters`);
 const expected=enabled?sha(token):null;
 return (req,res)=>{
  res.set('Cache-Control','no-store');
  // Disabled means indistinguishable from a route that does not exist.
  if(!enabled)return res.status(404).json({error:'Endpoint not found'});
  const header=req.get('Authorization')||'',match=/^Bearer (\S+)$/.exec(header);
  if(!match||!timingSafeEqual(sha(match[1]),expected)){res.set('WWW-Authenticate','Bearer');return res.status(401).json({error:'Authentication required'});}
  res.set('Content-Type','text/plain; version=0.0.4; charset=utf-8').send(registry.render());
 };
}

// Mounts the middleware and the scrape route on an Express app. Mount it before
// application routes so every request is measured, and before any HTTPS or
// tenant gate so the scraper reaches it over the private network.
export function installMetrics(app,{service,token=process.env.METRICS_TOKEN}={}){
 const registry=createMetricsRegistry({service});
 app.use(metricsMiddleware(registry));
 app.get('/metrics',metricsHandler(registry,{token}));
 return registry;
}
