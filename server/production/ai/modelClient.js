import Anthropic from '@anthropic-ai/sdk';
import {betaZodOutputFormat} from '@anthropic-ai/sdk/helpers/beta/zod';

export const DEFAULT_AI_MODEL='claude-opus-5-6';

// The provider's own messages can quote the request, so none of them is passed on or logged.
export const aiFailure=(code,message,status)=>Object.assign(new Error(message),{code,status,ai:true});
// The monthly limit is given back only when the provider definitely did not take the request: a 4xx other than a
// request timeout, or overloaded. After a timeout, a dropped connection or a server error it may have been billed.
const rejected=status=>status===529||(status>=400&&status<500&&status!==408);
function failure(error){
 const status=error instanceof Anthropic.APIError?error.status??null:null;
 return Object.assign(plain(error,status),{released:rejected(status),provider:{status,requestId:error?.requestID??null}});
}
function plain(error,status){
 if(error instanceof Anthropic.APIConnectionTimeoutError)return aiFailure('AI_TIMEOUT','AI help took too long to answer. Try again.',504);
 // A rejected key, no access, an unpaid account, an unknown model or a request the model does not take: the operator's to fix.
 if([400,401,402,403,404].includes(status))
  return aiFailure('AI_NOT_SET_UP','AI help is not set up correctly. Tell the person who runs this service.',503);
 if([429,529].includes(status))return aiFailure('AI_BUSY','AI help is busy. Try again in a minute.',503);
 return aiFailure('AI_UNAVAILABLE','AI help could not be reached. Try again later.',502);
}

// One request, one answer: no tools, so nothing the model reads can make it do anything.
export function createAiModelClient({apiKey,model=DEFAULT_AI_MODEL,sdk=null,fetch}={}){
 const client=sdk??new Anthropic({apiKey,authToken:null,baseURL:'https://api.anthropic.com',logLevel:'off',timeout:60_000,maxRetries:0,...(fetch?{fetch}:{})});
 async function generate({system,input,schema=null,effort='medium',maxTokens=4000}){
  let response;
  try{
   response=await client.beta.messages.create({
    model,max_tokens:maxTokens,system,messages:[{role:'user',content:input}],
    output_config:{effort,...(schema?{format:betaZodOutputFormat(schema)}:{})},
    betas:['server-side-fallback-2026-07-01'],fallbacks:'default'
   });
  }catch(error){throw failure(error);}
  const usage={inputTokens:response.usage?.input_tokens??0,outputTokens:response.usage?.output_tokens??0};
  // The stop reason is read before the content: a refusal or a cut-off answer is not shown.
  if(response.stop_reason==='refusal')return {status:'refused',...usage};
  if(['max_tokens','model_context_window_exceeded'].includes(response.stop_reason))return {status:'cut',...usage};
  if(response.stop_reason!=='end_turn')return {status:'invalid',...usage};
  const text=response.content.filter(block=>block.type==='text').map(block=>block.text).join('').trim();
  if(!text)return {status:'invalid',...usage};
  if(!schema)return {status:'ok',text,...usage};
  try{return {status:'ok',data:schema.parse(JSON.parse(text)),...usage};}
  catch{return {status:'invalid',...usage};}
 }
 return Object.freeze({generate});
}
