import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {roleCheck} from './recentSignIn.js';

const id=z.string().uuid().transform(value=>value.toLowerCase());
const version=z.number().int().min(1).max(2147483646);
const line=z.string().refine(value=>value.isWellFormed()).regex(/^[^<>\x00-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]*$/u).trim();
const page=z.string().regex(/^[1-9]\d{0,6}$/).transform(Number).optional().default(1);
const detail=z.object({page}).strict();
const review=detail.extend({version:z.string().regex(/^[1-9]\d{0,9}$/).transform(Number).pipe(version)});
const name=line.min(1).max(120);
function parse(schema,input){
 const result=schema.safeParse(input);
 if(!result.success)persistenceFail(C.INVALID,'Check the marketing request and try again.');
 return result.data;
}
function allow(...roles){
 return roleCheck((req,res,next)=>{
  if(!roles.includes(req.productionSession?.membership?.role))persistenceFail(C.ISOLATION,'Marketing access is unavailable.');
  next();
 });
}
function noQuery(req,res,next){
 if(Object.keys(req.query).length)persistenceFail(C.INVALID,'Unexpected marketing parameters.');
 next();
}

function marketingGuards({requireTenantSession,requireCsrf,requireRecentAuthentication,requireModule}){
 const read=[requireTenantSession,requireRecentAuthentication,allow('owner','admin','staff'),requireModule('marketing','read')];
 const write=[requireTenantSession,requireCsrf,requireRecentAuthentication,allow('owner','admin'),requireModule('marketing','write'),noQuery];
 return {read,write};
}

export {id,version,detail,review,name,parse,marketingGuards};
