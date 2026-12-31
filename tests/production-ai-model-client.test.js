import test from 'node:test';
import assert from 'node:assert/strict';
import Anthropic from '@anthropic-ai/sdk';
import {createAiModelClient} from '../server/production/ai/modelClient.js';
import {z} from 'zod';

const fakeSdk=reply=>{const calls=[];return {calls,beta:{messages:{create:async body=>{calls.push(body);if(reply instanceof Error)throw reply;return reply;}}}};};
const ok=(text,extra={})=>({stop_reason:'end_turn',content:[{type:'thinking',thinking:''},{type:'text',text}],usage:{input_tokens:11,output_tokens:7},...extra});

test('sends the default model with fallbacks and effort, no thinking and no tools',async()=>{
 const sdk=fakeSdk(ok('Hello'));
 const result=await createAiModelClient({sdk}).generate({system:'s',input:'i'});
 assert.deepEqual(result,{status:'ok',text:'Hello',inputTokens:11,outputTokens:7});
 const [body]=sdk.calls;
 assert.equal(body.model,'claude-opus-5-6');
 assert.equal(body.fallbacks,'default');
 assert.deepEqual(body.betas,['server-side-fallback-2026-07-01']);
 assert.equal(body.output_config.effort,'medium');
 for(const key of ['thinking','tools','temperature'])assert.equal(key in body,false,key);
});
test('a schema answer is parsed and checked; anything else is invalid',async()=>{
 const schema=z.object({search:z.string()});
 const good=createAiModelClient({sdk:fakeSdk(ok('{"search":"ann"}'))});
 assert.deepEqual((await good.generate({system:'s',input:'i',schema})).data,{search:'ann'});
 for(const reply of [ok('not json'),ok('{"search":1}'),ok('{"search":"a"}',{stop_reason:'schema_enforcement_failed'})]){
  assert.equal((await createAiModelClient({sdk:fakeSdk(reply)}).generate({system:'s',input:'i',schema})).status,'invalid');
 }
});
test('refusals and cut-off answers return no text',async()=>{
 for(const [stop,status] of [['refusal','refused'],['max_tokens','cut'],['model_context_window_exceeded','cut']]){
  const result=await createAiModelClient({sdk:fakeSdk(ok('partial',{stop_reason:stop}))}).generate({system:'s',input:'i'});
  assert.equal(result.status,status);assert.equal(result.text,undefined);
 }
});
test('provider failures become plain codes that carry none of the provider text',async()=>{
 const cases=[[new Anthropic.APIConnectionTimeoutError(),'AI_TIMEOUT'],
  [Anthropic.APIError.generate(401,{},'secret detail',new Headers()),'AI_NOT_SET_UP'],
  [Anthropic.APIError.generate(429,{},'secret detail',new Headers()),'AI_BUSY'],
  [Anthropic.APIError.generate(529,{},'secret detail',new Headers()),'AI_BUSY'],
  [Anthropic.APIError.generate(400,{},'secret detail',new Headers()),'AI_NOT_SET_UP'],
  [Anthropic.APIError.generate(402,{},'secret detail',new Headers()),'AI_NOT_SET_UP'],
  [Anthropic.APIError.generate(404,{},'secret detail',new Headers()),'AI_NOT_SET_UP'],
  [Anthropic.APIError.generate(500,{},'secret detail',new Headers()),'AI_UNAVAILABLE'],
  [new Error('secret detail'),'AI_UNAVAILABLE']];
 for(const [error,code] of cases){
  await assert.rejects(createAiModelClient({sdk:fakeSdk(error)}).generate({system:'s',input:'i'}),
   failure=>failure.code===code&&!failure.message.includes('secret'));
 }
});

test('only a definite rejection says the request can be given back',async()=>{
 const api=status=>Anthropic.APIError.generate(status,{},'detail',new Headers());
 const released=async error=>createAiModelClient({sdk:fakeSdk(error)}).generate({system:'s',input:'i'}).then(()=>assert.fail('no failure'),failure=>failure.released);
 for(const status of [400,401,402,403,404,413,422,429,529])assert.equal(await released(api(status)),true,String(status));
 for(const error of [api(408),api(500),api(502),api(503),new Anthropic.APIConnectionTimeoutError(),new Anthropic.APIConnectionError({cause:new Error('reset')}),new Error('odd')])
  assert.equal(await released(error),false,error.constructor.name+' '+error.status);
});
test('one attempt only, so a timeout or server error is never sent twice, and a shorter answer limit',async()=>{
 for(const reply of [()=>new Response('{}',{status:500}),()=>new Response('{}',{status:429}),()=>{throw new TypeError('fetch failed');}]){
  const bodies=[];
  const client=createAiModelClient({apiKey:'not-a-real-key',fetch:async(url,options)=>{bodies.push(JSON.parse(options.body));return reply();}});
  await assert.rejects(client.generate({system:'s',input:'i'}));
  assert.equal(bodies.length,1);
  assert.equal(bodies[0].max_tokens,4000);
 }
});
test('a failure keeps the status and provider request id for the log, and no provider text',async()=>{
 const error=Anthropic.APIError.generate(404,{},'secret detail',new Headers({'request-id':'req_123'}));
 await assert.rejects(createAiModelClient({sdk:fakeSdk(error)}).generate({system:'s',input:'i'}),failure=>{
  assert.deepEqual(failure.provider,{status:404,requestId:'req_123'});
  assert.equal(JSON.stringify(failure).includes('secret'),false);return true;
 });
});
