import {createHmac,createPrivateKey,createPublicKey,createHash,sign,verify} from 'node:crypto';
import {config} from './config.js';
const seed=createHmac('sha256',config.ENCRYPTION_KEY).update('v79-pos/cold-offline-grant/v1').digest();
const privateKey=createPrivateKey({key:Buffer.concat([Buffer.from('302e020100300506032b657004220420','hex'),seed]),format:'der',type:'pkcs8'});
const publicKey=createPublicKey(privateKey).export({format:'der',type:'spki'}).toString('base64url');
const b64=/^[A-Za-z0-9_-]+$/;
export function validColdDeviceKey(value:unknown):value is string{
 if(typeof value!=='string'||value.length>200||!b64.test(value))return false;
 try{const key=createPublicKey({key:Buffer.from(value,'base64url'),format:'der',type:'spki'});
  return key.asymmetricKeyType==='ec'&&key.asymmetricKeyDetails?.namedCurve==='prime256v1'&&key.export({format:'der',type:'spki'}).toString('base64url')===value;
 }catch{return false;}
}
export function issueColdGrant(payload:object){
 const encoded=Buffer.from(JSON.stringify(payload)).toString('base64url');
 const token=encoded+'.'+sign(null,Buffer.from(encoded),privateKey).toString('base64url');
 return {token,digest:createHash('sha256').update(token).digest('hex'),serverPublicKey:publicKey};
}
export function coldGrantPublicKey(){return publicKey;}
export function verifyColdDeviceSignature(key:string,signature:unknown,domain:string,digest:string,value:string){
 if(!validColdDeviceKey(key)||typeof signature!=='string'||signature.length!==86||!b64.test(signature)||!/^[a-f0-9]{64}$/.test(digest))return false;
 try{return verify('sha256',Buffer.from(JSON.stringify([domain,digest,value])),{key:createPublicKey({key:Buffer.from(key,'base64url'),format:'der',type:'spki'}),dsaEncoding:'ieee-p1363'},Buffer.from(signature,'base64url'));}
 catch{return false;}
}
