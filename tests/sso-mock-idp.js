// A local OpenID provider for tests. It is a fetch function, so nothing listens on a port and nothing leaves the machine.
import {createHash,createSign,generateKeyPairSync,randomUUID} from 'node:crypto';

const b64=value=>Buffer.from(typeof value==='string'?value:JSON.stringify(value)).toString('base64url');
const pair=()=>generateKeyPairSync('rsa',{modulusLength:2048});

export function createMockIdp({issuer='https://idp.example.test',clientId='wimblo-client',clientSecret='idp-secret-value-for-tests',authMethods=['client_secret_basic','client_secret_post']}={}){
 const keys=pair(),codes=new Map(),requests=[];
 let current=keys;
 const idp={issuer,clientId,clientSecret,requests,
  // Set any of these to make the next token wrong in one way.
  tamper:{},userinfo:null,
  authorizationEndpoint:issuer+'/authorize',
  // What a browser would do: the person signs in at the provider and is sent back to the callback address.
  authorize(url,claims){
   const at=new URL(url),q=at.searchParams;
   if(q.get('client_id')!==clientId||q.get('response_type')!=='code'||q.get('code_challenge_method')!=='S256'||!q.get('state')||!q.get('nonce'))throw new Error('Bad authorization request '+url);
   const code=randomUUID();
   codes.set(code,{claims,nonce:q.get('nonce'),challenge:q.get('code_challenge'),redirectUri:q.get('redirect_uri')});
   const back=new URL(q.get('redirect_uri'));back.searchParams.set('code',code);back.searchParams.set('state',q.get('state'));
   return back.toString();
  },
  async fetch(url,options={}){
   const at=new URL(url),path=at.pathname;requests.push(at.toString());
   const json=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{'Content-Type':'application/json'}});
   if(at.origin!==new URL(issuer).origin)return json({error:'unknown_host'},404);
   if(path.endsWith('/.well-known/openid-configuration'))return json({issuer:idp.tamper.discoveryIssuer??issuer,authorization_endpoint:issuer+'/authorize',token_endpoint:issuer+'/token',jwks_uri:issuer+'/jwks',userinfo_endpoint:issuer+'/userinfo',
    response_types_supported:['code'],subject_types_supported:['public'],id_token_signing_alg_values_supported:['RS256'],token_endpoint_auth_methods_supported:authMethods,code_challenge_methods_supported:['S256']});
   if(path==='/jwks')return json({keys:[{...current.publicKey.export({format:'jwk'}),kid:'k1',alg:'RS256',use:'sig'}]});
   if(path==='/userinfo')return json(idp.userinfo??{});
   if(path==='/token'){
    const body=new URLSearchParams(String(options.body)),headers=new Headers(options.headers);
    const basic=headers.get('authorization')?.match(/^Basic (.+)$/)?.[1];
    const [user,secret]=basic?Buffer.from(basic,'base64').toString().split(':').map(decodeURIComponent):[body.get('client_id'),body.get('client_secret')];
    if(user!==clientId||secret!==clientSecret)return json({error:'invalid_client'},401);
    const grant=codes.get(body.get('code'));codes.delete(body.get('code'));
    const verifier=body.get('code_verifier')||'';
    if(!grant||grant.redirectUri!==body.get('redirect_uri')||createHash('sha256').update(verifier).digest('base64url')!==grant.challenge)return json({error:'invalid_grant'},400);
    const now=Math.floor(Date.now()/1000),{expired,aud,iss,nonce,badSignature}=idp.tamper;
    const claims={iss:iss??issuer,aud:aud??clientId,iat:expired?now-7200:now,exp:expired?now-3600:now+300,nonce:nonce??grant.nonce,...grant.claims};
    const input=b64({alg:'RS256',kid:'k1',typ:'JWT'})+'.'+b64(claims);
    const signature=createSign('RSA-SHA256').update(input).sign((badSignature?pair():current).privateKey).toString('base64url');
    return json({access_token:'access-'+randomUUID(),token_type:'Bearer',expires_in:300,id_token:input+'.'+signature});
   }
   return json({error:'not_found'},404);
  }};
 return idp;
}
