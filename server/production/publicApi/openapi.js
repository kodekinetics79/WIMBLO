// The OpenAPI 3.1 description of /api/v1, built from the same list the router serves.
// docs/api/openapi.json is this function's output; a test keeps the two identical.
import {z} from 'zod';
import {ENDPOINTS} from './resources.js';
import {SCOPES,WEBHOOK_EVENTS} from './scopes.js';

const schema=value=>{const {$schema,...rest}=z.toJSONSchema(value,{io:'input',unrepresentable:'any'});return rest;};
const json=content=>({content:{'application/json':{schema:content}}});
const ref=name=>({$ref:`#/components/responses/${name}`});

function operation(endpoint){
 const parameters=[...endpoint.path.matchAll(/:(\w+)/g)].map(([,name])=>({name,in:'path',required:true,schema:{type:'string',format:'uuid'}}));
 const query=schema(endpoint.query);
 for(const [name,property] of Object.entries(query.properties??{}))parameters.push({name,in:'query',required:false,schema:property});
 if(endpoint.idempotent)parameters.push({name:'Idempotency-Key',in:'header',required:true,
  description:'A new UUID for each thing you create. Send the same one again to retry safely.',schema:{type:'string',format:'uuid'}});
 const data=endpoint.list
  ?{type:'object',required:['data','nextCursor'],properties:{data:{type:'array',items:{type:'object'}},nextCursor:{type:['string','null']}}}
  :{type:'object',required:['data'],properties:{data:{type:'object'}}};
 return {
  operationId:`${endpoint.method.toLowerCase()}${endpoint.path.replace('/api/v1','').split(/[\/-]/).filter(Boolean).map(part=>part.startsWith(':')?`By${part[1].toUpperCase()}${part.slice(2)}`:part[0].toUpperCase()+part.slice(1)).join('')}`,
  summary:endpoint.summary,
  tags:[endpoint.area],
  description:`Needs the \`${endpoint.scope}\` scope.${['gifts','pledges','plans','memberships'].includes(endpoint.area)?' Internal notes, staff reasons and staff identities are not included.':''}`,
  'x-required-scope':endpoint.scope,
  ...(parameters.length?{parameters}:{}),
  ...(endpoint.body?{requestBody:{required:true,...json(schema(endpoint.body))}}:{}),
  responses:{[endpoint.status]:{description:'Success',...json(data)},
   ...(endpoint.body?{400:ref('Invalid')}:{}),401:ref('Unauthorized'),403:ref('Forbidden'),404:ref('NotFound'),
   ...(endpoint.method==='GET'?{}:{409:ref('Conflict')}),429:ref('TooMany')}
 };
}

export function openApiDocument(){
 const paths={};
 for(const endpoint of ENDPOINTS){
  const path=endpoint.path.replace(/:(\w+)/g,'{$1}');
  (paths[path]??={})[endpoint.method.toLowerCase()]=operation(endpoint);
 }
 const error=description=>({description,...json({$ref:'#/components/schemas/Error'})});
 return {
  openapi:'3.1.0',
  info:{title:'Wimblo CRM API',version:'1.0.0',description:'Read and write the records of one workspace. See docs/api/README.md for keys, paging, limits and webhooks.'},
  security:[{apiKey:[]}],
  paths,
  webhooks:Object.fromEntries(WEBHOOK_EVENTS.map(type=>[type,{post:{
   summary:`Sent when ${type} happens`,
   parameters:['Wimblo-Event','Wimblo-Delivery','Wimblo-Signature'].map(name=>({name,in:'header',required:true,schema:{type:'string'}})),
   requestBody:{required:true,...json({$ref:'#/components/schemas/Event'})},
   responses:{200:{description:'Any 2xx status marks the delivery done.'}}
  }}])),
  components:{
   securitySchemes:{apiKey:{type:'http',scheme:'bearer',description:`Scopes: ${SCOPES.join(', ')}.`}},
   schemas:{
    Error:{type:'object',required:['error','code'],properties:{error:{type:'string'},code:{type:'string'},fields:{type:'array',items:{type:'string'}}}},
    Event:{type:'object',required:['id','type','createdAt','workspaceId','data'],properties:{id:{type:'string',format:'uuid'},type:{type:'string'},
     createdAt:{type:'string',format:'date-time'},workspaceId:{type:'string',format:'uuid'},data:{type:'object',required:['id'],properties:{id:{type:'string',format:'uuid'}}}}}
   },
   responses:{Invalid:error('The request is not valid.'),Unauthorized:error('No valid API key.'),Forbidden:error('Missing scope, or this part of the workspace is off or read-only.'),
    NotFound:error('No such record.'),Conflict:error('A rule refused the change, or the record changed since you read it.'),TooMany:error('Too many requests; wait for Retry-After seconds.')}
  }
 };
}
