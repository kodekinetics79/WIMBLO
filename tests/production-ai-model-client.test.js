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
  [Anthropic.APIError.generate(400,{},'secret detail',new Headers()),'AI_UNAVAILABLE'],
  [new Error('secret detail'),'AI_UNAVAILABLE']];
 for(const [error,code] of cases){
  await assert.rejects(createAiModelClient({sdk:fakeSdk(error)}).generate({system:'s',input:'i'}),
   failure=>failure.code===code&&!failure.message.includes('secret'));
 }
});
