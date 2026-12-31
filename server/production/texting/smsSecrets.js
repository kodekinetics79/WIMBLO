// A workspace's provider token is stored encrypted, bound to that workspace. It is never sent back to the browser.
import {createCipheriv,createDecipheriv,createHmac,randomBytes} from 'node:crypto';

export function createSmsSecrets(masterKey){
 if(!masterKey)return null;
 const key=createHmac('sha256',masterKey).update('wimblo/sms-credentials/v1').digest();
 return Object.freeze({
  seal(tenantId,value){
   const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv);
   cipher.setAAD(Buffer.from(tenantId));
   const data=Buffer.concat([cipher.update(value,'utf8'),cipher.final()]);
   return ['v1',iv,cipher.getAuthTag(),data].map(part=>Buffer.isBuffer(part)?part.toString('base64url'):part).join('.');
  },
  // Null when this server's key cannot open it, as after a restore onto another key.
  tryOpen(tenantId,sealed){try{return this.open(tenantId,sealed);}catch{return null;}},
  open(tenantId,sealed){
   const [version,iv,tag,data]=String(sealed).split('.');
   if(version!=='v1')throw new Error('Unknown secret format.');
   const decipher=createDecipheriv('aes-256-gcm',key,Buffer.from(iv,'base64url'),{authTagLength:16});
   decipher.setAAD(Buffer.from(tenantId));decipher.setAuthTag(Buffer.from(tag,'base64url'));
   return Buffer.concat([decipher.update(Buffer.from(data,'base64url')),decipher.final()]).toString('utf8');
  }
 });
}
