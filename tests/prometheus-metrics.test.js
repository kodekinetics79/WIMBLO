import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {once} from 'node:events';
import {createMetricsRegistry,metricsMiddleware,metricsHandler,DEFAULT_BUCKETS} from '../server/prometheusMetrics.js';

const TOKEN='scrape-token-0123456789abcdef';

async function serve(t,build){
 const app=express();build(app);
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');
 t.after(()=>server.close());
 return `http://127.0.0.1:${server.address().port}`;
}

test('counter renders HELP, TYPE and escaped labels in Prometheus text format',()=>{
 const registry=createMetricsRegistry({service:'api'});
 const counter=registry.counter('demo_total','A demo counter',['kind']);
 counter.inc({kind:'a"b\\c\nd'});counter.inc({kind:'a"b\\c\nd'},2);
 const text=registry.render();
 assert.match(text,/^# HELP demo_total A demo counter$/m);
 assert.match(text,/^# TYPE demo_total counter$/m);
 assert.match(text,/^demo_total\{service="api",kind="a\\"b\\\\c\\nd"\} 3$/m);
});

test('histogram renders cumulative buckets, +Inf, sum and count',()=>{
 const registry=createMetricsRegistry({});
 const hist=registry.histogram('lat_seconds','Latency',['route'],[0.1,0.5,1]);
 hist.observe({route:'/x'},0.05);hist.observe({route:'/x'},0.3);hist.observe({route:'/x'},2);
 const text=registry.render();
 assert.match(text,/^# TYPE lat_seconds histogram$/m);
 assert.match(text,/lat_seconds_bucket\{route="\/x",le="0.1"\} 1$/m);
 assert.match(text,/lat_seconds_bucket\{route="\/x",le="0.5"\} 2$/m);
 assert.match(text,/lat_seconds_bucket\{route="\/x",le="1"\} 2$/m);
 assert.match(text,/lat_seconds_bucket\{route="\/x",le="\+Inf"\} 3$/m);
 assert.match(text,/lat_seconds_sum\{route="\/x"\} 2.35$/m);
 assert.match(text,/lat_seconds_count\{route="\/x"\} 3$/m);
});

test('default buckets are ascending and cover sub-10ms to 10s',()=>{
 assert.deepEqual([...DEFAULT_BUCKETS],[...DEFAULT_BUCKETS].sort((a,b)=>a-b));
 assert.ok(DEFAULT_BUCKETS[0]<=0.01);assert.ok(DEFAULT_BUCKETS.at(-1)>=10);
});

test('a metric with undeclared or missing labels is refused, not silently stored',()=>{
 const registry=createMetricsRegistry({});
 const counter=registry.counter('strict_total','Strict',['a']);
 assert.throws(()=>counter.inc({b:'1'}),/label/i);
 assert.throws(()=>counter.inc({}),/label/i);
});

test('series count per metric is capped so attacker-chosen labels cannot exhaust memory',()=>{
 const registry=createMetricsRegistry({},{maxSeriesPerMetric:5});
 const counter=registry.counter('capped_total','Capped',['id']);
 for(let i=0;i<50;i++)counter.inc({id:String(i)});
 const lines=registry.render().split('\n').filter(l=>l.startsWith('capped_total{'));
 assert.equal(lines.length,6,'five real series plus one overflow series');
 assert.ok(lines.some(l=>l.includes('id="overflow"')));
 const total=lines.reduce((sum,l)=>sum+Number(l.split(' ').pop()),0);
 assert.equal(total,50,'overflow keeps the count honest');
});

test('middleware labels by route template, method and status code, never by raw path',async t=>{
 const registry=createMetricsRegistry({service:'api'});
 const base=await serve(t,app=>{
  app.use(metricsMiddleware(registry));
  app.get('/api/constituents/:id',(req,res)=>res.json({ok:true}));
  app.get('/api/boom',(req,res)=>res.status(503).json({error:'down'}));
 });
 await fetch(`${base}/api/constituents/1`);await fetch(`${base}/api/constituents/987654321`);await fetch(`${base}/api/boom`);
 const text=registry.render();
 assert.match(text,/http_requests_total\{service="api",method="GET",route="\/api\/constituents\/:id",status="200"\} 2/);
 assert.match(text,/http_requests_total\{service="api",method="GET",route="\/api\/boom",status="503"\} 1/);
 assert.doesNotMatch(text,/987654321/);
 assert.match(text,/http_request_duration_seconds_count\{service="api",method="GET",route="\/api\/boom",status="503"\} 1/);
});

test('unmatched paths collapse to a single label so scanners cannot create unbounded series',async t=>{
 const registry=createMetricsRegistry({service:'api'});
 const base=await serve(t,app=>{app.use(metricsMiddleware(registry));app.get('/api/ok',(req,res)=>res.end('ok'));});
 for(let i=0;i<40;i++)await fetch(`${base}/probe-${i}/x${i}`);
 const text=registry.render();
 assert.match(text,/route="unmatched",status="404"\} 40/);
 assert.doesNotMatch(text,/probe-\d/);
});

test('middleware counts requests in flight and returns to zero',async t=>{
 const registry=createMetricsRegistry({service:'api'});
 let release;const gate=new Promise(r=>{release=r;});
 const base=await serve(t,app=>{app.use(metricsMiddleware(registry));app.get('/slow',async(req,res)=>{await gate;res.end('done');});});
 const pending=fetch(`${base}/slow`);
 await new Promise(r=>setTimeout(r,50));
 assert.match(registry.render(),/http_requests_in_flight\{service="api"\} 1$/m);
 release();await (await pending).text();
 await new Promise(r=>setTimeout(r,20));
 assert.match(registry.render(),/http_requests_in_flight\{service="api"\} 0$/m);
});

test('the metrics endpoint is disabled (404) when no scrape token is configured',async t=>{
 const registry=createMetricsRegistry({service:'api'});
 const base=await serve(t,app=>{app.get('/metrics',metricsHandler(registry,{token:undefined}));});
 assert.equal((await fetch(`${base}/metrics`)).status,404);
 assert.equal((await fetch(`${base}/metrics`,{headers:{Authorization:'Bearer '}})).status,404);
});

test('a scrape token shorter than 16 characters is refused at construction',()=>{
 const registry=createMetricsRegistry({});
 assert.throws(()=>metricsHandler(registry,{token:'short'}),/16/);
});

test('the metrics endpoint requires the bearer token and serves Prometheus text with no-store',async t=>{
 const registry=createMetricsRegistry({service:'api'});registry.counter('x_total','X',[]).inc({});
 const base=await serve(t,app=>{app.get('/metrics',metricsHandler(registry,{token:TOKEN}));});
 assert.equal((await fetch(`${base}/metrics`)).status,401);
 assert.equal((await fetch(`${base}/metrics`,{headers:{Authorization:'Bearer wrong-token-0123456789abcdef'}})).status,401);
 assert.equal((await fetch(`${base}/metrics?token=${TOKEN}`)).status,401,'token in the query string is never accepted');
 const ok=await fetch(`${base}/metrics`,{headers:{Authorization:`Bearer ${TOKEN}`}});
 assert.equal(ok.status,200);
 assert.match(ok.headers.get('content-type'),/^text\/plain; version=0\.0\.4/);
 assert.equal(ok.headers.get('cache-control'),'no-store');
 assert.match(await ok.text(),/^x_total\{service="api"\} 1$/m);
});

test('the rendered output carries no cookies, headers, query strings or request bodies',async t=>{
 const registry=createMetricsRegistry({service:'api'});
 const base=await serve(t,app=>{app.use(metricsMiddleware(registry));app.use(express.json());app.post('/api/login',(req,res)=>res.json({ok:true}));});
 await fetch(`${base}/api/login?email=donor@example.test`,{method:'POST',headers:{'Content-Type':'application/json',Cookie:'session=SECRETVALUE'},body:JSON.stringify({password:'hunter2hunter2'})});
 const text=registry.render();
 for(const secret of ['donor@example.test','SECRETVALUE','hunter2'])assert.doesNotMatch(text,new RegExp(secret));
});

test('process gauges expose memory and event loop delay',()=>{
 const registry=createMetricsRegistry({service:'api'});
 const text=registry.render();
 assert.match(text,/^process_resident_memory_bytes\{service="api"\} \d+$/m);
 assert.match(text,/^nodejs_eventloop_delay_p99_seconds\{service="api"\} [\d.e-]+$/m);
 assert.match(text,/^process_start_time_seconds\{service="api"\} \d+/m);
});
